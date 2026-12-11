"use strict";

// Tests for the incremental, verbatim string-lexeme events:
//
//   onstringstart(quote)  - opening quote of a JSON string
//   onstringchunk(text)  - verbatim source fragment (escapes preserved)
//   onstringend(quote)    - closing quote of the string
//
// Concatenating every `onstringchunk` payload between a start/end pair must
// reproduce the original source spelling of the string character for
// character, no matter how the input is split into writes. The classic
// decoded events (onvalue/onkey) must keep returning exactly the same values.

var clarinet = require("../clarinet.js");
var assert   = require("assert");

// Collect the raw lexemes of every string while feeding `json` to a parser in
// writes of `chunkSize` characters (chunkSize 1 means one character at a time).
function collectRaw(json, chunkSize) {
  var parser = clarinet.parser();
  var lexemes = [];
  var current = null;
  var starts = 0;
  var ends = 0;

  parser.onstringstart = function (quote) {
    assert.strictEqual(quote, '"', "start event carries the quote character");
    starts++;
    current = "";
  };
  parser.onstringchunk = function (fragment) {
    assert.strictEqual(typeof fragment, "string");
    current += fragment;
  };
  parser.onstringend = function (quote) {
    assert.strictEqual(quote, '"', "end event carries the quote character");
    ends++;
    lexemes.push(current);
    current = null;
  };
  parser.onerror = function (err) { throw err; };

  if (chunkSize === 1) {
    for (var k = 0; k < json.length; k++) parser.write(json.charAt(k));
  } else {
    for (var j = 0; j < json.length; j += chunkSize) {
      parser.write(json.substring(j, j + chunkSize));
    }
  }
  parser.close();

  assert.strictEqual(starts, ends, "every opened string is closed");
  assert.strictEqual(current, null, "no dangling string after close");
  return lexemes;
}

// Every split size to exercise: char-by-char plus a spread of larger windows.
var CHUNK_SIZES = [1, 2, 3, 4, 5, 7, 11, 64, 4096, 1000000];

// Strings exercising every supported escape spelling.
var ESCAPE_DOC =
  "[" +
    [ '"\\n"', '"\\r"', '"\\t"', '"\\b"', '"\\f"',
      '"\\""', '"\\\\"', '"\\/"', '"\\u0041"', '"\\u00e9"',
      '"\\uD83D\\uDE00"', '"a\\/b\\nc\\u0041d"', '""' ].join(",") +
  "]";
var ESCAPE_LEXEMES = ESCAPE_DOC.match(/"(?:[^"\\]|\\.)*"/g);

describe("clarinet", function () {
  describe("#raw string lexemes", function () {

    it("exposes the raw event names", function () {
      assert.deepStrictEqual(clarinet.RAW_STRING_EVENTS,
        ["stringstart", "stringchunk", "stringend"]);
      // Kept out of the classic event list so decoded sequences are unchanged.
      assert.strictEqual(clarinet.EVENTS.indexOf("stringchunk"), -1);
    });

    it("does not emit raw events when no listener is attached", function () {
      var parser = clarinet.parser();
      var values = [];
      parser.onvalue = function (v) { values.push(v); };
      parser.onerror = function (err) { throw err; };
      parser.write('["a\\/b", 1, true, null]').close();
      assert.deepStrictEqual(values, ["a/b", 1, true, null]);
      assert.strictEqual(parser.rawStringActive, false);
    });

    it("preserves every escape spelling across arbitrary chunking", function () {
      CHUNK_SIZES.forEach(function (size) {
        assert.deepStrictEqual(
          collectRaw(ESCAPE_DOC, size), ESCAPE_LEXEMES,
          "lexeme mismatch at chunk size " + size);
      });
    });

    it("keeps the opening and closing quotes in the delivered lexeme", function () {
      var lexemes = collectRaw('["abc"]', 1);
      assert.deepStrictEqual(lexemes, ['"abc"']);
    });

    it("distinguishes the boundary between adjacent strings", function () {
      var lexemes = collectRaw('["","", "x" , "y\\/y"]', 1);
      assert.deepStrictEqual(lexemes, ['""', '""', '"x"', '"y\\/y"']);
    });

    it("covers object keys as well as values", function () {
      var json = '{"a\\/b":"c\\u0041d","e":""}';
      assert.deepStrictEqual(collectRaw(json, 1),
        ['"a\\/b"', '"c\\u0041d"', '"e"', '""']);
    });

    it("keeps strings at different nesting depths correctly bounded", function () {
      var json = '{"a":["x",{"b":"y\\nz"},"w"],"c":""}';
      assert.deepStrictEqual(collectRaw(json, 1),
        ['"a"', '"x"', '"b"', '"y\\nz"', '"w"', '"c"', '""']);
    });

    it("rebuilds the source when a \\u escape is split at every offset",
      function () {
        var doc = '["\\u0041\\u0042"]';
        for (var cut = 1; cut < doc.length; cut++) {
          var parser = clarinet.parser();
          var raw = "";
          parser.onstringchunk = function (s) { raw += s; };
          parser.onerror = function (err) { throw err; };
          parser.write(doc.substring(0, cut));
          parser.write(doc.substring(cut));
          parser.close();
          assert.strictEqual(raw, doc.substring(1, doc.length - 1),
            "split at offset " + cut);
        }
      });

    it("keeps escaped quotes and backslashes verbatim at every split offset",
      function () {
        var docs = [
          '["a\\"b"]',
          '["a\\\\" , "x"]',
          '["\\\\\\"q"]',
          '["\\"\\"\\""]',
          '["x\\\\", "y"]'
        ];
        docs.forEach(function (doc) {
          var expected = doc.match(/"(?:[^"\\]|\\.)*"/g);
          for (var cut = 1; cut < doc.length; cut++) {
            var parser = clarinet.parser();
            var lexemes = [];
            var current = "";
            parser.onstringstart = function () { current = ""; };
            parser.onstringchunk = function (s) { current += s; };
            parser.onstringend = function () { lexemes.push(current); };
            parser.onerror = function (err) { throw err; };
            parser.write(doc.substring(0, cut));
            parser.write(doc.substring(cut));
            parser.close();
            assert.deepStrictEqual(lexemes, expected,
              doc + " split at " + cut);
          }
        });
      });

    it("reconstructs multibyte content split across writes", function () {
      var json = '["我spl我it我😀\\u00e9"]';
      for (var size = 1; size <= 4; size++) {
        assert.deepStrictEqual(collectRaw(json, size), [json.slice(1, -1)]);
      }
    });

    it("still returns the same decoded onvalue/onkey values", function () {
      var json = '["\\/\\u0041", {"k\\/ey":"v\\u0041","n\\/ext":"z"}]';
      CHUNK_SIZES.forEach(function (size) {
        var parser = clarinet.parser();
        var decoded = [];
        // The first key of an object is reported by openobject, later ones by key.
        parser.onopenobject = function (k) { decoded.push(k); };
        parser.onvalue = function (v) {
          if (typeof v === "string") decoded.push(v);
        };
        parser.onkey = function (k) { decoded.push(k); };
        // raw listener attached at the same time
        parser.onstringchunk = function () {};
        parser.onerror = function (err) { throw err; };
        for (var j = 0; j < json.length; j += size) {
          parser.write(json.substring(j, j + size));
        }
        parser.close();
        assert.deepStrictEqual(decoded, ["/A", "k/ey", "vA", "n/ext", "z"],
          "decoded mismatch at chunk size " + size);
      });
    });

    it("streams lexemes of a still-open 10 MiB string with constant audit state",
      function () {
        this.timeout(20000);
        var TEN_MIB = 10 * 1024 * 1024;
        var previousLimit = clarinet.MAX_BUFFER_LENGTH;
        clarinet.MAX_BUFFER_LENGTH = TEN_MIB + 1024;
        try {
          var parser = clarinet.parser();
          var started = false;
          var ended = false;
          var deliveredBeforeClose = 0;
          var chunkCount = 0;

          parser.onstringstart = function () { started = true; };
          parser.onstringchunk = function (s) {
            deliveredBeforeClose += s.length;
            chunkCount++;
          };
          parser.onstringend = function () { ended = true; };
          parser.onerror = function (err) { throw err; };

          // A valid string interior containing escapes, never a raw quote.
          var unit = "ab\\/cd\\n0123456789";
          var body = unit
            .repeat(Math.ceil(TEN_MIB / unit.length))
            .substring(0, TEN_MIB);
          assert.strictEqual(body.length, TEN_MIB);

          parser.write('["');
          assert.strictEqual(started, true);
          assert.strictEqual(ended, false);

          var CHUNK = 64 * 1024;
          for (var j = 0; j < body.length; j += CHUNK) {
            parser.write(body.substring(j, j + CHUNK));
          }

          // The string is not closed yet, yet all arrived lexeme text has
          // already been delivered incrementally.
          assert.strictEqual(ended, false);
          assert.strictEqual(deliveredBeforeClose, 1 + TEN_MIB);
          assert.ok(chunkCount > 100, "delivery is incremental");

          // Audit bookkeeping stays scalar: no buffer growing with length.
          var auditState = JSON.stringify({
            active: parser.rawStringActive,
            starti: parser.rawStarti
          });
          assert.ok(auditState.length < 64, "audit state must stay scalar");

          parser.write('"]');
          assert.strictEqual(ended, true);
        } finally {
          clarinet.MAX_BUFFER_LENGTH = previousLimit;
        }
      });

    it("reconstructs a 10 MiB literal byte-for-byte from arbitrary chunks",
      function () {
        this.timeout(20000);
        var TEN_MIB = 10 * 1024 * 1024;
        var previousLimit = clarinet.MAX_BUFFER_LENGTH;
        clarinet.MAX_BUFFER_LENGTH = TEN_MIB + 1024;
        try {
          var unit = "ab\\/cd\\n0123456789";
          var body = unit
            .repeat(Math.ceil(TEN_MIB / unit.length))
            .substring(0, TEN_MIB);
          var full = '["' + body + '"]';

          var parser = clarinet.parser();
          var raw = "";
          parser.onstringchunk = function (s) { raw += s; };
          parser.onerror = function (err) { throw err; };
          for (var j = 0; j < full.length; j += 1000) {
            parser.write(full.substring(j, j + 1000));
          }
          parser.close();

          assert.strictEqual(raw, full.substring(1, full.length - 1));
          assert.strictEqual(raw.length, TEN_MIB + 2);
        } finally {
          clarinet.MAX_BUFFER_LENGTH = previousLimit;
        }
      });

    it("delivers partial raw text before an unterminated-string error",
      function () {
        var parser = clarinet.parser();
        var errored = false;
        var raw = "";
        parser.onstringchunk = function (s) { raw += s; };
        parser.onerror = function () { errored = true; parser.error = null; };
        parser.write('["ab');
        parser.close();
        assert.strictEqual(errored, true);
        assert.strictEqual(raw, '"ab');
      });

    it("works through the CStream EventEmitter interface", function (done) {
      var stream = clarinet.createStream();
      var raw = "";
      var starts = 0;
      var ends = 0;
      stream.on("stringstart", function (quote) {
        assert.strictEqual(quote, '"');
        starts++;
      });
      stream.on("stringchunk", function (s) { raw += s; });
      stream.on("stringend", function (quote) {
        assert.strictEqual(quote, '"');
        ends++;
      });
      stream.on("error", done);
      stream.on("end", function () {
        assert.strictEqual(raw, '"a\\/b""c\\u0041d"');
        assert.strictEqual(starts, 2);
        assert.strictEqual(ends, 2);
        done();
      });
      var json = '["a\\/b","c\\u0041d"]';
      for (var j = 0; j < json.length; j += 3) {
        stream.write(Buffer.from(json.substring(j, j + 3)));
      }
      stream.end();
    });
  });
});
