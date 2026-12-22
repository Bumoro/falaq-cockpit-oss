'use strict';
const path = require('node:path');
const { createTelegramApprovals } = require('./telegram-approvals');
const { readPrivateFile } = require('./telegram-totp');
const { composeApproval } = require('./telegram-composition');
const { request } = require('./client');

// This transport never queues or retries an approval mutation: an uncertain
// result must be inspected in Cockpit before a new human decision is made.
function createApproverClient({ config, stateDir, fetchImpl }) {
  return async (ref, method = 'GET', { timeoutMs = 3000 } = {}) => {
    if (!['GET', 'POST'].includes(method) || !['approval', 'chat'].includes(ref.kind) ||
      method === 'POST' && ref.kind === 'approval' && !['approve', 'deny'].includes(ref.decision)) throw new Error('invalid_action');
    const peer = require('./peers').loadPeerConfig(config, stateDir, { readCredentials: false })
      .find(row => row.alias === ref.host && row.status !== 'disabled');
    const setting = config.peers?.find(row => row.alias === ref.host);
    if (!peer?.url || !setting?.approverTokenFile) throw new Error('approver_unavailable');
    const file = path.resolve(stateDir, setting.approverTokenFile);
    const token = readPrivateFile(file).toString().trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('approver_unavailable');
    if (ref.kind === 'approval' && !/^[a-f0-9-]{36}$/.test(ref.approvalId) || ref.kind === 'chat' && !/^ck-[a-z0-9-]{1,40}$/.test(ref.chat)) throw new Error('invalid_target');
    const route = ref.kind === 'approval' ? `/api/approvals/${ref.approvalId}${method === 'POST' ? '/' + ref.decision : ''}`
      : `/api/chats/${ref.chat}/${method === 'POST' ? 'approve' : 'pending'}`;
    return request(peer.url, null, route, { method, bearer: token, fetchImpl, timeoutMs,
      ...(method === 'POST' ? { body: ref.kind === 'chat' ? { choice: ref.optionKey, promptId: ref.promptId } : {} } : {}) });
  };
}

function createTelegramService({ config, stateDir, approvals, getChatPending, decide, approveChat, listChats, listRemoteApprovals = () => [], listPeers = () => [], audit, logger = () => {}, fetchImpl, baseUrl }) {
  const credentialPath = value => typeof value === 'string' && value ? path.resolve(stateDir, value) : '';
  const remote = createApproverClient({ config, stateDir, fetchImpl });
  const local = ref => ref.host === config.hostId;
  const backgroundReads = new Map();
  const getPending = async (ref, context = {}) => {
    let timeoutMs = 3000;
    if (!local(ref)) {
      if (listPeers().some(peer => peer.alias === ref.host && ['offline', 'disabled'].includes(peer.status))) throw new Error('peer_offline');
      if (context.background) {
        const at = Date.now();
        timeoutMs = Math.min(3000, (context.deadline || at + 3000) - at);
        const recent = (backgroundReads.get(ref.host) || []).filter(time => at - time < 60000);
        const spent = context.spent?.get(ref.host) || 0;
        if (timeoutMs <= 0 || recent.length >= 8 || spent >= 4) throw new Error('background_budget');
        recent.push(at); backgroundReads.set(ref.host, recent);
        context.spent?.set(ref.host, spent + 1);
      }
    }
    try { return local(ref) ? ref.kind === 'approval' ? approvals.get(ref.approvalId) : await getChatPending(ref.chat) : await remote(ref, 'GET', { timeoutMs }); }
    catch (error) { if ([404, 409].includes(error.statusCode || error.status)) return null; throw error; }
  };
  const bot = createTelegramApprovals({ config: config.telegramApprovals && { ...config.telegramApprovals,
    botTokenFile: credentialPath(config.telegramApprovals.botTokenFile),
    totpSecretFile: credentialPath(config.telegramApprovals.totpSecretFile) }, hostId: config.hostId, stateDir, logger,
    ...(fetchImpl ? { fetch: fetchImpl } : {}), ...(baseUrl ? { baseUrl } : {}), getPending,
    compose: (ref, record) => composeApproval(ref, record, { pairHost: local(ref) ? config.pairHost : config.peers?.find(row => row.alias === ref.host)?.url,
      workspaces: config.peerPolicy?.workspaces || config.workspaces || {} }),
    act: async (ref, { actor, auditBasis }) => {
      let ok = false;
      try {
        const result = local(ref) ? ref.kind === 'approval' ? await decide(ref.approvalId, ref.decision, actor)
          : await approveChat(ref.chat, { choice: ref.optionKey, promptId: ref.promptId }, actor) : await remote(ref, 'POST');
        if (result?.status >= 400) throw new Error('approval_failed');
        ok = true; return result;
      } finally { await audit?.({ scope: 'telegram', actorId: 'operator', basis: auditBasis, method: 'POST',
        path: ref.kind === 'approval' ? `/api/approvals/${ref.approvalId}/${ref.decision}` : `/api/chats/${ref.chat}/approve`,
        ...(ref.chat ? { chat: ref.chat } : {}), status: ok ? 200 : 400 }); }
    },
  });
  let timer, busy = false, off, reconcileFirst = false;
  const logTimes = new Map();
  function log(code) {
    const at = Date.now();
    if (!logTimes.has(code) || at - logTimes.get(code) >= 60000) { logTimes.set(code, at); logger(`[telegram-approvals] ${code}`); }
  }
  async function sweep() {
    if (!bot.enabled || busy) return;
    busy = true;
    try {
      const refs = approvals.list().filter(row => row.status === 'pending').map(row => ({ host: config.hostId, kind: 'approval', approvalId: row.id }));
      const context = { background: true, deadline: Date.now() + 3000, spent: new Map() };
      refs.push(...listRemoteApprovals());
      for (const row of await listChats()) {
        if (row.state === 'needs_you' && (row.provider || 'claude') === 'claude' && (!row.host || row.host === config.hostId || (row.pending?.options || row.options || []).length)) refs.push({ host: row.host || config.hostId, kind: 'chat', chat: row.chatName || row.name, promptId: row.pending?.promptId || row.promptId });
      }
      reconcileFirst = !reconcileFirst;
      if (reconcileFirst) await bot.reconcile(context);
      refs.sort((a, b) => Number(!local(a)) - Number(!local(b)));
      for (const ref of refs) { try { await bot.sendPending(ref, context); } catch (_) { log('source_unavailable'); } }
      if (!reconcileFirst) await bot.reconcile(context);
    } catch (_) { log('sweep_failed'); }
    finally { busy = false; }
  }
  return { bot, handleEvent: event => bot.handleEvent(event).catch(() => log('event_failed')),
    start() { if (!bot.enabled) return; bot.start(); off = approvals.onChange(() => { void sweep(); }); void sweep(); timer = setInterval(sweep, 30000); timer.unref?.(); },
    stop() { clearInterval(timer); off?.(); return bot.stop(); }, sweep };
}
module.exports = { createTelegramService, createApproverClient };
