#!/usr/bin/env node
// session-hook.js — maintains sessions/<session_id>.json from Claude Code lifecycle hooks.
// Fed by: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, Notification, Stop,
// SubagentStart, SubagentStop, SessionEnd. Never blocks: always exits 0, fast.
const fs = require('fs');
const path = require('path');

const DIR = process.env.COCKPIT_DIR || __dirname;
const SESSIONS_DIR = path.join(DIR, 'sessions');
const THROTTLE_MS = 5000;
const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
// Lifecycle append/lock machinery loads after the activity throttle; tool evidence does not.
const LIFECYCLE = new Set(['SessionStart', 'UserPromptSubmit', 'Stop', 'Notification', 'SessionEnd']);
const EVENTS = new Set([...LIFECYCLE, 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop']);

function readSession(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return {}; }
}

// A background agent's events carry the parent's session_id plus its own agent_id; agent_type alone can
// be the main thread of an --agent session.
const agentTool = data => !!data.agent_id && ['PostToolUse', 'PostToolUseFailure'].includes(data.hook_event_name);
// Its tool use says nothing about the main turn, but it may have ended a prompt: the screen tells, except
// outside Cockpit, where none can be read.
function applyAgentTool(s) {
  s.state ||= 'running';
  if (s.state !== 'needs_you' || holdPrompt(s)) return;
  s.state = turnFinished(s) ? 'idle' : 'running';
  s.needsYou = null;
}
const turnFinished = s => count(s.promptCount) > 0 && count(s.finishedPromptCount) >= count(s.promptCount);
// Leaves an open prompt of a Cockpit chat to the server's look at the screen.
function holdPrompt(s) {
  if (s.state !== 'needs_you' || !s.chatName) return false;
  s.needsYou = { ...s.needsYou, held: true };
  return true;
}
// Whether agents still run, as Claude reports it on some events; undefined on the others. The list on an
// agent's own end still names that agent.
function reportedAgents(data) {
  return Array.isArray(data.background_tasks) ? data.background_tasks.some(task => task?.type === 'subagent' && !(data.hook_event_name === 'SubagentStop' && task.id === data.agent_id)) : undefined;
}
// No hook event names the prompt it ends. While agents run, a main-thread event (even a new turn, which an
// agent's end starts by itself) may come while an agent's prompt is open: in a Cockpit chat that prompt then
// stays until the server sees the screen without it (settlePrompts in server.js).
function moveOn(s, state) {
  const agentsRun = count(s.subagents) > 0 || !!s.needsYou?.held || !!s.agentsReport?.running;
  if (agentsRun && holdPrompt(s)) return;
  s.state = state;
  s.needsYou = null;
}

// /clear starts a new session at an idle prompt; a compaction keeps whatever the turn was doing
// (a typed /compact leaves Claude idle, an automatic one runs inside a turn). Fires no Stop either way.
function startState(data, previous) {
  if (data.source === 'clear') return 'idle';
  return data.source === 'compact' && ['idle', 'running'].includes(previous) ? previous : 'running';
}

function mergeSession(s, latest, data) {
  const evt = data.hook_event_name;
  if (agentTool(data) || count(latest.lastActivityAt) > count(s.lastActivityAt)) {
    s.state = latest.state;
    s.needsYou = latest.needsYou;
  }
  for (const key of ['promptCount', 'finishedPromptCount', 'lastActivityAt', 'lastPromptAt']) {
    if (s[key] !== undefined || latest[key] !== undefined) s[key] = Math.max(count(s[key]), count(latest[key]));
  }
  if (count(latest.agentsReport?.at) > count(s.agentsReport?.at)) s.agentsReport = latest.agentsReport;
  // Reapply this event to the latest snapshot, including the unlocked timeout
  // path. Counters remain best-effort; durable turn evidence lives in prompts.
  if (evt === 'UserPromptSubmit') s.promptCount = count(latest.promptCount) + 1;
  if (agentTool(data)) applyAgentTool(s);
  if (evt === 'SessionStart') {
    delete s.endedAt;
    delete s.agentsReport;
    s.state = startState(data, latest.state);
    s.needsYou = null;
  } else if (latest.state === 'ended' || latest.endedAt || s.endedAt) {
    s.state = 'ended';
    s.endedAt = Math.max(count(latest.endedAt), count(s.endedAt));
    s.needsYou = null;
    s.agents = [];
    s.subagents = 0;
    delete s.agentsReport;
  }
  return s;
}

function resolveClient(cwd, dir) {
  if (!cwd) return 'unknown';
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    for (const [needle, name] of Object.entries(cfg.clientMap || {})) {
      if (cwd.toLowerCase().includes(needle.toLowerCase())) return name;
    }
  } catch (e) {}
  return path.basename(cwd) || 'unknown';
}

// Only an event that would change nothing but timestamps may be skipped.
function throttled(s, data, now) {
  if (!s.lastActivityAt || now - s.lastActivityAt >= THROTTLE_MS) return false;
  return agentTool(data) ? s.state !== 'needs_you' || !!s.needsYou?.held : s.state === 'running' && s.lastTool === data.tool_name;
}

function main() {
  const data = JSON.parse(fs.readFileSync(0, 'utf8'));
  const id = data.session_id;
  const evt = data.hook_event_name;
  // typeof check first: RegExp.test() stringifies its argument, so test(undefined) matches the
  // literal "undefined" and a payload with NO session_id would write an `undefined.json` phantom.
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id) || !evt) process.exit(0);

  if (!EVENTS.has(evt)) return;
  const file = path.join(SESSIONS_DIR, id + '.json');
  const now = Date.now();
  // Match records must survive the activity throttle and lost snapshot writes.
  require('./hook-evidence').appendEvidence(file, data, now);
  if (evt === 'PreToolUse') return;
  const initial = readSession(file);
  if (evt === 'PostToolUse' && throttled(initial, data, now)) return;

  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  let turn;
  if (LIFECYCLE.has(evt)) {
    const { appendCompletion, appendPrompt, lastPrompt, migrateCompletions, cleanupOld } = require('./session-completions');
    // Appends never wait for the state lock. A failed or stale JSON replacement
    // cannot erase evidence of a submission or its completed turn.
    migrateCompletions(file, initial);
    if (evt === 'SessionStart' || evt === 'SessionEnd') appendCompletion(file, {
      type: evt === 'SessionStart' ? 'started' : 'ended',
      id: 'lifecycle-' + process.pid + '-' + process.hrtime.bigint(), at: now,
    });
    if (evt === 'UserPromptSubmit' || evt === 'SessionStart') {
      turn = { id: (evt === 'SessionStart' ? 'start-' : 'prompt-') + process.pid + '-' + process.hrtime.bigint(), at: now };
      appendPrompt(file, turn);
    } else if (evt === 'Stop') {
      turn = lastPrompt(file);
      if (!turn && (initial.promptId || count(initial.promptCount) > count(initial.finishedPromptCount))) {
        turn = { id: initial.promptId || 'legacy-' + initial.promptCount, at: initial.lastPromptAt || now };
      }
      if (turn?.id.startsWith('start-')) turn = null;
      if (turn && initial.finishedPromptId !== turn.id) appendCompletion(file, {
        id: 'turn-' + turn.id, at: now,
        lastAssistant: typeof data.last_assistant_message === 'string' ? data.last_assistant_message : null,
      });
      // Repeated Stop with an unchanged idle snapshot needs neither lock nor write.
      if ((!turn || initial.finishedPromptId === turn.id) && initial.completionLog
          && initial.state === 'idle' && !initial.needsYou
          && (reportedAgents(data) ?? !!initial.agentsReport?.running) === !!initial.agentsReport?.running) return;
    }
    if (evt === 'SessionStart') cleanupOld(SESSIONS_DIR, now, file);
  }
  updateSession(file, data, turn, now);
}

function updateSession(file, data, turn, now) {
  const { session_id: id, hook_event_name: evt } = data;
  let s = readSession(file);
  if (LIFECYCLE.has(evt)) {
    delete s.completions;
    delete s.completionSeq;
    delete s.finishedSeq;
    delete s.lastAssistant;
    s.completionLog = true;
  }

  s.sessionId = id;
  // The hook is spawned by the Claude process itself, so ppid IS the Claude CLI's PID —
  // recorded so the cockpit's save-&-kill can terminate uncontrolled terminal sessions.
  if (process.ppid > 1) s.pid = process.ppid;
  if (data.cwd) s.cwd = data.cwd;
  if (data.transcript_path) s.transcriptPath = data.transcript_path;
  s.client = resolveClient(s.cwd, DIR);
  // New controlled chats export CK_CHAT=<name> (chats.js `-e`); the hook, a child of the Claude
  // process, inherits it. Cheap env read — safe to do on every event. (The tmux-name fallback for
  // marker-less chats runs later, AFTER the early-exit paths — see deriveChatNameFromTmux below.)
  if (process.env.CK_CHAT) s.chatName = String(process.env.CK_CHAT).slice(0, 44);

  const running = reportedAgents(data);
  if (running !== undefined) s.agentsReport = { at: now, running };

  switch (evt) {
    case 'SessionStart':
      if (!s.startedAt) s.startedAt = now;
      if (data.model) s.model = data.model;
      s.state = startState(data, s.state);
      s.needsYou = null;
      delete s.endedAt;
      break;
    case 'UserPromptSubmit': {
      moveOn(s, 'running');
      // Durable prompt-cycle evidence for the Hermes observer, including turns that
      // start and finish between two server polls.
      s.promptCount = (Number.isSafeInteger(s.promptCount) ? s.promptCount : 0) + 1;
      s.promptId = turn.id;
      s.lastPromptAt = turn.at;
      const prompt = String(data.prompt || data.prompt_text || '').slice(0, 140);
      if (prompt) s.lastPrompt = prompt;
      break;
    }
    case 'PostToolUseFailure':
    case 'PostToolUse':
      if (throttled(s, data, now)) return;
      // A permission-dialog approval doesn't fire UserPromptSubmit; the next
      // tool use proves the session is unblocked, so it also clears needs_you.
      // A background agent's tool use is judged in mergeSession, on the newest state.
      if (!agentTool(data)) moveOn(s, 'running');
      s.lastTool = data.tool_name || s.lastTool;
      break;
    case 'Notification':
      s.lastNotification = {
        at: now,
        notification_type: String(data.notification_type || ''),
        message: String(data.message || data.notification_type || data.title || 'needs attention').slice(0, 200),
      };
      if (['permission_prompt', 'elicitation_dialog'].includes(s.lastNotification.notification_type)) {
        s.state = 'needs_you';
        s.needsYou = s.lastNotification;
      }
      break;
    case 'Stop':
      if (turn) {
        s.finishedPromptCount = s.promptCount;
        s.finishedPromptId = turn.id;
        s.finishedAt = now;
      }
      moveOn(s, 'idle');
      break;
    case 'SubagentStart':
      // agent_id/agent_type come from the subagent context (session_id here is the PARENT).
      s.subagents = (s.subagents || 0) + 1;
      s.agents = s.agents || [];
      if (data.agent_id && !s.agents.some(a => a.id === data.agent_id)) {
        s.agents.push({ id: data.agent_id, type: String(data.agent_type || 'agent').slice(0, 40), at: now });
      }
      s.agents = s.agents.slice(-12);
      break;
    case 'SubagentStop':
      s.subagents = Math.max(0, (s.subagents || 0) - 1);
      holdPrompt(s);
      if (data.agent_id) s.agents = (s.agents || []).filter(a => a.id !== data.agent_id);
      // self-heal: if an id was ever missing, keep the list from out-growing the live count.
      // NB: use an explicit 0-case — `[].slice(-0)` returns the WHOLE array, not [].
      if (s.agents && s.agents.length > s.subagents) s.agents = s.subagents > 0 ? s.agents.slice(-s.subagents) : [];
      break;
    case 'SessionEnd':
      s.state = 'ended';
      s.endedAt = now;
      s.agents = [];
      s.subagents = 0;
      break;
    default:
      return;
  }

  // Legacy controlled chats (started before the CK_CHAT marker) still run inside a `ck-*` tmux pane —
  // derive the pane's session name so they link (Full-log + dedup) with no restart. Placed AFTER the
  // switch, so it runs ONLY on events that reach the file-write below: the throttled-PostToolUse and
  // `default` paths already return above, so this tmux call never fires on the hot path and,
  // guarded by the now-persisted `_tmuxTried`, runs at most once per session.
  if (!s.chatName && process.env.TMUX_PANE && !s._tmuxTried) {
    s._tmuxTried = true;
    try {
      const { execFileSync } = require('child_process');
      const tmuxBin = process.env.CK_TMUX_BIN || (fs.existsSync('/opt/homebrew/bin/tmux') ? '/opt/homebrew/bin/tmux' : 'tmux');
      const nm = execFileSync(tmuxBin, ['display-message', '-p', '-t', process.env.TMUX_PANE, '#S'],
        { encoding: 'utf8', timeout: parseInt(process.env.CK_TMUX_TIMEOUT, 10) || 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (/^ck-[a-z0-9-]{1,40}$/.test(nm)) s.chatName = nm;
    } catch (e) {}
  }

  // A new/resumed session owns this pane now. Retire unmatched calls from
  // interrupted predecessors too; their journals must not outlive the handover.
  if (evt === 'SessionStart' && s.chatName) {
    for (const entry of fs.readdirSync(SESSIONS_DIR)) {
      if (!/^[A-Za-z0-9_-]{1,100}\.json$/.test(entry)) continue;
      try {
        const previousFile = path.join(SESSIONS_DIR, entry);
        if (previousFile === file) continue;
        const previous = readSession(previousFile);
        if (previous.chatName === s.chatName && (previous.lastActivityAt || 0) <= now) {
          require('./hook-evidence').appendEvidence(previousFile, { hook_event_name: 'SessionStart' }, now, { nonblocking: true });
        }
      } catch (_) { /* A broken predecessor must not prevent this session's write. */ }
    }
  }

  s.lastActivityAt = now;
  // Lock only the final state merge/write, never appends, config or tmux lookup.
  const release = LIFECYCLE.has(evt) ? require('./session-completions').lockSession(file) : null;
  try {
    // A timed-out contender can have written while this process held the lock.
    // Best-effort state merge only; completion appends cannot be overwritten here.
    s = mergeSession(s, readSession(file), data);
    const tmpFile = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(s), { mode: 0o600 });
    fs.chmodSync(tmpFile, 0o600);
    fs.renameSync(tmpFile, file);
  } finally {
    release?.();
  }
}

try {
  main();
} catch (e) {
  // never block Claude
}
process.exit(0);
