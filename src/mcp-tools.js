'use strict';

const { redact, wrapUntrusted, wrapSanitized, UNTRUSTED_INSTRUCTIONS } = require('./mcp-output');
const { weeklyUsagePct } = require('./hermes-policy');
const { createProjection, parseChat, cappedWrap, STATES } = require('./mcp-projection');
const { safeDialogTitle } = require('./prompt-reader');
const UNAVAILABLE = [];
const string = (maxLength = 100000) => ({ type: 'string', minLength: 1, maxLength });
const chat = { ...string(64), pattern: '^(?:[a-z][a-z0-9_-]{0,30}:)?ck-[a-z0-9-]{1,40}$' };
const chatCreatedAt = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const host = { type: 'string', enum: ['mini', 'laptop'] };
const state = { type: 'string', enum: STATES };
const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const readDescription = text => `${text} ${UNTRUSTED_INSTRUCTIONS}`;
const TOOLS = [
  { name: 'cockpit_hosts', description: readDescription('List hosts, workspace aliases, create caps and weekly usage.'), inputSchema: schema() },
  { name: 'cockpit_list', description: readDescription('Omitting host lists both hosts as { chats, hostsUnavailable }; host failures are reported with their status, including partial when individual laptop rows fail. Explicit host returns a single-host array, skipping failed rows. Results are newest first; needs_you rows may exceed limit for combined and remote lists. Laptop considers the 50 most recently active open chats using fresh state; state ended returns no laptop rows because closed/dead chats are excluded. Bare chat names refer to mini.'), inputSchema: schema({ host, state, mine: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 } }) },
  { name: 'cockpit_status', description: readDescription('Read one chat, its pending options and first-prompt delivery flags. Pass approval chatCreatedAt to refuse a reused chat name.'), inputSchema: schema({ chat, chatCreatedAt }, ['chat']) },
  { name: 'cockpit_read', description: readDescription('Read recent assistant prose and user prompts, with Claude tool names or bounded Codex command summaries; the operator’s prompts are hidden and Hermes prompts are sanitized. Pass approval chatCreatedAt to refuse a reused chat name.'), inputSchema: schema({ chat, chatCreatedAt, last: { type: 'integer', minimum: 1, maximum: 10, default: 3 } }, ['chat']) },
  { name: 'cockpit_create', description: 'Start a Claude or Codex chat in an allowlisted workspace; dev requires host UI approval. Codex defaults to dev and requires codex.access full. Laptop workspaces use the configured peer gateway; supported offline requests queue for delivery. firstPrompt:"pending" means delivery in flight; do not re-send; poll cockpit_status.', inputSchema: schema({ provider: { type: 'string', enum: ['claude', 'codex'], default: 'claude' }, prompt: string(), workspace: string(80), title: string(200), model: string(100), effort: { type: 'string', enum: ['low', 'medium', 'high', 'max', 'xhigh'] }, profile: { type: 'string', enum: ['nondev', 'dispatch', 'dev'] }, branch: string(200) }, ['prompt', 'workspace']) },
  { name: 'cockpit_say', description: 'Send text to an idle Claude chat or an owned idle Codex chat. Policy refuses prompting the operator’s dev chats by default. While a chat is needs_you, never say; relay or approve. Pending dialogs, running turns and drafts refuse input.', inputSchema: schema({ chat, text: string() }, ['chat', 'text']) },
  { name: 'cockpit_approve', description: 'Answer a previously served current Claude promptId using an offered key and explicit basis. Codex approvals are unsupported. Autonomous requires eligible read-only inspection; operator relay is off by default; persistent choices are always forbidden.', inputSchema: schema({ chat, choice: string(1000), promptId: { type: 'string', pattern: '^[a-f0-9]{16}$' }, basis: { type: 'string', enum: ['autonomous', 'operator_reply'] } }, ['chat', 'choice', 'promptId', 'basis']) },
  { name: 'cockpit_wait', description: readDescription('Wait briefly for a chat state. Calls are bounded to 25 seconds; loop when done is false.'), inputSchema: schema({ chat, timeoutSec: { type: 'integer', minimum: 0, maximum: 240, default: 120 }, until: { type: 'array', items: state, minItems: 1, maxItems: 4, uniqueItems: true, default: ['idle', 'needs_you', 'ended'] } }, ['chat']) },
  { name: 'cockpit_wrap', description: 'Wrap only a chat Hermes started (ck-h-*).', inputSchema: schema({ chat }, ['chat']) },
  { name: 'cockpit_resume', description: 'Resume only a chat Hermes started (ck-h-*).', inputSchema: schema({ chat }, ['chat']) },
  { name: 'cockpit_kill', description: 'Kill only a chat Hermes started (ck-h-*).', inputSchema: schema({ chat }, ['chat']) },
  { name: 'cockpit_approval_status', description: readDescription('Read approval state (pending, approved, denied or expired) and approved chat ID.'), inputSchema: schema({ approvalId: { ...string(53), pattern: '^(?:[a-z][a-z0-9-]{0,15}:)?[a-f0-9-]{36}$' } }, ['approvalId']) },
  { name: 'cockpit_queue', description: readDescription('List queued Hermes requests with their status, age and error.'), inputSchema: schema({ host }) },
];
function validateValue(value, rule) {
  if (rule.type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => Object.hasOwn(rule.properties || {}, key) && validateValue(value[key], rule.properties[key])) && (rule.required || []).every(key => Object.hasOwn(value, key));
  if (rule.type === 'array') return Array.isArray(value) && value.length >= (rule.minItems ?? 0) && value.length <= (rule.maxItems ?? Infinity) && (!rule.uniqueItems || new Set(value).size === value.length) && value.every(item => validateValue(item, rule.items));
  if (rule.type === 'integer') return Number.isInteger(value) && value >= (rule.minimum ?? -Infinity) && value <= (rule.maximum ?? Infinity);
  if (typeof value !== rule.type) return false;
  if (rule.enum && !rule.enum.includes(value)) return false;
  if (rule.type === 'string' && ((rule.minLength && value.length < rule.minLength) || (rule.maxLength && value.length > rule.maxLength) || (rule.pattern && !new RegExp(rule.pattern).test(value)))) return false;
  return true;
}
// Bindings stay in the served pair; never serialize internal evidence to Hermes.
const privateEvidence = new Set(['approvalBinding', 'inputHash', 'sessionId']);
const success = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, (key, item) => privateEvidence.has(key) ? undefined : item) }] });
const failure = text => ({ ...success(text), isError: true });

function createTools({ policy, adapters, hermesActions, ledger, gateway, extraTools = [], localHost = 'mini', now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), maxWaitMs = 25000 }) {
  const getPolicy = () => typeof policy?.get === 'function' ? policy.get() : policy;
  const projection = createProjection({ getPolicy, adapters, localHost, ledger });
  const definitions = [...TOOLS];
  const extensions = new Map();
  for (const extra of extraTools) {
    const definition = extra?.definition;
    if (!definition || !/^cockpit_[a-z_]{1,40}$/.test(definition.name) || definitions.some(tool => tool.name === definition.name)
      || definition.inputSchema?.type !== 'object' || definition.inputSchema.additionalProperties !== false || typeof extra.call !== 'function') throw new Error('invalid extra tool');
    definitions.push(JSON.parse(JSON.stringify(definition)));
    extensions.set(definition.name, extra.call);
  }
  const mutations = new Set(['cockpit_create', 'cockpit_say', 'cockpit_approve', 'cockpit_wrap', 'cockpit_resume', 'cockpit_kill', 'cockpit_approval_status', 'cockpit_queue']);
  async function remoteReady(alias) {
    if (!['mini', 'laptop'].includes(alias)) throw new Error('unknown host');
    const state = await gateway?.status(alias) || { status: 'not_configured' };
    if (state.status !== 'online') throw new Error(`${alias} ${state.status === 'not_configured' ? 'not configured' : state.status === 'offline' ? 'offline' : state.status === 'disabled' ? 'disabled' : 'unavailable'}`);
    return state;
  }
  function served(actorId, id, pending) { if (pending?.promptId) hermesActions?.remember(actorId, id, pending); }
  async function remoteProjection(parsed, view, args, actorId, ready = false) {
    if (!ready) await remoteReady(parsed.host);
    const params = new URLSearchParams({ view, last: String(args.last || 3), owned: ledger?.owns(actorId, parsed.host, parsed.name) ? '1' : '0', hide: getPolicy().privacy?.hideOperatorPrompts === false ? '0' : '1', sent: (ledger?.promptHashes(actorId, parsed.host, parsed.name) || []).slice(-50).join(',') });
    // Question visibility is the requesting host's explicit opt-in. The target
    // independently checks its own policy at the eventual /approve boundary.
    if (getPolicy().approvals?.operatorReply === 'questions') params.set('questions', '1');
    if (args.chatCreatedAt !== undefined) params.set('chatCreatedAt', String(args.chatCreatedAt));
    const result = await gateway.forward(parsed.host, 'GET', `/api/chats/${parsed.name}/mcp?${params}`, undefined, { requestedBy: { scope: 'hermes', id: actorId } });
    if (result.status !== 200) throw new Error('unable to read chat');
    const value = result.body;
    if (args.chatCreatedAt !== undefined && value.chatCreatedAt !== args.chatCreatedAt) throw new Error('chat instance changed');
    if (view === 'state') return { state: value.state };
    const wrap = text => wrapSanitized(parsed.id, text || '', { cap: getPolicy().readMaxChars });
    if (view === 'read') return wrap(value.turns);
    const pending = value.pending?.kind === 'question'
      ? getPolicy().approvals?.operatorReply === 'questions'
        ? { kind: 'question', promptId: value.pending.promptId, approvalBinding: value.pending.approvalBinding,
          title: wrap(value.pending.title), options: (value.pending.options || []).map(option => ({ key: option.key, label: wrap(option.label) })), autonomous: { eligible: false } }
        : { kind: 'unparsed', title: wrap(''), options: [], autonomous: { eligible: false } }
      : value.pending && { ...value.pending, title: wrap(value.pending.title), command: wrap(value.pending.command), ...(value.pending.input ? { input: wrap(value.pending.input) } : {}), options: (value.pending.options || []).map(option => ({ key: option.key, label: wrap(option.label) })), autonomous: getPolicy().approvals?.autonomous === 'never' ? { eligible: false, reason: 'autonomous approvals disabled' } : value.pending.autonomous };
    return { id: parsed.id, ...value, title: wrap(value.title), model: wrap(value.model), ...(value.latestUserTurn ? { latestUserTurn: wrap(value.latestUserTurn) } : {}), pending, ...(pending ? { needsYou: pending } : {}) };
  }
  async function remoteList(host, args, actorId) {
    await remoteReady(host);
    const remote = await gateway.rows(host);
    const candidates = (remote.chats || [])
      .filter(chat => chat && /^ck-[a-z0-9-]{1,40}$/.test(chat.name) && !chat.closed && chat.alive !== false)
      .map(chat => {
        // Cached sessions establish activity order only, never authoritative state.
        const matches = (remote.sessions || []).filter(session => session.chatName === chat.name)
          .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
        const session = matches.find(session => session.state !== 'ended') || matches[0] || {};
        return { chat, lastActivityAt: Number(session.lastActivityAt || chat.createdAt) || null,
          mine: !!ledger?.owns(actorId, host, chat.name) };
      })
      .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
      .slice(0, 50);
    let partial = false;
    // Preserve candidate order even when peer responses complete out of order.
    async function projectRows(rows, view) {
      const results = new Array(rows.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(6, rows.length) }, async () => {
        while (next < rows.length) {
          const index = next++;
          const row = rows[index];
          try {
            const value = await remoteProjection(parseChat(`${host}:${row.chat.name}`), view, args, actorId, true);
            results[index] = { ...row, value };
          } catch {
            partial = true;
          }
        }
      }));
      return results.filter(Boolean);
    }
    // A stale running/idle cache entry may already need attention. Read every
    // open candidate's cheap live state before applying any filters or limit.
    const fresh = (await projectRows(candidates, 'state'))
      .filter(row => row.value.state !== 'ended' && (!args.state || row.value.state === args.state)
        && (args.mine === undefined || row.mine === args.mine));
    const limit = args.limit || 20;
    const keepNeedsYou = !args.state || args.state === 'needs_you';
    const selected = fresh.filter((row, index) => index < limit || (keepNeedsYou && row.value.state === 'needs_you'));
    const chats = (await projectRows(selected, 'status'))
      // State can change again between the cheap state and full status views.
      .filter(row => row.value.state !== 'ended' && (!args.state || row.value.state === args.state))
      .map(({ chat, value, lastActivityAt, mine }) => ({ ...value, id: `${host}:${chat.name}`, lastActivityAt: value.lastActivityAt ?? lastActivityAt, mine }))
      .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
      .filter((row, index) => index < limit || (keepNeedsYou && row.state === 'needs_you'));
    return { chats, partial };
  }
  async function call(name, args = {}, ctx = {}) {
    const { actorId } = ctx;
    const tool = definitions.find(item => item.name === name);
    if (!tool) throw Object.assign(new Error('unknown tool'), { code: -32602 });
    if (!validateValue(args, tool.inputSchema)) throw Object.assign(new Error('invalid tool arguments'), { code: -32602 });
    const config = getPolicy();
    if (!config) return failure('Hermes policy not configured');
    try {
      if (extensions.has(name)) return success(await extensions.get(name)(args, ctx));
      if (mutations.has(name)) {
        if (!hermesActions) return failure('Hermes actions not configured');
        return success(await hermesActions.call(name, args, ctx));
      }
      await hermesActions?.reconcile?.();
      if (name === 'cockpit_hosts') {
        const cache = await adapters.readUsage();
        const hosts = await Promise.all([localHost, 'laptop'].map(async hostName => ({ host: hostName, ...(hostName === localHost ? { status: 'online', lastSeenAt: new Date(now()).toISOString() } : await gateway?.status(hostName) || { status: 'not_configured', lastSeenAt: null }), workspaces: Object.entries(config.workspaces).filter(([, workspace]) => workspace.host === hostName).map(([alias]) => alias) })));
        return success({ hosts, todayCreates: await adapters.todayCreates?.() || 0, createsPerDay: config.caps.createsPerDay, weeklyUsagePct: weeklyUsagePct(cache, now()), policy: { autonomous: config.approvals?.autonomous || 'readonly', operatorReply: config.approvals?.operatorReply || 'off', hideOperatorPrompts: config.privacy?.hideOperatorPrompts !== false, operatorDevChats: config.prompting?.operatorDevChats || 'refuse' } });
      }
      if (name === 'cockpit_list') {
        if (args.host && args.host !== localHost) {
          const { chats: result } = await remoteList(args.host, args, actorId);
          result.forEach(row => served(actorId, row.id, row.pending));
          return success(result);
        }
        if (!args.host) {
          const local = (await projection.snapshot()).filter(row => (!args.state || row.state === args.state)
            && (args.mine === undefined || projection.owns(row, actorId) === args.mine))
            .sort((a, b) => (b.session.lastActivityAt || b.chat.createdAt || 0) - (a.session.lastActivityAt || a.chat.createdAt || 0))
            .filter((row, index) => index < (args.limit || 20) || ((!args.state || args.state === 'needs_you') && row.state === 'needs_you'));
          const chats = await Promise.all(local.map(row => projection.compact(row, config, undefined, actorId)));
          const hostsUnavailable = [];
          // The gateway supplies the other host; a peer failure must not hide local work.
          const peerHost = localHost === 'mini' ? 'laptop' : 'mini';
          try {
            const status = await gateway?.status(peerHost) || { status: 'not_configured' };
            if (status.status !== 'online') hostsUnavailable.push({ host: peerHost, status: status.status || 'unavailable' });
            else {
              const remote = await remoteList(peerHost, args, actorId);
              chats.push(...remote.chats);
              if (remote.partial) hostsUnavailable.push({ host: peerHost, status: 'partial' });
            }
          } catch {
            hostsUnavailable.push({ host: peerHost, status: 'unavailable' });
          }
          chats.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
          const keepNeedsYou = !args.state || args.state === 'needs_you';
          const result = chats.filter((row, index) => index < (args.limit || 20) || (keepNeedsYou && row.state === 'needs_you'));
          result.forEach(row => served(actorId, row.id, row.pending || row.needsYou));
          return success({ chats: result, hostsUnavailable });
        }
        const rows = (await projection.snapshot()).filter(row => (!args.state || args.state === row.state) && (args.mine === undefined || projection.owns(row, actorId) === args.mine)).sort((a, b) => (b.session.lastActivityAt || b.chat.createdAt || 0) - (a.session.lastActivityAt || a.chat.createdAt || 0)).slice(0, args.limit || 20);
        const result = await Promise.all(rows.map(row => projection.compact(row, config, undefined, actorId)));
        result.forEach(row => served(actorId, row.id, row.needsYou));
        return success(result);
      }
      const parsed = parseChat(args.chat);
      if (!['mini', 'laptop'].includes(parsed.host)) return failure('unknown host');
      const remote = parsed.host !== localHost;
      let row = remote ? await remoteProjection(parsed, name === 'cockpit_read' ? 'read' : name === 'cockpit_wait' ? 'state' : 'status', args, actorId) : await projection.find(args.chat, args.chatCreatedAt);
      if (name === 'cockpit_status') {
        const result = remote ? row : await projection.status(row, actorId);
        if (!remote && args.chatCreatedAt !== undefined) await projection.find(args.chat, args.chatCreatedAt);
        served(actorId, parsed.id, result.pending);
        return success(result);
      }
      if (name === 'cockpit_read') {
        const result = remote ? row : wrapSanitized(row.id, await projection.read(row, actorId, args.last || 3), { cap: config.readMaxChars });
        if (!remote && args.chatCreatedAt !== undefined) await projection.find(args.chat, args.chatCreatedAt);
        return success(result);
      }
      if (name === 'cockpit_wait') {
        const until = args.until || ['idle', 'needs_you', 'ended'];
        const budget = Math.max(0, Math.min((args.timeoutSec ?? 120) * 1000, maxWaitMs, 25000));
        const deadline = now() + budget;
        while (!until.includes(row.state) && now() < deadline) {
          await sleep(Math.min(500, deadline - now()));
          row = remote ? await remoteProjection(parsed, 'state', args, actorId) : await projection.find(args.chat);
        }
        // Fetch a fresh verified dialog only after polling finishes.
        if (remote && row.state === 'needs_you') row = await remoteProjection(parsed, 'status', args, actorId);
        const pending = remote ? row.pending : await projection.pending(row, actorId);
        served(actorId, parsed.id, pending);
        return success({ state: row.state, done: until.includes(row.state), ...(pending ? { pending } : {}) });
      }
    } catch (error) {
      if (mutations.has(name)) {
        const recovery = name === 'cockpit_create' && error.chat ? {
          chat: error.chat,
          guidance: /first prompt outcome unknown/i.test(error.message) ? error.message : 'chat was created; the first prompt was not delivered; use cockpit_say on this chat after the draft is cleared; do NOT create again',
        } : undefined;
        // Shared routes return raw native pending on a mid-send race. Never expose it directly.
        if (error.pending) {
          const id = args.chat ? parseChat(args.chat).id : recovery?.chat || 'mini:ck-unknown';
          const pending = error.pending;
          const text = value => wrapUntrusted(id, typeof value === 'string' ? value : '', { cap: config.readMaxChars });
          const safe = { kind: ['permission', 'choice', 'unparsed', 'none'].includes(pending.kind) ? pending.kind : 'unparsed',
            title: text(safeDialogTitle(pending._title ?? pending.title)), options: (Array.isArray(pending.options) ? pending.options : []).slice(0, 9).map(option => ({ key: /^[1-9]$/.test(String(option.key)) ? String(option.key) : '', label: text(option.label) })) };
          if (/^[a-f0-9]{16}$/.test(pending.promptId || '')) safe.promptId = pending.promptId;
          return failure({ error: redact(error.message), pending: safe, ...recovery });
        }
        if (recovery) return failure({ error: redact(error.message), ...recovery });
        return failure(redact(error.message));
      }
      return failure(['unknown host', 'laptop not configured', 'laptop offline', 'laptop disabled', 'laptop unavailable', 'chat not found'].includes(error.message) ? error.message : 'unable to read chat');
    }
  }
  return { list: () => JSON.parse(JSON.stringify(definitions)), call, has: name => definitions.some(tool => tool.name === name), validate: (name, args) => { const tool = definitions.find(item => item.name === name); return !!tool && validateValue(args, tool.inputSchema); } };
}
function toolInputHash(input) {
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return require('crypto').createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
}
module.exports = { createTools, TOOLS, UNAVAILABLE, parseChat, cappedWrap, toolInputHash };
