'use strict';
const crypto = require('crypto');
// Canonical JSON preserves command bytes while ignoring object key ordering.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
// Relative operands also depend on the transcript cwd, so bind it through the
// final route re-verification without exposing that directory in MCP output.
function approvalBinding(tool, session) {
  if (!tool?.name || !tool.input || !session?.sessionId || !Number.isFinite(session.needsYou?.at)) return null;
  return { tool: tool.name, inputHash: crypto.createHash('sha256').update(JSON.stringify(canonical({ input: tool.input, executionCwd: typeof tool.executionCwd === 'string' ? tool.executionCwd : null }))).digest('hex'),
    sessionId: session.sessionId, episodeAt: session.needsYou.at };
}
function sameApprovalBinding(a, b) {
  return !!a && !!b && ['tool', 'inputHash', 'sessionId', 'episodeAt'].every(key => a[key] === b[key]);
}
module.exports = { approvalBinding, sameApprovalBinding };
