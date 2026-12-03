'use strict';
// The name Claude's prompts give the agent (AGENT_NAME). The prompts are written with ELYMM, the
// default; a deployment that shows Claude's words under another brand sets AGENT_NAME, and every
// "ELYMM" in a prompt becomes that name. One name per deployment, so each prompt stays byte-stable
// from call to call (it is the cached prefix). The name is checked at start (src/config.js): plain
// letters, digits, spaces, dots, dashes and underscores, so it cannot carry instructions or `$`
// replacement patterns into a prompt.
const DEFAULT_AGENT_NAME = 'ELYMM';
const AGENT_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,38}[A-Za-z0-9])?$/;

function withAgentName(text, name) {
  return !name || name === DEFAULT_AGENT_NAME ? text : text.replace(/\bELYMM\b/g, name);
}

module.exports = { DEFAULT_AGENT_NAME, AGENT_NAME_RE, withAgentName };
