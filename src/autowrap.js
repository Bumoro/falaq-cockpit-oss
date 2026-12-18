// autowrap.js — safely wrap controlled chats when their context window is nearly full.
// All state is local, fail-soft, and injectable for deterministic tests.
const fs = require('fs');
const path = require('path');

// Ships OFF by default (opt-in via the /live toggle or config). Auto-injecting a "wrap up and stop"
// message into a live controlled chat is a surprising, unattended behavior change, so a fresh install
// never does it until the operator turns it on. Once enabled, start looking for a stopping point at
// 50% so sessions wrap earlier, with enough context left to close cleanly.
const DEFAULTS = { enabled: false, thresholdPct: 0.50, autoRestart: false };
const WRAP_MSG = "We're running low on context (auto-wrap). Follow your session-close protocol now: write the session log / update your task tracker as your setup dictates, then STOP. On the very last line, output the exact prompt to resume this work in a fresh session, wrapped EXACTLY as: <RESUME>your resume prompt here</RESUME> — nothing after it.";

function stateDir() { return process.env.COCKPIT_DIR || __dirname; }
function _stateFile() { return path.join(stateDir(), 'autowrap-state.json'); }
function configFile() { return path.join(stateDir(), 'config.json'); }

function readConfig() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(configFile(), 'utf8')).autoWrap || {}; } catch (e) {}
  const thresholdPct = typeof raw.thresholdPct === 'number' && Number.isFinite(raw.thresholdPct) && raw.thresholdPct > 0 && raw.thresholdPct <= 1
    ? raw.thresholdPct : DEFAULTS.thresholdPct;
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULTS.enabled,
    thresholdPct,
    autoRestart: typeof raw.autoRestart === 'boolean' ? raw.autoRestart : DEFAULTS.autoRestart,
  };
}

// The registry's model list can change between launch and restart (a model retired upstream). A
// continuation must not fail on a stale saved model. A Claude chat stays in its own family, else sonnet,
// so unattended work does not move to a costlier one while either is offered; the rest use the default.
// Registry errors keep the saved values (createChat still validates).
function continuationModel(chat) {
  const provider = chat.provider || 'claude';
  let model = chat.model;
  let effort = chat.effort;
  try {
    const models = require('./models');
    if (!model || !models.isAllowedModel(provider, model)) {
      const family = provider === 'claude' ? [models.CLAUDE_ALIASES.find(alias => String(model).includes(alias)), 'sonnet'] : [];
      model = family.find(id => models.isAllowedModel(provider, id)) || models.defaultModel(provider);
      effort = undefined;
    }
    const efforts = models.effortsFor(provider, model) || [];
    if (efforts.length && !efforts.includes(effort)) effort = models.defaultEffort(provider, model) || efforts[0];
  } catch (e) {}
  return { model, effort };
}

function loadState() {
  try {
    const value = JSON.parse(fs.readFileSync(_stateFile(), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (e) { return {}; }
}
function saveState(value) {
  try {
    const file = _stateFile();
    fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2));
    fs.renameSync(file + '.tmp', file);
  } catch (e) {
    // A silently-failing save would defeat the once-per-session guard (re-inject every idle tick).
    // Stay fail-soft, but surface it so a broken guard is diagnosable. (Review panel MINOR.)
    try { fs.appendFileSync(path.join(stateDir(), 'error.log'), new Date().toISOString() + ' autowrap saveState ' + ((e && e.message) || e) + '\n'); } catch (_) {}
  }
}
// A screen that cannot be read, or tells nothing, counts as "agents working".
function agentsOnScreen(read) {
  try { return require('./pane-segments').agentsListed(read()) !== false; }
  catch (_) { return true; }
}
function realDeps() {
  const chats = require('./chats.js');
  const transcript = require('./transcript.js');
  // sendInput is injected by the server: it must carry the permission-dialog guard.
  return {
    createChat: chats.createChat,
    listChats: chats.listChats,
    readTranscript: transcript.readTranscript,
    agentsWorking: name => agentsOnScreen(() => chats.screen(name, 1)),
  };
}

function tick(sessions, deps, now, restartHermes) {
  const config = readConfig();
  const io = deps || realDeps();
  const clock = typeof now === 'function' ? now() : (typeof now === 'number' ? now : Date.now());
  const current = Array.isArray(sessions) ? sessions : [];
  const present = new Set(current.map(s => s && s.sessionId).filter(Boolean));
  const state = loadState();
  let changed = false;

  for (const id of Object.keys(state)) {
    if (!present.has(id)) { delete state[id]; changed = true; }
    else if (restartExpired(state[id], clock)) {
      state[id] = { ...state[id], phase: 'restart-refused', reason: 'restart expired; check for an existing continuation before wrapping again' };
      changed = true;
    }
  }

  for (const s of current) {
    if (!s || !s.sessionId) continue;
    // The wrap/restart protocol is implemented with Claude Code prompts/settings. Other providers may
    // expose context percentages for the passive UI warning, but must never enter this relaunch flow.
    if ((s.provider || 'claude') !== 'claude') continue;
    const existing = state[s.sessionId];
    // Agents can outlive the main turn: a chat is free to type into then, but not to wrap or replace.
    const agentsWorking = () => !!s.liveAgents?.length || !!io.agentsWorking?.(s.chatName);
    // Safety-critical: injection is permitted only at the explicit idle REPL state.
    if (!existing && config.enabled && s.chatName && s.context && s.context.pct >= config.thresholdPct && s.state === 'idle' && !agentsWorking()) {
      try {
        io.sendInput(s.chatName, WRAP_MSG);
        state[s.sessionId] = { phase: 'wrapped', wrappedAt: clock };
        changed = true;
      } catch (e) {}
      // A continuation requires a later tick/idle observation, never the same tick as wrapping.
      continue;
    }
    if (!config.autoRestart || !existing || existing.phase !== 'wrapped' || s.state !== 'idle') continue;
    try {
      const text = io.readTranscript(s.transcriptPath || '');
      // WRAP_MSG itself contains a literal <RESUME>…</RESUME> EXAMPLE and is rendered back as a user
      // turn in the transcript. Strip every occurrence of it before matching so extraction can only
      // pick up Claude's OWN emitted block — otherwise a wrap where Claude emits no real resume block
      // would "restart" with the placeholder text `your resume prompt here`. (Review panel MAJOR.)
      const cleaned = String(text || '').split(WRAP_MSG).join('');
      const matches = [...cleaned.matchAll(/<RESUME>([\s\S]+?)<\/RESUME>/g)];
      if (!matches.length) continue;
      const resume = matches[matches.length - 1][1].trim();
      if (!resume || agentsWorking()) continue;
      const chat = (io.listChats() || []).find(c => c.name === s.chatName);
      if (!chat) continue;
      const opts = {
        title: '(cont) ' + chat.title,
        prompt: resume,
        ...continuationModel(chat),
        cwd: chat.cwd,
        profile: chat.profile,
      };
      if (chat.provider) opts.provider = chat.provider;
      if (chat.createdBy) opts.createdBy = chat.createdBy;
      if (chat.createdBy?.scope === 'hermes') {
        // Reserve the state before asynchronous policy/ledger work so later ticks cannot duplicate it.
        existing.phase = 'restarting';
        existing.restartingAt = clock;
        changed = true;
        Promise.resolve().then(() => {
          if (!restartHermes) throw new Error('Hermes continuation handler unavailable');
          return restartHermes(chat, opts);
        }).then(() => complete('restarted'), error => complete(error.chat ? 'restarted' : 'restart-refused', error.chat ? 'started, first prompt not delivered: ' + error.message : error.message));
        function complete(phase, reason) {
          const latest = loadState();
          if (latest[s.sessionId]?.phase !== 'restarting' || latest[s.sessionId].wrappedAt !== existing.wrappedAt) return;
          latest[s.sessionId] = { ...latest[s.sessionId], phase, ...(reason ? { reason } : {}) };
          saveState(latest);
        }
        continue;
      }
      io.createChat(opts, () => {});
      existing.phase = 'restarted';
      changed = true;
    } catch (e) {}
  }
  if (changed) saveState(state);
  return state;
}

// Manual wraps (POST /wrap) go through here so they share the same per-session state machine as
// auto-injection: tick() sees phase 'wrapped' and (a) never injects WRAP_MSG a second time, and
// (b) lets autoRestart continue the session from its <RESUME> block. Re-marking an already
// wrapped/restarted session is intentional — the operator asked for a fresh wrap, and extraction
// always takes the LAST resume block in the transcript.
function restartExpired(entry, clock) {
  return entry?.phase === 'restarting' && clock - (entry.restartingAt ?? entry.wrappedAt ?? 0) > 10 * 60 * 1000;
}
function markWrapped(sessionId, now) {
  if (!sessionId) return;
  const state = loadState();
  if (state[sessionId]?.phase === 'restarting' && !restartExpired(state[sessionId], typeof now === 'number' ? now : Date.now())) return;
  state[sessionId] = { phase: 'wrapped', wrappedAt: typeof now === 'number' ? now : Date.now() };
  saveState(state);
}

module.exports = { tick, agentsOnScreen, realDeps, readConfig, markWrapped, WRAP_MSG, _stateFile, _continuationModel: continuationModel };
