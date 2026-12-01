'use strict';
// A fake Anthropic client: messages.create(req) answers from a queue. An entry is a response
// object, an Error (thrown), or a function (req) => response | Promise. An empty queue answers
// okReply(). The reply shape follows the claude-api skill: content blocks (a thinking block,
// then the text block that structured outputs fill), stop_reason and usage.
const CALM_READ = {
  state: 'calm', confidence: 0.8, reasons: ['two-way flow, no anomalies'], risk_flags: [],
  suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 },
};
const USAGE = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 400 };

function okReply(read = CALM_READ, { usage = USAGE, stop_reason = 'end_turn', text } = {}) {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: text ?? JSON.stringify(read) }],
    stop_reason,
    usage: { ...usage },
  };
}

const hang = () => new Promise(() => {});

function fakeAnthropic(queue = []) {
  const calls = [];
  const options = [];
  async function create(req, opts) {
    calls.push(req);
    options.push(opts);
    const next = queue.length ? queue.shift() : okReply();
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(req, opts) : next;
  }
  return { messages: { create }, calls, options };
}

module.exports = { fakeAnthropic, okReply, hang, CALM_READ, USAGE };
