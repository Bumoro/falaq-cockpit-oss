#!/usr/bin/env node
// chats.js — tmux-managed AI CLI chats for the Falaq Cockpit.
// Zero dependencies. Registry in chats.json (atomic writes).
// Security: tmux always via execFileSync arg arrays; names/models/efforts/keys allowlisted.
const { execFileSync, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { stripVTControlCharacters } = require('node:util');

const NAME_RE = /^ck-[a-z0-9-]{1,40}$/;
const PROVIDERS = new Set(['claude', 'codex', 'ollama', 'agy']);
// Model/effort allowlists come from the background-refreshed registry (src/models.js), which always
// serves a non-empty fallback catalog even when cold. Required lazily so a registry load problem can
// never break requiring chats.js itself.
let modelsModule = null;
function modelsReg() { return modelsModule || (modelsModule = require('./models')); }
// Hard safety floor, independent of the registry: every claude/codex/agy model id and every effort
// that can reach the tmux command string must match this (rejects `[1m]` suffixes, `;`, `$(`, spaces).
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function isSafeId(id) { return typeof id === 'string' && SAFE_ID_RE.test(id); }
// Ollama ids may be namespaced (`library/model:tag`); any `.`/`..` path segment is rejected.
const OLLAMA_MODEL_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*(?::[A-Za-z0-9._-]+)?$/;
function isOllamaModelId(id) {
  const s = String(id || '');
  if (s.length > 200 || !OLLAMA_MODEL_RE.test(s)) return false;
  return !s.split(/[\/:]/).some(seg => seg === '.' || seg === '..');
}
// Providers whose CLI takes no effort (agy/ollama): the server ignores effort, but still only stores
// a known value (or none) so the registry/UI never persist arbitrary strings.
const LEGACY_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
// The ONE model/effort check used by validate(), the dispatch profile and the nondev profile.
function validateModelEffort(provider, model, effort) {
  if (!PROVIDERS.has(provider)) return 'invalid provider';
  const reg = modelsReg();
  if (provider === 'ollama') {
    if (!isOllamaModelId(model) || !reg.isAllowedModel('ollama', model)) return 'invalid model';
  } else if (!isSafeId(model) || !reg.isAllowedModel(provider, model)) return 'invalid model';
  const efforts = reg.effortsFor(provider, model) || [];
  if (!efforts.length) {
    if (effort === undefined || effort === null || effort === '') return null;
    return LEGACY_EFFORTS.has(effort) ? null : 'invalid effort';
  }
  if (!isSafeId(effort) || !efforts.includes(effort)) return 'invalid effort';
  return null;
}
const SPECIAL_KEYS = { enter: 'Enter', esc: 'Escape', up: 'Up', down: 'Down', tab: 'Tab' };
const CHAR_KEYS = /^[yn1-9]$/;
// Full keyboard passthrough (the chat panel forwards real keydowns): an optional stack of
// C-/M-/S- modifiers followed by a named key OR a single printable char (0x21-0x7E). Everything
// goes to tmux via execFileSync argv, so a rejected/odd value is at worst a no-op keystroke —
// never shell injection. Literal typed text goes through the `text` path with `send-keys -l`.
const TERM_KEY_RE = /^(C-|M-|S-){0,3}(Enter|Escape|Tab|BSpace|Space|Up|Down|Left|Right|Home|End|PageUp|PageDown|IC|DC|F[1-9]|F1[0-2]|[!-~])$/;
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_PASTE_BYTES = 32 * 1024;
const MAX_INPUT_CHARS = 4000;
const LIVE_SESSIONS_TTL_MS = 1000;
const LIVE_SESSIONS_MAX_STALE_MS = 60000;
const LIVE_SESSIONS_RETRY_MS = 2000;
const LIVE_SESSIONS_MAX_RETRY_MS = 10000;
let liveSessionsCache = { at: -Infinity, names: null };
let liveSessionsInvalidated = false;
let liveSessionsRetryAt = -Infinity, liveSessionsRetryDelay = 0;
let liveSessionsRefresh = null, liveSessionsGeneration = 0;

function keptLiveSessions(now) {
  return now - liveSessionsCache.at < LIVE_SESSIONS_MAX_STALE_MS ? liveSessionsCache.names : null;
}

function stateDir() { return process.env.COCKPIT_DIR || __dirname; }
function chatsFile() { return path.join(stateDir(), 'chats.json'); }
function nondevProfilePath() { return path.join(stateDir(), 'nondev-profile.json'); }
function dispatchProfilePath() { return path.join(stateDir(), 'dispatch-profile.json.template'); }
function shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
// Non-dev workspaces + generated per-session profiles live OUTSIDE ~/.claude and the repo (default
// ~/.cockpit-nondev), so the profile's Write deny floors for those trees never overlap the workspace
// the non-dev is allowed to write. Overridable for tests.
function nondevRoot() { return process.env.CK_NONDEV_ROOT || path.join(os.homedir(), '.cockpit-nondev'); }
function dispatchRoot() { return process.env.CK_DISPATCH_ROOT || path.join(os.homedir(), '.cockpit-dispatch'); }
// Codex can leave the queue hint on an unsubmitted first draft while MCP starts.
function codexLaunchDraft(parts, chat) {
  const { codexQueueFooter, codexModelFooter, visibleRow } = require('./pane-segments');
  const footer = parts.footer.map(visibleRow);
  if (parts.status.length || parts.dialog || footer.length !== 2 ||
      !codexModelFooter(footer[0]) || !codexQueueFooter(footer[1])) return false;
  const above = parts.transcript.map(visibleRow).join('\n');
  return /OpenAI Codex \(v[\d.]+\)/.test(above) &&
    !/^\s*(?:[›❯•◦]|>(?!_))|esc to interrupt|Hooks need review|Trust this folder|Update now/im.test(above) &&
    !require('./codex-rollout').hasRun(chat);
}
function codexLaunchRoot() { return process.env.CK_CODEX_LAUNCH_ROOT || path.join(os.homedir(), '.cockpit-codex'); }
function tmuxBin() {
  if (process.env.CK_TMUX_BIN) return process.env.CK_TMUX_BIN;
  return fs.existsSync('/opt/homebrew/bin/tmux') ? '/opt/homebrew/bin/tmux' : 'tmux';
}
function tmux(args, opts) { return execFileSync(tmuxBin(), args, { encoding: 'utf8', ...opts }); }
// Async twin for the hot terminal paths (/screen, /cursor, /frame, /term): a sync spawn there freezes
// the whole server (every poll, every tab) for as long as tmux takes under load.
function tmuxAsync(args, { timeout = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(tmuxBin(), args, { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => err ? reject(err) : resolve(stdout));
  });
}
// Only a confirmed absent server means no live chats. Timeouts, permission errors and spawn
// failures are unknown.
function noTmuxServer({ status, signal, timedOut, stderr }) {
  return status === 1 && !signal && !timedOut &&
    /no server running|error connecting to [^\r\n]+\(No such file or directory\)/.test(String(stderr || ''));
}
function recordLiveSessions(names) {
  // Start the TTL after the subprocess returns; under load the tmux invocation
  // itself can consume a meaningful part of the cache window.
  liveSessionsCache = { at: Date.now(), names };
  liveSessionsInvalidated = false;
  liveSessionsRetryAt = -Infinity;
  liveSessionsRetryDelay = 0;
  return names;
}
function recordLiveSessionsFailure() {
  // Back off from when the failed probe finished, so rapid callers cannot each spawn another probe.
  liveSessionsRetryDelay = Math.min(LIVE_SESSIONS_MAX_RETRY_MS,
    liveSessionsRetryDelay ? liveSessionsRetryDelay * 2 : LIVE_SESSIONS_RETRY_MS);
  const finishedAt = Date.now();
  liveSessionsRetryAt = finishedAt + liveSessionsRetryDelay;
  return keptLiveSessions(finishedAt);
}
const LIST_SESSIONS = ['list-sessions', '-F', '#{session_name}'];
const sessionSet = stdout => new Set(String(stdout).split(/\r?\n/).filter(Boolean));
function probeLiveSessionsSync() {
  liveSessionsGeneration++;
  try {
    return recordLiveSessions(sessionSet(tmux(LIST_SESSIONS, { timeout: 1500, stdio: ['ignore', 'pipe', 'pipe'] })));
  } catch (e) {
    return noTmuxServer({ status: e.status, signal: e.signal, timedOut: e.code === 'ETIMEDOUT', stderr: e.stderr })
      ? recordLiveSessions(new Set()) : recordLiveSessionsFailure();
  }
}
// Single-flight async probe. A sample started before a launch, kill or synchronous probe is older
// than what those recorded, so it is discarded; a new one is taken only if the cache is still
// invalidated and not in failure backoff.
function refreshLiveSessions() {
  if (liveSessionsRefresh) return liveSessionsRefresh;
  const generation = liveSessionsGeneration;
  liveSessionsRefresh = new Promise(resolve => {
    execFile(tmuxBin(), LIST_SESSIONS, { encoding: 'utf8', timeout: 1500 }, (err, stdout, stderr) => {
      liveSessionsRefresh = null;
      if (generation !== liveSessionsGeneration) {
        return resolve(liveSessionsInvalidated && Date.now() >= liveSessionsRetryAt
          ? refreshLiveSessions() : keptLiveSessions(Date.now()));
      }
      if (!err) return resolve(recordLiveSessions(sessionSet(stdout)));
      const status = typeof err.code === 'number' ? err.code : null;
      resolve(noTmuxServer({ status, signal: err.signal, timedOut: err.killed, stderr })
        ? recordLiveSessions(new Set()) : recordLiveSessionsFailure());
    });
  });
  return liveSessionsRefresh;
}
// `fresh` callers (resume, approval and save-kill liveness) block on a sync probe because they act
// on the answer; everyone else gets the last sample while it refreshes off the event loop.
function liveSessionNames({ fresh = false } = {}) {
  const now = Date.now();
  // Fresh readers and launch/kill invalidation must also respect failure backoff.
  if (now < liveSessionsRetryAt) return keptLiveSessions(now);
  if (!liveSessionsInvalidated && now >= liveSessionsCache.at && now - liveSessionsCache.at < LIVE_SESSIONS_TTL_MS) {
    return liveSessionsCache.names;
  }
  if (fresh) return probeLiveSessionsSync();
  refreshLiveSessions();
  return keptLiveSessions(now);
}
function invalidateLiveSessions() {
  // Preserve the successful sample's age as well as its names.
  liveSessionsInvalidated = true;
  liveSessionsGeneration++;
}

// Paths embedded in permission globs must remain literals after substitution.
function safePath(value, label, profile) {
  const stripped = String(value || '').replace(/^\/+/, '');
  if (!stripped || /[*?[\]{}()!@+|^"\\\x00-\x1f]/.test(stripped)) throw new Error('unsafe ' + label + ' path (glob/JSON metacharacter) while resolving ' + profile + ' profile');
  return stripped;
}

// Edit(path) covers Write too; Write(path) itself is inert in Claude Code.
// These are a forgery floor, not OS isolation: same-user processes/interpreters can bypass it.
function evidenceDenyRules(root = stateDir()) {
  const roots = new Set([path.resolve(root)]);
  try { roots.add(fs.realpathSync(root)); } catch (_) {}
  return [...roots].flatMap(dir => {
    const sessions = '/' + safePath(path.join(dir, 'sessions'), 'sessions', 'evidence');
    return ['Edit(/' + sessions + '/**)', 'Bash(*' + sessions + '*)'];
  });
}
function devEvidenceSettings() {
  return ' --settings ' + shq(JSON.stringify({ permissions: { deny: evidenceDenyRules() } }));
}

// Generates the per-session dispatch permission profile. IMPORTANT — this validates TEMPLATE INTEGRITY
// (no tampering, all placeholders resolved, critical denies present), NOT confinement. The profile is
// DEFENSE-IN-DEPTH, not a sandbox: a dispatched coding session has allow-listed interpreters (python3/node)
// and file tools that can read secrets, reach the network, and write outside the worktree via subprocess —
// the real boundary for unattended runs is OS-level (dedicated low-priv user, secret-free $HOME, egress
// firewall, read-only parent repo). Dispatch ships enabled:false; enabling it requires that OS isolation.
function buildDispatchProfile({ home, mirror, cockpit, worktree }) {
  const tmpl = dispatchProfilePath();
  let text;
  try { text = fs.readFileSync(tmpl, 'utf8'); }
  catch (e) { throw new Error('dispatch profile template missing/invalid at ' + tmpl); }
  try {
    text = text
      .replace(/__HOME__/g, safePath(home, 'home', 'dispatch'))
      .replace(/__MIRROR__/g, safePath(mirror, 'mirror', 'dispatch'))
      .replace(/__COCKPIT__/g, safePath(cockpit, 'cockpit', 'dispatch'))
      .replace(/__WORKTREE__/g, safePath(worktree, 'worktree', 'dispatch'));
    const base = JSON.parse(text);
    // Edit(...) not Write(...) — a Write(path) rule is never matched by the file permission checks and
    // only emits a startup warning; Edit(path) covers every file-editing tool. See nondev guard below.
    const requiredDeny = ['Bash(git push:*)', 'Bash(gh pr merge:*)', 'Bash(gh api:*)', 'Bash(vercel:*)', 'Bash(sudo:*)', 'Bash(curl:*)', 'Bash(git diff:*)', 'Edit(**/.claude/**)'];
    const deny = new Set(base && base.permissions && Array.isArray(base.permissions.deny) ? base.permissions.deny : []);
    const allow = base && base.permissions && Array.isArray(base.permissions.allow) ? base.permissions.allow : [];
    if (!base || !base.permissions || base.permissions.defaultMode !== 'default' ||
        allow.includes('Bash(*)') || allow.includes('Bash(git:*)') || allow.includes('Write') || allow.includes('Edit') ||
        !requiredDeny.every(rule => deny.has(rule)) || /__.*?__/.test(JSON.stringify(base))) {
      throw new Error('security validation failed');
    }
    base.permissions.deny.push(...evidenceDenyRules(mirror));
    return base;
  } catch (e) {
    throw new Error('dispatch profile template missing/invalid at ' + tmpl + ': ' + e.message);
  }
}

function loadChats() {
  try {
    const chats = JSON.parse(fs.readFileSync(chatsFile(), 'utf8'));
    return Array.isArray(chats) ? chats.map(c => ({ ...c, provider: c.provider || 'claude' })) : [];
  } catch (e) { return []; }
}
// Strict variant for callers that must distinguish "registry unreadable" from "chat absent"
// (dispatch releases a slot on confirmed absence — a swallowed EACCES/parse error must HOLD).
// A missing file is a confirmed empty registry; anything else propagates.
function loadChatsStrict() {
  let raw;
  try { raw = fs.readFileSync(chatsFile(), 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return []; throw e; }
  const chats = JSON.parse(raw);
  if (!Array.isArray(chats)) throw new Error('chats.json is not an array');
  return chats.map(c => ({ ...c, provider: c.provider || 'claude' }));
}
function saveChats(chats) {
  fs.writeFileSync(chatsFile() + '.tmp', JSON.stringify(chats, null, 2));
  fs.renameSync(chatsFile() + '.tmp', chatsFile());
}
function recordAnswer(name, label, { sessionId, episodeAt, promptId }) {
  const chats = loadChatsStrict();
  const chat = chats.find(c => c.name === name && !c.closed);
  if (!chat) throw new Error('chat not found or not controlled');
  chat.answeredAt = Date.now();
  chat.answeredKind = /^(?:no|deny|denied|reject|decline|cancel)\b/i.test(String(label).trim()) ? 'deny' : 'accept';
  chat.permissionAnswer = { sessionId, episodeAt, promptId, answeredAt: chat.answeredAt, kind: chat.answeredKind };
  saveChats(chats);
  return chat.answeredAt;
}
function reconcileAnswer(name, session) {
  const chats = loadChats();
  const chat = chats.find(c => c.name === name && !c.closed);
  const answer = chat?.permissionAnswer;
  if (chat && (answer || chat.answeredAt) && (!answer ||
    answer.sessionId !== session?.sessionId || answer.episodeAt !== session?.needsYou?.at)) {
    delete chat.permissionAnswer;
    delete chat.answeredAt;
    delete chat.answeredKind;
    delete chat.answeredInputSentAt;
    saveChats(chats);
  }
  return chat;
}
function persistTranscriptPath(name, transcriptPath) {
  if (!NAME_RE.test(name) || !transcriptPath) return false;
  const value = String(transcriptPath);
  // Jail-side sanity check (defense-in-depth): only persist pointers that live under the
  // transcript jail, so a garbage session record can never widen the registry.
  const jail = (process.env.CK_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects')) + path.sep;
  if (!path.resolve(value).startsWith(jail)) return false;
  const chats = loadChats();
  const chat = chats.find(c => c.name === name && !c.closed);
  if (!chat || chat.transcriptPath === value) return false;
  chat.transcriptPath = value;
  saveChats(chats);
  return true;
}
function slugify(title, prefix = 'ck-') {
  if (prefix !== 'ck-' && prefix !== 'ck-h-') throw new Error('invalid namePrefix');
  let base = String(title || 'chat').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'chat';
  if (prefix === 'ck-' && (base === 'h' || base.startsWith('h-'))) base = 'c-' + base;
  let name = prefix + base, i = 2;
  const taken = new Set(loadChats().map(c => c.name));
  while (taken.has(name)) name = prefix + base.slice(0, 20) + '-' + i++;
  if (!NAME_RE.test(name) || (prefix === 'ck-' && (name === 'ck-h' || name.startsWith('ck-h-')))) throw new Error('invalid chat name');
  return name;
}
function deriveTitle(prompt) {
  let text = String(prompt == null ? '' : prompt)
    .replace(/^\s*ultracode\b[\s\p{P}\p{S}]*/iu, '')
    .split(/\r?\n|[.!?](?:\s|$)/, 1)[0]
    .replace(/^\s+|\s+$/g, '')
    .replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
  const filler = /^(?:please|can\s+you|could\s+you|help\s+me|i\s+need\s+to|i\s+want\s+to|let['’]?s|lets|hey|hi|ok|okay|so)\b[\s\p{P}\p{S}]*/iu;
  let previous;
  do {
    previous = text;
    text = text.replace(filler, '').replace(/^[\s\p{P}\p{S}]+/gu, '');
  } while (text && text !== previous);
  text = text.replace(/[\s\p{P}\p{S}]+$/gu, '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const words = text.split(' ').slice(0, 8);
  while (words.length && words.join(' ').length > 80) words.pop();
  return words.join(' ');
}
function sanitizeUploadFilename(filename) {
  // Normalize both separator styles before taking the basename so Windows-looking
  // names cannot become nested paths when the server runs on macOS or Linux.
  const base = path.posix.basename(String(filename || '').replace(/\\/g, '/'));
  return base.replace(/[^A-Za-z0-9._-]/g, '_') || 'paste.png';
}
function saveUpload(uploadStateDir, chatName, filename, dataBase64, now = Date.now()) {
  if (!NAME_RE.test(chatName)) throw new Error('bad name');
  if (typeof dataBase64 !== 'string' || !dataBase64.length) throw new Error('file data is required');
  const data = Buffer.from(dataBase64, 'base64');
  if (!data.length) throw new Error('file data is required');
  if (data.length > MAX_UPLOAD_BYTES) throw new Error('file is larger than 15 MB');
  const dir = path.resolve(uploadStateDir, 'uploads', chatName);
  fs.mkdirSync(dir, { recursive: true });
  const safe = sanitizeUploadFilename(filename);
  let savedPath = path.join(dir, `${now}-${safe}`);
  try {
    fs.writeFileSync(savedPath, data, { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    savedPath = path.join(dir, `${now}-${crypto.randomBytes(4).toString('hex')}-${safe}`);
    fs.writeFileSync(savedPath, data, { flag: 'wx' });
  }
  return savedPath;
}
function validate({ cwd, model, effort, provider = 'claude' }) {
  const modelErr = validateModelEffort(provider, model, effort);
  if (modelErr) return modelErr;
  let real;
  try { real = fs.realpathSync(cwd); } catch (e) { return 'cwd does not exist'; }
  if (!fs.statSync(real).isDirectory()) return 'cwd is not a directory';
  const home = os.homedir();
  if (real !== home && !(real + path.sep).startsWith(home + path.sep)) return 'cwd must be under home';
  return null;
}
function isAlive(name, { fresh = false } = {}) {
  if (fresh) invalidateLiveSessions();
  const registered = loadChats().find(c => c.name === name);
  // A mediated chat is owned by the cockpit process rather than a tmux pane. Its
  // durable registry record is therefore its liveness record.
  if (registered && registered.mediated) return true;
  // Unknown must not authorize callers to declare a chat dead.
  return liveSessionNames({ fresh })?.has(name) ?? true;
}
// Existing public chat responses must not expose launch/recovery bookkeeping.
// Internal consumers that need these fields read loadChatsStrict().
// The user's Codex sandbox wins, and a setting this small reader cannot resolve fails closed (no TOML
// dependency). null: no config or no sandbox_mode anywhere, so Cockpit names workspace-write.
// 'workspace-write' / 'danger-full-access': already writable, keep --add-dir. 'locked': anything else
// (read-only, an unknown value, quoted keys, [[arrays]], multiline strings): no --sandbox, no --add-dir.
const codexHome = () => path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
function codexSandboxMode(home) {
  let raw;
  try { raw = fs.readFileSync(process.env.CK_CODEX_CONFIG || path.join(home, 'config.toml'), 'utf8'); }
  catch (error) { return error?.code === 'ENOENT' ? null : 'locked'; }
  const permissions = /\b(?:default_permissions|permission_profile)\b|^\s*\[\s*["']?permissions\b/;
  // Comments never count: whole-line ones, and anything after a # outside a string.
  const code = raw.split('\n').map(line => {
    let quote = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) { if (c === '\\' && quote === '"') i++; else if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '#') return line.slice(0, i);
    }
    return line;
  });
  // Codex permission profiles decide the sandbox themselves: never add a flag over them.
  if (code.some(line => permissions.test(line))) return 'locked';
  // Multiline strings defeat this line reader: fail closed if either setting is mentioned at all.
  if (/"""|'''/.test(raw)) return raw.includes('sandbox_mode') || raw.split('\n').some(line => permissions.test(line)) ? 'locked' : null;
  if (!code.some(line => line.includes('sandbox_mode'))) return null;
  let table = '', profile = null, read = 0;
  const modes = {};
  for (const line of code) {
    if (/^\s*\[/.test(line)) {
      const header = /^\s*\[([A-Za-z0-9_.-]+)\]\s*$/.exec(line);
      table = header ? header[1] : null; // [[arrays]] and quoted table names are not read
      continue;
    }
    const kv = table === null ? null : /^\s*(sandbox_mode|profile)\s*=\s*"([A-Za-z0-9_-]+)"\s*$/.exec(line);
    if (kv?.[1] === 'sandbox_mode') { modes[table] = kv[2]; read++; }
    else if (kv?.[1] === 'profile' && table === '') { profile = kv[2]; read++; }
  }
  // Every mention of either key must be a line read above; any other form could change the answer.
  if (read !== (code.join('\n').match(/sandbox_mode|^\s*["']?profile["']?\s*=/gm) || []).length) return 'locked';
  const mode = (profile !== null && modes['profiles.' + profile]) || modes[''];
  return ['workspace-write', 'danger-full-access'].includes(mode) ? mode : 'locked';
}
function serializeChat(chat) {
  const { envScrubbed, promptUndeliveredReason, firstPromptRefusals, lastSubmitAt, ...publicChat } = chat;
  // The one reason with no pane text in it: /new tells the user to press Enter in the terminal.
  if ([PROMPT_LEFT_IN_BOX, PROMPT_MAYBE_IN_BOX].includes(promptUndeliveredReason)) publicChat.promptUndeliveredReason = promptUndeliveredReason;
  if (publicChat.createdBy) {
    const { reservationId, ...createdBy } = publicChat.createdBy;
    publicChat.createdBy = createdBy;
  }
  return publicChat;
}
function listChats() {
  const registered = loadChats();
  // Mediated chats never touch tmux. For all other chats, derive liveness from one
  // cached list-sessions snapshot instead of spawning one tmux process per chat.
  const names = registered.some(c => !c.mediated) ? liveSessionNames() : null;
  // Keep the established boolean field on a cold failed probe. An open registry
  // record is presumed live until tmux provides evidence otherwise.
  // A settle loop proves its pane every 500ms (it ends on pane-gone), so a starting chat is never dead.
  return registered.map(c => ({ ...serializeChat(c), alive: c.mediated || settleLoops.has(c.name) ? true : (names?.has(c.name) ?? !c.closed) }));
}
// SGR is input-policy evidence, not just decoration: NO_COLOR erases Claude's
// dim suggested prompt and makes it indistinguishable from a real draft, even
// with capture-pane -e. Preserve attributes for controlled launches and resumes.
// Let the TTY choose styling; FORCE_COLOR would leak ANSI into tool subprocesses.
const CLAUDE_TUI_COMMAND = 'env -u NO_COLOR -u FORCE_COLOR claude';
// Input authorization must read the real pane, so it tolerates a slow capture
// far longer than UI polling does (1.5s); a capture that still fails is a 409,
// never an empty pane (an unseen dialog would take Enter as its default answer).
const INPUT_SCREEN_TIMEOUT_MS = Number(process.env.CK_INPUT_SCREEN_TIMEOUT_MS) > 0
  ? Number(process.env.CK_INPUT_SCREEN_TIMEOUT_MS) : 10000;
// Scrub both the client environment and the pane command: an existing tmux
// server may retain values inherited before Cockpit started.
function chatChildEnv() {
  const env = modelsReg().childEnv();
  delete env.RIPGREP_CONFIG_PATH;
  delete env.GREP_OPTIONS;
  delete env.BASH_ENV;
  delete env.ENV;
  delete env.CLAUDE_CODE_SHELL_PREFIX;
  delete env.CLAUDE_CODE_SHELL;
  delete env.ZDOTDIR;
  delete env.DYLD_INSERT_LIBRARIES;
  delete env.DYLD_LIBRARY_PATH;
  return env;
}
function scrubbedCommand(command) {
  const processLimit = process.platform === 'darwin' || process.platform === 'linux'
    ? 'ck_flag=-Su; ck_nproc=$(ulimit -Su 2>/dev/null) || { ck_flag=-Sp; ck_nproc=$(ulimit -Sp) || exit 1; }; ' +
      'if [ "$ck_nproc" = unlimited ] || [ "$ck_nproc" -gt 1536 ]; then ulimit "$ck_flag" 1536 || exit 1; fi; '
    : '';
  return 'unset CK_LAUNCHD; unset RIPGREP_CONFIG_PATH GREP_OPTIONS BASH_ENV ENV CLAUDE_CODE_SHELL_PREFIX CLAUDE_CODE_SHELL ZDOTDIR DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH; ' + processLimit + command;
}
function inputScreen(name, { joined = false } = {}) {
  try { return screen(name, 200, { timeout: INPUT_SCREEN_TIMEOUT_MS, joined }); }
  catch (_) { throw Object.assign(new Error('pane unavailable'), { status: 409 }); }
}
function screen(name, lines, { timeout = 1500, joined = false } = {}) {
  if (!NAME_RE.test(name)) throw new Error('bad name');
  return tmux(['capture-pane', '-p', '-e', ...(joined ? ['-J'] : []), '-t', '=' + name + ':0', '-S', String(-(lines || 120))], { timeout, stdio: ['ignore', 'pipe', 'ignore'] });
}
function screenAsync(name, lines, { timeout = 1500, joined = false } = {}) {
  if (!NAME_RE.test(name)) return Promise.reject(new Error('bad name'));
  return tmuxAsync(['capture-pane', '-p', '-e', ...(joined ? ['-J'] : []), '-t', '=' + name + ':0', '-S', String(-(lines || 120))], { timeout });
}
function cursorAsync(name) {
  if (!NAME_RE.test(name)) return Promise.reject(new Error('bad name'));
  return tmuxAsync(['display-message', '-p', '-t', '=' + name + ':0', '-F', '#{cursor_y} #{cursor_x} #{pane_height}']).then(s => s.trim());
}
// Screen + cursor from ONE tmux invocation (`;`-chained): half the spawns of /screen + /cursor, and both
// read the same instant, so the caret never lands on a frame it doesn't belong to.
function frameAsync(name, lines = 300) {
  if (!NAME_RE.test(name)) return Promise.reject(new Error('bad name'));
  const t = '=' + name + ':0';
  return tmuxAsync(['capture-pane', '-p', '-e', '-t', t, '-S', String(-lines), ';',
    'display-message', '-p', '-t', t, '-F', '#{cursor_y} #{cursor_x} #{pane_height}']).then(out => {
    const body = out.replace(/\n$/, ''), cut = body.lastIndexOf('\n');
    const last = cut < 0 ? body : body.slice(cut + 1);
    if (!/^\d+ \d+ \d+$/.test(last)) return { screen: out, cursor: '' };
    return { screen: cut < 0 ? '' : body.slice(0, cut + 1), cursor: last };
  });
}
function sendInput(name, text, { beforeEnter, onDraftRefusal, provider, queued = false, deferSubmitRecording = false } = {}) {
  if (!NAME_RE.test(name)) throw new Error('bad name');
  const clean = String(text).replace(/[\r\n]+/g, ' ').slice(0, 4000);
  if (!clean) return;
  // Guarded API input uses a buffer, then the fresh readiness check before Enter.
  // Internal startup/wrap callers retain their existing literal-key delivery.
  refuseWhileCommandTyping(name);
  if (beforeEnter) {
    provider ??= loadChats().find(chat => chat.name === name && !chat.closed)?.provider;
    // Without paste delimiters Codex can absorb the following Enter as a newline.
    const bracketed = provider === 'codex' || provider === 'agy';
    const value = bracketed ? clean.replace(/\t/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '') : clean;
    if (value && provider === 'agy') return withTypingLock(name, async () => {
      beforeEnter();
      bufferedInput(name, value, { onDraftRefusal, provider, bracketed, submit: false });
      // AGY can still show its empty prompt after tmux has pasted. Only retry that read.
      const deadline = Date.now() + 1000;
      while (!guardedEnter(name, () => beforeEnter(value), tmux, Date.now() < deadline)) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!deferSubmitRecording) recordFirstPromptSent(name);
    });
    if (value) bufferedInput(name, value, { beforeEnter, onDraftRefusal, provider, bracketed, allowDraft: queued, deferSubmitRecording });
    return;
  }
  tmux(['send-keys', '-t', '=' + name + ':0', '-l', clean]);
  tmux(['send-keys', '-t', '=' + name + ':0', 'Enter']);
  recordFirstPromptSent(name);
}
// Persist before yielding back to HTTP input checks; hooks and pane redraws lag Enter.
// A submitted follow-up also consumes recovery from the last answered permission.
function recordFirstPromptSent(name) {
  const chats = loadChats();
  const chat = chats.find(c => c.name === name);
  if (chat) {
    const now = Date.now();
    chat.firstPromptSentAt ||= now;
    // Recovery may follow an earlier submit and a later first-prompt failure.
    // Keep only timing evidence, never the operator's submitted text.
    chat.lastSubmitAt = now;
    if (chat.answeredAt) chat.answeredInputSentAt = now;
    saveChats(chats);
  }
}
// Read only the bottom input box, never an earlier submitted prompt in the transcript.
// Keep SGR state across input rows only; transcript styles must not reach the box.
function inputLines(pane) {
  let dim = false, grey = false, uncertain = false;
  const attributes = new Set();
  return String(pane).split('\n').map(raw => {
    let text = '', normal = '';
    // Include unsupported SGR syntax (such as colon parameters), so stripping
    // ANSI cannot silently turn an unknown style into a known placeholder.
    for (const part of raw.split(/(\x1b\[[0-?]*[ -/]*m)/)) {
      if (/^\x1b\[[0-?]*[ -/]*m$/.test(part)) {
        const params = part.slice(2, -1);
        if (!/^(?:\d+(?:;\d+)*)?$/.test(params)) { uncertain = true; continue; }
        const codes = params.split(';').map(Number);
        for (let i = 0; i < codes.length; i++) {
          const c = codes[i];
          if (c === 0) { dim = false; grey = false; uncertain = false; attributes.clear(); }
          else if (c === 2) dim = true;
          else if (c === 22) { dim = false; attributes.delete(1); }
          else if ([1, 3, 4, 7].includes(c)) attributes.add(c);
          else if ([23, 24, 27].includes(c)) attributes.delete(c - 20);
          else if (c === 49) attributes.delete(48);
          else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) attributes.add(48);
          else if (c === 39 || (c >= 30 && c <= 37) || (c >= 90 && c <= 97)) grey = false;
          else if (c === 38 || c === 48) {
            const count = codes[i + 1] === 5 ? 1 : codes[i + 1] === 2 ? 3 : 0;
            const channels = codes.slice(i + 2, i + 2 + count);
            if (!count || channels.length !== count || channels.some(n => n < 0 || n > 255)) {
              uncertain = true;
              break; // Malformed colour channels must not become reset/dim codes.
            }
            if (c === 38) grey = count === 1 ? channels[0] === 244 : channels.every(n => n === 128);
            else attributes.add(48); // Background styling is unverified until SGR 49.
            i += count + 1;
          } else uncertain = true;
        }
      } else {
        const visible = stripVTControlCharacters(part);
        text += visible;
        if (uncertain || attributes.size || (!dim && !grey)) normal += visible;
      }
    }
    return { text, normal };
  });
}
function inputDraft(pane, provider) {
  const { segment, agyDraft } = require('./pane-segments');
  if (provider === 'agy') return agyDraft(pane) ?? '[unparseable input]';
  const { composer } = segment(pane, provider);
  if (!composer) return '[unparseable input]';
  const prefix = /^\s*[❯›]\s?/;
  return inputLines(composer.rows.join('\n')).map((row, i) => {
    const text = i === 0 ? row.text.replace(prefix, '') : row.text;
    const normal = i === 0 ? row.normal.replace(prefix, '') : row.normal;
    // Placeholders and suggestions are empty only with verified ghost styling.
    return !normal.trim() ? '' : text;
  }).join('\n').trim();
}

function pasteInput(name, text, { forceAppend = false, beforeEnter = () => {}, onDraftRefusal, deferSubmitRecording = false } = {}) {
  if (!NAME_RE.test(name)) throw new Error('bad name');
  const chat = loadChats().find(c => c.name === name && !c.closed);
  if (!chat || chat.mediated || !['claude', 'codex'].includes(chat.provider)) {
    throw new Error('paste mode is only available for Claude and Codex chats');
  }
  refuseWhileCommandTyping(name);
  const raw = String(text);
  if (Buffer.byteLength(raw, 'utf8') > MAX_PASTE_BYTES) {
    const error = new Error('too long');
    error.status = 413;
    throw error;
  }
  // Control bytes can terminate bracketed paste or trigger terminal actions.
  const value = raw.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  if (!value) return;
  bufferedInput(name, value, { beforeEnter, onDraftRefusal, provider: chat.provider, bracketed: true, allowDraft: forceAppend, deferSubmitRecording });
}
function bufferedInput(name, value, { beforeEnter, onDraftRefusal, provider, bracketed, allowDraft = false, deferSubmitRecording = false, submit = true }) {
  // Both API modes refuse a draft before loading or inserting any text. Only
  // default-mode UI queue and UI paste's forceAppend opt out; the fresh
  // check before Enter must not reject the text we are about to insert ourselves.
  const draftPane = !allowDraft ? inputScreen(name) : null;
  if (!allowDraft && inputDraft(draftPane, provider)) {
    if (onDraftRefusal) onDraftRefusal(draftPane);
    const error = new Error('draft present');
    error.status = 409;
    throw error;
  }
  const buffer = 'ck-' + crypto.randomBytes(16).toString('hex');
  const file = path.join(os.tmpdir(), buffer + '.paste');
  let loaded = false, created = false;
  try {
    const fd = fs.openSync(file, 'wx', 0o600);
    created = true;
    try { fs.writeFileSync(fd, value); } finally { fs.closeSync(fd); }
    tmux(['load-buffer', '-b', buffer, file]);
    loaded = true;
    tmux(['paste-buffer', '-d', ...(bracketed ? ['-p'] : []), '-b', buffer, '-t', '=' + name + ':0']);
    loaded = false; // -d removes the buffer once pasted.
    if (!submit) return;
    guardedEnter(name, () => beforeEnter(provider === 'codex' && !allowDraft ? value : undefined));
    if (!deferSubmitRecording) recordFirstPromptSent(name);
  } finally {
    // A failed paste must not leave prompt text in the tmux server either.
    if (loaded) { try { tmux(['delete-buffer', '-b', buffer]); } catch (_) {} }
    if (created) { try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  }
}
// Claude's slash-command menu gives Enter to its highlighted item ("/co" runs /copy), so a typed command
// closes the menu with Escape first. Escape right before Enter reads as Alt+Enter, a new line: wait between.
const COMMAND_ESCAPE_GAP_MS = 80;
const commandsTyping = new Set();
function refuseWhileCommandTyping(name) {
  if (commandsTyping.has(name)) throw Object.assign(new Error('busy'), { status: 409, conflict: { error: 'busy', detail: 'command' } });
}
function withTypingLock(name, task) {
  refuseWhileCommandTyping(name);
  commandsTyping.add(name);
  return chainTerm(name, task).finally(() => commandsTyping.delete(name));
}
// settle() runs before the lane and the command lock are released, so nothing else is typed while Claude redraws
// (a /model or /add-dir panel opening after Enter); its result is sendCommand's.
function sendCommand(name, text, { beforeEnter, provider, settle = async () => null }) {
  if (!NAME_RE.test(name)) return Promise.reject(new Error('bad name'));
  return withTypingLock(name, async () => {
    // Keys ahead of it in the lane may have started a turn, or the request may have expired.
    beforeEnter();
    bufferedInput(name, String(text).replace(/\t/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, ''), { beforeEnter, provider, bracketed: false, submit: false });
    guardedEnter(name, beforeEnter, tmux, false, 'Escape');
    await new Promise(resolve => setTimeout(resolve, COMMAND_ESCAPE_GAP_MS));
    // No recordFirstPromptSent: a local command is no turn, so a chat that has had none stays ready for its first.
    guardedEnter(name, beforeEnter);
    return settle();
  });
}
// Both the initial buffered submit and a first-prompt retry recheck immediately
// before Enter. A guard can decline a retry when the latest capture has changed.
function guardedEnter(name, beforeEnter, send = tmux, allowDecline = false, key = 'Enter') {
  try { if (beforeEnter() === false && allowDecline) return false; } catch (error) {
    if (allowDecline && error.conflict?.detail === 'awaiting paste') return false;
    if (error.conflict) error.conflict = { ...error.conflict, detail: 'left in input box' };
    throw error;
  }
  send(['send-keys', '-t', '=' + name + ':0', key]);
  return true;
}
function sendKey(name, key) {
  if (!NAME_RE.test(name)) throw new Error('bad name');
  refuseWhileCommandTyping(name);
  if (SPECIAL_KEYS[key]) tmux(['send-keys', '-t', '=' + name + ':0', SPECIAL_KEYS[key]]);
  else if (CHAR_KEYS.test(key)) tmux(['send-keys', '-t', '=' + name + ':0', '-l', key]);
  else throw new Error('key not allowed');
}
// Term sends are chained per chat: two keystrokes in flight must reach tmux in the order sent.
const termChains = new Map();
// tmux reads an argument ending in ';' as a command separator unless the ';' is escaped,
// and `--` stops a leading '-' from being read as a flag.
const literalArg = value => value.endsWith(';') ? value.slice(0, -1) + '\\;' : value;
function termArgs(name, spec) {
  if (!NAME_RE.test(name)) throw new Error('bad name');
  const t = spec && spec.t, v = spec && spec.v;
  if (t === 'text') {
    const s = String(v == null ? '' : v).slice(0, 8192);
    return s ? ['send-keys', '-t', '=' + name + ':0', '-l', '--', literalArg(s)] : null;
  }
  if (t === 'key') {
    const raw = String(v == null ? '' : v);
    // Terminals ignore C-BSpace; Ctrl+Backspace deletes a word, the same as Option+Backspace.
    const k = /^(?:C-|M-)+BSpace$/.test(raw) && raw.includes('C-') ? 'M-BSpace' : raw;
    if (!TERM_KEY_RE.test(k)) throw new Error('key not allowed');
    return ['send-keys', '-t', '=' + name + ':0', '--', literalArg(k)];
  }
  throw new Error('bad key spec');
}
function sendTermArgs(args, deadline) {
  // A key waiting behind earlier keys must not go out after its tap deadline.
  if (deadline != null && !(Date.now() <= deadline)) throw Object.assign(new Error('request expired'), { expired: true });
  return args ? tmuxAsync(args) : undefined;
}
function chainTerm(name, task) {
  const run = (termChains.get(name) || Promise.resolve()).catch(() => {}).then(task);
  termChains.set(name, run);
  const clear = () => { if (termChains.get(name) === run) termChains.delete(name); };
  run.then(clear, clear);
  return run;
}
// async so a throw in validation (e.g. String(v) on {toString:null}) is a rejection → 400, never a hung request.
async function sendTermKeyAsync(name, spec, { deadline = null } = {}) {
  const args = termArgs(name, spec);
  return chainTerm(name, () => sendTermArgs(args, deadline)).then(() => {});
}
// Runs fn(send) alone on the chat's terminal lane: keys queued before it land first, keys queued
// during it wait until it ends. `send` writes straight to the pane, with the same checks.
function withTermLane(name, fn) {
  if (!NAME_RE.test(name)) return Promise.reject(new Error('bad name'));
  return chainTerm(name, () => fn(async (spec, { deadline = null } = {}) => { await sendTermArgs(termArgs(name, spec), deadline); }));
}
function killChat(name, opts) {
  if (!NAME_RE.test(name)) throw new Error('bad name');
  const chat = loadChats().find(c => c.name === name);
  if (!chat || !chat.mediated) {
    // A settle loop still waiting to type this chat's first prompt must stop now, or it could submit
    // the prompt into a pane the operator just closed (if kill-session failed and the pane lingers).
    try { const cancel = settleLoops.get(name); if (cancel) cancel(); } catch (e) {}
    // tmux kill-session only SIGHUPs the pane process, and Claude Code ignores SIGHUP — live
    // 2026-09-07 six "killed" chats had left six `claude` processes running for 4–7 days (~1.2 GB).
    // Read the pane pid BEFORE kill-session (the session is gone afterwards) and terminate it
    // ourselves. tmux starts each pane as a session/process-group leader, so signalling the group
    // (-pid) also reaches the MCP servers and subagents claude spawned; the bare pid is the fallback.
    // Signal immediately after kill-session, before the pid could be reused.
    const panePids = [];
    try {
      for (const line of String(tmux(['list-panes', '-t', '=' + name, '-F', '#{pane_pid}'])).split('\n')) {
        const pid = parseInt(line.trim(), 10);
        if (pid > 1) panePids.push(pid);
      }
    } catch (e) {}
    try {
      tmux(['kill-session', '-t', '=' + name]);
      liveSessionsCache.names?.delete(name);
    } catch (e) {}
    for (const pid of panePids) {
      try { process.kill(-pid, 'SIGTERM'); } catch (e) {}
      try { process.kill(pid, 'SIGTERM'); } catch (e) {}
    }
    invalidateLiveSessions();
  }
  if (chat && chat.mediated) {
    // Abort any in-flight generation and delete the transcript — a reused slug must
    // start empty, never resurrect (or replay to the model) a dead conversation.
    try { require('./providers/ollama-chat').discard(name); } catch (e) {}
  }
  // Clean up a non-dev chat's per-session workspace + generated profile so nothing persists across
  // sessions. Guard the recursive remove to a cockpit-owned `ws-*` dir under nondevRoot() — never a
  // user cwd or an arbitrary path.
  if (chat && chat.profile === 'nondev') {
    try { if (chat.nondevProfileFile) fs.rmSync(chat.nondevProfileFile, { force: true }); } catch (e) {}
    try {
      const root = nondevRoot();
      if (chat.cwd && chat.cwd.startsWith(root + path.sep) && /\/ws-[^/]+\/?$/.test(chat.cwd)) {
        fs.rmSync(chat.cwd, { recursive: true, force: true });
      }
    } catch (e) {}
  }
  if (chat && chat.profile === 'dispatch') {
    try { if (chat.dispatchProfileFile) fs.rmSync(chat.dispatchProfileFile, { force: true }); } catch (e) {}
    try {
      const root = dispatchRoot();
      if (chat.repo && chat.worktree && chat.worktree.startsWith(root + path.sep) && /\/wt-[^/]+\/?$/.test(chat.worktree)) {
        execFileSync('git', ['-C', chat.repo, 'worktree', 'remove', '--force', chat.worktree], { stdio: 'ignore' });
      }
    } catch (e) {}
  }
  if (chat && chat.provider === 'codex') {
    try {
      const root = codexLaunchRoot();
      if (chat.cwd && chat.cwd.startsWith(root + path.sep) && /\/run-[^/]+\/?$/.test(chat.cwd)) {
        fs.rmSync(chat.cwd, { recursive: true, force: true });
      }
    } catch (e) {}
  }
  // Archive instead of erase: the record (title/provider/closed-at/transcript pointer) powers the
  // Closed-chats history. opts.transcriptPath is captured by the SERVER from the linked session at
  // kill time (this module has no session knowledge). Keep the 50 most recent closed records.
  const remaining = loadChats();
  const idx = remaining.findIndex(c => c.name === name);
  if (idx >= 0) {
    remaining[idx].closed = Date.now();
    if (opts && opts.transcriptPath) remaining[idx].transcriptPath = String(opts.transcriptPath);
    delete remaining[idx].nondevProfileFile;
  }
  const open = remaining.filter(c => !c.closed);
  const closed = remaining.filter(c => c.closed).sort((a, b) => b.closed - a.closed).slice(0, 50);
  saveChats([...open, ...closed]);
}
// Relaunch a registered chat whose tmux pane is gone (a Mac restart kills tmux and every claude in it)
// under the SAME name, cwd, model and effort. With a transcript: `claude --resume <session-id>`, so the
// conversation continues with its full history. Without one but with an undelivered first prompt: a
// fresh launch that types that prompt (the launch that should have happened). Dev Claude chats only —
// safe-mode/dispatch chats depend on per-session profiles and workspaces, so they are re-created.
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const resuming = new Set();
function resumeChat(name, cb) {
  if (!NAME_RE.test(name)) return cb(Object.assign(new Error('bad name'), { status: 400 }));
  const fail = (status, msg) => cb(Object.assign(new Error(msg), { status }));
  const rec = loadChats().find(c => c.name === name && !c.closed);
  if (!rec) return fail(404, 'chat not found');
  if (rec.mediated || rec.provider !== 'claude') return fail(400, 'only Claude chats can be resumed');
  if ((rec.profile || 'dev') !== 'dev') return fail(400, 'safe-mode and dispatch chats cannot be resumed — start a new chat');
  invalidateLiveSessions();
  const liveNames = liveSessionNames({ fresh: true });
  if (liveNames === null) return fail(503, 'chat liveness unavailable; retry resume');
  if (resuming.has(name) || liveNames.has(name)) return fail(409, 'chat is already running');
  if (!isSafeId(rec.model) || !isSafeId(rec.effort)) return fail(400, 'invalid model/effort on record');
  try { if (!fs.statSync(rec.cwd).isDirectory()) throw new Error(); } catch (e) { return fail(400, 'chat folder no longer exists'); }
  let sessionId = null;
  if (rec.transcriptPath) {
    const id = path.basename(String(rec.transcriptPath), '.jsonl');
    if (SESSION_ID_RE.test(id) && fs.existsSync(rec.transcriptPath)) sessionId = id;
  }
  // An undelivered first prompt is still owed even when a transcript exists (the pane can die after
  // claude wrote its transcript but before the REPL was ready) — resume, then type it.
  const firstPrompt = rec.pendingPrompt || null;
  if (!sessionId && !firstPrompt) return fail(400, 'nothing to resume — this chat has no saved conversation');
  let evidenceFlags;
  try { evidenceFlags = devEvidenceSettings(); } catch (e) { return fail(400, e.message); }
  // The provider guard above makes this resume command Claude-only.
  const command = process.env.CK_TEST_CMD ||
    (CLAUDE_TUI_COMMAND + (sessionId ? ' --resume ' + shq(sessionId) : '') + ' --model ' + shq(rec.model) + ' --effort ' + shq(rec.effort) + evidenceFlags);
  resuming.add(name);
  // A settle loop left over from this chat's original launch must not latch onto the new pane.
  try { const cancel = settleLoops.get(name); if (cancel) cancel(); } catch (e) {}
  try {
    tmux(['new-session', '-d', '-s', name, '-c', rec.cwd, '-x', '220', '-y', '200', '-e', 'CK_CHAT=' + name, scrubbedCommand(command)], { env: chatChildEnv() });
    liveSessionsCache.names?.add(name);
    invalidateLiveSessions();
  } catch (e) {
    resuming.delete(name);
    return fail(500, 'tmux new-session failed: ' + e.message);
  }
  const chats = loadChats();
  const r = chats.find(c => c.name === name && !c.closed);
  if (r) { r.envScrubbed = true; r.resumedAt = Date.now(); delete r.promptUndelivered; delete r.promptUndeliveredReason; delete r.startupQuestion; saveChats(chats); }
  settleChat({ name, chat: { ...rec, envScrubbed: true, resumedAt: r && r.resumedAt }, profile: 'dev', provider: 'claude', firstPrompt,
    cb: (err, chat) => { resuming.delete(name); cb(err, { ...chat, resumed: sessionId ? 'transcript' : 'prompt' }); } });
}
// Dispatch prompts are built from queued task text, so a UI-scoped dispatch is raised to the automation guard.
function promptScope(profile, createdBy) {
  const scope = createdBy?.scope || 'ui';
  return profile === 'dispatch' && scope === 'ui' ? 'peer' : scope;
}
function createChat(opts, cb) {
  const namePrefix = opts.namePrefix === undefined ? 'ck-' : opts.namePrefix;
  if (namePrefix !== 'ck-' && namePrefix !== 'ck-h-') return cb(new Error('invalid namePrefix'));
  const provider = opts.provider || 'claude';
  const hermesCodex = provider === 'codex' && opts.createdBy?.scope === 'hermes';
  if (hermesCodex) {
    const policy = require('./hermes-policy').createPolicyStore({ stateDir: stateDir() }).get();
    if (policy?.codex?.access !== 'full') return cb(new Error('Hermes Codex creates require codex.access = full'));
  }
  if (!PROVIDERS.has(provider)) return cb(new Error('invalid provider'));
  const title = opts.title && String(opts.title).trim()
    ? opts.title
    : (deriveTitle(opts.prompt || '') || 'chat');
  const model = opts.model || modelsReg().defaultModel(provider);
  const effort = opts.effort || modelsReg().defaultEffort(provider, model) || 'medium';
  // Omitting prompt creates an empty chat (including --file callers). Preserve ultracode
  // metadata without sending a standalone keyword before the caller pastes its file.
  const firstPrompt = opts.ultracode && opts.prompt !== undefined ? ('ultracode\n\n' + (opts.prompt || '')).trim() : opts.prompt;
  let profile;
  if (opts.profile === undefined || opts.profile === 'dev') profile = 'dev';
  else if (opts.profile === 'nondev') profile = 'nondev';
  else if (opts.profile === 'dispatch') profile = 'dispatch';
  else return cb(new Error('unknown permission profile'));
  // The existing safe/dispatch profiles are Claude Code --settings files. They cannot honestly be
  // advertised as Codex security profiles, so phase-one Codex launches are dev-profile only.
  if (provider !== 'claude' && profile !== 'dev') return cb(new Error(provider + ' supports only the dev permission profile'));
  if (promptScope(profile, opts.createdBy) !== 'ui' && firstPrompt) {
    try { require('./hermes-actions').validateAutomationText(firstPrompt, { scope: promptScope(profile, opts.createdBy) }); }
    catch (error) { return cb(error); }
  }
  let cwd = opts.cwd || os.homedir();
  let requestedCwd = cwd;
  let permFlags = '';
  let nondevProfileFile = null;
  let dispatchProfileFile = null;
  let worktree = null;
  let repo = null;
  let nondevWorkspace = null, branchCreated = false, codexRunDir = null;
  // Every failure after the first side effect leaves nothing behind for the caller to clean up.
  const fail = error => {
    for (const dir of [nondevProfileFile, dispatchProfileFile, nondevWorkspace, codexRunDir]) {
      if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
    }
    if (worktree) {
      try { execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', worktree], { stdio: 'ignore' }); } catch (_) {}
      try { fs.rmSync(worktree, { recursive: true, force: true }); } catch (_) {}
      if (branchCreated) { try { execFileSync('git', ['-C', repo, 'branch', '-D', '--', String(opts.branch)], { stdio: 'ignore' }); } catch (_) {} }
    }
    return cb(error);
  };
  if (profile === 'nondev') {
    // Non-dev sessions run on a CLEAN permission baseline: --setting-sources project drops the user +
    // local settings layers (which grant Bash(*)); --settings loads the curated hybrid profile. Two
    // hard rules the review panel proved necessary:
    //  (1) FRESH per-session workspace (empty dir) — a SHARED workspace lets one chat Write a
    //      <ws>/.claude/settings.json that the NEXT chat's --setting-sources project would inherit,
    //      re-introducing Bash(*). A fresh dir has nothing planted; killChat removes it.
    //  (2) Write/Edit/NotebookEdit are NOT bare-allowed (Claude Code does NOT auto-jail an allow-listed
    //      edit tool → bare Write silently overwrites ANY absolute path incl ~/.zshrc, ~/.claude, this
    //      profile). Instead we generate a per-session profile = the static template PLUS write/edit
    //      SCOPED to THIS workspace only (the `//<abs>/**` double-slash form auto-approves in-ws writes;
    //      a single slash is read as cwd-relative and fails). Deny beats allow, so the template's write
    //      floors still block ~/.claude, rc files, etc. even inside an oddly-named ws path.
    // Fail CLOSED: a missing/invalid template must never launch a non-dev unprofiled.
    const tmpl = nondevProfilePath();
    let base, templateText;
    try { templateText = fs.readFileSync(tmpl, 'utf8'); } catch (e) { return cb(new Error('non-dev profile template missing/invalid at ' + tmpl)); }
    // A path substituted into a permission-rule GLOB must be a literal — reject anything glob-meaningful
    // in the minimatch family so the resolved deny rule matches exactly the path it names, never a
    // pattern. Rejected: * ? [ ] { } ( ) ! @ + | ^ (glob/extglob/brace/negation), plus " \ and control
    // chars (JSON-string break / injection). Everything ELSE is kept, so the realistic portability cases
    // the panel flagged still work: accents (/Users/José), umlauts, spaces, hyphens, apostrophes, commas,
    // '.', '_', '~', ':' are all literal in a glob and legal in a JSON string. A path that DOES contain a
    // glob metacharacter (e.g. a clone at ~/repo{a,b}) fails CLOSED — safe mode is refused with a clear
    // message rather than installing a floor that guards the wrong (expanded) path. The old allowlist of
    // only [A-Za-z0-9._ -] over-rejected accents/punctuation and silently broke safe mode (panel MAJOR);
    // the intermediate broadened set under-rejected glob metacharacters (panel re-review BLOCKER).
    const nondevSafePath = (value, label) => safePath(value, label, 'non-dev');
    try {
      const home = nondevSafePath(os.homedir(), 'home');
      const mirror = nondevSafePath(stateDir(), 'mirror');
      // The cockpit SOURCE checkout deny floor: env (tests) → the .repo-root stamp install.sh/deploy.sh
      // write into the mirror. There is NO guessed fallback: guessing ~/falaq-cockpit when the real
      // clone is elsewhere would put the floor on the WRONG path, and writing the real checkout is then
      // a self-approvable prompt (panel BLOCKER). If we can't POSITIVELY resolve the source root we fail
      // closed — the relative `**/falaq-cockpit/**` backstop in the template still covers the default
      // clone name, but a non-dev chat must never launch with the exact-path floor silently misplaced.
      let repo = process.env.CK_REPO_ROOT;
      if (!repo) { try { repo = fs.readFileSync(path.join(stateDir(), '.repo-root'), 'utf8').trim(); } catch (e) {} }
      if (!repo) return cb(new Error('non-dev safe mode unavailable: cockpit source root is not stamped — run ./install.sh or ./deploy.sh so the source deny floor resolves correctly'));
      templateText = templateText
        .replace(/__HOME__/g, home)
        .replace(/__MIRROR__/g, mirror)
        .replace(/__COCKPIT__/g, nondevSafePath(repo, 'cockpit'));
      base = JSON.parse(templateText);
    } catch (e) { return cb(new Error('non-dev profile template missing/invalid at ' + tmpl + ': ' + e.message)); }
    // Validate the template is genuinely the hardened profile, not merely a large one: defaultMode must
    // prompt-by-default, the CRITICAL deny rules must be present (a tampered/relaxed profile that dropped
    // any of these would silently exfil/exec), and no blanket Bash(*) allow.
    // The Read entries guard the read floor. Safe mode bare-allows Read/Grep/Glob, and per the Claude
    // Code docs only Edit(path)/Read(path) rules are matched by the file permission checks — Read rules
    // are then applied best-effort to Grep/Glob. So Read(...) is the ONLY form that protects anything;
    // a Grep(...)/Glob(...) rule is never matched and merely emits a startup warning. Require the
    // filesystem-anchored forms specifically: a relative rule like Read(**/id_rsa*) matches only at or
    // under the throwaway workspace and would leave the real home wide open.
    const REQUIRED_DENY = ['Bash(cat:*)', 'Bash(curl:*)', 'Bash(rm:*)', 'Bash(git diff:*)', 'Bash(git push:*)', 'Bash(sudo:*)', 'Bash(python3:*)', 'Bash(env:*)', 'Edit(**/.claude/**)', 'Read(**/id_rsa*)',
      'Read(//**/id_rsa*)', 'Read(//**/*.pem)', 'Read(//**/.ssh/**)', 'Read(//**/.env)', 'Read(//**/.claude.json)',
      'Read(~/.zshrc)', 'Read(~/.bashrc)', 'Read(~/.profile)',
      'Edit(//**/.ssh/**)', 'Edit(//**/id_rsa*)', 'Edit(//**/authorized_keys)', 'Edit(~/.zshrc)', 'Edit(~/.bashrc)'];
    // No rule may use a form the file permission checks never match — Write(path), NotebookEdit(path),
    // Glob(path) and Grep(path) are all accepted-but-inert and each makes Claude Code print a startup
    // warning. Edit(path) covers every file-editing tool; Read(path) covers every file-reading tool.
    // A profile carrying inert rules looks protected in review and is not. Verified live 2026-07-26.
    const INERT_RULE = /^(?:Write|NotebookEdit|Glob|Grep)\s*\(/;
    const denySet = new Set(base && base.permissions && Array.isArray(base.permissions.deny) ? base.permissions.deny : []);
    const allowArr = base && base.permissions && Array.isArray(base.permissions.allow) ? base.permissions.allow : [];
    // Also assert the RESOLVED per-machine floors actually landed — a template edit that dropped only
    // the home/cockpit write-denies (keeping size ≥ 120 + the static rules) would otherwise slip through
    // (panel MINOR, defense-in-depth). These are the highest-value portable floors.
    const homeAbs = os.homedir().replace(/^\/+/, '');
    // The mirror floor guards session-hook.js, which every safe-mode session now EXECUTES on six
    // lifecycle events — a template edit dropping only that rule must fail validation (panel MINOR).
    const mirrorAbs = stateDir().replace(/^\/+/, '');
    const RESOLVED_REQUIRED = [`Edit(//${mirrorAbs}/**)`, `Edit(//${homeAbs}/.ssh/**)`, `Edit(//${homeAbs}/.claude/**)`,
      `Edit(//${homeAbs}/.aws/**)`, `Edit(//${homeAbs}/Library/LaunchAgents/**)`, `Edit(//${homeAbs}/.zshrc)`,
      `Read(//${homeAbs}/.claude.json)`, `Read(//${homeAbs}/.claude/**)`,
      `Read(//${homeAbs}/.ssh/**)`, `Read(//${homeAbs}/.aws/**)`, `Read(//${homeAbs}/.gnupg/**)`,
      `Read(//${homeAbs}/.zshrc)`, `Read(//${homeAbs}/.zsh_history)`, `Read(//${homeAbs}/.bash_history)`,
      `Read(//${homeAbs}/Documents/Obsidian Vault/**)`, `Read(//${homeAbs}/Downloads/**)`];
    // A BARE tool name in `allow` is far more permissive than a scoped rule — `Bash` allows every
    // command and makes the whole 225-rule Bash denylist moot, exactly like `Bash(*)`. Reject the bare
    // forms of every dangerous tool, not just the wildcard spelling. `Read`/`Grep`/`Glob` are bare on
    // purpose (safe mode is a write-jail; the deny floors above are what bound them).
    const FORBIDDEN_ALLOW = ['Bash', 'Bash(*)', 'Write', 'Edit', 'NotebookEdit', 'PowerShell', 'PowerShell(*)', 'WebFetch', '*'];
    // Size floor: the template carries 270+ rules, so anything far below that is a gutted profile.
    // Kept well under the real count so ordinary rule edits don't trip it, but high enough to matter.
    if (!base || !base.permissions || base.permissions.defaultMode !== 'default' || denySet.size < 250 ||
        FORBIDDEN_ALLOW.some(t => allowArr.includes(t)) ||
        [...denySet].some(r => INERT_RULE.test(r)) || allowArr.some(r => INERT_RULE.test(r)) ||
        !REQUIRED_DENY.every(r => denySet.has(r)) || !RESOLVED_REQUIRED.every(r => denySet.has(r)) ||
        /__(?:HOME|MIRROR|COCKPIT)__/.test(JSON.stringify(base))) {
      return cb(new Error('non-dev profile template failed security validation at ' + tmpl));
    }
    try { fs.mkdirSync(nondevRoot(), { recursive: true }); } catch (e) {}
    cwd = nondevWorkspace = fs.mkdtempSync(path.join(nondevRoot(), 'ws-'));
    // Edit(path) ALONE — it covers every built-in file-editing tool (Write, NotebookEdit included).
    // A Write(path) or NotebookEdit(path) rule is accepted but never matched by the file permission
    // checks and makes Claude Code print a startup warning for each one. Verified live 2026-07-26.
    base.permissions.allow.push('Edit(//' + cwd.replace(/^\/+/, '') + '/**)');
    // The cockpit's session hooks live in the USER settings layer, which --setting-sources project
    // drops — without re-injecting them here a safe-mode chat never registers a session, so /chat
    // and /m can never show its state or pending-question card (the very audience they exist for).
    // Hooks inside this --settings file DO fire under --setting-sources project (proven 2026-08-18
    // with a SessionStart marker probe). start.js (server keepalive) is deliberately omitted — a
    // chat must not be able to respawn the server. Keep the event list in sync with
    // hooks.template.json (drift-guard in test/chats-nondev.test.js).
    // shq (single-quote shell escaping), NOT JSON.stringify: hook commands run through sh, and inside
    // double quotes a path containing $ or backticks would still expand (panel MINOR).
    const hookRelay = { type: 'command', command: 'node ' + shq(path.join(__dirname, 'session-hook.js')), timeout: 5 };
    base.hooks = {
      SessionStart: [{ hooks: [hookRelay] }],
      UserPromptSubmit: [{ hooks: [hookRelay] }],
      PreToolUse: [{ matcher: '*', hooks: [hookRelay] }],
      PostToolUse: [{ matcher: '*', hooks: [hookRelay] }],
      PostToolUseFailure: [{ matcher: '*', hooks: [hookRelay] }],
      // Notification is what flips a session to needs_you when a permission dialog appears — the
      // pending-question card cannot exist without it (PermissionRequest lacks a tool_use_id on current Claude Code).
      Notification: [{ hooks: [hookRelay] }],
      SubagentStart: [{ hooks: [hookRelay] }],
      SubagentStop: [{ hooks: [hookRelay] }],
      Stop: [{ hooks: [hookRelay] }],
      SessionEnd: [{ hooks: [hookRelay] }],
    };
    const profDir = path.join(nondevRoot(), 'profiles');
    // Profiles now carry hooks, which makes every file in this dir a code-execution vector for the
    // NEXT chat that loads it — deny the whole dir with RESOLVED floors so one chat can never edit
    // (or read) a sibling's profile, even when CK_NONDEV_ROOT moves it off the template's default
    // path (panel MAJOR). safePath fails closed on glob-metacharacter roots, like the ws path below.
    try {
      const profAbs = nondevSafePath(profDir, 'profiles-dir');
      base.permissions.deny.push('Edit(//' + profAbs + '/**)', 'Read(//' + profAbs + '/**)', ...evidenceDenyRules());
    } catch (e) { return fail(e); }
    try { fs.mkdirSync(profDir, { recursive: true }); } catch (e) {}
    nondevProfileFile = path.join(profDir, path.basename(cwd) + '.json');
    try { fs.writeFileSync(nondevProfileFile, JSON.stringify(base), { mode: 0o600 }); } catch (e) { return fail(e); }
    permFlags = ' --setting-sources project --settings ' + shq(nondevProfileFile);
  }
  if (profile === 'dispatch') {
    if (!opts.cwd || !opts.branch) return cb(new Error('dispatch requires a git repo cwd and branch'));
    const dispatchValidation = validateModelEffort(provider, model, effort);
    if (dispatchValidation) return cb(new Error(dispatchValidation));
    try {
      repo = fs.realpathSync(execFileSync('git', ['-C', opts.cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
      if (!fs.statSync(repo).isDirectory()) throw new Error('not a directory');
    } catch (e) { return cb(new Error('dispatch cwd is not a real git repo')); }
    let cockpit = process.env.CK_REPO_ROOT;
    if (!cockpit) { try { cockpit = fs.readFileSync(path.join(stateDir(), '.repo-root'), 'utf8').trim(); } catch (e) {} }
    if (!cockpit) return cb(new Error('dispatch profile unavailable: cockpit source root is not stamped'));
    try {
      fs.mkdirSync(dispatchRoot(), { recursive: true });
      worktree = fs.mkdtempSync(path.join(dispatchRoot(), 'wt-'));
      const base = buildDispatchProfile({ home: os.homedir(), mirror: stateDir(), cockpit, worktree });
      execFileSync('git', ['-C', repo, 'worktree', 'add', worktree, '-b', String(opts.branch)], { stdio: 'ignore' });
      branchCreated = true;
      // Neutralize any in-repo .claude/ in the checkout: `--setting-sources project` would otherwise load the
      // worktree's committed settings/hooks, which can add `allow` rules or run shell OUTSIDE the permission
      // layer (review-panel MAJOR — code exec just by starting the session there). Best-effort defense-in-depth.
      try { fs.rmSync(path.join(worktree, '.claude'), { recursive: true, force: true }); } catch (e) {}
      cwd = worktree;
      const profDir = path.join(dispatchRoot(), 'profiles');
      fs.mkdirSync(profDir, { recursive: true });
      dispatchProfileFile = path.join(profDir, path.basename(worktree) + '.json');
      fs.writeFileSync(dispatchProfileFile, JSON.stringify(base), { mode: 0o600 });
      permFlags = ' --setting-sources project --settings ' + shq(dispatchProfileFile);
    } catch (e) { return fail(new Error('dispatch worktree/profile setup failed: ' + e.message)); }
  }
  if (provider === 'claude' && profile === 'dev') {
    try { permFlags = devEvidenceSettings(); } catch (e) { return fail(e); }
  }
  // The dev cwd is user-provided → full validate (incl. the under-$HOME jail). The nondev cwd is ALWAYS
  // the cockpit-owned neutral workspace under stateDir (never user input), so it only needs model/effort
  // validated — the under-$HOME check would wrongly reject a stateDir that lives outside $HOME (e.g. tests).
  const err = profile === 'nondev' || profile === 'dispatch'
    ? validateModelEffort(provider, model, effort)
    : validate({ cwd, model, effort, provider });
  if (err) return fail(new Error(err));
  try { requestedCwd = fs.realpathSync(cwd); } catch (e) { return fail(e); }
  // Codex exposes no launch-settable session tag. Give every cockpit launch a unique real cwd so
  // codex.js can correlate its rollout session_meta by cwd + fresh mtime. The requested workspace is
  // retained in the registry, linked from the correlation dir, and allow-listed for Codex writes.
  if (provider === 'codex') {
    try {
      fs.mkdirSync(codexLaunchRoot(), { recursive: true });
      codexRunDir = fs.mkdtempSync(path.join(codexLaunchRoot(), 'run-'));
      fs.symlinkSync(requestedCwd, path.join(codexRunDir, 'workspace'), 'dir');
      cwd = codexRunDir;
    } catch (e) { return fail(new Error('codex correlation cwd setup failed: ' + e.message)); }
  }
  const name = slugify(title, namePrefix);
  // Ollama chats are mediated through its HTTP API. Persist the record before
  // starting an initial prompt so history/context correlation can resolve the
  // chat's model immediately; generation continues after this callback returns.
  if (provider === 'ollama') {
    const chat = {
      name,
      title: String(title || name).slice(0, 80),
      cwd,
      model,
      effort,
      provider,
      mediated: true,
      ultracode: !!opts.ultracode,
      profile,
      createdAt: Date.now(),
      createdBy: opts.createdBy || { scope: 'ui' },
    };
    saveChats([...loadChats(), chat]);
    if (firstPrompt) {
      try {
        require('./providers/ollama-chat').send(
          name,
          model,
          firstPrompt
        );
      } catch (e) {
        // The chat record is a valid empty mediated chat either way; a first-prompt
        // failure must not make creation report failure while the card appears anyway.
      }
    }
    return cb(null, chat);
  }
  // model/effort passed the registry allowlist above; the tmux command is a shell string, so re-assert
  // the hard safety regex right here AND shq() every value (defense in depth).
  if (!isSafeId(model)) return fail(new Error('invalid model'));
  if (provider !== 'agy' && !isSafeId(effort)) return fail(new Error('invalid effort'));
  let providerCommand;
  // One Codex home for the sandbox check and the pane: an older tmux server may hold another CODEX_HOME.
  const launchCodexHome = provider === 'codex' ? codexHome() : null;
  if (provider === 'codex') {
    // Codex 0.175 exits on --add-dir in an untrusted folder (read-only sandbox); workspace-write is what
    // accepting its trust prompt gave. A sandbox the user configured always wins: under read-only there
    // is no writable root to add, so the folder is reached read-only through the run dir's workspace link.
    // Only a Hermes launch bypasses the sandbox; no config value can ask for it.
    const sandbox = hermesCodex ? null : codexSandboxMode(launchCodexHome);
    providerCommand = 'codex --config check_for_update_on_startup=false' +
      (hermesCodex ? ' --dangerously-bypass-approvals-and-sandbox' : sandbox ? '' : ' --sandbox workspace-write') +
      ' --model ' + shq(model) + ' --config model_reasoning_effort=' + shq(effort) + (sandbox === 'locked' ? '' : ' --add-dir ' + shq(requestedCwd));
  }
  // agy: full model ids already encode the effort (and --effort conflicts), so never pass --effort.
  // 'antigravity' is the synthetic "agy's own default" entry → bare `agy`.
  else if (provider === 'agy') providerCommand = model === 'antigravity' ? 'agy' : 'agy --model ' + shq(model);
  else providerCommand = CLAUDE_TUI_COMMAND + permFlags + ' --model ' + shq(model) + ' --effort ' + shq(effort);
  const command = process.env.CK_TEST_CMD || providerCommand;
  // -e CK_CHAT=<name>: the session-hook reads this env var and stamps `chatName` onto the monitored
  //   session file, binding this controlled chat to its Claude session by EXACT identity. That kills
  //   the old cwd+time-guess correlation that produced duplicate (non-clickable) cards when the
  //   session's reported cwd differed from the chat's launch cwd.
  // -y 200: a taller VIRTUAL pane (it's detached, so height is not tied to any real terminal) so the
  //   full-screen Claude TUI renders far more rows — much more of the live conversation is visible /
  //   scrollable at once. capture-pane reads this virtual frame.
  // env: childEnv() — the launchd cockpit's PATH is /usr/bin:/bin:/usr/sbin:/sbin, and tmux gives a
  //   new pane the CLIENT's PATH (a `-e PATH=` is overridden), so `claude` (~/.local/bin) exited 127
  //   in ~3s once a reboot left no tmux server started from a real shell (live 2026-09-23).
  try {
    tmux(['new-session', '-d', '-s', name, '-c', cwd, '-x', '220', '-y', '200', '-e', 'CK_CHAT=' + name,
      ...(launchCodexHome ? ['-e', 'CODEX_HOME=' + launchCodexHome] : []), scrubbedCommand(command)], { env: chatChildEnv() });
    liveSessionsCache.names?.add(name);
    invalidateLiveSessions();
  }
  catch (e) { return fail(new Error('tmux new-session failed: ' + e.message)); }
  const chat = { name, envScrubbed: true, title: String(title || name).slice(0, 80), cwd, model, effort, provider, ultracode: !!opts.ultracode, profile, createdAt: Date.now(), createdBy: opts.createdBy || { scope: 'ui' } };
  if (provider === 'codex') chat.requestedCwd = requestedCwd;
  if (nondevProfileFile) chat.nondevProfileFile = nondevProfileFile;
  if (dispatchProfileFile) Object.assign(chat, { worktree, dispatchProfileFile, repo, branch: String(opts.branch) });
  saveChats([...loadChats(), chat]);
  // "ultracode" is a keyword (not a CLI flag) that opts the session into multi-agent
  // workflow orchestration — inject it into the first message we send.
  settleChat({ name, chat, profile, provider, firstPrompt, cb });
}
// Shared by createChat and resumeChat: answer the startup dialogs, then type firstPrompt (if any)
// once the REPL footer is up. cb is answered exactly once.
function settleChat({ name, chat, profile, provider, firstPrompt, cb }) {
  // A promptless chat still needs the startup dialogs settled — otherwise it sits on the trust
  // screen forever (SessionStart never fires, so the cockpit shows nothing). Respond to the caller
  // immediately and keep settling in the background; a prompted chat keeps the historical contract
  // of calling back after prompt delivery.
  if (!firstPrompt) cb(null, chat);
  // wait for the claude TUI input prompt, then type the first message.
  // The trust-dialog first-run screen also renders a "❯"/">" marker, so we can't
  // key off that alone — answer each startup dialog (startupDialogAction) and keep polling for the
  // real REPL footer, which no dialog renders. The footer wording varies by build
  // ("? for shortcuts" or "for agents"), so match either.
  let lastFooterRow = '';
  let tries = 0, capFails = 0, capture = null, finished = false, finishing = false, lastEnterFrame = null, lastTrustDownTick = -Infinity, lastTrustEnterTick = -Infinity;
  let askingSince = null, questionShown = false;
  const digitsSent = new Set();
  // Snapshot the tmux binary at launch: the settle loop can outlive the createChat call (a
  // promptless chat settles in the background), and resolving tmuxBin() per tick would let a loop
  // act through a binary that changed after launch — in the test suite that literally meant one
  // test's leftover timer consuming the next test's stateful tmux stub.
  const binAtLaunch = tmuxBin();
  const tmuxAtLaunch = (args) => execFileSync(binAtLaunch, args, { encoding: 'utf8', timeout: SETTLE_CAPTURE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  // The caller is answered exactly once: on delivery, or — for a slow launch — at the soft window
  // with `promptPending` so the HTTP request doesn't hang while the loop keeps settling.
  let cbCalled = !firstPrompt;
  const answer = (extra) => {
    if (cbCalled) return;
    cbCalled = true;
    cb(null, extra ? { ...chat, ...extra } : chat);
  };
  // The prompt itself is persisted on the record until submission is confirmed (`pendingPrompt`), so a
  // dashboard restart mid-settle cannot lose the text, /wrap can refuse a chat still waiting for it,
  // and the operator can read it back to send by hand. (Review panel MAJOR #4/#5.)
  const updateRecord = (mutate) => {
    try {
      const chats = loadChats();
      const rec = chats.find(c => c.name === name);
      if (rec) { mutate(rec); saveChats(chats); }
    } catch (e) {}
  };
  if (firstPrompt) updateRecord(rec => { rec.pendingPrompt = firstPrompt; });
  // Past the soft window, release the caller (promptPending) even while delivery is still being
  // confirmed (Codex: up to 30s), so /new's 100s request never times out.
  const softRelease = setTimeout(() => answer({ promptPending: true }), SETTLE_MAX_TICKS * 500);
  softRelease.unref();
  const markUndelivered = (why) => {
    updateRecord(rec => { rec.promptUndelivered = true; rec.promptUndeliveredReason = why; });
    try { fs.appendFileSync(path.join(stateDir(), 'error.log'), new Date().toISOString() + ' promptUndelivered ' + name + ' (' + why + ')\n'); } catch (e) {}
  };
  // Raw frames are internal recovery evidence only. Preserve ANSI and whitespace
  // exactly; only the separately redacted, capped log copy is safe to display.
  const refuseFirstPrompt = (reason, pane, stage) => {
    const refusal = { reason, stage, capturedAt: Date.now(), pane };
    updateRecord(rec => { rec.firstPromptRefusals = [...(rec.firstPromptRefusals || []), refusal].slice(-3); });
    try {
      const safe = require('./mcp-output').redact(pane, { maxChars: 4096 });
      fs.appendFileSync(path.join(stateDir(), 'error.log'), new Date().toISOString() + ' firstPromptRefusal ' + name + ' ' + JSON.stringify({ reason, stage, pane: safe }) + '\n');
    } catch (_) {}
    const error = new Error(reason);
    error.firstPromptGuard = true;
    error.stage = stage;
    throw error;
  };
  // deliver: true = footer seen, type it now; false = hard cap, never type; 'pane-gone' = the pane
  // vanished (CLI exited / tmux died) — logged as such, not as a 600s timeout; 'cancel' =
  // the chat was killed while settling — stop silently, record nothing (Review panel MINOR #6).
  const finish = async (deliver) => {
    if (finished) return;
    if (finishing && deliver !== 'cancel') return;
    finishing = true;
    clearInterval(timer);
    capture?.kill();
    // Only the hard cap can end with the dialog still up: keep its last verdict. Any other end means it is gone.
    if (deliver !== false) showQuestion(false);
    const done = () => { finished = true; settleLoops.delete(name); clearTimeout(softRelease); answer(); };
    if (!firstPrompt || deliver === 'cancel') return done();
    if (deliver === 'pane-gone') markUndelivered('pane exited after ' + Math.round(tries / 2) + 's — the CLI died on launch');
    else if (deliver) {
      let sent = false;
      let reason;
      try {
        const guarded = ['claude', 'codex'].includes(provider);
        const prompt = guarded ? require('./hermes-actions').validateAutomationText(firstPrompt, { scope: promptScope(profile, chat.createdBy) }) : firstPrompt;
        const deadline = Date.now() + 5000;
        for (; guarded;) {
          if (finished) return; // killed or manually recovered during a recheck
          let pane = '';
          try { pane = ['claude', 'codex'].includes(provider) ? execFileSync(binAtLaunch, ['capture-pane', '-p', '-e', '-t', '=' + name + ':0'], { encoding: 'utf8', timeout: INPUT_SCREEN_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }) : ''; }
          catch (_) { throw new Error('pane unavailable'); }
          const parts = ['claude', 'codex'].includes(provider) ? require('./pane-segments').segment(pane, provider) : null;
          // An incomplete redraw has no proven draft. Retry readiness without
          // inserting text; a real composer or dialog still gets the draft guard.
          if ((parts?.composer || parts?.dialog) && inputDraft(pane, provider)) refuseFirstPrompt('draft present', pane, 'before-paste');
          if (parts?.dialog) refuseFirstPrompt('approval pending', pane, 'before-paste');
          const ready = provider === 'codex' ? require('./input-policy').codexIdleFooter(pane) :
            provider !== 'claude' || require('./input-policy').idleFooter(pane);
          if (ready) break;
          // Startup can redraw between the settle footer and this stricter check.
          // Keep the last three failed captures, and retry only before any text is inserted.
          try { refuseFirstPrompt('chat is not idle', pane, 'before-paste'); }
          catch (error) { if (Date.now() >= deadline) throw error; }
          await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))));
          if (finished) return;
        }
        const pasted = /[\r\n]/.test(prompt) || prompt.length > 1000;
        const normalize = text => stripAnsi(text).replace(/\s+/g, ' ').trim();
        let delivered;
        const expected = normalize(prompt);
        let initialEchoes = 0, retryForbidden = false, submissionObserved = false, enterAt;
        // Codex 0.175 ignores Enter for up to ~10s after launch while it starts its MCP servers.
        const confirmMs = provider === 'codex' ? 30000 : 12000;
        const promptEchoes = parts => stripAnsi(parts.transcript.join('\n')).split(/^\s*[❯›]\s?/m).slice(1)
          .filter(block => { const text = normalize(block); return text === expected || text.startsWith(expected + ' '); }).length;
        const observeHook = () => {
          if (enterAt === undefined) return submissionObserved;
          if (provider === 'codex') {
            const reader = require('./codex-rollout');
            const rollout = reader.readRollout(reader.correlatedRollout({ ...chat, provider, name }));
            if (rollout.turns.some(turn => turn.role === 'you' && Date.parse(turn.ts) >= enterAt && normalize(turn.blocks.map(b => b.text || '').join('')) === expected)) submissionObserved = true;
            return submissionObserved;
          }
          try {
            const sessions = path.join(stateDir(), 'sessions');
            for (const file of fs.readdirSync(sessions)) {
              if (!file.endsWith('.json')) continue;
              try {
                const session = JSON.parse(fs.readFileSync(path.join(sessions, file), 'utf8'));
                if (session.chatName === name && session.promptCount >= 1 && session.lastPromptAt >= enterAt - 1000) {
                  submissionObserved = true;
                  break;
                }
              } catch (_) {} // A hook may be replacing a session file during this poll.
            }
          } catch (_) {}
          return submissionObserved;
        };
        // Slow/failed captures are absence of evidence, not failed delivery.
        // Async captures keep the server responsive throughout the hook lag window.
        const captureSubmission = () => new Promise(resolve => execFile(binAtLaunch,
          ['capture-pane', '-p', '-e', '-t', '=' + name + ':0'], { encoding: 'utf8', timeout: 1000, maxBuffer: 8 * 1024 * 1024 },
          (error, stdout) => resolve(error ? null : stdout)));
        const submissionState = pane => {
          const parts = require('./pane-segments').segment(pane, provider);
          const composer = normalize(parts.composer?.text || '');
          // The empty pre-paste guard establishes ownership only of paste #1.
          // Never adopt a later placeholder, which may belong to the operator.
          const exact = provider === 'codex'
            ? require('./input-policy').codexDraftMatches(parts.composer?.text, delivered)
            : !!parts.composer && (pasted ? /^\[Pasted text #1(?:\s[^\]]*)?\]$/.test(composer) : composer === expected);
          const activity = [...parts.status, ...parts.footer].map(normalize).some(row =>
            /esc to interrupt/i.test(row) || /^[✢✳✶✻✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s/.test(row) ||
            (provider === 'codex' && /^[•◦]\s+Working\b/i.test(row)));
          const echoes = promptEchoes(parts);
          submissionObserved ||= activity || echoes > initialEchoes;
          // A foreign draft/dialog or ambiguous historical echo forbids retry,
          // even if a later repaint happens to look like our original prompt.
          // Codex 0.162 can still show its styled idle suggestion immediately
          // after paste/Enter. That old frame is not an operator draft: use the
          // same style-aware draft reader as the pre-paste guard. Exact ownership
          // remains mandatory before any retry, including after this redraw.
          const draft = provider === 'codex' ? inputDraft(pane, provider) : composer;
          retryForbidden ||= echoes > 0 || !!parts.dialog || (!!parts.composer && !!draft && !exact);
          const idle = provider === 'codex' ? require('./input-policy').codexIdleFooter(pane) : require('./input-policy').idleFooter(pane);
          const startup = provider === 'codex' && !idle && exact && !submissionObserved && !retryForbidden && codexLaunchDraft(parts, chat);
          const opaque = provider === 'codex' && /^\[Pasted Content \d+ chars\]$/.test(composer);
          return { exact, startup, retryable: exact && !opaque && (idle || startup) && !parts.dialog && !retryForbidden };
        };
        const confirmSubmission = async () => {
          const deadline = enterAt + confirmMs;
          // Preserve Claude's one retry. Codex may ignore an early Enter, so
          // allow spaced attempts within the confirmation window, the last one late.
          const maxRetries = provider === 'codex' ? 5 : 1;
          let retries = 0, nextRetryAt = enterAt + 4000, latest;
          for (;;) {
            if (finished) return null;
            if (observeHook()) return { submitted: true };
            const remaining = deadline - Date.now();
            // A capture from the final polling interval is already fresh.
            if (latest && remaining < 250) {
              if (remaining > 0) {
                await new Promise(resolve => setTimeout(resolve, remaining));
                if (finished) return null;
              }
              return observeHook() ? { submitted: true } : latest;
            }
            // The deadline stops retries. Cutting a read short can hide an unsent draft.
            const pane = await captureSubmission();
            if (finished) return null;
            const state = pane === null ? null : submissionState(pane);
            if (observeHook()) return { submitted: true };
            latest = { submitted: false, exact: !!state?.exact, captureFailed: pane === null };
            if (Date.now() >= deadline) return latest;
            if (retries < maxRetries && Date.now() >= nextRetryAt && state?.retryable) {
              // Only Enter is retried; its own guard checks fresh evidence and
              // composer ownership again immediately before the key is sent.
              retries++;
              // A timed-out Enter may still have landed: leave it to the confirmation evidence.
              try { guardedEnter(name, () => beforeEnter(true), tmuxAtLaunch, true); }
              catch (error) { if (error?.code !== 'ETIMEDOUT') throw error; }
              nextRetryAt = provider === 'codex' && retries === 4 ? Math.max(Date.now() + 2000, enterAt + 20000) : Date.now() + 2000;
              latest = undefined; // The guard/Enter may have changed the composer.
              if (finished) return null;
              if (observeHook()) return { submitted: true };
            }
            if (latest && deadline - Date.now() < 250) continue;
            await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now() - 300))));
            if (finished) return null;
          }
        };
        const beforeEnter = (retry = false) => {
          if (!['claude', 'codex'].includes(provider)) return;
          if (finished || (retry && observeHook())) return false;
          let current;
          try { current = execFileSync(binAtLaunch, ['capture-pane', '-p', '-e', '-t', '=' + name + ':0'], { encoding: 'utf8', timeout: retry ? Math.max(1, Math.min(1000, enterAt + confirmMs - Date.now())) : INPUT_SCREEN_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }); }
          catch (_) {
            if (retry) { observeHook(); return false; }
            throw new Error('pane unavailable');
          }
          if (retry) {
            const state = submissionState(current);
            if (finished || observeHook() || !state.retryable || Date.now() >= enterAt + confirmMs) return false;
          }
          const currentParts = require('./pane-segments').segment(current, provider);
          if (!retry) initialEchoes = promptEchoes(currentParts);
          if (currentParts.dialog) refuseFirstPrompt('approval pending', current, 'before-enter');
          // The pasted prompt is now an expected draft. Recheck the live dialog/footer,
          // not draft emptiness, immediately before the shared guarded Enter path.
          // Typing hides shortcut hints in recent Claude builds; the API idle guard
          // also accepts the mode-only footer while refusing running/dialog states.
          const ready = provider === 'codex' ? require('./input-policy').codexIdleFooter : require('./input-policy').idleFooter;
          if (!ready(current) && !submissionState(current).startup) refuseFirstPrompt('chat is not idle', current, 'before-enter');
          if (!retry) enterAt = Date.now();
        };
        try {
          if (guarded) {
            // All guarded launches share this path (UI, resume/autowrap, ultracode
            // and approval/peer queue). Preserve newlines and up to 32 KB;
            // never flatten or truncate the first prompt through sendInput.
            const guard = { beforeEnter: value => { delivered = value; beforeEnter(); }, provider, deferSubmitRecording: true, onDraftRefusal: pane => refuseFirstPrompt('draft present', pane, 'buffer-before-paste') };
            if (pasted) pasteInput(name, prompt, guard);
            else sendInput(name, prompt, guard);
            // No Enter was sent (the input path returned early, e.g. the text was empty
            // after sanitizing): keep the pre-confirmation semantics, never a NaN deadline.
            const confirmation = enterAt === undefined ? { submitted: true } : await confirmSubmission();
            if (finished) return;
            if (!confirmation.submitted && confirmation.exact) {
              reason = PROMPT_LEFT_IN_BOX;
            } else {
              // Ambiguous delivery retains the pre-confirmation sent semantics:
              // never invite resubmission of a prompt that may have arrived.
              if (!confirmation.submitted) {
                const why = confirmation.captureFailed ? 'pane capture failed; submission not observed'
                  : 'submission not observed; prompt not provably in input box';
                try { fs.appendFileSync(path.join(stateDir(), 'error.log'), new Date().toISOString() + ' firstPromptUnconfirmed ' + name + ' (' + why + ')\n'); } catch (_) {}
              }
              recordFirstPromptSent(name);
              sent = true;
            }
          } else {
            sendInput(name, prompt);
            sent = true;
          }
        } catch (error) {
          if (error.firstPromptGuard || error.status === 413 || error.message === 'pane unavailable') throw error;
          throw new Error('send-keys failed after the REPL footer appeared');
        }
      // Refused right before Enter: the pasted text may still sit in the input box.
      } catch (e) { reason = e.stage === 'before-enter' ? PROMPT_MAYBE_IN_BOX : e.message; }
      if (sent) updateRecord(rec => { delete rec.firstPromptRefusals; delete rec.pendingPrompt; delete rec.promptUndelivered; delete rec.promptUndeliveredReason; });
      // A pane that vanished between the capture and the send must not report success silently.
      else markUndelivered(reason || 'send-keys failed after the REPL footer appeared');
    }
    else markUndelivered('REPL footer never appeared within ' + Math.round(SETTLE_HARD_MAX_TICKS / 2) + 's; last footer: ' + require('./mcp-output').redact(lastFooterRow, { maxChars: 4096, edge: 'head' }).slice(0, 240));
    done();
  };
  const showQuestion = (question) => {
    if (question === questionShown) return;
    questionShown = question;
    updateRecord(rec => { if (question) rec.startupQuestion = Date.now(); else delete rec.startupQuestion; });
    // Only the user can end this wait, so let the caller go to the chat; the loop still delivers the prompt.
    if (question) answer({ promptPending: true });
  };
  settleLoops.set(name, () => finish('cancel'));
  // Every 500ms interval counts toward tries, even one skipped while a capture is still pending,
  // so the tick caps stay wall-clock windows. At most one capture is in flight per chat.
  const timer = setInterval(() => {
    tries++;
    if (capture || finished || finishing) return;
    // With no -S, tmux captures only the current screen. Negative -S rows include scrollback,
    // where a stale footer or dialog must never influence prompt delivery.
    capture = execFile(binAtLaunch, ['capture-pane', '-p', '-e', '-t', '=' + name + ':0'],
      { encoding: 'utf8', timeout: SETTLE_CAPTURE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        capture = null;
        if (finished || finishing) return;
        // Only a missing tmux binary or a tmux non-zero exit (no such pane/session/server) is a
        // failure. A killed (timed-out) capture or other spawn error is unknown and must not
        // abandon the first prompt of a recovering tmux.
        if (!err) capFails = 0;
        else if (err.code === 'ENOENT' || (!err.killed && typeof err.code === 'number')) capFails++;
        if (!err) return settleTick(stdout);
        // A failed capture is no frame at all: never judge dialogs, questions or readiness from it.
        // pane gone (killed chat, dead tmux) — nothing left to settle; don't grind out the full 30s
        if (capFails >= 6) return finish('pane-gone');
        if (tries >= SETTLE_HARD_MAX_TICKS) return finish(false);
      });
  }, 500);
  const settleTick = (text) => {
    // capture-pane -e can color each word separately (Claude 2.1.286). Match visible text,
    // otherwise ANSI resets split the REPL footer and leave the first prompt pending forever.
    text = stripAnsi(text || '');
    if (text.trim()) lastFooterRow = text.trimEnd().split('\n').at(-1);
    // Antigravity's prompt screen ends with the same "? for shortcuts" footer row (agy 1.5.28,
    // test/fixtures/agy-1.5.28-repl.txt); like Claude's and Codex's, nothing else counts as ready.
    // A real footer wins over dialog phrases quoted in conversation, including resumed chats.
    // Startup dialogs do not render this footer; only act on them while it is absent.
    const segments = ['claude', 'codex'].includes(provider) ? require('./pane-segments').segment(text, provider) : null;
    // A complete Claude composer/footer starts the guarded delivery recheck.
    // Running or unknown footer states are refused there before any paste.
    if (provider === 'codex' ? require('./input-policy').codexIdleFooter(text, segments) : provider === 'claude' ?
      segments.composer && segments.footer.some(row => row.trim()) : hasReplFooter(text)) return finish(true);
    const action = segments?.replLive ? null : startupDialogAction(segments ? segments.dialog?.rows.join('\n') || '' : text, profile, provider);
    const asking = startupAsking(text, segments);
    askingSince = asking ? askingSince ?? tries : null;
    // An unknown dialog counts from its second frame: one half-drawn frame must not take the next dialog from Cockpit.
    const unanswerable = asking && tries - askingSince >= (action ? STARTUP_QUESTION_TICKS : 1);
    // Once shown, only positive evidence clears it (the same rule as reconcileStartup), never a partial,
    // blank or unknown frame; the loop's own end at the REPL clears it too.
    if (questionShown) { if (pastStartup(text, provider, segments)) showQuestion(false); }
    else showQuestion(unanswerable);
    // Never type the prompt blind. Live 2026-09-06: Claude auto-updated itself on launch and reached
    // the REPL 90.3s after new-session — the old `tries >= SETTLE_MAX_TICKS → finish(true)` typed the
    // prompt into a still-booting TUI, which discarded it, leaving the chat idle and promptless.
    if (tries >= SETTLE_HARD_MAX_TICKS) return finish(false);
    // The user is answering now: an automatic key could land on the next dialog.
    if (questionShown) return;
    // Dedupe ignores color-only changes after ANSI stripping, the safer direction: a repaint
    // cannot queue another Enter. Enter fires at most once per DISTINCT visible frame: a dialog
    // lingering across ticks must not queue a second Enter that would land on the NEXT dialog — permission dialogs can default their cursor
    // to "Yes, allow all edits… (shift+tab)", so a stray Enter is a silent-mode-escalation risk.
    if (action === 'enter') {
      if (text !== lastEnterFrame) {
        lastEnterFrame = text;
        try { tmuxAtLaunch(['send-keys', '-t', '=' + name + ':0', 'Enter']); } catch (e) {}
      }
    }
    else if (action === 'trust-down') {
      // Claude 2.1.259 parks the trust dialog's cursor on "No, exit", so a bare Enter now KILLS the
      // chat (verified live 2026-09-04). Step the cursor onto "Yes, I trust this folder" and let the
      // NEXT tick send Enter once the frame shows the cursor there: Down+Enter written back-to-back
      // arrive in one stdin read and the TUI swallows the Enter (probe 2, 2026-09-04). Re-send every
      // TRUST_RESEND_TICKS while the frame still shows "No" — a Down that lands before the dialog is
      // interactive is dropped, and the once-per-frame guard used for 'enter' would then park the
      // chat forever. Down on the last row does not wrap (verified), so re-sending is idempotent.
      if (tries - lastTrustDownTick >= TRUST_RESEND_TICKS) {
        lastTrustDownTick = tries;
        try { tmuxAtLaunch(['send-keys', '-t', '=' + name + ':0', 'Down']); } catch (e) {}
      }
    }
    else if (action === 'trust-enter') {
      // Trust dialog with the cursor on the accept row (either layout): Enter accepts. Rate-limited
      // re-send rather than once-per-frame, because a swallowed Enter leaves the frame unchanged;
      // ready is checked first every tick so nothing reaches the live REPL.
      if (tries - lastTrustEnterTick >= TRUST_RESEND_TICKS) {
        lastTrustEnterTick = tries;
        try { tmuxAtLaunch(['send-keys', '-t', '=' + name + ':0', 'Enter']); } catch (e) {}
      }
    }
    else if (/^key-[23]$/.test(action) && !digitsSent.has(action)) {
      // once per lifetime: a slow TUI redraw showing the already-answered dialog must not type a
      // second literal digit that would land in the next dialog or the REPL input
      digitsSent.add(action);
      try { tmuxAtLaunch(['send-keys', '-t', '=' + name + ':0', '-l', action.slice(4)]); } catch (e) {}
    }
  };
  // unref: the settle loop must never keep a process alive on its own (test runners, one-shot CLIs)
  timer.unref();
}

// Settle-loop tuning. SETTLE_MAX_TICKS × 500ms is the SOFT window: how long createChat holds the
// caller waiting for the REPL footer before answering with `promptPending` (90s: the 2026-09-04
// probes drew the trust dialog at ~28s and the footer at ~59s). SETTLE_HARD_MAX_TICKS × 500ms is
// the HARD cap (10 min) after which the loop stops without ever typing the prompt — a prompt typed
// before the REPL is ready is discarded (2026-09-04 dialog case, 2026-09-06 auto-update case).
// TRUST_RESEND_TICKS × 500ms is the interval at which each trust keystroke is re-sent.
// Both caps take an env override so the timeout paths are testable in seconds, not minutes.
// Overrides must be whole positive integers (bounded): "-5", "3abc" or "1e9" fall back to the default
// rather than collapsing the caps to the first poll (Review panel MINOR #9).
function tickOverride(envName, fallback) {
  const raw = process.env[envName];
  if (raw == null || !/^\d{1,6}$/.test(String(raw).trim())) return fallback;
  const n = Number(raw);
  return n >= 1 ? n : fallback;
}
const SETTLE_MAX_TICKS = tickOverride('CK_SETTLE_MAX_TICKS', 180);
const SETTLE_HARD_MAX_TICKS = Math.max(SETTLE_MAX_TICKS + 1, tickOverride('CK_SETTLE_HARD_MAX_TICKS', 1200));
const SETTLE_CAPTURE_TIMEOUT_MS = 1500;
// name → cancel function of the settle loop still waiting to type that chat's first prompt.
const settleLoops = new Map();
function isSettling(name) { return settleLoops.has(name); }
const TRUST_RESEND_TICKS = 6;
const PROMPT_LEFT_IN_BOX = 'Enter not accepted; prompt left in input box';
const PROMPT_MAYBE_IN_BOX = 'Enter not sent; prompt may be left in input box';
// 10s of 500ms ticks.
const STARTUP_QUESTION_TICKS = 20;
// Looser than prompt-reader's footers on purpose: any CLI's unknown startup dialog counts.
const STARTUP_FOOTER = /(?:^|·)\s*(?:(?:esc|enter)(?: to)? (?:cancel|exit|quit|skip|confirm|select|continue)|press enter to continue)\s*(?:·|$)/i;
// Cursor marker ("❯" or ">") at the start of a row, optionally numbered, on the decline option.
// Frames come from capture-pane -e, so callers strip ANSI first.
const TRUST_CURSOR_ON_NO = /^\s*[❯>]\s*(?:\d+\.\s*)?No\b/im;
function stripAnsi(s) { return String(s).replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ''); }

// Footer tokens occupy their own row or a middle-dot-separated status segment. Only the
// bottom three non-empty current-screen rows count; prose mentioning the words is not ready.
function hasReplFooter(text) {
  return text.split('\n').filter(line => line.trim()).slice(-3).some(line =>
    /(?:^\s*(?:❯\s*)?|·\s*)(?:\?\s+for shortcuts|←\s+for agents)(?=\s*(?:·|$)|\s{2,})/.test(line));
}

// Pure decision for the startup-dialog settle loop, extracted so real captured dialog frames can be
// regression-tested (the trust wording has now changed three times; an inline regex was untestable).
// Returns 'enter' (accept the dialog's default), 'trust-down' (trust dialog with the cursor parked
// on "No, exit" — step down to Yes), 'trust-enter' (trust dialog with the cursor on the accept row —
// Enter accepts), 'key-2' / 'key-3' (pick that option), or null (no dialog visible).
// The external-imports dialog (new in Claude ~2.1.3x) is checked FIRST and answered per profile:
// only DEV chats accept the default (Yes) — nondev AND dispatch decline (option 2), because an
// out-of-workspace CLAUDE.md import is exactly the vector those hardened profiles exist to avoid
// (panel MAJOR: the first cut gave dispatch the dev answer).
function startupDialogAction(text, profile, provider) {
  if (!text) return null;
  const plain = stripAnsi(text);
  // Never confirm an update offer: accepting it can replace the CLI and exit mid-launch.
  if (/Update available|Update now|npm install -g @openai\/codex/i.test(plain)) return null;
  if (/\bTrust this folder\?/i.test(plain)) {
    const lines = plain.split('\n');
    if (provider === 'claude') {
      const choice = require('./prompt-reader').claudeFolderTrustSelection(lines);
      return choice === 'no' ? 'trust-down' : choice === 'yes' ? 'trust-enter' : null;
    }
    if (provider && provider !== 'codex') return null;
    // Codex puts Quit directly below the accept option.
    const selected = lines.filter(row => /^\s*[›❯>]\s*\d+\./.test(row));
    return selected.length === 1 && /^\s*[›❯>]\s*1\.\s*Trust and continue\s*$/i.test(selected[0]) ? 'trust-enter' : null;
  }
  // Codex hook review: pick "Continue without trusting", never grant hook trust on the user's behalf.
  // Only Codex's exact three options; any other menu under that heading is left to the user.
  if (/^\s*Hooks need review\s*$/m.test(plain)) {
    const options = plain.split('\n').map(row => /^\s*(?:›\s*)?([1-9])\.\s+(.*?)\s*$/.exec(row)).filter(Boolean).map(m => m[1] + '. ' + m[2]);
    return provider === 'codex' && options.join('\n') === "1. Review hooks\n2. Trust all and continue\n3. Continue without trusting (hooks won't run)" ? 'key-3' : null;
  }
  if (/allow external imports|disable external imports/i.test(text)) {
    return profile === 'dev' ? 'enter' : 'key-2';
  }
  if (/trust the files|Yes, proceed|Do you trust|Is this a project you|Quick safety check/i.test(plain)) {
    // Claude 2.1.259 re-ordered the options ("❯ No, exit" above "Yes, I trust this folder") and
    // defaults the cursor to No. Enter there exits the CLI. Step down first ('trust-down'); once the
    // cursor row is the accept option, Enter accepts ('trust-enter', rate-limited re-send).
    if (TRUST_CURSOR_ON_NO.test(stripAnsi(text))) return 'trust-down';
    return 'trust-enter';
  }
  return null;
}
// The operator typed into the chat by hand (the recovery the "Prompt not delivered" badge asks for):
// the chat is prompted now, so clear the undelivered/pending markers and let /wrap work again.
// Returns true when a marker was cleared. (Review panel MAJOR #2.)
function clearPromptState(name) {
  if (!NAME_RE.test(name)) return false;
  // Manual recovery supersedes automatic delivery: a settle loop still waiting must not type the
  // original prompt a second time once the footer appears, nor re-mark the chat undelivered later.
  try { const cancel = settleLoops.get(name); if (cancel) cancel(); } catch (e) {}
  const chats = loadChats();
  const rec = chats.find(c => c.name === name);
  if (!rec || (!rec.pendingPrompt && !rec.promptUndelivered && !rec.startupQuestion)) return false;
  delete rec.pendingPrompt;
  delete rec.promptUndelivered;
  delete rec.promptUndeliveredReason;
  delete rec.startupQuestion;
  saveChats(chats);
  return true;
}

// A frame (ANSI already stripped) shows a startup dialog and no live REPL.
function startupAsking(text, segments) {
  return !segments?.replLive && (!!segments?.dialog || STARTUP_FOOTER.test(text.trimEnd().split('\n').at(-1)));
}
// The one pane rule that ends a startup question (settle loop and reconcileStartup alike): the
// provider's live input prompt. A blank, partial or unknown screen never counts.
function pastStartup(text, provider, segments) {
  if (['claude', 'codex'].includes(provider)) return !!(segments || require('./pane-segments').segment(text, provider)).replLive;
  return hasReplFooter(text);
}
// After the settle loop is gone, the first evidence that a chat moved past startup clears what the
// loop left: a recorded prompt delivered the first message (typed by hand in the terminal, say), a
// real session or a pane at the live prompt (pastStartup) ends a startup question. Returns true on a change.
function reconcileStartup(name, { session = null, pane = null, confirm = true } = {}) {
  if (!NAME_RE.test(name) || settleLoops.has(name)) return false;
  const chats = loadChats();
  const rec = chats.find(c => c.name === name && !c.closed);
  if (!rec || !(rec.startupQuestion || rec.pendingPrompt)) return false;
  // Only this launch counts: a resumed chat keeps its session and its old prompts.
  const launch = Number(rec.resumedAt || rec.createdAt) || 0;
  const prompted = Number(session?.lastPromptAt) > launch;
  const norm = value => String(value || '').replace(/\s+/g, ' ').trim();
  const last = norm(session?.lastPrompt), first = norm(rec.pendingPrompt);
  // The first message arrived only if the session's prompt is that message.
  // Codex rollouts keep the whole message. Claude's hook keeps the first 140 characters, so a copy of
  // exactly that length is inconclusive: confirm it against the transcript, or keep the recovery copy.
  const capped = (rec.provider || 'claude') === 'claude' && String(session?.lastPrompt || '').length === 140;
  const delivered = prompted && !!first && (capped
    ? confirm && first.startsWith(last) && norm(lastUserText(session?.transcriptPath)) === first
    : last === first);
  const started = !!session?.sessionId && !/^codex-pending-/.test(session.sessionId) && Number(session.lastActivityAt) > launch;
  const replUp = pane != null && !!rec.startupQuestion && !prompted && !started && pastStartup(stripAnsi(pane), rec.provider || 'claude');
  const before = JSON.stringify(rec);
  if (delivered) {
    rec.firstPromptSentAt ||= Number(session.lastPromptAt);
    for (const key of ['pendingPrompt', 'promptUndelivered', 'promptUndeliveredReason']) delete rec[key];
  }
  if (prompted || started || replUp) delete rec.startupQuestion;
  if (JSON.stringify(rec) === before) return false;
  saveChats(chats);
  return true;
}

// parseTranscript is memoized by the file's mtime and size, so a turn written after the hook is seen.
function lastUserText(transcriptPath) {
  try {
    // Consecutive user entries share one turn: the newest message is its last text block.
    const turn = require('./transcript').parseTranscript(transcriptPath).filter(t => t.role === 'you' && t.blocks?.some(b => b.type === 'text')).at(-1);
    return (turn?.blocks || []).filter(b => b.type === 'text').at(-1)?.text || '';
  } catch (_) { return ''; }
}

// Startup reconciliation: a settle loop lives only in memory, so a dashboard restart mid-settle
// orphans any record still carrying `pendingPrompt`. Nothing will ever type it now — mark it
// undelivered (text retained for manual recovery) so the badge, /wrap and dispatch all see the
// truth instead of a slot/refusal that never resolves. Returns the names reconciled.
function reconcilePendingPrompts() {
  const chats = loadChats();
  const hit = [];
  let cleared = false;
  for (const rec of chats) {
    if (!rec || rec.closed || settleLoops.has(rec.name)) continue;
    // A startup question outlives a restart while its pane does; reconcileStartup clears it on evidence.
    if (rec.startupQuestion && !isAlive(rec.name, { fresh: true })) { delete rec.startupQuestion; cleared = true; }
    if (!rec.pendingPrompt || rec.promptUndelivered) continue;
    rec.promptUndelivered = true;
    hit.push(rec.name);
  }
  if (cleared || hit.length) saveChats(chats);
  if (hit.length) {
    try { fs.appendFileSync(path.join(stateDir(), 'error.log'), new Date().toISOString() + ' promptUndelivered ' + hit.join(',') + ' (delivery interrupted by a cockpit restart)\n'); } catch (e) {}
  }
  return hit;
}

module.exports = { liveSessionNames, refreshLiveSessions, createChat, resumeChat, listChats, serializeChat, loadChatsStrict, recordAnswer, reconcileAnswer, persistTranscriptPath, clearPromptState, reconcilePendingPrompts, reconcileStartup, startupDialogAction, isSettling, isAlive, screen, screenAsync, frameAsync, inputScreen, cursorAsync, sendInput, sendCommand, inputDraft, pasteInput, sendKey, sendTermKeyAsync, withTermLane, killChat, slugify, deriveTitle, sanitizeUploadFilename, saveUpload, validate, validateModelEffort, isSafeId, isOllamaModelId, buildDispatchProfile, evidenceDenyRules, NAME_RE, MAX_UPLOAD_BYTES, MAX_PASTE_BYTES, MAX_INPUT_CHARS };
