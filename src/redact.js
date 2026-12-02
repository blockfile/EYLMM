'use strict';

// A URL as it may be printed or echoed: its scheme and host only. Its path, query and userinfo
// (where an RPC provider puts the API key) are dropped; anything that is not a URL is not echoed.
function redactUrl(v) {
  try {
    const u = new URL(String(v));
    return u.host ? `${u.protocol}//${u.host}` : '[not a URL]';
  } catch {
    return '[not a URL]';
  }
}

// Any scheme://... run inside free text (ethers and provider errors embed request URLs).
const URL_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
// http(s) and ws(s) URLs inside free text, reduced to scheme://host (a log keeps the host to debug).
const WEB_URL_RE = /\b(?:https?|wss?):\/\/[^\s"'`<>]+/gi;
const hostOnly = (text) => String(text).replace(WEB_URL_RE, (u) => {
  const tail = u.match(/[),.;\]}]*$/)[0];
  const out = redactUrl(u.slice(0, u.length - tail.length));
  return (out === '[not a URL]' ? '[url]' : out) + tail;
});

module.exports = { redactUrl, hostOnly, URL_RE, WEB_URL_RE };
