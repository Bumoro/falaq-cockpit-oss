'use strict';
// UI-only federation adapter. The programmatic API separately enforces Hermes policy.
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
async function handle(req, res, parsed, { peers, requireUiToken, readBody, warmSessions, deadline = null }) {
  const pathname = parsed.pathname;
  if (pathname !== '/api/fleet' && pathname !== '/api/peers' && !pathname.startsWith('/api/peers/')) return false;
  // A scoped automation bearer must not be upgraded by a simultaneous UI
  // token or paired-device cookie. Only the human UI path attests menu keys.
  if (req.method === 'POST' && /^\/api\/peers\/[a-z][a-z0-9-]{0,15}\/chats\/ck-[a-z0-9-]{1,40}\/menu-key$/.test(pathname) &&
      req.headers.authorization !== undefined) {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'human UI required' }));
    return true;
  }
  if (!requireUiToken(req, res, true)) return true;
  peers.touch();
  const json = (status, body, headers = {}) => {
    const safe = {};
    for (const [key, value] of Object.entries(headers)) {
      if (['content-type', 'retry-after', 'x-cockpit-host'].includes(key.toLowerCase())) safe[key] = value;
    }
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...safe });
    const contentType = Object.entries(safe).find(([key]) => key.toLowerCase() === 'content-type')?.[1] || 'application/json';
    res.end(typeof body === 'string' && !contentType.includes('application/json') ? body : JSON.stringify(body));
    return true;
  };
  const actor = { scope: 'ui' };
  const withPage = host => { const pageUrl = peers.pageUrl(host.alias); return pageUrl ? { ...host, pageUrl } : host; };
  // The phone's tap deadline, in this server's clock (server.js tapDeadline).
  const live = () => deadline == null || Date.now() <= deadline;
  try {
    if (pathname === '/api/fleet') {
      if (req.method !== 'GET') return json(405, { error: 'method not allowed' });
      if (!peers.list().length) return json(404, { error: 'no peers configured' });
      // The local half of the fleet is a full sessions build; warm its pane captures first.
      if (warmSessions) await warmSessions();
      const fleet = peers.fleet({ closed: parsed.searchParams.get('closed') === '1' });
      return json(200, { ...fleet, hosts: fleet.hosts.map(withPage) });
    }
    if (pathname === '/api/peers') {
      if (req.method !== 'GET') return json(405, { error: 'method not allowed' });
      return json(200, { hostId: peers.hostId, peers: peers.list().map(withPage) });
    }
    if (pathname === '/api/peers/queue') {
      if (req.method !== 'GET') return json(405, { error: 'method not allowed' });
      return json(200, { items: peers.queue.list({ alias: parsed.searchParams.get('alias') || undefined, requestedBy: actor }) });
    }
    if (pathname.startsWith('/api/peers/queue/')) {
      const match = pathname.match(/^\/api\/peers\/queue\/([^/]+)(\/release)?$/);
      if (!match || !UUID.test(match[1])) return json(404, { error: 'queue item not found' });
      if (req.method !== (match[2] ? 'POST' : 'DELETE')) return json(405, { error: 'method not allowed' });
      if (!live()) return json(409, { error: 'request expired' });
      const result = match[2] ? peers.queue.release(match[1], actor) : peers.queue.cancel(match[1], actor);
      if (!result.ok) return json(typeof result.status === 'number' ? result.status : 409, result.body || { error: result.error || 'queue item not found' });
      return json(200, result);
    }
    const match = pathname.match(/^\/api\/peers\/([a-z][a-z0-9-]{0,15})\/(.+)$/);
    if (!match) return json(403, { error: 'not forwardable' });
    const idempotencyKey = req.headers['idempotency-key'];
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200)) {
      return json(400, { error: 'invalid Idempotency-Key' });
    }
    let body;
    if (req.method === 'POST') body = await new Promise((resolve, reject) => readBody(req, (value, error) => {
      if (error) return reject(Object.assign(new Error('invalid request body'), { statusCode: error.statusCode === 413 ? 413 : 400 }));
      resolve(value);
    }, 256 * 1024));
    if (req.method !== 'GET' && !live()) return json(409, { error: 'request expired' });
    const result = await peers.forward(match[1], { method: req.method, route: '/api/' + match[2],
      query: Object.fromEntries(parsed.searchParams), body, idempotencyKey, deadline: req.method === 'GET' ? null : deadline, requestedBy: actor });
    return json(result.status, result.body, result.headers);
  } catch (error) {
    // Never reflect transport errors or credentials through this outer boundary.
    return json(error.statusCode === 413 ? 413 : error.statusCode === 400 ? 400 : 500,
      { error: error.statusCode === 413 ? 'request body too large' : error.statusCode === 400 ? 'invalid request body' : 'federation request failed' });
  }
}
module.exports = { handle };
