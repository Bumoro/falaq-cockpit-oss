'use strict';
const { sanitizeUntrusted } = require('./mcp-output');
const { persistentOption } = require('./readonly-classifier');
const REVIEW_MARKER = '[truncated — open Cockpit to review]';
const MESSAGE_LIMIT = 3900;
function reviewText(value, limit = MESSAGE_LIMIT) {
  const raw = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');
  const clean = sanitizeUntrusted(raw, { edge: 'head', maxChars: Math.max(256, limit) });
  const truncated = raw.length > limit || clean.length > limit || raw.includes('[…truncated]…');
  return { text: truncated ? clean.replaceAll('[…truncated]…', '').slice(0, Math.max(0, limit - REVIEW_MARKER.length - 1)) + '\n' + REVIEW_MARKER : clean, truncated };
}
function origin(value) {
  try {
    const url = new URL(value.includes('://') ? value : 'https://' + value);
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
  } catch (_) { return null; }
}
function composeApproval(ref, record, { pairHost, workspaces = {} } = {}) {
  let truncated = false;
  const clean = value => { const result = reviewText(value); truncated ||= result.truncated; return result.text; };
  const finish = (lines, options, url) => {
    const result = reviewText(lines.filter(Boolean).join('\n'));
    truncated ||= result.truncated;
    let text = result.text;
    if (truncated && !text.includes(REVIEW_MARKER)) text = text.slice(0, MESSAGE_LIMIT - REVIEW_MARKER.length - 1) + '\n' + REVIEW_MARKER;
    return { text, options: truncated ? [] : options, url, truncated };
  };
  const root = origin(pairHost || '');
  const workspace = cwd => Object.entries(workspaces).find(([, value]) => (typeof value === 'string' ? value : value?.path) === cwd)?.[0] || cwd || 'unspecified';
  if (ref.kind === 'approval') {
    const body = record.body || record;
    const lines = ['Dev session approval', clean(body.title || 'Untitled request'),
      `Host: ${clean(ref.host)} · Workspace: ${clean(body.workspace || workspace(body.cwd))}`,
      `Provider: ${clean(body.provider || 'claude')} · Model: ${clean(body.model || 'default')}`,
      `Effort: ${clean(body.effort || 'default')} · Profile: ${clean(body.profile || 'dev')}`,
      clean(body.prompt || '')];
    if (body.provider === 'codex' && (body.createdBy?.scope === 'hermes' || record.requestedBy?.scope === 'hermes')) lines.push('⚠️ Full access — no sandbox, no prompts');
    return finish(lines, [{ key: 'approve', label: '✅ Approve' }, { key: 'deny', label: '❌ Deny' }], root ? `${root}/m#approval-${encodeURIComponent(ref.approvalId)}` : undefined);
  }
  const pending = record.pending || record;
  truncated ||= pending.truncated === true || record.truncated === true;
  const options = (pending.options || []).filter(option => !persistentOption(option.label) && option.persistent !== true)
    .map(option => ({ key: String(option.key), label: clean(option.label) }));
  const details = [typeof pending.commandExact === 'string' ? pending.commandExact : pending.command, pending.filePath, pending.input, pending.tool?.input, pending.prompt, pending.body]
    .filter(value => value !== undefined && value !== null && value !== '');
  const lines = [clean(pending.message || pending.toolName || (typeof pending.tool === 'string' ? pending.tool : pending.tool?.name) || 'Permission / question'), clean(record.title || ref.chat),
    `Host: ${clean(ref.host)} · Workspace: ${clean(record.workspace || workspace(record.cwd || pending.cwd))}`,
    clean(pending.toolName || pending.tool?.name || pending.title || ''), ...details.map(clean)];
  if (pending.autonomous?.eligible || pending.readonly === true) lines.push('Read-only classification: yes');
  else if (pending.autonomous?.reason) lines.push('Read-only classification: ' + clean(pending.autonomous.reason));
  lines.push(...options.map(option => `${option.key}. ${option.label}`));
  return finish(lines, options, root ? `${root}/chat?name=${encodeURIComponent(ref.chat)}` : undefined);
}
module.exports = { composeApproval, origin, reviewText, REVIEW_MARKER };
