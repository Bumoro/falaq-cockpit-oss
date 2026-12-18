'use strict';
const { sanitizeUntrusted } = require('./mcp-output');
// Only content strings are redacted: opaque binding IDs must survive unchanged.
function sanitizeView(value, key = '') {
  if (typeof value === 'string') return ['id', 'promptId', 'key', 'name', 'status', 'provider', 'scope'].includes(key) ? value : sanitizeUntrusted(value);
  if (Array.isArray(value)) return value.map(item => sanitizeView(item, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeView(v, k)]));
  return value;
}
function routeFor(method, pathname) {
  let match = pathname.match(/^\/api\/approvals\/([a-f0-9-]{36})(?:\/(approve|deny))?$/);
  if (match && ((method === 'GET' && !match[2]) || (method === 'POST' && match[2]))) return { kind: 'approval', id: match[1], action: match[2] };
  match = pathname.match(/^\/api\/chats\/(ck-[a-z0-9-]{1,40})\/(pending|approve)$/);
  if (match && ((method === 'GET' && match[2] === 'pending') || (method === 'POST' && match[2] === 'approve'))) return { kind: 'chat', id: match[1], action: match[2] };
  return null;
}
function createApproverRoutes({ audit, getApproval, decide, getPending, approveChat, readBody, now = Date.now }) {
  const windows = new Map();
  return async (req, res, pathname, actor) => {
    const route = routeFor(req.method, pathname);
    const reply = (status, body) => {
      Promise.resolve(audit({ scope: 'approver', actorId: actor.id, method: req.method,
        path: route ? pathname : '/approver/forbidden', status })).catch(() => {});
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const at = now();
    for (const [id, times] of windows) if (!times.some(t => at - t < 60000)) windows.delete(id);
    const recent = (windows.get(actor.id) || []).filter(t => at - t < 60000);
    if (recent.length >= 30) return reply(429, { error: 'approver rate limited' });
    recent.push(at); windows.set(actor.id, recent);
    if (!route) return reply(403, { error: 'forbidden for approver' });
    try {
      if (req.method === 'GET') {
        const view = await (route.kind === 'approval' ? getApproval(route.id) : getPending(route.id));
        return reply(view ? 200 : 404, view ? sanitizeView(view) : { error: 'not found' });
      }
      if (route.kind === 'approval') return reply(200, sanitizeView(await decide(route.id, route.action, actor)));
      const body = await readBody(req);
      if (!body || typeof body.promptId !== 'string' || !body.promptId || typeof body.choice !== 'string') return reply(409, { error: 'choice and current promptId required' });
      // Pass no caller-controlled binding overrides or automation policy fields.
      const result = await approveChat(route.id, { choice: body.choice, promptId: body.promptId }, actor);
      return reply(result.status, sanitizeView(result.body));
    } catch (error) { return reply(error.statusCode || error.status || 400, { error: 'approval could not be applied' }); }
  };
}
module.exports = { createApproverRoutes, routeFor, sanitizeView };
