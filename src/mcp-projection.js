'use strict';

const { redact, wrapUntrusted, INPUT_CAP } = require('./mcp-output');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { approvalBinding } = require('./approval-binding');
const STATES = ['running', 'idle', 'needs_you', 'ended'];
const { promptId, safeDialogTitle, INPUT_KEYS, projectedOptions } = require('./prompt-reader');
const { promptHash } = require('./hermes-ledger');
const { classifyReadOnly } = require('./readonly-classifier');
const { screenQuestion } = require('./screen-menu');

function parseChat(value) {
  const [hostName, name] = value.includes(':') ? value.split(':') : ['mini', value];
  return { host: hostName, name, id: `${hostName}:${name}` };
}
function proseTurn(turn, maxChars = INPUT_CAP, mine = false) {
  const blocks = turn.blocks || [{ type: 'text', text: turn.text || '' }];
  // Join text blocks BEFORE sanitizing, including splits across streamed events.
  // Tool markers are appended separately and cannot close a prose secret quote.
  const prose = blocks.filter(b => b.type === undefined || b.type === 'text').map(b => b.text || '').join('');
  const markers = blocks.filter(b => b.type === 'tool' || b.type === 'tool_use').slice(-50).map(b => {
    const name = redact(b.name || 'tool', { maxChars: 256 }).replace(/[\n\r\[\]]/g, ' ').slice(0, 60);
    return `[tool: ${name}]`;
  });
  return `${['user', 'you'].includes(turn.role) ? 'you' : 'assistant'}:\n${!mine && ['user', 'you'].includes(turn.role) ? promptPlaceholder(prose) : redact(prose, { maxChars })}${markers.length ? '\n' + markers.join('\n') : ''}`;
}
const ownsChat = (row, actorId) => row.chat.name.startsWith('ck-h-') && typeof actorId === 'string' && !!actorId
  && row.chat.createdBy?.scope === 'hermes' && row.chat.createdBy.id === actorId;
const promptPlaceholder = text => `[the operator's prompt, ${text.length} chars]`;
function dialogAgrees(tool, dialog) {
  if (!tool || typeof dialog !== 'string') return false;
  const norm = s => s.replace(/\s+/g, ' ').trim();
  const rawLines = dialog.split('\n');
  const nonempty = rawLines.map((raw, index) => ({ raw, index })).filter(line => line.raw.trim());
  const lines = nonempty.map(line => norm(line.raw));
  const labels = { Bash: ['Bash command'], Read: ['Read', 'Read file'], Grep: ['Grep', 'Search', 'Grep search', 'Read file'], Glob: ['Glob', 'Search', 'Glob search'] };
  const at = (labels[tool.name] || [tool.name]).includes(lines[0]) ? 0 : -1;
  if (at < 0 || !tool.command) return false;
  // Match complete displayed lines, never a harmless substring of a longer command.
  const command = norm(tool.command);
  const hasDescription = tool.name === 'Bash' && Object.hasOwn(tool.input || {}, 'description');
  if (hasDescription && (typeof tool.input.description !== 'string' || !norm(tool.input.description)
    || /^\s*(❯\s*)?\d+[.)]/m.test(tool.input.description))) return false;
  // Captured Bash dialogs put the description before a fenced command.
  // Explicit ask rules add a fixed explanation; 2.1.289 directory grants
  // proceed straight to the question. No other trailing text is accepted.
  if (tool.name === 'Bash' && /^╌{8,}$/.test(lines[2] || '')) {
    const description = Object.hasOwn(tool.input || {}, 'description') ? tool.input.description : 'Run shell command';
    if (typeof description !== 'string' || lines[1] !== norm(description)) return false;
    const close = lines.findIndex((line, i) => i > 2 && /^╌{8,}$/.test(line));
    if (close < 0) return false;
    const explanation = lines.slice(close + 1).join('\n');
    if (!['', 'Permission rule Bash requires confirmation for this command.\n/permissions to update rules', 'This command requires approval'].includes(explanation)) return false;
    // Only single-line fenced commands have been captured. Preserve every
    // command-region line so a blank or wrapped line cannot disappear;
    // multiline/outer-whitespace command ambiguity must fail closed.
    const commandLines = rawLines.slice(nonempty[2].index + 1, nonempty[close].index);
    return commandLines.length === 1 && !/[\r\n]/.test(tool.command)
      && tool.command === tool.command.trim() && commandLines[0].trim() === tool.command;
  }
  if (tool.name === 'Read' && lines.length === 4 && /^╌{8,}$/.test(lines[1]) && /^╌{8,}$/.test(lines[3])) {
    return lines[2] === `Read(${command})`;
  }
  if (tool.name === 'Grep' && lines[0] === 'Read file') {
    // The real v2.x read-permission dialog uses Search(...) for Grep. Accept
    // only the captured argument form; unverified display variants fail closed.
    const input = tool.input || {};
    if (Object.keys(input).some(key => !['pattern', 'path'].includes(key)) || typeof input.pattern !== 'string') return false;
    const display = `Search(pattern: ${JSON.stringify(input.pattern)}${input.path ? `, path: ${JSON.stringify(input.path)}` : ''})`;
    return lines.length === 4 && /^╌{8,}$/.test(lines[1]) && /^╌{8,}$/.test(lines[3]) && lines[2] === norm(display);
  }
  // Descriptions are only supported in the captured framing above.
  if (hasDescription) return false;
  return norm(lines.slice(at + 1).join(' ')) === command;
}
function cappedWrap(id, text, cap, source = 'text') {
  return wrapUntrusted(id, text, { cap, source });
}

// The launch directory establishes authority, never the shell's mutable cwd.
function workspaceBoundary(chat, policy, localHost) {
  let launch;
  try { launch = fs.realpathSync(chat.cwd); } catch (_) { return null; }
  const within = root => launch === root || launch.startsWith(root + path.sep);
  let home; try { home = fs.realpathSync(os.homedir()); } catch (_) { return null; }
  const containsHome = root => { const relative = path.relative(root, home); return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)); };
  const roots = Object.values(policy.workspaces || {}).filter(w => w.host === localHost && typeof w.path === 'string').flatMap(w => {
    try { return [fs.realpathSync(w.path)]; } catch (_) { return []; }
  }).filter(root => !containsHome(root) && within(root));
  if (roots.length) return roots.sort((a, b) => b.length - a.length)[0];
  const owned = chat.profile === 'nondev'
    ? { root: process.env.CK_NONDEV_ROOT || path.join(os.homedir(), '.cockpit-nondev'), prefix: 'ws-', marker: chat.nondevProfileFile }
    : chat.profile === 'dispatch'
      ? { root: process.env.CK_DISPATCH_ROOT || path.join(os.homedir(), '.cockpit-dispatch'), prefix: 'wt-', marker: chat.dispatchProfileFile }
      : null;
  if (!owned || !owned.marker) return null;
  try {
    const root = fs.realpathSync(owned.root);
    const relative = path.relative(root, launch);
    const directory = relative.split(path.sep)[0];
    if (!directory.startsWith(owned.prefix) || directory === '..') return null;
    const boundary = fs.realpathSync(path.join(root, directory));
    if (!boundary.startsWith(root + path.sep) || !within(boundary)) return null;
    // Registry profile paths tie this directory to a cockpit-created chat.
    if (path.resolve(owned.marker) !== path.join(owned.root, 'profiles', directory + '.json')) return null;
    if (chat.profile === 'dispatch' && fs.realpathSync(chat.worktree) !== boundary) return null;
    return boundary;
  } catch (_) { return null; }
}

// Only the cwd attached to the pending assistant entry can locate relative
// operands. Session/launch directories and earlier shell commands are not proof.
function executionDirectory(tool, workspaceRoot) {
  if (!workspaceRoot || typeof tool?.executionCwd !== 'string' || !path.isAbsolute(tool.executionCwd)) return undefined;
  try {
    const cwd = fs.realpathSync(tool.executionCwd);
    return fs.statSync(cwd).isDirectory() && (cwd === workspaceRoot || cwd.startsWith(workspaceRoot + path.sep)) ? cwd : undefined;
  } catch (_) { return undefined; }
}

function createProjection({ getPolicy, adapters, localHost = 'mini', ledger, sent, owned, wrapped = true }) {
  const wrap = (id, text, cap) => wrapped ? cappedWrap(id, text, cap) : redact(text, { maxChars: cap });
  const owns = (row, actorId) => owned === undefined ? ownsChat(row, actorId) : owned;
  const textOf = turn => (turn.blocks || [{ text: turn.text || '' }]).filter(b => b.type === undefined || b.type === 'text').map(b => b.text || '').join('');
  const isSent = (row, actorId, turn) => {
    const hashes = sent || ledger?.promptHashes(actorId, localHost, row.chat.name) || [];
    const text = textOf(turn);
    return hashes.includes(promptHash(text)) || hashes.includes(promptHash(text, { transcript: true }));
  };
  const visible = (row, actorId, turn) => getPolicy().privacy?.hideOperatorPrompts === false || isSent(row, actorId, turn);

  // Rows are created anew for each snapshot/poll. Cache only within that read,
  // never across calls or approval actions; pending verification still takes
  // independent before/after captures to detect a changing dialog.
  const turnReads = new WeakMap();
  const pendingReads = new WeakMap();
  function readTurns(row) {
    if (!turnReads.has(row)) turnReads.set(row, Promise.resolve().then(() => adapters.readTurns(row.chat, row.session, row.readContext)));
    return turnReads.get(row);
  }
  function pending(row, actorId) {
    if (!pendingReads.has(row)) pendingReads.set(row, new Map());
    const actors = pendingReads.get(row);
    if (!actors.has(actorId)) actors.set(actorId, projectPending(row, actorId));
    return actors.get(actorId);
  }

  async function snapshot() {
    const readContext = {};
    const [chats, sessions] = await Promise.all([adapters.listChats(), adapters.buildSessions()]);
    return chats.filter(item => item && typeof item.name === 'string' && /^ck-[a-z0-9-]{1,40}$/.test(item.name)).map(item => {
      const matches = sessions.filter(session => session.chatName === item.name).sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
      const session = matches.find(session => session.state !== 'ended') || matches[0] || {};
      const currentState = item.closed || item.alive === false ? 'ended' : STATES.includes(session.state) ? session.state : 'running';
      return { chat: item, session, readContext, state: currentState, id: `${localHost}:${item.name}` };
    });
  }
  async function find(value, chatCreatedAt) {
    const parsed = parseChat(value);
    if (!['mini', 'laptop'].includes(parsed.host)) throw new Error('unknown host');
    if (parsed.host !== localHost) throw new Error(`${parsed.host} not configured`);
    const found = (await snapshot()).find(row => row.chat.name === parsed.name);
    if (!found) throw new Error('chat not found');
    if (chatCreatedAt !== undefined && found.chat.createdAt !== chatCreatedAt) throw new Error('chat instance changed');
    return found;
  }
  async function projectPending(row, actorId) {
    if (row.state !== 'needs_you') return null;
    if (row.chat.provider === 'codex') return { kind: 'attention', options: [], autonomous: { eligible: false, reason: 'approvals are not supported for codex chats' }, guidance: 'The operator must answer in Cockpit.' };
    if (getPolicy().approvals?.operatorReply === 'questions' && adapters.pendingQuestionForRoute) {
      const first = screenQuestion(await adapters.pendingQuestionForRoute(row.chat.name), { state: row.state });
      if (first) {
        const current = screenQuestion(await adapters.pendingQuestionForRoute(row.chat.name), { state: row.state });
        if (current?.promptId === first.promptId) {
          const result = { kind: 'question', promptId: current.promptId, approvalBinding: current.approvalBinding,
            autonomous: { eligible: false },
            title: wrap(row.id, current.title, getPolicy().readMaxChars),
            options: current.options.map(option => ({ key: String(option.key), label: wrap(row.id, option.label, getPolicy().readMaxChars) })) };
          Object.defineProperties(result, { _title: { value: current.title }, _options: { value: current.options }, _tool: { value: current.tool } });
          return result;
        }
      }
    }
    const nativeBefore = await adapters.pendingForRoute?.(row.chat.name, { fresh: true });
    const value = await adapters.pendingFor(row.chat.name, { joined: true, strict: true });
    if (!value) return { autonomous: { eligible: false, reason: 'unparsed pending' }, kind: 'unparsed', commandSource: 'transcript', commandExact: false, command: '', title: '', options: [], guidance: 'Relay to the operator; no menu could be verified.' };
    const tool = await adapters.pendingTool?.(row.chat, row.session, value);
    const rawCommand = tool ? `${tool.name} ${tool.command}` : '';
    const sanitized = redact(rawCommand);
    const agrees = dialogAgrees(tool, value.dialog);
    const incompleteHookInput = !!tool?.inputHash && (!tool.input || tool.inputHash !== require('./mcp-tools').toolInputHash(tool.input));
    const knownInput = Object.hasOwn(INPUT_KEYS, tool?.name) && tool.input && !Array.isArray(tool.input)
      && Object.keys(tool.input).every(key => INPUT_KEYS[tool.name].includes(key));
    const eligible = ['Bash', 'Read', 'Grep', 'Glob'].includes(tool?.name)
      && (tool.name !== 'Bash' || !['run_in_background', 'dangerouslyDisableSandbox'].some(key => Object.hasOwn(tool.input || {}, key)));
    const allowed = !incompleteHookInput && knownInput && eligible;
    let exact = !!agrees && !!allowed && rawCommand === sanitized && rawCommand.length <= getPolicy().readMaxChars - 200;
    const turns = await readTurns(row);
    const latest = [...turns].reverse().find(turn => ['user', 'you'].includes(turn.role));
    const hideInput = !latest || !isSent(row, actorId, latest);
    const hideValues = incompleteHookInput || (!allowed && hideInput);
    const native = await adapters.pendingForRoute?.(row.chat.name, { fresh: true });
    let nativeId = native && native.kind !== 'none' ? promptId(native, { scope: 'hermes' }) : null;
    if (adapters.pendingForRoute) {
      const strictAfter = await adapters.pendingFor(row.chat.name, { joined: true, strict: true });
      if (value.evidenceStable === false || strictAfter?.evidenceStable === false
        || JSON.stringify(value.bindingContext) !== JSON.stringify(strictAfter?.bindingContext) || !nativeId || promptId(nativeBefore, { scope: 'hermes' }) !== nativeId || !strictAfter || value.kind !== strictAfter.kind
        || value.dialog !== strictAfter.dialog || JSON.stringify(value.options) !== JSON.stringify(strictAfter.options)) { exact = false; nativeId = null; }
      // Unparsed menus expose legacy labels without reliable continuations. No basis may select them.
      if (!['permission', 'choice'].includes(value.kind)) nativeId = null;
    }
    if (value.evidenceStable === false) { exact = false; nativeId = null; }
    const bindingSession = value.bindingContext?.session;
    const nativeTool = native?.toolUse;
    const toolHash = item => item?.inputHash || (item?.input && require('./mcp-tools').toolInputHash(item.input));
    if (bindingSession && (native?.approvalScope?.[0] !== bindingSession.sessionId
      || native?.approvalScope?.[1] !== bindingSession.needsYou?.at
      || !tool?.id || tool.id !== nativeTool?.id || tool.name !== nativeTool?.name || toolHash(tool) !== toolHash(nativeTool))) {
      exact = false; nativeId = null;
    }
    const stableBound = value.evidenceStable === true && !!bindingSession && !!nativeId;
    const kind = ['permission', 'choice'].includes(value.kind) && exact ? value.kind : 'unparsed';
    const workspaceRoot = workspaceBoundary(row.chat, getPolicy(), localHost);
    const verdict = !workspaceRoot ? { readonly: false, reason: 'chat not in an allowlisted workspace' }
      : exact ? classifyReadOnly(tool, { workspaceRoot, settingsRoot: row.chat.cwd, cwd: executionDirectory(tool, workspaceRoot) }) : { readonly: false, reason: 'unparsed pending' };
    const reason = verdict.reason.startsWith('flag not allowed: ') ? wrap(row.id, verdict.reason, getPolicy().readMaxChars) : verdict.reason;
    const autonomous = getPolicy().approvals?.autonomous === 'never' ? { eligible: false, reason: 'autonomous approvals disabled' } : { eligible: verdict.readonly && stableBound && owns(row, actorId), reason: !owns(row, actorId) ? 'chat not owned by this Hermes actor' : !stableBound ? 'prompt not bindable' : reason };
    const input = hideInput || hideValues ? { tool: tool?.name, keys: Object.keys(tool?.input || {}) } : tool?.input || {};
    const result = { ...(nativeId ? { promptId: nativeId, approvalBinding: approvalBinding(tool, bindingSession) } : {}), autonomous, kind, commandSource: tool?.evidenceSource === 'hook' ? 'hook' : 'transcript', commandExact: exact, ...(!exact && tool ? { input: wrap(row.id, JSON.stringify(input), getPolicy().readMaxChars) } : {}), guidance: 'Only an exact, complete pending command verified against the screen dialog with allowlisted input keys can support read-only approval. Otherwise relay the numbered options to the operator and wait.', command: wrap(row.id, hideValues ? tool?.name || '' : sanitized, getPolicy().readMaxChars), title: wrap(row.id, safeDialogTitle(value.title), getPolicy().readMaxChars), options: projectedOptions(value.options).map(option => ({ key: /^[1-9]$/.test(String(option.key)) ? String(option.key) : '', label: wrap(row.id, option.label || '', getPolicy().readMaxChars) })) };
    Object.defineProperties(result, { _title: { value: safeDialogTitle(value.title) }, _options: { value: value.options || [] }, _tool: { value: tool } });
    return result;
  }
  async function latestUserLine(row, actorId) {
    // Both UI titles (80 chars) and hook lastPrompt (140 chars) have already lost
    // source bytes. Never reuse those previews; the adapter sanitizes full source
    // before transcript parser limits. A missing transcript falls back to the ID.
    const turns = await readTurns(row);
    const latest = [...turns].reverse().find(turn => ['user', 'you'].includes(turn.role));
    const full = latest ? (latest.blocks || [{ text: latest.text || '' }])
      .filter(block => block.type === undefined || block.type === 'text')
      .map(block => block.text || '').join('') : '';
    return latest && !visible(row, actorId, latest) ? promptPlaceholder(full) : redact(full, { edge: 'head' }).split('\n')[0].slice(0, 140);
  }
  async function compact(row, config, userLine, actorId) {
    if (userLine === undefined) userLine = await latestUserLine(row, actorId);
    const p = await pending(row, actorId);
    const workspace = Object.entries(config.workspaces).find(([, value]) => value.host === localHost && value.path === (row.chat.cwd || row.session.cwd));
    return { id: row.id, title: wrap(row.id, userLine || row.chat.name, config.readMaxChars), state: row.state, model: wrap(row.id, row.session.model || row.chat.model || '', config.readMaxChars), ...(workspace ? { workspace: workspace[0] } : {}), ...(p ? { needsYou: p } : {}), lastActivityAt: Number(row.session.lastActivityAt || row.chat.createdAt) || null, mine: owns(row, actorId) };
  }
  async function read(row, actorId, last = 3) {
    const turns = (await readTurns(row)).slice(-last);
    let remaining = Math.min(INPUT_CAP, getPolicy().readMaxChars * 2);
    const output = [];
    for (const turn of turns.reverse()) {
      if (remaining <= 0) break;
      output.unshift(proseTurn(turn, remaining, visible(row, actorId, turn)));
      const blocks = turn.blocks || [{ text: turn.text || '' }];
      remaining -= blocks.reduce((n, b) => n + (b.type === undefined || b.type === 'text' ? (b.text || '').length : 300), 0);
    }
    return output.join('\n\n');
  }
  async function status(row, actorId) {
    const latestUserTurn = await latestUserLine(row, actorId);
    const result = await compact(row, getPolicy(), latestUserTurn, actorId);
    if (Number.isSafeInteger(row.chat.createdAt) && row.chat.createdAt > 0) result.chatCreatedAt = row.chat.createdAt;
    const delivery = ledger?.entries?.().filter(entry => entry.actorId === actorId && entry.host === localHost && entry.chat === row.chat.name && ['first_prompt', 'prompt'].includes(entry.kind)).at(-1);
    // Successful manual input clears the registry's failure marker without becoming
    // a Hermes-authored prompt. Only delivery newer than the ledger failure proves
    // recovery: manual input can precede a still-polling first prompt's failure.
    const lastSubmitAt = Math.max(row.chat.firstPromptSentAt || 0, row.chat.lastSubmitAt || 0);
    const delivered = !!lastSubmitAt && !row.chat.promptUndelivered
      && lastSubmitAt > delivery?.ts;
    const undelivered = !delivered && delivery?.kind === 'first_prompt' && delivery.status === 'failed';
    return { ...result, profile: row.chat.profile || 'dev', ...(latestUserTurn ? { latestUserTurn: wrap(row.id, latestUserTurn, getPolicy().readMaxChars) } : {}), pending: result.needsYou || null, pendingPrompt: !!row.chat.pendingPrompt, promptUndelivered: !!row.chat.promptUndelivered || undelivered };
  }
  return { snapshot, find, pending, latestUserLine, compact, read, status, owns };

}
// Projection privacy is request-local; question disclosure also requires target opt-in.
async function projectPeer(name, params, adapters) {
  const view = params.get('view') || 'status';
  const last = params.has('last') ? Number(params.get('last')) : 3;
  const chatCreatedAt = params.has('chatCreatedAt') ? Number(params.get('chatCreatedAt')) : undefined;
  const owned = params.get('owned') || '0', hide = params.get('hide') || '1';
  const questions = params.get('questions') || '0';
  const hashes = params.get('sent') || '';
  const sent = hashes ? hashes.split(',') : [];
  if (!['status', 'read', 'state'].includes(view) || !Number.isInteger(last) || last < 1 || last > 10
    || (chatCreatedAt !== undefined && (!Number.isSafeInteger(chatCreatedAt) || chatCreatedAt <= 0))
    || !['0', '1'].includes(owned) || !['0', '1'].includes(hide) || !['0', '1'].includes(questions) || sent.length > 50 || sent.some(hash => !/^[a-f0-9]{16}$/.test(hash))) throw Object.assign(new Error('invalid projection parameters'), { statusCode: 400 });
  const workspaces = await adapters.peerWorkspaces?.() || {};
  const projection = createProjection({ adapters, localHost: 'laptop', sent, owned: owned === '1', wrapped: false,
    getPolicy: () => ({ readMaxChars: 12000, workspaces, privacy: { hideOperatorPrompts: hide !== '0' }, approvals: { autonomous: 'readonly', operatorReply: questions === '1' && adapters.hermesPolicy?.()?.approvals?.operatorReply === 'questions' ? 'questions' : 'off' } }) });
  const row = await projection.find(`laptop:${name}`, chatCreatedAt);
  const instance = Number.isSafeInteger(row.chat.createdAt) && row.chat.createdAt > 0 ? { chatCreatedAt: row.chat.createdAt } : {};
  // Wait polls need only live state; classify the final pending dialog once.
  if (view === 'state') return { state: row.state, ...instance };
  const status = await projection.status(row);
  const result = { state: status.state, ...instance, title: status.title, profile: status.profile, model: status.model,
    ...(status.latestUserTurn ? { latestUserTurn: status.latestUserTurn } : {}), ...(status.pending ? { pending: status.pending } : {}),
    pendingPrompt: status.pendingPrompt, promptUndelivered: status.promptUndelivered,
    ...(view === 'read' ? { turns: await projection.read(row, undefined, last) } : {}) };
  if (chatCreatedAt !== undefined) await projection.find(`laptop:${name}`, chatCreatedAt);
  return result;
}
module.exports = { createProjection, projectPeer, parseChat, proseTurn, ownsChat, cappedWrap, STATES, dialogAgrees, INPUT_KEYS };
