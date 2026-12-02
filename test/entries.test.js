'use strict';
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

// Final review of stage 2.1, item 6: each entry file printed its last line, as it stopped on an
// error, with a raw err.message, past the log's redaction. Each now hands main()'s rejection to
// exitOnFailure (src/log.js), which redacts it as a log line is. Read as text: requiring
// agent.js or server.js would run it.
test('agent.js, server.js and learner.js stop through exitOnFailure, never printing a raw err.message', () => {
  const root = path.join(__dirname, '..');
  for (const [file, what] of [['agent.js', 'agent'], ['server.js', 'API'], ['learner.js', 'learner']]) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(src, new RegExp(`exitOnFailure\\('${what}'\\)`), file);
    assert.doesNotMatch(src, /stderr\.write\(/, `${file}: no stderr line of its own`);
  }
});
