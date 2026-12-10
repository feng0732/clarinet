"use strict";

// Helper process for test/checkpoint.js: receives a serialized clarinet
// checkpoint (JSON file) and the remaining suffix of the original document
// (UTF-8 file), builds a brand new parser from the checkpoint — it has never
// seen the consumed prefix — and writes the suffix to it. All collected events
// plus the coordinates right after the suffix write are written as JSON to the
// output file. This simulates handing parse progress to another process.

var fs = require("fs");
var clarinet = require("../clarinet.js");

var cpFile = process.argv[2];
var tailFile = process.argv[3];
var outFile = process.argv[4];

var cp = JSON.parse(fs.readFileSync(cpFile, "utf8"));
var tail = fs.readFileSync(tailFile, "utf8");

var result = {
  events: [],
  error: null,
  position: 0,
  line: 1,
  column: 0
};

function pushEvent (event, value) {
  // JSON has no undefined; normalize so the parent can compare against
  // JSON.round-tripped in-process events.
  result.events.push([event, value === undefined ? null : value]);
  if (event === "error" && !result.error && value && value.message) {
    result.error = value.message;
  }
}

var parser = clarinet.fromCheckpoint(cp);
clarinet.EVENTS.forEach(function (ev) {
  parser["on" + ev] = function (value) {
    pushEvent(ev, value);
  };
});

try {
  parser.write(tail);
  // Coordinates are captured before close(): a successful close() resets the
  // parser so it can be reused for a new document.
  result.position = parser.position;
  result.line = parser.line;
  result.column = parser.column;
  try {
    parser.close();
  } catch (closeErr) {
    if (!result.error) result.error = closeErr.message;
  }
} catch (writeErr) {
  if (!result.error) result.error = writeErr.message;
}

fs.writeFileSync(outFile, JSON.stringify(result));
