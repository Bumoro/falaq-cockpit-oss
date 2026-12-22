'use strict';
const crypto = require('crypto');
const { resolveWorkspace, checkModel, checkCodex, checkCreateCaps, countTodayCreates } = require('./hermes-policy');
const { promptHash } = require('./hermes-ledger');
const { persistentOption, affirmativeOption } = require('./readonly-classifier');
const { sameApprovalBinding } = require('./approval-binding');
const MAX = 32768;
const APPROVAL_ID = /^(?:[a-z][a-z0-9-]{0,15}:)?[a-f0-9-]{36}$/;
const CHAT_ID = /^(?:[a-z][a-z0-9_-]{0,30}:)?ck-[a-z0-9-]{1,40}$/;
const failure = message => { throw new Error(message); };
const refuse = message => { throw Object.assign(new Error(message), { status: 400 }); };
// scope 'ui' is the operator's own page; 'peer' text may come from another host's UI, so only bash mode is refused there.
// [^\S\n] keeps each line match on its line: with /m, \s* would rescan every following blank line (quadratic).
function validateAutomationText(text, { scope = 'hermes' } = {}) {
  text = text.replace(/\r\n/g, '\n');
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 10 && code !== 9) || (code >= 127 && code <= 159)) refuse('control characters are not allowed');
  }
  if (scope === 'ui') return text;
  if (/^[^\S\n]*!/m.test(text)) refuse('automation text may not start a line with "!" (Claude Code bash mode)');
  if (scope !== 'peer' && /^\s*\//.test(text)) refuse('automation text may not start with "/" (slash command)');
  return text;
}
function parseId(value) { const at = value.indexOf(':'); return at < 0 ? { host: 'mini', name: value } : { host: value.slice(0, at), name: value.slice(at + 1) }; }
function createHermesActions({ policy, actions, approvals, ledger, gateway, chats, recoveryChats, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), readUsage = () => ({}), readPending, actorActive = () => false, consumeCall = () => null }) {
  const config = () => typeof policy?.get === 'function' ? policy.get() : policy;
  const rows = async () => typeof chats === 'function' ? await chats() : await chats.listChats();
  const activeReservations = new Set();
  const served = new Map(), answered = new Map(), inlinePrompts = new Map(); let serial = Promise.resolve();
  function remember(actorId, chat, pending) {
    if (!pending?.promptId || typeof actorId !== 'string') return;
    const records = served.get(actorId) || new Map();
    const cutoff = now() - 30 * 60 * 1000;
    for (const [key, record] of records) if (record.at < cutoff) records.delete(key);
    records.set(chat + ':' + pending.promptId, { at: now(), binding: pending.approvalBinding, kind: pending.kind, keys: (pending._options || pending.options || []).map(option => String(option.key)) });
    while (records.size > 500) records.delete(records.keys().next().value);
    served.set(actorId, records);
    // Bound idle token entries too, independently of per-token prompt limits.
    while (served.size > 500) served.delete(served.keys().next().value);
  }
  function owns(actorId, host, name) { return name.startsWith('ck-h-') && ledger.owns(actorId, host, name); }
  async function owned(actor, host, name) {
    if (!owns(actor.id, host, name)) return false;
    if (host !== 'mini') return true;
    const chat = (await rows()).find(row => row.name === name);
    return chat?.createdBy?.scope === 'hermes' && chat.createdBy.id === actor.id;
  }
  const append = (actor, host, kind, extra) => ledger.append({ actorId: actor.id, host, kind, ...extra });
  const actorFor = ctx => ({ scope: 'hermes', id: ctx.actorId, label: ctx.actor?.label || ctx.actorLabel || ctx.label || ctx.actorId });
  function result(response, operation = 'input') {
    if (response.status >= 200 && response.status < 300) return response.body;
    const body = response.body || {}, error = body.error || 'action failed';
    if (body.detail === 'left in input box') failure('text pasted but not submitted: the chat changed state; check cockpit_status');
    if (error === 'busy') failure(`chat is busy (${body.state || 'running'}); cockpit_wait, then say`);
    if (error === 'approval pending') failure('chat is waiting on a permission prompt; relay or approve, never say');
    if (error === 'draft present') failure("draft present in the chat's input box; not sent");
    if (response.status === 413) failure('too long (max 32 KB)');
    const e = new Error(error); e.status = response.status; if (body.pending) e.pending = body.pending; throw e;
  }
  async function hostState(host) {
    if (!['mini', 'laptop'].includes(host)) failure('unknown host');
    if (host === 'mini') return { status: 'online' };
    const state = await gateway.status(host);
    if (state.status === 'not_configured') failure(host + ' not configured');
    if (!['online', 'offline'].includes(state.status)) failure(host + ' ' + state.status);
    return state;
  }
  async function forward(host, method, route, body, actor, options = {}) {
    return gateway.forward(host, method, route, body, { idempotencyKey: crypto.randomUUID(), requestedBy: actor, ...options });
  }
  async function send(host, name, text, actor, extra = {}, options = {}) {
    try { text = validateAutomationText(text); }
    catch (error) { error.firstPromptRefused = true; throw error; }
    const body = { text, ...(text.includes('\n') || text.includes('\r') || text.length > 1000 ? { mode: 'paste' } : {}), ...extra };
    const response = host === 'mini' ? await actions.input(name, body, actor) : await forward(host, 'POST', `/api/chats/${name}/input`, body, actor, options);
    if (options.noQueue && response.queued) failure('first prompt was not delivered');
    if (response.queued) { append(actor, host, 'queued', { queueId: response.queued, chat: name, status: 'queued' }); return { status: 'queued', queueId: host + ':' + response.queued, host }; }
    try { result(response); }
    catch (error) {
      // Only a definitive guard refusal proves a laptop prompt was not sent.
      if (options.firstPrompt) error.firstPromptRefused = response.status >= 400 && response.status < 500 &&
        !/outcome unknown/i.test(response.body?.error || '');
      throw error;
    }
    if (!extra.checkOnly && !options.firstPrompt) append(actor, host, 'prompt', { chat: name, promptHash: promptHash(text), status: 'sent' });
    return { status: 'sent' };
  }
  async function firstPrompt(host, name, prompt, actor) {
    for (let i = 0, deadline = now() + 60000; i <= 60 && now() <= deadline; i++) {
      const response = host === 'mini' ? await actions.input(name, { checkOnly: true, mode: 'paste' }, actor)
        : await forward(host, 'POST', `/api/chats/${name}/input`, { checkOnly: true, mode: 'paste' }, actor, { noQueue: true });
      if (response.status === 200) {
        try {
          await send(host, name, prompt, actor, {}, { noQueue: true, firstPrompt: host === 'laptop' });
          if (host === 'mini') append(actor, host, 'first_prompt', { chat: name, status: 'sent' });
          return;
        }
        catch (error) {
          if (host === 'mini' || error.firstPromptRefused) {
            append(actor, host, 'first_prompt', { chat: name, ...(host === 'laptop' ? { promptHash: promptHash(prompt) } : {}), status: 'failed' });
          }
          throw error;
        }
      }
      if (i < 60 && now() < deadline) await sleep(Math.min(1000, deadline - now()));
    }
    append(actor, host, 'first_prompt', { chat: name, ...(host === 'laptop' ? { promptHash: promptHash(prompt) } : {}), status: 'failed' });
    throw Object.assign(new Error(`chat ${host}:${name} started but the first prompt was not delivered; cockpit_say it once idle`), { firstPromptRefused: true });
  }
  async function launch(body, workspace, actor, reservationId, approvalId) {
    const host = workspace.host, prompt = validateAutomationText(body.prompt || '');
    // The laptop owns dev approval delivery, so its inbox must receive the prompt.
    // Single-line peer prompts within the 3b cap also remain durable across offline queueing.
    // Codex's first turn must use settleChat: its unprompted rollout is not idle.
    const long = body.provider !== 'codex' && (prompt.includes('\n') || prompt.includes('\r') || prompt.length > 1000) &&
      !(host !== 'mini' && Buffer.byteLength(prompt) <= 4096 &&
        (body.profile === 'dev' || !/[\r\n]/.test(prompt)));
    const launchBody = { ...body, prompt, cwd: host === 'mini' ? workspace.path : workspace.alias,
      namePrefix: 'ck-h-', createdBy: { scope: 'hermes', id: actor.id, reservationId } };
    if (long) delete launchBody.prompt;
    const response = host === 'mini' ? await actions.create(launchBody, actor) : await forward(host, 'POST', '/api/chats', launchBody, actor);
    if (response.queued) { append(actor, host, 'queued', { reservationId, queueId: response.queued, status: 'queued' }); return { status: 'queued', queueId: host + ':' + response.queued, host }; }
    if (response.status === 202 && response.body.pendingApproval) {
      append(actor, host, 'approval', { reservationId, approvalId: response.body.pendingApproval, ...(prompt ? { promptHash: promptHash(prompt) } : {}), status: 'pending' });
      return { status: 'pending_approval', approvalId: host + ':' + response.body.pendingApproval, host };
    }
    if (host === 'laptop' && response.status === 400 && String(response.body?.error || '').toLowerCase().includes('model')) failure('model not available on laptop: ' + body.model);
    const chat = result(response, 'create');
    append(actor, host, 'create', { reservationId, ...(approvalId ? { approvalId } : {}), chat: chat.name, status: 'started' });
    const current = host === 'mini' ? (await rows()).find(row => row.name === chat.name) : chat;
    let promptUndelivered = false, firstPromptPending = false;
    if (prompt && host === 'laptop') {
      // Peer create responses omit delivery flags. Only a fresh fleet poll can
      // establish whether the first prompt actually reached the laptop pane.
      firstPromptPending = true;
      append(actor, host, 'first_prompt', { chat: chat.name, promptHash: promptHash(prompt), status: 'pending' });
    } else if (prompt && !long) {
      promptUndelivered = !current || current.promptUndelivered === true || current.closed === true || current.alive === false;
      if (promptUndelivered) append(actor, host, 'first_prompt', { chat: chat.name, status: 'failed' });
      else if (current.pendingPrompt || chat.promptPending || chat.pendingPrompt || (host === 'mini' && !current.firstPromptSentAt)) {
        firstPromptPending = true;
        inlinePrompts.set(chat.name, { actor, hash: promptHash(prompt) });
      } else append(actor, host, 'prompt', { chat: chat.name, promptHash: promptHash(prompt), status: 'sent' });
    }
    return { status: 'started', chat: host + ':' + chat.name, ...(approvalId && Number.isSafeInteger(chat.createdAt) && chat.createdAt > 0 ? { chatCreatedAt: chat.createdAt } : {}), ...(firstPromptPending ? { firstPrompt: 'pending' } : {}), ...(promptUndelivered ? { promptUndelivered: true } : {}), ...(long ? { delivery: { host, name: chat.name, prompt, actor } } : {}) };
  }
  async function finishLaunch(started) {
    if (started.promptUndelivered) throw Object.assign(new Error('chat ' + started.chat + ' started but the first prompt was not delivered; cockpit_say it once idle'), { chat: started.chat });

    if (started.delivery) {
      const { host, name, prompt, actor } = started.delivery;
      delete started.delivery;
      try { await firstPrompt(host, name, prompt, actor); }
      catch (error) {
        if (host === 'mini') { error.chat = host + ':' + name; throw error; }
        if (!error.firstPromptRefused) {
          throw Object.assign(new Error('chat ' + host + ':' + name + ' started; first prompt outcome unknown. Check it with cockpit_read before sending anything; do not re-send blindly.'), { chat: host + ':' + name });
        }
        throw Object.assign(new Error('chat ' + host + ':' + name + ' started but the first prompt was not delivered; cockpit_say it once idle'), { chat: host + ':' + name });
      }
    }
    return started;
  }
  function startApproved(body, requestedBy, approvalId) {
    const next = serial.then(() => launchApproved(body, requestedBy, approvalId));
    serial = next.catch(() => {});
    return next.then(async started => {
      try { await finishLaunch(started); }
      catch (error) { if (!error.chat) throw error; }
      return { name: parseId(started.chat).name, createdAt: started.chatCreatedAt };
    });
  }
  async function launchApproved(body, requestedBy, approvalId) {
    const actor = { ...requestedBy, scope: 'hermes' }, policy = config();
    const workspace = resolveWorkspace(policy, body.cwd);
    if (workspace.host !== 'mini') failure('approval workspace is not local');
    const modelError = body.provider === 'codex' ? checkCodex(policy, body.model, body.effort) : checkModel(policy, body.model); if (modelError) failure(modelError);
    const inbox = approvals.get(approvalId);
    const record = ledger.accounting().find(row => row.approvalId === approvalId && row.actorId === actor.id && row.host === 'mini');
    if (!inbox || inbox.status !== 'approving' || inbox.requestedBy.scope !== 'hermes' || inbox.requestedBy.id !== actor.id ||
        !record || record.chat || !['pending', 'reserved', 'approving'].includes(record.status)) failure('approval reservation is not active');
    await reconcile();
    const existing = await rows(), time = now(), midnight = new Date(time);
    midnight.setHours(0, 0, 0, 0);
    // The request already reserved a slot. Exclude only that reservation,
    // never a registry creation or a reservation from a previous day.
    const todayReservation = record.ts >= midnight.getTime() && record.ts <= time ? 1 : 0;
    const capError = checkCreateCaps(policy, {
      todayCreates: Math.max(ledger.todayCreates() - todayReservation, countTodayCreates(existing, time)),
      liveHermesChats: ledger.liveChats().length + Math.max(0, ledger.pendingCreates() - 1),
      usage: await readUsage(), now: time,
    });
    if (capError) failure(capError);
    return launch({ ...body, profile: 'dev' }, workspace, actor, record.reservationId, approvalId);
  }
  async function create(args, actor) {
    args = { ...args, prompt: validateAutomationText(args.prompt) };
    const policy = config(), workspace = resolveWorkspace(policy, args.workspace), host = workspace.host;
    if (Buffer.byteLength(args.prompt, 'utf8') > MAX) failure('prompt too long (max 32 KB)');
    const provider = args.provider || 'claude';
    if (!['claude', 'codex'].includes(provider)) failure('invalid provider');
    const profile = args.profile || (provider === 'codex' ? 'dev' : policy.defaults.profile);
    if (provider === 'codex' && profile !== 'dev') failure('codex supports only the dev permission profile');
    const model = args.model || (provider === 'codex' ? policy.defaults.codexModel : policy.defaults.model);
    const effort = args.effort || (provider === 'codex' ? policy.defaults.codexEffort || 'medium' : policy.defaults.effort);
    if ((profile === 'dispatch') !== !!args.branch) failure(profile === 'dispatch' ? 'dispatch requires branch' : 'branch is only allowed for dispatch');
    const modelError = provider === 'codex' ? checkCodex(policy, model, effort) : checkModel(policy, model); if (modelError) failure(modelError);
    const state = await hostState(host);
    if (state.status === 'offline' && /[\r\n]/.test(args.prompt)) failure("laptop offline; multi-line prompts can't be queued");
    if (state.status === 'offline' && Buffer.byteLength(args.prompt) > 4096) failure('laptop offline; prompts over 4096 bytes cannot be queued');
    if (host !== 'mini' && profile === 'dev' && Buffer.byteLength(args.prompt) > 4096) failure('laptop dev prompts cannot exceed 4096 bytes');
    // Expiry/recovery is persisted by the inbox before it can release a reservation.
    for (const entry of approvals.list()) {
      if (entry.requestedBy.scope !== 'hermes' || !['failed','denied','expired'].includes(entry.status)) continue;
      const recorded = ledger.entries().filter(row => row.approvalId === entry.id);
      if (recorded.length && !recorded.some(row => row.chat) && recorded.at(-1).status !== entry.status) ledger.append({ actorId: entry.requestedBy.id, host: 'mini', kind: 'approval', approvalId: entry.id, status: entry.status });
    }
    const existing = await rows();
    await reconcile();
    const error = checkCreateCaps(policy, { todayCreates: Math.max(ledger.todayCreates(), countTodayCreates(existing, now())), liveHermesChats: ledger.liveChats().length + ledger.pendingCreates(), usage: await readUsage(), now: now() });
    if (error) failure(error);
    const reservationId = crypto.randomUUID();
    const approvalId = host === 'mini' && profile === 'dev' ? crypto.randomUUID() : undefined;
    append(actor, host, 'create', { reservationId, ...(approvalId ? { approvalId } : {}), status: 'reserved' });
    activeReservations.add(reservationId);
    const body = { title: args.title, prompt: args.prompt, model, effort, profile, ...(provider === 'codex' ? { provider } : {}), ...(args.branch ? { branch: args.branch } : {}) };
    try {
      if (host === 'mini' && profile === 'dev') {
        const approval = approvals.create({ ...body, cwd: args.workspace }, actor, { id: approvalId });
        append(actor, host, 'approval', { reservationId, approvalId: approval.id, status: 'pending' });
        return { status: 'pending_approval', approvalId: host + ':' + approval.id, host };
      }
      return await launch(body, workspace, actor, reservationId);
    } catch (error) {
      // A launched chat still consumes its reservation even when first delivery fails.
      if (!ledger.entries().some(row => row.reservationId === reservationId && row.chat)) append(actor, host, 'create', { reservationId, status: 'failed' });
      throw error;
    } finally { activeReservations.delete(reservationId); }
  }
  async function reconcile() {
    await gateway?.reconcile?.();
    const currentRows = await rows();
    ledger.recoverReservations(recoveryChats ? await recoveryChats() : currentRows, activeReservations, approvals?.list?.() || []);
    for (const retained of ledger.ownership().values()) {
      if (retained.host !== 'mini') continue;
      const current = currentRows.find(row => row.name === retained.chat);
      const alive = !!current && !current.closed && current.alive !== false;
      const wasAlive = retained.status !== 'ended';
      if (alive !== wasAlive) ledger.append({ actorId: retained.actorId, host: 'mini', kind: 'create', chat: retained.chat, status: alive ? 'resumed' : 'ended' });
    }
    for (const [chat, candidate] of inlinePrompts) {
      const current = currentRows.find(row => row.name === chat);
      if (!current || current.closed || current.alive === false || current.promptUndelivered) {
        if (current?.promptUndelivered) append(candidate.actor, 'mini', 'first_prompt', { chat, status: 'failed' });
        inlinePrompts.delete(chat); continue;
      }
      if (!current.pendingPrompt && current.firstPromptSentAt) {
        append(candidate.actor, 'mini', 'prompt', { chat, promptHash: candidate.hash, status: 'sent' });
        inlinePrompts.delete(chat);
      }
    }
  }
  async function call(name, args, ctx = {}) {
    if (!config()) failure('Hermes policy not configured');
    // Validate caller-controlled path segments before reconciliation can use the transport.
    if (name === 'cockpit_approval_status' && (typeof args.approvalId !== 'string' || !APPROVAL_ID.test(args.approvalId))) failure('invalid approvalId');
    if (!['cockpit_create', 'cockpit_queue', 'cockpit_approval_status'].includes(name) &&
        (typeof args.chat !== 'string' || !CHAT_ID.test(args.chat))) failure('invalid chat');
    await reconcile();
    const actor = actorFor(ctx); if (!actor.id) failure('Hermes actor required');
    if (name === 'cockpit_create') {
      const next = serial.then(() => create(args, actor)); serial = next.catch(() => {}); return next.then(finishLaunch);
    }
    if (name === 'cockpit_queue') {
      if (args.host && !['mini','laptop'].includes(args.host)) failure('unknown host');
      if (args.host === 'mini') return [];
      if ((await gateway.status('laptop')).status === 'not_configured') return { items: [], note: 'laptop not configured' };
      const items = await gateway.queue({ requestedBy: actor });
      const queuedRecords = new Map(ledger.entries().filter(row => row.actorId === actor.id && row.host === 'laptop' && row.queueId).map(row => [row.queueId, row]));
      for (const item of items) {
        const queued = queuedRecords.get(item.id);
        if (queued && item.status === 'failed' && queued.status !== 'failed') append(actor, 'laptop', 'queued', { queueId: item.id, status: 'failed' });
      }
      return items;
    }
    if (name === 'cockpit_approval_status') {
      const { host, name: id } = parseId(args.approvalId); await hostState(host);
      const entry = host === 'mini' ? approvals.get(id) : result(await forward(host, 'GET', `/api/approvals/${id}`, undefined, actor));
      if (!entry || host === 'mini' && (entry.requestedBy.scope !== 'hermes' || entry.requestedBy.id !== actor.id)) failure('approval not found');
      if (host !== 'mini' && !ledger.entries().some(row => row.actorId === actor.id && row.host === host && row.approvalId === id)) failure('approval not found');
      let instance;
      if (entry.status === 'approved') {
        if (!/^ck-[a-z0-9-]{1,40}$/.test(entry.chatName || '')) failure('approval chat instance unavailable');
        if (entry.chatCreatedAt === undefined) instance = 'unverified';
        else {
          if (!Number.isSafeInteger(entry.chatCreatedAt) || entry.chatCreatedAt <= 0) failure('approval chat instance unavailable');
          let current;
          if (host === 'mini') current = (await (recoveryChats ? recoveryChats() : rows())).find(row => row.name === entry.chatName);
          else {
            const response = await forward(host, 'GET', `/api/chats/${entry.chatName}/mcp?view=state&chatCreatedAt=${entry.chatCreatedAt}`, undefined, actor);
            // The target projection reserves this exact 404 for a missing registry row.
            if (response.status === 404 && response.body?.error === 'unable to project chat') instance = 'gone';
            else current = result(response);
          }
          if (host === 'mini' && !current) instance = 'gone';
          else if (instance !== 'gone' && (host === 'mini' ? current.createdAt : current?.chatCreatedAt) !== entry.chatCreatedAt) failure('approval chat instance changed');
        }
      }
      const last = ledger.entries().filter(row => row.actorId === actor.id && row.host === host && row.approvalId === id).at(-1);
      if (!last || last.status !== entry.status || (entry.chatName && last.chat !== entry.chatName)) append(actor, host, 'approval', { approvalId: id, status: entry.status, ...(entry.chatName ? { chat: entry.chatName } : {}) });
      return { status: entry.status, ...(entry.status === 'approved' ? {
        chat: host + ':' + entry.chatName,
        ...(instance !== 'unverified' ? { chatCreatedAt: entry.chatCreatedAt } : {}),
        ...(instance ? { instance } : {}),
      } : {}) };
    }
    const { host, name: chat } = parseId(args.chat), id = host + ':' + chat;
    const state = await hostState(host);
    let row;
    if (host === 'mini') row = (await rows()).find(row => row.name === chat);
    else { const snapshot = await gateway.rows(host); row = (snapshot.chats || []).find(row => row.name === chat); }
    if (!row) failure('chat not found');
    if (name === 'cockpit_say') {
      if (Buffer.byteLength(args.text, 'utf8') > MAX) failure('too long (max 32 KB)');
      if (!['claude', 'codex'].includes(row.provider || 'claude')) failure('unsupported for automation: ' + row.provider + ' chats');
      if (row.provider === 'codex' && !await owned(actor, host, chat)) failure('only chats Hermes started');
      if (!await owned(actor, host, chat) && (row.profile || 'dev') === 'dev' && (config().prompting?.operatorDevChats || 'refuse') === 'refuse') failure("the operator's dev chat: Hermes can't prompt it; ask the operator");
      return send(host, chat, args.text, actor);
    }
    if (name === 'cockpit_approve') {
      if (row.provider === 'codex') failure('approvals are not supported for codex chats');
      if (state.status === 'offline') failure("laptop offline; a permission prompt can't be re-verified");
      const answerKey = actor.id + ':' + id + ':' + args.promptId;
      if (answered.has(answerKey) && now() - answered.get(answerKey) < 5000) failure('already answered');
      let evidence;
      try {
        evidence = host === 'mini' ? await readPending(chat, actor.id) : result(await forward(host, 'GET', `/api/chats/${chat}/mcp?view=status&owned=${await owned(actor,host,chat) ? 1 : 0}&hide=1${config().approvals?.operatorReply === 'questions' ? '&questions=1' : ''}`, undefined, actor));
      } catch (error) {
        if (host !== 'mini' && ((await gateway.status(host)).status === 'offline' || /offline|timed? ?out|timeout/i.test(error.message))) failure("laptop offline; a permission prompt can't be re-verified");
        throw error;
      }
      const pending = evidence?.pending;
      if (args.promptId !== pending?.promptId) { const e = new Error('prompt changed'); e.pending = pending; throw e; }
      if (evidence.state !== 'needs_you') failure('nothing pending');
      const servedRecord = served.get(actor.id)?.get(id + ':' + args.promptId);
      const servedAt = servedRecord?.at;
      if (servedAt === undefined || now() - servedAt > 30 * 60 * 1000) failure('fetch cockpit_status first');
      const options = pending._options || pending.options || [];
      const option = options.find(option => String(option.key) === String(args.choice));
      if (!option) failure('no such option');
      if (persistentOption(option.label)) failure('persistent options can only be chosen by the operator in /live or /m');
      if (pending.kind === 'question') {
        if (args.basis !== 'operator_reply') failure('questions require operator reply');
        if (config().approvals?.operatorReply !== 'questions') failure('question relay is off');
        if (servedRecord.kind !== 'question' || !servedRecord.keys.includes(String(option.key))) failure('prompt changed');
        if (option.freeText || require('./screen-menu').freeTextOption(option.label)) failure('free-text option forbidden');
      } else if (args.basis === 'operator_reply') { if ((config().approvals?.operatorReply || 'off') !== 'single_use') failure('relaying approvals is off; the operator answers in /live or /m'); }
      else if (args.basis === 'autonomous') {
        if ((config().approvals?.autonomous || 'readonly') !== 'readonly' || pending.kind === 'unparsed' || !pending.commandExact || !pending.autonomous?.eligible || String(option.key) !== '1' || !affirmativeOption(option.label)) failure('not eligible for autonomous approval: ' + (pending.autonomous?.reason || 'single-use affirmative required') + '; relay the numbered options to the operator');
      } else failure('invalid approval basis');
      if (!sameApprovalBinding(servedRecord.binding, pending.approvalBinding)) failure('prompt changed');
      result(host === 'mini' ? await actions.approve(chat, { choice: option.key, promptId: args.promptId, approvalBinding: pending.approvalBinding, approvalOptions: options, ...(pending.kind === 'question' ? { basis: args.basis } : {}) }, actor) : await forward(host, 'POST', `/api/chats/${chat}/approve`, { choice: option.key, promptId: args.promptId, approvalBinding: pending.approvalBinding, approvalOptions: options, ...(pending.kind === 'question' ? { basis: args.basis } : {}) }, actor));
      answered.set(answerKey, now()); while (answered.size > 500) answered.delete(answered.keys().next().value);
      return { status: 'sent' };
    }
    if (['cockpit_wrap','cockpit_resume','cockpit_kill'].includes(name)) {
      if (row.provider === 'codex' && name !== 'cockpit_kill') failure('unsupported for codex chats');
      if (!await owned(actor, host, chat)) failure('only chats Hermes started');
      if (state.status !== 'online') failure('laptop offline');
      const operation = name.slice(8);
      if (host === 'laptop' && operation === 'wrap') result(await forward(host, 'POST', `/api/chats/${chat}/input`, { checkOnly: true }, actor));
      const perform = async () => {
        if (operation === 'resume') {
          await reconcile();
          if (ledger.liveChats().length + ledger.pendingCreates() >= config().caps.liveHermesChats) failure('live Hermes chat limit reached — ask the operator');
        }
        const response = host === 'mini' ? await actions[operation](chat, actor) : await forward(host, operation === 'kill' ? 'DELETE' : 'POST', `/api/chats/${chat}${operation === 'kill' ? '' : '/' + operation}`, {}, actor);
        result(response, operation);
        if (operation !== 'wrap') append(actor, host, 'create', { chat, status: operation === 'kill' ? 'ended' : 'resumed' });
        return { status: operation === 'kill' ? 'killed' : operation === 'wrap' ? 'wrapped' : 'resumed', chat: id };
      };
      if (operation === 'resume') {
        // Hold the shared launch slot until success is recorded (or failure releases it).
        const next = serial.then(perform); serial = next.catch(() => {}); return next;
      }
      return perform();
    }
    failure('unknown action');
  }
  async function restart(chat, opts) {
    const rate = consumeCall(); if (rate) failure(rate);
    if (!await actorActive(chat.createdBy?.id)) failure('continuation actor token revoked or unavailable');
    // Nondev creation always allocates a fresh isolated workspace; its previous ws-* cwd
    // is deliberately not a policy path. Still require a currently configured local workspace.
    const workspace = Object.entries(config()?.workspaces || {}).find(([, w]) => w.host === 'mini' && (chat.profile === 'nondev' || w.path === chat.cwd))?.[0];
    if (!workspace) failure('continuation workspace is not allowlisted');
    if (!await owned(chat.createdBy, 'mini', chat.name)) failure('continuation ownership unavailable');
    return call('cockpit_create', { ...opts, workspace }, { actorId: chat.createdBy.id });
  }
  return { call, remember, owns, startApproved, reconcile, restart };
}
module.exports = { createHermesActions, validateAutomationText };
