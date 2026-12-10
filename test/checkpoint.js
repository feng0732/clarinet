"use strict";

var assert = require("assert");
var fs = require("fs");
var os = require("os");
var path = require("path");
var childProcess = require("child_process");
var clarinet = require("../clarinet.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function collectEvents (parser) {
  var events = [];
  clarinet.EVENTS.forEach(function (ev) {
    parser["on" + ev] = function (value) {
      events.push([ev, value]);
    };
  });
  return events;
}

// Run a parser over the given chunks and close it, returning the full event
// log (including the terminal `end` and the post-reset `ready`).
function runReference (chunks, opt) {
  var parser = clarinet.parser(opt);
  var events = collectEvents(parser);
  chunks.forEach(function (chunk) { parser.write(chunk); });
  parser.close();
  return events;
}

// Feed `chunks[0..splitAt)` to a sender, checkpoint it (optionally through a
// JSON round trip like a process boundary), resume a brand new parser from the
// checkpoint and feed the remaining chunks. Returns both event logs.
function runCheckpointSplit (chunks, splitAt, options) {
  options = options || {};
  var sender = clarinet.parser(options.opt);
  var first = collectEvents(sender);
  for (var i = 0; i < splitAt; i++) sender.write(chunks[i]);

  var cp = sender.checkpoint();
  if (options.jsonRoundTrip !== false) {
    cp = JSON.parse(JSON.stringify(cp));
  }

  var receiver;
  if (options.viaConstructor) {
    receiver = new clarinet.CParser(cp);
  } else if (options.viaRestore) {
    receiver = clarinet.parser();
    receiver.restoreCheckpoint(cp);
  } else {
    receiver = clarinet.fromCheckpoint(cp, options.opt);
  }
  var second = collectEvents(receiver);
  for (var j = splitAt; j < chunks.length; j++) receiver.write(chunks[j]);
  receiver.close();

  return { first: first, second: second, cp: cp, sender: sender, receiver: receiver };
}

function normalized (events) {
  return JSON.parse(JSON.stringify(events));
}

// A document with enough completed small pairs to exceed 1 MiB, ending with a
// 256-char unfinished string at nesting depth 4:
//   root object (1) > "tail" array (2) > object {"b": ...} (3) > "b" array (4)
function buildBigFixture () {
  var elements = [];
  var joinedLength = 0;
  for (var i = 0; joinedLength < 1024 * 1024; i++) {
    var element = '{"i":' + i + ',"s":"abcdefgh"}';
    elements.push(element);
    joinedLength += element.length + (elements.length > 1 ? 1 : 0); // + comma
  }
  var pendingLexeme = new Array(257).join("q"); // exactly 256 characters
  var prefix = '{"pad":[' + elements.join(",") +
               '],"tail":[{"b":["' + pendingLexeme;
  var suffix = '"]}]}'; // close pending string, b-array, b-object, tail-array, root
  return { prefix: prefix, suffix: suffix, lexemeLength: pendingLexeme.length };
}

// ---------------------------------------------------------------------------
// Corpus
// ---------------------------------------------------------------------------

var corpus = [
  { name: "empty object", text: "{}" },
  { name: "empty array", text: "[]" },
  { name: "object number", text: '{"a":1}' },
  { name: "object string", text: '{"a":"b"}' },
  { name: "array numbers", text: "[1,2,3]" },
  { name: "array strings", text: '["x","y"]' },
  { name: "nested mixed", text: '{"a":{"b":[1,{"c":"d"}]}}' },
  { name: "literals split words", text: "[true,false,null]" },
  { name: "number edges", text: "[-0, 1E10, 1.23e-4, 9223372036854775808, -9223372036854775808]" },
  { name: "escapes and unicode", text: String.raw`{"s":"a\"b\\c\nA"}` },
  { name: "unicode escapes and surrogates", text: String.raw`{"u":"A二𐌂"}` },
  { name: "surrogate pair escapes", text: String.raw`["😀é"]` },
  { name: "surrogate pair escape", text: String.raw`["😀"]` },
  // Real \uXXXX escape sequences (backslashes built via char code so the
  // source stays unambiguous), including a surrogate pair; every split below
  // cuts inside the escapes and must preserve unicodeI/unicodeS bookkeeping.
  {
    name: "u-escape sequences",
    text: '{"u":"' + [0x0041, 0x4e8c, 0xd800, 0xdf02].map(function (cp) {
      return String.fromCharCode(92) + "u" + ("0000" + cp.toString(16)).slice(-4);
    }).join("") + '"}'
  },
  { name: "literal utf8", text: '{"matzue":"松江","asakusa":"浅草"}' },
  { name: "literal emoji", text: '["😀"]' },
  { name: "crlf and tabs", text: '{\r\n\t"a": [1,\r\n  2]\r\n}' },
  { name: "whitespace heavy", text: '  \n\t  [ 1 , 2 , { "x" : "y" } ]  \r\n ' },
  { name: "long-ish string with punctuation", text: '{"k":"' + "abcdefghij".repeat(40) + '"}' }
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("clarinet checkpoints", function () {

  describe("event equivalence", function () {

    corpus.forEach(function (doc) {
      it("matches uninterrupted parsing for every split of " + doc.name, function () {
        var reference = runReference([doc.text]);
        for (var pos = 0; pos <= doc.text.length; pos++) {
          var chunks = [doc.text.slice(0, pos), doc.text.slice(pos)];
          var split = runCheckpointSplit(chunks, 1);
          var got = split.first.concat(split.second);
          assert.deepStrictEqual(
            normalized(got),
            normalized(reference),
            "mismatch at split position " + pos + " of " + doc.name +
            " (prefix tail " + JSON.stringify(doc.text.slice(Math.max(0, pos - 12), pos)) + ")"
          );
        }
      });
    });

    it("matches for multi-chunk streams checkpointed at every chunk boundary", function () {
      var chunkedDocs = [
        ["[-92233720", "36854775808]"],
        ["[nu", "ll,", "fa", "lse,", "tr", "ue]"],
        ['{"foo": "bar",', ' "baz": [1, 2,', ' {"x": "y"}]}'],
        ['["L\'OrÃ', '©al", "LÃ©\'Oral", "Ã©alL\'Or"]']
      ];
      chunkedDocs.forEach(function (chunks) {
        var reference = runReference(chunks);
        for (var k = 1; k < chunks.length; k++) {
          var split = runCheckpointSplit(chunks, k);
          assert.deepStrictEqual(
            normalized(split.first.concat(split.second)),
            normalized(reference),
            "chunk-boundary split after chunk " + k
          );
        }
      });
    });

    it("supports chained checkpoints across three stages", function () {
      var text = '{"a":[1,{"b":"two"}],"c":true,"d":[null,false]}';
      var chunks = [text.slice(0, 20), text.slice(20, 45), text.slice(45)];
      var reference = runReference(chunks);

      var stage1 = clarinet.parser();
      var events1 = collectEvents(stage1);
      stage1.write(chunks[0]);
      var cp1 = JSON.parse(JSON.stringify(stage1.checkpoint()));

      var stage2 = clarinet.fromCheckpoint(cp1);
      var events2 = collectEvents(stage2);
      stage2.write(chunks[1]);
      var cp2 = JSON.parse(JSON.stringify(stage2.checkpoint()));
      assert.strictEqual(cp2.format, "clarinet-checkpoint");

      var stage3 = clarinet.fromCheckpoint(cp2);
      var events3 = collectEvents(stage3);
      stage3.write(chunks[2]);
      stage3.close();

      assert.deepStrictEqual(
        normalized(events1.concat(events2).concat(events3)),
        normalized(reference)
      );
    });

    it("does not re-emit already delivered events when restored via constructor or restore()", function () {
      var text = '[{"a":"b"},{"c":"d"}]';
      var reference = runReference([text]);
      var cut = text.indexOf('{"c"');

      var viaConstructor = runCheckpointSplit([text.slice(0, cut), text.slice(cut)], 1,
        { viaConstructor: true });
      assert.deepStrictEqual(normalized(viaConstructor.first.concat(viaConstructor.second)),
        normalized(reference));

      var viaRestore = runCheckpointSplit([text.slice(0, cut), text.slice(cut)], 1,
        { viaRestore: true });
      assert.deepStrictEqual(normalized(viaRestore.first.concat(viaRestore.second)),
        normalized(reference));
    });
  });

  describe("serialization format", function () {

    it("produces a plain JSON-safe object with the required markers and state", function () {
      var parser = clarinet.parser();
      parser.write('{"a":[12');
      var cp = parser.checkpoint();

      assert.strictEqual(cp.format, "clarinet-checkpoint");
      assert.strictEqual(cp.version, 1);
      assert.strictEqual(typeof cp.state, "number");
      assert.ok(Array.isArray(cp.stack));
      assert.strictEqual(cp.state, clarinet.STATE.NUMBER_DIGIT);
      assert.strictEqual(cp.numberNode, "12");
      assert.strictEqual(cp.position, '{"a":[12'.length);
      assert.ok(cp.position > 0);

      // Survives JSON serialization (the cross-process transport).
      var roundTripped = JSON.parse(JSON.stringify(cp));
      assert.deepStrictEqual(roundTripped, cp);

      var serialized = clarinet.serializeCheckpoint(cp);
      assert.strictEqual(typeof serialized, "string");
      assert.deepStrictEqual(clarinet.deserializeCheckpoint(serialized), cp);
    });

    it("exposes checkpoint through JSON.stringify(parser) (toJSON)", function () {
      var parser = clarinet.parser();
      parser.write('{"x":"ab');
      var cp = JSON.parse(JSON.stringify(parser));
      assert.strictEqual(cp.format, "clarinet-checkpoint");
      assert.strictEqual(cp.textNode, "ab");
    });

    it("offers module-level and static factory entry points", function () {
      var parser = clarinet.parser();
      parser.write('[1,2');
      var cp = clarinet.checkpoint(parser);
      assert.ok(cp && cp.format === "clarinet-checkpoint");

      var p1 = clarinet.fromCheckpoint(cp);
      assert.ok(p1 instanceof clarinet.CParser);
      var p2 = clarinet.CParser.fromCheckpoint(cp);
      assert.ok(p2 instanceof clarinet.CParser);
      var p3 = clarinet.parser.fromCheckpoint(cp);
      assert.ok(p3 instanceof clarinet.CParser);
      var p4 = clarinet.restore(cp);
      assert.ok(p4 instanceof clarinet.CParser);
      var p5 = new clarinet.CParser(cp);
      assert.ok(p5 instanceof clarinet.CParser);
    });

    it("refuses to checkpoint a parser with an unresolved error", function () {
      var parser = clarinet.parser();
      parser.onerror = function () { /* record only */ };
      parser.write("not json");
      assert.ok(parser.error);
      assert.throws(function () { parser.checkpoint(); }, /unresolved error/);
    });

    it("carries parser options (trim/normalize) to the receiver", function () {
      // String.raw keeps the JSON escape sequence backslash+n intact.
      var text = String.raw`{"k":"  a\n b  "}`;
      var prefix = String.raw`{"k":"  a\n`; // cut after a complete \n escape, inside the value
      var suffix = text.slice(prefix.length); // ` b  "}`
      var opt = { trim: true, normalize: true };

      var sender = clarinet.parser(opt);
      var first = collectEvents(sender);
      sender.write(prefix);
      var cp = sender.checkpoint();
      assert.deepStrictEqual(cp.options, opt);

      var receiver = clarinet.fromCheckpoint(JSON.parse(JSON.stringify(cp)));
      var second = collectEvents(receiver);
      receiver.write(suffix);
      receiver.close();

      var reference = runReference([text], opt);
      assert.deepStrictEqual(normalized(first.concat(second)), normalized(reference));
      // The trimmed+normalized value must appear exactly once and transformed.
      var valueEvents = second.filter(function (e) { return e[0] === "value"; });
      assert.strictEqual(valueEvents.length, 1);
      assert.strictEqual(valueEvents[0][1], "a b");
    });
  });

  describe("size bound", function () {

    it("keeps the checkpoint below 8 KiB with depth <= 4 and a <=256-char lexeme", function () {
      var fixture = buildBigFixture();
      assert.ok(fixture.prefix.length > 1024 * 1024, "fixture prefix must exceed 1 MiB");
      assert.strictEqual(fixture.lexemeLength, 256);

      var split = runCheckpointSplit([fixture.prefix, fixture.suffix], 1);
      var cp = split.cp;

      assert.strictEqual(cp.depth, 4, "fixture cut is at nesting depth 4");
      assert.ok(cp.stack.length <= 4, "stack has one entry per nesting level");
      assert.strictEqual(cp.textNode.length, 256);
      assert.ok(cp.position > 1024 * 1024, "absolute position reflects the consumed prefix");

      var serialized = JSON.stringify(cp);
      var bytes = Buffer.byteLength(serialized, "utf8");
      assert.ok(bytes < 8192, "checkpoint is " + bytes + " bytes, must be < 8192");

      // The resumed receiver produces the complete event stream of the full doc.
      var fullEvents = split.first.concat(split.second);
      var reference = runReference([fixture.prefix + fixture.suffix]);
      assert.deepStrictEqual(normalized(fullEvents), normalized(reference));
    });

    it("stays small when the pending lexeme is a 256-char number token", function () {
      var digits = new Array(257).join("7"); // exactly 256 digits, unfinished
      var text = '{"n":' + digits + '}';
      var prefix = text.slice(0, text.length - 1); // omit the closing brace
      var sender = clarinet.parser();
      var first = collectEvents(sender);
      sender.write(prefix);
      assert.ok(!sender.error, sender.error && sender.error.message);

      var cp = sender.checkpoint();
      assert.strictEqual(cp.state, clarinet.STATE.NUMBER_DIGIT);
      assert.strictEqual(cp.numberNode.length, 256);
      assert.ok(Buffer.byteLength(JSON.stringify(cp)) < 8192);

      var receiver = clarinet.fromCheckpoint(JSON.parse(JSON.stringify(cp)));
      var second = collectEvents(receiver);
      receiver.write("}");
      receiver.close();
      var reference = runReference([text]);
      // The openobject("n") event was already delivered by the sender; the
      // receiver only emits the number value and the close/end/ready events.
      assert.deepStrictEqual(normalized(first.concat(second)), normalized(reference));
    });
  });

  describe("positions and errors", function () {

    it("keeps absolute line/column/position at the checkpoint boundary", function () {
      var text = '{\n  "a": 1,\n  "b": 2\n}';
      var cut = text.indexOf("2");
      var sender = clarinet.parser();
      sender.write(text.slice(0, cut));
      var cp = sender.checkpoint();

      assert.strictEqual(cp.position, sender.position);
      assert.strictEqual(cp.line, sender.line);
      assert.strictEqual(cp.column, sender.column);
      // The cut is on line 3 ('  "b": ' prefix before 2); coordinates are
      // absolute, not relative to the suffix.
      assert.strictEqual(cp.line, 3);
      assert.ok(cp.position > 0);

      var receiver = clarinet.fromCheckpoint(cp);
      assert.strictEqual(receiver.position, cp.position);
      assert.strictEqual(receiver.line, cp.line);
      assert.strictEqual(receiver.column, cp.column);
    });

    it("reproduces the same error location as a same-boundary chunked parse at every split", function () {
      // The checkpoint handoff is equivalent to continuing the same parser
      // across the same two chunks, so the oracle is an ordinary parser fed
      // the identical prefix/suffix split (not a single whole-text write;
      // clarinet's column bookkeeping inside string tokens is chunk-boundary
      // sensitive in upstream behavior, and checkpoints preserve it exactly).
      var text = "{\n  \"a\": 1,\n  \"b\": BROKEN\n}";

      function firstErrorFor (chunks) {
        var parser = clarinet.parser();
        var messages = [];
        parser.onerror = function (e) { messages.push(e.message); };
        try {
          chunks.forEach(function (chunk) { parser.write(chunk); });
          parser.close();
        } catch (e) {
          // A write after an error rethrows the stored Error; the first error
          // was already captured via onerror.
        }
        return messages[0] || null;
      }

      for (var pos = 0; pos <= text.length; pos++) {
        var prefix = text.slice(0, pos);
        var suffix = text.slice(pos);
        var oracleMessage = firstErrorFor([prefix, suffix]);

        var sender = clarinet.parser();
        var senderErrors = [];
        sender.onerror = function (e) { senderErrors.push(e.message); };
        sender.write(prefix);

        if (senderErrors.length) {
          // The error character is inside the prefix block itself.
          assert.strictEqual(senderErrors[0], oracleMessage,
            "sender error mismatch at pos " + pos);
          continue;
        }

        var cp = JSON.parse(JSON.stringify(sender.checkpoint()));
        var receiver = clarinet.fromCheckpoint(cp);
        var receiverErrors = [];
        receiver.onerror = function (e) { receiverErrors.push(e.message); };
        receiver.write(suffix);
        try { receiver.close(); } catch (e) { /* recorded via onerror */ }

        assert.ok(receiverErrors.length > 0, "expected an error at split pos " + pos);
        assert.strictEqual(receiverErrors[0], oracleMessage,
          "receiver error mismatch at pos " + pos +
          "\n got: " + receiverErrors[0] + "\n exp: " + oracleMessage);
      }

      // And at a cut before the offending token the coordinates are absolute
      // into the original document (not restarted at line 1 / column 1).
      var absolute = firstErrorFor([text.slice(0, text.indexOf("B")), text.slice(text.indexOf("B"))]);
      assert.ok(/Line: 3\nColumn: \d+\nChar: 66$/.test(absolute), absolute);
    });

    it("points at the exact original line/column/char for a suffix error", function () {
      // No string tokens precede the error, so column accounting is exact.
      var text = "[\n  1,\n  2,\n  BAD\n]";
      var cut = text.indexOf("BAD");
      var sender = clarinet.parser();
      sender.write(text.slice(0, cut)); // ends after the two spaces of line 4
      var cp = sender.checkpoint();
      assert.strictEqual(cp.line, 4);
      assert.strictEqual(cp.column, 2);

      var receiver = clarinet.fromCheckpoint(cp);
      var firstError = null;
      receiver.onerror = function (e) { if (!firstError) firstError = e.message; };
      receiver.write(text.slice(cut));
      try { receiver.close(); } catch (e) { /* onerror already captured */ }

      assert.ok(firstError, "expected an error");
      assert.ok(/^Bad value\nLine: 4\nColumn: 3\nChar: 66$/.test(firstError),
        "unexpected error message:\n" + firstError);
    });
  });

  describe("CStream checkpoints", function () {

    function collectStreamEvents (stream) {
      var events = [];
      clarinet.EVENTS.forEach(function (ev) {
        stream.on(ev, function () {
          var args = Array.prototype.slice.call(arguments);
          events.push([ev, args[0] === undefined ? null : args[0]]);
        });
      });
      return events;
    }

    it("checkpoints stream framing across a split UTF-8 character", function () {
      var chunks = [
        '{"thing":"',
        new Buffer([0xe6, 0x88]),                 // first 2 bytes of 我 (3 bytes)
        new Buffer([0x91, 0x73, 0x70, 0x6c]),     // completes 我 + "spl"
        new Buffer([0xe6, 0x88, 0x91]),           // a whole 我 in one chunk
        '"}'
      ];

      var reference = clarinet.createStream();
      var refEvents = collectStreamEvents(reference);
      chunks.forEach(function (c) { reference.write(c); });
      reference.end();

      var sender = clarinet.createStream();
      var first = collectStreamEvents(sender);
      sender.write(chunks[0]);
      sender.write(chunks[1]); // returns early: the multibyte char is split
      var cp = JSON.parse(JSON.stringify(sender.checkpoint()));
      assert.strictEqual(cp.format, "clarinet-stream-checkpoint");
      assert.strictEqual(cp.framing.bytes_remaining, 1);
      assert.strictEqual(cp.parser.state, clarinet.STATE.STRING);

      var receiver = clarinet.CStream.fromCheckpoint(cp);
      var second = collectStreamEvents(receiver);
      chunks.slice(2).forEach(function (c) { receiver.write(c); });
      receiver.end();

      assert.deepStrictEqual(first.concat(second), refEvents);
      // The prefix's openobject event was delivered to the sender only; the
      // receiver's log starts with the string value and never re-emits it.
      assert.strictEqual(first[0][0], "openobject");
      assert.strictEqual(second[0][0], "value");
      assert.strictEqual(second[0][1], "我spl我");
    });
  });

  describe("cross-process handoff", function () {

    it("resumes a >1 MiB prefix in a worker process from a <8 KiB checkpoint", function (done) {
      var fixture = buildBigFixture();
      var dir = fs.mkdtempSync(path.join(os.tmpdir(), "clarinet-checkpoint-"));
      var cpFile = path.join(dir, "checkpoint.json");
      var tailFile = path.join(dir, "suffix.json");
      var outFile = path.join(dir, "events.json");
      var worker = path.join(__dirname, "checkpoint-worker.js");

      var sender = clarinet.parser();
      var senderEvents = collectEvents(sender);
      sender.write(fixture.prefix);
      var cp = sender.checkpoint();

      fs.writeFileSync(cpFile, JSON.stringify(cp));
      fs.writeFileSync(tailFile, fixture.suffix);
      assert.ok(fs.statSync(cpFile).size < 8192);

      // Expected tail events + coordinates from an in-process resumed parser.
      var expectedReceiver = clarinet.fromCheckpoint(cp);
      var expectedEvents = collectEvents(expectedReceiver);
      expectedReceiver.write(fixture.suffix);
      var expectedCoords = {
        position: expectedReceiver.position,
        line: expectedReceiver.line,
        column: expectedReceiver.column
      };
      expectedReceiver.close();

      var child = childProcess.spawn(process.execPath, [worker, cpFile, tailFile, outFile], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      var stderr = "";
      child.stderr.on("data", function (d) { stderr += d.toString(); });
      child.on("error", function (err) { done(err); });
      child.on("exit", function (code) {
        try {
          assert.strictEqual(code, 0, "worker exited with code " + code + "\n" + stderr);
          var out = JSON.parse(fs.readFileSync(outFile, "utf8"));
          assert.ok(!out.error, "worker reported an error: " + out.error);
          assert.deepStrictEqual(out.events, normalized(expectedEvents));
          assert.deepStrictEqual(
            { position: out.position, line: out.line, column: out.column },
            expectedCoords
          );
          assert.ok(out.position > 1024 * 1024, "worker coordinates must be absolute");

          // The concatenated sender + worker logs equal one uninterrupted parse.
          var fullReference = runReference([fixture.prefix + fixture.suffix]);
          assert.deepStrictEqual(normalized(senderEvents.concat(out.events)),
            normalized(fullReference));

          fs.rmSync(dir, { recursive: true, force: true });
          done();
        } catch (err) {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
          done(err);
        }
      });
    });

    it("preserves original error positions in a worker process", function (done) {
      var text = "[\n  1,\n  2,\n  BAD\n]";
      var cut = text.indexOf("BAD");
      var prefix = text.slice(0, cut);
      var suffix = text.slice(cut);

      var referenceMessages = [];
      var ref = clarinet.parser();
      ref.onerror = function (e) { referenceMessages.push(e.message); };
      ref.write(text);
      try { ref.close(); } catch (e) {}

      var sender = clarinet.parser();
      sender.write(prefix);
      var cp = sender.checkpoint();

      var dir = fs.mkdtempSync(path.join(os.tmpdir(), "clarinet-checkpoint-err-"));
      var cpFile = path.join(dir, "checkpoint.json");
      var tailFile = path.join(dir, "suffix.json");
      var outFile = path.join(dir, "events.json");
      fs.writeFileSync(cpFile, JSON.stringify(cp));
      fs.writeFileSync(tailFile, suffix);

      var child = childProcess.spawn(process.execPath,
        [path.join(__dirname, "checkpoint-worker.js"), cpFile, tailFile, outFile], {
          stdio: ["ignore", "pipe", "pipe"]
        });
      var stderr = "";
      child.stderr.on("data", function (d) { stderr += d.toString(); });
      child.on("exit", function (code) {
        try {
          assert.strictEqual(code, 0, "worker exited with code " + code + "\n" + stderr);
          var out = JSON.parse(fs.readFileSync(outFile, "utf8"));
          assert.strictEqual(out.error, referenceMessages[0]);
          assert.ok(/Line: 4\nColumn: 3\nChar: 66/.test(out.error),
            "worker error did not point at the original location:\n" + out.error);
          fs.rmSync(dir, { recursive: true, force: true });
          done();
        } catch (err) {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
          done(err);
        }
      });
    });
  });
});
