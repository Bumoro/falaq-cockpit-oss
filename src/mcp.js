'use strict';

// Stateless Streamable HTTP. Host/listener validation remains in server.js;
// this handler owns bearer-only authentication, Origin, protocol and tool audit.
const { UNTRUSTED_INSTRUCTIONS } = require('./mcp-output.js');
const { checkRateLimit } = require('./hermes-policy.js');
const VERSION = require('./package.json').version;
const PROTOCOLS = ['2025-06-18', '2025-03-26'];
const MAX_BODY = 256 * 1024;
const INSTRUCTIONS = 'Use workspace aliases and host:name chat IDs (bare names mean mini). Use cockpit_wait then cockpit_read; repeat bounded waits when done is false. ' + UNTRUSTED_INSTRUCTIONS;
const toolError = text => ({ content: [{ type: 'text', text }], isError: true });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function createCallLimiter({ policy, audit, now = Date.now }) {
  let calls = [];
  return () => {
    const start = now();
    calls = calls.filter(at => at > start - 60000);
    const rate = checkRateLimit(policy.get() || { caps: { callsPerMinute: 60 } }, calls, start);
    if (rate) audit.rateLimited();
    else calls.push(start);
    return rate;
  };
}
function createMcpHandler({ authenticate, allowedOrigin, tools, policy, audit, now = Date.now, consumeCall = createCallLimiter({ policy, audit, now }) }) {
  return async function handleMcp(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const json = (status, value) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    const error = (status, id, code, message) => json(status, { jsonrpc: '2.0', id, error: { code, message } });
    if (req.headers.origin !== undefined && !allowedOrigin(req.headers.origin, req)) {
      return json(403, { error: 'forbidden origin' });
    }
    // Deliberately ignore UI headers/cookies, even when sent beside a bearer.
    const bearer = typeof req.headers.authorization === 'string' && req.headers.authorization.match(/^Bearer ([a-f0-9]{64})$/i);
    const actor = bearer && authenticate(bearer[1].toLowerCase());
    if (!actor || actor.scope !== 'hermes') { audit.unauth('/mcp'); return json(401, { error: 'Hermes bearer token required' }); }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }); return res.end();
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return json(415, { error: 'application/json required' });
    const chunks = []; let bytes = 0;
    const received = await new Promise(resolve => {
      req.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BODY) { chunks.length = 0; resolve('large'); }
        else chunks.push(chunk);
      });
      req.on('end', () => resolve('ok'));
      req.on('error', () => resolve('aborted'));
      req.on('aborted', () => resolve('aborted'));
    });
    if (received === 'large') return error(413, null, -32600, 'request body is too large');
    if (received !== 'ok') return;
    let message;
    try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch (_) { return error(400, null, -32700, 'parse error'); }
    // The version header applies after negotiation. MCP SDK 2.x clients stamp their own newest
    // version on initialize; the body negotiates it (unsupported proposals fall back below).
    const protocol = req.headers['mcp-protocol-version'];
    if (protocol !== undefined && !PROTOCOLS.includes(protocol) && message?.method !== 'initialize') {
      return error(400, null, -32600, 'unsupported protocol version');
    }
    const params = object(message?.params) ? message.params : {};
    const record = async (status, start) => {
      try {
        await audit.appendTool({ actorId: actor.id, tool: tools.has(params.name) ? params.name : 'unknown',
          chat: params.arguments && params.arguments.chat,
          host: params.arguments && params.arguments.host,
          basis: params.name === 'cockpit_approve' ? params.arguments?.basis : undefined,
          choice: params.name === 'cockpit_approve' ? params.arguments?.choice : undefined,
          status, ms: Math.max(0, now() - start) });
      } catch (_) { /* AuditLog logs storage failures without exposing them to callers. */ }
    };
    // Account for every recognizable tools/call before envelope/schema validation or audit.
    // Shared across credentials, including notifications. Denials have a bounded summary.
    let rate = null;
    if (message?.method === 'tools/call') {
      rate = consumeCall();
    }
    const invalid = async id => {
      if (message?.method === 'tools/call' && !rate) await record('invalid', now());
      return error(400, id, -32600, 'invalid request');
    };
    const validId = value => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
    if (!object(message) || message.jsonrpc !== '2.0' ||
        (Object.hasOwn(message, 'id') && !validId(message.id))) return invalid(null);
    // No server-initiated requests are used, but valid client responses are accepted.
    if (!Object.hasOwn(message, 'method') && Object.hasOwn(message, 'id') &&
        (Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error'))) {
      res.writeHead(202); return res.end();
    }
    if (typeof message.method !== 'string' || !message.method ||
        (message.params !== undefined && !object(message.params))) return invalid(message.id ?? null);
    const { id, method } = message;
    if (!Object.hasOwn(message, 'id')) {
      if (method === 'tools/call' && !rate) await record('invalid', now());
      res.writeHead(202); return res.end();
    }
    const result = value => json(200, { jsonrpc: '2.0', id, result: value });
    switch (method) {
      case 'initialize':
        return result({ protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          serverInfo: { name: 'falaq-cockpit', version: VERSION },
          capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS });
      case 'ping': return result({});
      case 'tools/list': return result({ tools: tools.list() });
      case 'tools/call': {
        const start = now(); let value, status;
        try {
          if (rate) return result(toolError(rate));
          // MCP 2025-06-18 tools error model: unknown tools and schema-invalid arguments
          // are protocol errors; execution failures use isError.
          // https://modelcontextprotocol.io/specification/2025-06-18/server/tools#error-handling
          if (typeof params.name !== 'string' || !tools.validate(params.name, params.arguments ?? {}) ||
              (params.arguments !== undefined && !object(params.arguments))) {
            await record('invalid', start);
            return error(200, id, -32602, 'unknown tool or invalid tool arguments');
          }
          value = await tools.call(params.name, params.arguments || {}, { actorId: actor.id, actor });
          status = value.isError ? 'error' : 'ok';
        } catch (_) { value = toolError('tool unavailable; try again later'); status = 'error'; }
        await record(res.destroyed ? 'aborted' : status, start);
        return result(value);
      }
      default: return error(200, id, -32601, 'method not found');
    }
  };
}

module.exports = { createCallLimiter, createMcpHandler, PROTOCOLS, MAX_BODY, INSTRUCTIONS };
