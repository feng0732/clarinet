"use strict";

const assert = require("assert");
const clarinet = require("..");

/**
 * Collects the semantic SAX events (and errors) emitted while parsing `json`.
 * When `chunkSize` is given the document is fed in fixed-size slices so the
 * same document can be compared across fine-grained and whole-input writes.
 */
function parseEvents (json, options, chunkSize) {
  const parser = clarinet.parser(options);
  const events = [];
  const errors = [];

  for (const name of ["openobject", "key", "value", "closeobject", "openarray", "closearray"]) {
    parser["on" + name] = function (value) {
      events.push([name, value]);
    };
  }
  parser.onerror = function (error) {
    errors.push(error);
  };

  const chunks = [];
  if (chunkSize) {
    for (let i = 0; i < json.length; i += chunkSize) {
      chunks.push(json.slice(i, i + chunkSize));
    }
  } else {
    chunks.push(json);
  }

  let writeThrow = null;
  for (const chunk of chunks) {
    try {
      parser.write(chunk);
    } catch (error) {
      // The parser throws the stored error on the write after a failure.
      writeThrow = error;
      break;
    }
  }

  return { parser, events, errors, writeThrow };
}

const firstLine = (error) => error.message.split("\n")[0];

describe("uniqueKeys option", function () {
  it("is off by default and keeps delivering every duplicate member", function () {
    const result = parseEvents('{"a":1,"a":2}');

    assert.strictEqual(result.errors.length, 0);
    assert.deepStrictEqual(result.events, [
      ["openobject", "a"],
      ["value", 1],
      ["key", "a"],
      ["value", 2],
      ["closeobject", undefined]
    ]);
    assert.strictEqual(result.parser.uniqueKeys, false);
  });

  it("rejects a duplicate member at the second occurrence and delivers nothing after it", function () {
    const json = '{"a":1,"a":2,"b":3,"c":{"d":4}}';
    const result = parseEvents(json, { uniqueKeys: true });

    assert.strictEqual(result.errors.length, 1);
    assert.ok(/^Duplicate object key: a$/.test(firstLine(result.errors[0])),
      "unexpected error: " + firstLine(result.errors[0]));
    assert.ok(/\nLine: 1\n/.test(result.errors[0].message));
    assert.ok(/\nChar: 58$/.test(result.errors[0].message),
      "error should point at the duplicate key's colon");

    // The prefix before the duplicate member is delivered unchanged; the
    // duplicate key event, its value and every later member are not.
    assert.deepStrictEqual(result.events, [
      ["openobject", "a"],
      ["value", 1]
    ]);

    assert.strictEqual(result.parser.duplicateKeyRejected, true);
    assert.strictEqual(result.parser.error, result.errors[0]);

    // Clarinet's error contract: further writes / close re-throw the error.
    assert.throws(() => result.parser.write("{}"), /Duplicate object key: a/);
    assert.throws(() => result.parser.close(), /Duplicate object key: a/);
  });

  it("reports only the duplicate error when end() follows the rejection", function () {
    const parser = clarinet.parser({ uniqueKeys: true });
    const errors = [];
    parser.onerror = (error) => errors.push(error);

    parser.write('{"a":1,"a":2}');
    parser.end();

    assert.strictEqual(errors.length, 1);
    assert.ok(/Duplicate object key: a/.test(firstLine(errors[0])));
  });

  it("matches decoded names rather than raw source spelling", function () {
    const cases = [
      ['{"\\u0061":1,"a":2}', "a"],
      ['{"a":1,"\\u0061":2}', "a"],
      ['{"x\\"y":1,"x\\"y":2}', 'x"y'],
      ['{"":1,"":2}', ""],
      ['{"😀":1,"\\ud83d\\ude00":2}', "😀"]
    ];

    for (const [json, name] of cases) {
      const result = parseEvents(json, { uniqueKeys: true });
      assert.strictEqual(result.errors.length, 1, "expected rejection for " + json);
      assert.strictEqual(firstLine(result.errors[0]), "Duplicate object key: " + name,
        "decoded name mismatch for " + json);
      // No event belongs to the rejected duplicate member.
      assert.ok(!result.events.some(([event, value]) => event === "key" && value === name),
        "duplicate key event delivered for " + json);
    }
  });

  it("scopes uniqueness to each object and releases closed-object records", function () {
    // Same decoded name in sibling objects and in a nested object is fine.
    const valid = '[{"a":1},{"a":2},{"outer":{"a":3,"inner":{"a":4}}}]';
    const result = parseEvents(valid, { uniqueKeys: true });

    assert.strictEqual(result.errors.length, 0,
      result.errors[0] && result.errors[0].message);
    assert.strictEqual(result.parser.keyScopes.length, 0,
      "member records of closed objects must not remain resident");

    // A repeat inside one nested scope is still rejected.
    const nestedDup = '{"outer":{"a":1,"a":2}}';
    const bad = parseEvents(nestedDup, { uniqueKeys: true });
    assert.strictEqual(bad.errors.length, 1);
    assert.ok(/Duplicate object key: a/.test(firstLine(bad.errors[0])));
    assert.deepStrictEqual(bad.events, [
      ["openobject", "outer"],
      ["openobject", "a"],
      ["value", 1]
    ]);
  });

  it("accepts __proto__ and constructor as ordinary decoded key names", function () {
    const safe = parseEvents('{"__proto__":1,"constructor":2,"toString":3}', { uniqueKeys: true });
    assert.strictEqual(safe.errors.length, 0, safe.errors[0] && safe.errors[0].message);

    const protoDup = parseEvents('{"__proto__":1,"__proto__":2}', { uniqueKeys: true });
    assert.strictEqual(protoDup.errors.length, 1);
    assert.ok(/Duplicate object key: __proto__/.test(firstLine(protoDup.errors[0])));
  });

  it("enables the check through the documented descriptive option aliases", function () {
    const json = '{"z":1,"z":2}';
    for (const options of [
      { uniqueKeys: true },
      { checkDuplicateKeys: true },
      { rejectDuplicateKeys: true },
      { duplicateKeys: true },
      { noDuplicateKeys: true },
      { strictDuplicateKeys: true },
      { strict: true },
      { allowDuplicateKeys: false }
    ]) {
      const result = parseEvents(json, options);
      assert.strictEqual(result.errors.length, 1, "option " + Object.keys(options)[0]);
      assert.ok(/Duplicate object key: z/.test(firstLine(result.errors[0])));
    }

    // Falsy values keep the check disabled, including the inverted allow flag.
    for (const options of [
      { uniqueKeys: false },
      { strict: false },
      { allowDuplicateKeys: true }
    ]) {
      const disabled = parseEvents(json, options);
      assert.strictEqual(disabled.errors.length, 0, "option " + Object.keys(options)[0]);
    }
  });

  it("fails at the same duplicate member for whole and finely chunked input", function () {
    const documents = [
      '{"a":1,"a":2}',
      '{"a":1,"a":2,"b":3,"c":{"d":4}}',
      '{"first":1,"second":2,"first":3,"third":[1,2,{"k":1,"k":2}]}',
      '{"\\u0061":1,"\\u0061":2}',
      '{"":1," ":2,"":3}',
      '[{"x":1},{"y":2},{"x":3,"x":4}]'
    ];
    const chunkSizes = [1, 2, 3, 5, 7, 16];

    for (const json of documents) {
      const whole = parseEvents(json, { uniqueKeys: true });
      const wholeError = whole.errors[0] ? firstLine(whole.errors[0]) : null;

      for (const size of chunkSizes) {
        const chunked = parseEvents(json, { uniqueKeys: true }, size);
        const chunkedError = chunked.errors[0] ? firstLine(chunked.errors[0]) : null;

        assert.strictEqual(chunkedError, wholeError,
          "error location/name differs at chunk size " + size + " for " + json);
        assert.deepStrictEqual(chunked.events, whole.events,
          "delivered event prefix differs at chunk size " + size + " for " + json);
        assert.strictEqual(chunked.errors.length, whole.errors.length,
          "error count differs at chunk size " + size + " for " + json);
      }
    }
  });

  it("keeps normal-document event meaning identical with the check enabled", function () {
    const documents = [
      "{}",
      '{"foo": "bar"}',
      '{"a": "b", "c": "d"}',
      '{"a":{"b":"c"}}',
      '{"a":["b", "c"]}',
      '[{"a":"b"}, {"c":"d"}]',
      '{"boolean, true": true, "null": null, "empty": ""}'
    ];

    for (const json of documents) {
      const off = parseEvents(json);
      const on = parseEvents(json, { uniqueKeys: true });
      assert.strictEqual(on.errors.length, 0, on.errors[0] && on.errors[0].message);
      assert.deepStrictEqual(on.events, off.events, "events changed for " + json);
    }
  });

  it("works through the streaming createStream API", function () {
    const stream = clarinet.createStream({ uniqueKeys: true });
    const events = [];
    let error = null;

    stream.on("openobject", (key) => events.push(["openobject", key]));
    stream.on("key", (key) => events.push(["key", key]));
    stream.on("value", (value) => events.push(["value", value]));
    stream.on("error", (err) => { error = err; });

    stream.write('{"a":1,"a":2}');

    assert.ok(error, "stream should emit an error");
    assert.ok(/Duplicate object key: a/.test(error.message));
    assert.deepStrictEqual(events, [
      ["openobject", "a"],
      ["value", 1]
    ]);
  });

  it("resets scope state when the parser ends and is reused", function () {
    const parser = clarinet.parser({ uniqueKeys: true });
    const errors = [];
    parser.onerror = (error) => errors.push(error);

    parser.write('{"a":1}');
    parser.end();
    assert.strictEqual(parser.keyScopes.length, 0);
    assert.strictEqual(parser.duplicateKeyRejected, false);

    // The parser resets on end() and can parse another document.
    parser.write('{"a":2,"b":3}');
    parser.end();
    assert.strictEqual(errors.length, 0);
  });
});
