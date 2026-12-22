// transcript.js — render a Claude Code session transcript (.jsonl) as readable, scrollable text.
// The controlled-chat live view only shows the current full-screen TUI frame (tmux keeps no
// scrollback for an alternate-screen app), so "read the whole session" is served from the
// transcript instead. Read-only, sandboxed to ~/.claude/projects, never throws. Zero deps.
const fs = require('fs');
const { stripVTControlCharacters } = require('util');
const path = require('path');
const os = require('os');

const transcriptMemo = new Map();
const MEMO_CAP = 32;
// Every sessions build asks for these small results once per card. Sharing the 32-entry cap with
// them meant 50 cards evicted each other and every build re-read every transcript (up to 4 MB each).
const cardMemo = new Map();
const CARD_KINDS = new Set(['contextForTranscript', 'completedActions', 'touchEvents']);
const CARD_MEMO_CAP = 512;

// Cached arrays are returned by reference; callers must not mutate transcript results.
function memoized(kind, real, readCap, empty, compute) {
  let st;
  try { st = fs.statSync(real); } catch (e) { return empty; }
  const [memo, cap] = CARD_KINDS.has(kind) ? [cardMemo, CARD_MEMO_CAP] : [transcriptMemo, MEMO_CAP];
  const key = kind + '\0' + real + '\0' + readCap;
  const hit = memo.get(key);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    memo.delete(key);
    memo.set(key, hit);
    return hit.result;
  }
  let result;
  try { result = compute(); } catch (e) { return empty; }
  memo.delete(key);
  memo.set(key, { mtimeMs: st.mtimeMs, size: st.size, result });
  while (memo.size > cap) memo.delete(memo.keys().next().value);
  return result;
}

function projectsRoot() { return process.env.CK_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects'); }

// Resolve `file` to its realpath and return it ONLY if it lands inside ~/.claude/projects, else null.
// This is the security gate for the token-authenticated /api/chats/:name/transcript route: without it,
// a caller could pass ?path= to read any file on disk. realpath both sides so symlinks can't escape the
// jail. Callers read the RETURNED realpath (not the original string) — resolving once and reading the
// canonical path closes the check-then-open (TOCTOU) window a symlink swap could otherwise slip through.
function resolveInJail(file) {
  if (!file || typeof file !== 'string') return null;
  let real, root;
  try { real = fs.realpathSync(file); } catch (e) { return null; }
  try { root = fs.realpathSync(projectsRoot()); } catch (e) { return null; }
  return (real === root || real.startsWith(root + path.sep)) ? real : null;
}
function isAllowed(file) { return resolveInJail(file) !== null; }

function clip(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
function hhmm(ts) {
  // ts is an ISO string on each transcript line; render a compact local HH:MM. Bad/absent -> ''.
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

// Bounded raw read shared by readTranscript/parseTranscript: whole file if small, else the LAST
// readCap bytes with the partial first line dropped. Throws propagate to the caller's catch.
function readBounded(real, readCap) {
  const st = fs.statSync(real);
  if (st.size <= readCap) return { raw: fs.readFileSync(real, 'utf8'), tailed: false };
  const fd = fs.openSync(real, 'r');
  let raw;
  try {
    const buf = Buffer.alloc(readCap);
    const n = fs.readSync(fd, buf, 0, readCap, st.size - readCap);
    raw = buf.slice(0, n).toString('utf8');
  } finally { fs.closeSync(fd); }
  const nl = raw.indexOf('\n');
  return { raw: nl >= 0 ? raw.slice(nl + 1) : raw, tailed: true };
}

// Turn one transcript line into 0+ display lines. Only user/assistant turns are rendered; the noisy
// bookkeeping types (mode, permission-mode, attachment, file-history-snapshot, ai-title, system,
// queue-operation, last-prompt) and the verbose blocks (thinking, tool_result) are dropped.
function renderLine(o, opts) {
  const t = o && o.type;
  if (t !== 'user' && t !== 'assistant') return [];
  const m = o.message; if (!m || typeof m !== 'object') return [];
  const who = t === 'user' ? '❯ you' : '● claude';
  const time = hhmm(o.timestamp);
  const head = (time ? '[' + time + '] ' : '') + who + ': ';
  const c = m.content;
  const out = [];
  if (typeof c === 'string') {
    if (c.trim()) out.push(head + clip(c, opts.maxText));
    return out;
  }
  if (!Array.isArray(c)) return [];
  let saidHead = false;
  for (const b of c) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && b.text && b.text.trim()) {
      out.push(head + clip(b.text, opts.maxText));
      saidHead = true;
    } else if (b.type === 'tool_use') {
      const inp = b.input && Object.keys(b.input).length ? ' · ' + clip(JSON.stringify(b.input), opts.maxTool) : '';
      out.push('    ⛭ ' + clip(b.name || 'tool', 40) + inp);
      saidHead = true;
    }
    // skip: thinking (internal), tool_result (huge/noisy), images, etc.
  }
  return saidHead ? out : [];
}

// Read a transcript file and return a readable, size-capped string. Options are for tests.
function readTranscript(file, opts) {
  opts = opts || {};
  const o = {
    maxText: opts.maxText || 4000,   // per text block
    maxTool: opts.maxTool || 160,    // per tool_use input summary
    maxTurns: opts.maxTurns || 6000, // total display lines kept (keeps the TAIL if exceeded)
    maxBytes: opts.maxBytes || 500000,
    readCap: opts.readCap || 4 * 1024 * 1024, // never slurp more than this many bytes of raw .jsonl
  };
  const real = resolveInJail(file);
  if (!real) return '';
  return memoized('readTranscript', real, o.readCap, '', () => readTranscriptUncached(real, o));
}

function readTranscriptUncached(real, o) {
  // Bound the READ itself: transcripts grow to many MB and full-log mode polls every ~1s, so never load
  // the whole file into the single shared server (OOM / stall risk). If it's over the cap, read only the
  // last readCap bytes (the tail is what a reader wants) and drop the partial first line.
  let raw, tailed = false;
  try { ({ raw, tailed } = readBounded(real, o.readCap)); } catch (e) { return ''; }
  const disp = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let ev; try { ev = JSON.parse(line); } catch (e) { continue; }
    const rows = renderLine(ev, o);
    for (const r of rows) {
      if (r.startsWith('[') && r.includes('❯ you:') && disp.length) disp.push(''); // blank line before each new user turn
      disp.push(r);
    }
  }
  if (!disp.length) return '';
  let head = '';
  let kept = disp;
  if (disp.length > o.maxTurns) {
    kept = disp.slice(-o.maxTurns);
    head = '… [' + (disp.length - o.maxTurns) + ' earlier lines truncated] …\n\n';
  } else if (tailed) {
    head = '… [earlier session truncated — showing the most recent activity] …\n\n';
  }
  let text = head + kept.join('\n');
  if (text.length > o.maxBytes) text = '… [truncated to last ' + o.maxBytes + ' chars] …\n\n' + text.slice(-o.maxBytes);
  return text;
}

// A friendly one-liner for a tool chip, from the tool_use input. Prefers the human-written
// description, then the most identifying arg. Unknown/odd inputs -> ''.
function toolLabel(input, cap, transformText = value => value) {
  if (!input || typeof input !== 'object') return '';
  for (const k of ['description', 'command', 'file_path', 'path', 'pattern', 'query', 'url', 'prompt', 'skill', 'subject', 'title']) {
    if (typeof input[k] === 'string' && input[k].trim()) return clip(transformText(input[k]), cap);
  }
  return '';
}

// parseTranscript(file, opts) -> [{ role:'you'|'claude', ts, blocks:[...] }] — structured turns for
// the /chat bubble view. Same jail + bounded tail-read as readTranscript. Never throws; foreign or
// unreadable paths -> []. Harness plumbing (system-reminders, command wrappers, tool_result payloads,
// thinking, sidechain lines) is filtered so a non-dev sees only the real conversation.
function parseTranscript(file, opts) {
  opts = opts || {};
  const o = {
    maxText: opts.maxText || 20000,
    maxLabel: opts.maxLabel || 120,
    maxTurns: opts.maxTurns || 400,
    readCap: opts.readCap || 4 * 1024 * 1024,
    customTransform: typeof opts.transformText === 'function',
    transformText: typeof opts.transformText === 'function' ? opts.transformText : value => value,
  };
  const real = resolveInJail(file);
  if (!real) return [];
  // Sanitizers must see complete source strings, before clipping or whitespace
  // normalization. Bypass the shared UI cache: callbacks may implement different
  // trust policies, and a cached UI result has already lost the original bytes.
  if (typeof opts.transformText === 'function') {
    try { return parseTranscriptUncached(real, o); } catch (_) { return []; }
  }
  return memoized('parseTranscript', real, o.readCap, [], () => parseTranscriptUncached(real, o));
}

// Some entries put <command-message> before <command-name>.
function localCommand(content) {
  if (typeof content !== 'string') return null;
  const name = /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/?([^<\s]{1,80})<\/command-name>/.exec(content);
  if (name) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(content)?.[1].trim();
    return { role: 'you', text: '/' + name[1] + (args ? ' ' + args : '') };
  }
  const out = /^\s*<local-command-(stdout|stderr)>([\s\S]*)<\/local-command-\1>\s*$/.exec(content);
  if (!out) return null;
  const body = stripVTControlCharacters(out[2]).trim();
  if (!body) return { skip: true };
  // md.js closes a fence only on a run at least as long as the one that opened it.
  const fence = '`'.repeat((body.match(/`+/g) || []).reduce((longest, run) => Math.max(longest, run.length + 1), 3));
  return { role: 'claude', text: fence + '\n' + body + '\n' + fence };
}

function parseTranscriptUncached(real, o) {
  let raw;
  try { const r = readBounded(real, o.readCap); raw = typeof r === 'string' ? r : r.raw; } catch (e) { return []; }
  const lines = raw.split('\n');
  const statuses = new Map(); // tool_use id -> 'done' | 'error'
  for (const line of lines) {
    if (!line || line.indexOf('tool_result') < 0) continue;
    let ev; try { ev = JSON.parse(line); } catch (e) { continue; }
    const c = ev && ev.message && ev.message.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) if (b && b.type === 'tool_result' && b.tool_use_id) statuses.set(b.tool_use_id, b.is_error ? 'error' : 'done');
  }
  // Harness plumbing that surfaces as user/assistant TEXT but is NOT real conversation: the specific
  // wrapper tags Claude Code injects, the local-command preamble, and the interrupt marker. Kept
  // NARROW (named tags, not "any line starting with <") so a teammate who types "<3" or pastes an HTML
  // snippet still sees their own message. Synthetic whole-turn injections (skill walls, post-compaction
  // continuation summaries) carry isMeta/isCompactSummary and are dropped by flag below, not by text.
  // Tag list verified against the real ~/.claude/projects transcripts (task-notification, system-reminder,
  // command-*, local-command-*, and the `!command` echoes bash-input/bash-stdout/bash-stderr — the last
  // three carry NO isMeta flag, so they must be caught here or they render as bogus "you" bubbles).
  const HARNESS_TEXT = /^\s*(<\/?(system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr|task-notification|budget|user-prompt-submit-hook|session-start-hook)\b|Caveat: The messages below were generated by the user while running local commands|\[Request interrupted by user)/i;
  const turns = [];
  // The UI view keys file cards to these ids; sanitized (MCP) projections never carry them.
  const uiId = id => (!o.customTransform && typeof id === 'string' && id ? { id } : {});
  const commandTurns = new WeakSet();
  const push = (role, ts, block) => {
    const last = turns[turns.length - 1];
    if (last && last.role === role && !commandTurns.has(last)) { last.blocks.push(block); return; }
    turns.push({ role, ts: ts || '', blocks: [block] });
  };
  for (const line of lines) {
    if (!line) continue;
    let ev; try { ev = JSON.parse(line); } catch (e) { continue; }
    // Drop synthetic / non-conversation turns: subagent traffic (isSidechain), harness-injected turns
    // like Skill-tool instruction walls (isMeta), and post-compaction continuation summaries
    // (isCompactSummary) — each would otherwise render as a giant bubble the non-dev never sent.
    if (ev.isSidechain === true || ev.isMeta === true || ev.isCompactSummary === true) continue;
    const t = ev.type;
    const ts = typeof ev.timestamp === 'string' ? o.transformText(ev.timestamp) : ev.timestamp || '';
    const command = localCommand(t === 'user' ? ev.message?.content : t === 'system' && ev.subtype === 'local_command' ? ev.content : null);
    // Never merged with a neighbour turn: Hermes would read a command's output as a reply.
    if (command?.skip) continue;
    if (command) {
      const turn = { role: command.role, ts: ts || '', blocks: [{ type: 'text', text: command.text, ...uiId(ev.uuid) }] };
      commandTurns.add(turn);
      turns.push(turn);
      continue;
    }
    if (t !== 'user' && t !== 'assistant') continue;
    const m = ev.message; if (!m || typeof m !== 'object') continue;
    const role = t === 'user' ? 'you' : 'claude';
    const c = m.content;
    if (typeof c === 'string') {
      const s = c.trim();
      if (s && !HARNESS_TEXT.test(s)) push(role, ts, { type: 'text', text: c, ...uiId(ev.uuid) });
      continue;
    }
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        const s = b.text.trim();
        if (!HARNESS_TEXT.test(s)) push(role, ts, { type: 'text', text: b.text, ...uiId(ev.uuid) });
      } else if (b.type === 'tool_use' && role === 'claude') {
        push(role, ts, { type: 'tool', name: o.transformText(String(b.name || 'tool')).slice(0, 60), label: toolLabel(b.input, o.maxLabel, o.transformText), status: statuses.get(b.id) || 'running', ...uiId(b.id) });
      }
    }
  }
  // Sanitize a logical turn once: a credential can cross text-block boundaries.
  for (const turn of turns) {
    if (!o.customTransform) {
      for (const b of turn.blocks) if (b.type === 'text') b.text = b.text.trim().slice(0, o.maxText);
      continue;
    }
    const texts = turn.blocks.filter(b => b.type === 'text');
    if (texts.length) {
      texts[0].text = o.transformText(texts.map(b => b.text).join('')).trim().slice(0, o.maxText);
      const rest = new Set(texts.slice(1));
      turn.blocks = turn.blocks.filter(b => !rest.has(b));
    }
  }
  // an interrupted / stale tool call must not spin forever: only the FINAL turn may say 'running'
  for (let i = 0; i < turns.length - 1; i++) {
    for (const b of turns[i].blocks) if (b.type === 'tool' && b.status === 'running') b.status = 'done';
  }
  return turns.length > o.maxTurns ? turns.slice(-o.maxTurns) : turns;
}

// MCP has its own projection: UI tool labels and raw inputs must never become
// Hermes read output. Keep raw text until the selected logical turns are sanitized.
function readMcpTranscript(file, evidence = {}) {
  const real = resolveInJail(file);
  if (!real) return { turns: [], pending: null };
  const retiredIds = new Set(evidence.retiredIds || []);
  const retiredBefore = Number(evidence.retiredBefore) || 0;
  const memoKey = 'mcpProjection-v3:' + retiredBefore + ':' + [...retiredIds].join(',');
  if (evidence.fresh) transcriptMemo.delete(memoKey + '\0' + real + '\0' + (4 * 1024 * 1024));
  return memoized(memoKey, real, 4 * 1024 * 1024, { turns: [], pending: null }, () => {
    // Tail truncation alone is not ambiguity: long sessions still have complete
    // recent tool calls. readBounded drops the cut first line; candidate/result
    // checks below and live-dialog agreement decide whether a call can bind.
    const { raw } = readBounded(real, 4 * 1024 * 1024);
    const turns = [], uses = new Map(), results = new Set(), messageUses = new Map();
    let ambiguous = false;
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let ev; try { ev = JSON.parse(line); } catch (_) { ambiguous = true; continue; }
      if (!ev || ev.isSidechain || ev.isMeta || ev.isCompactSummary) continue;
      if (!['user', 'assistant'].includes(ev.type)) continue;
      const content = ev.message?.content;
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      if (!Array.isArray(blocks)) continue;
      const projected = [];
      for (const b of blocks) {
        if (!b) continue;
        if (b.type === 'tool_result' && b.tool_use_id) results.add(b.tool_use_id);
        if (b.type === 'text' && typeof b.text === 'string') projected.push({ type: 'text', text: b.text });
        if (ev.type === 'assistant' && b.type === 'tool_use') {
          const messageId = typeof ev.message.id === 'string' && ev.message.id ? ev.message.id : null;
          if (messageId) messageUses.set(messageId, (messageUses.get(messageId) || 0) + 1);
          const retired = retiredIds.has(b.id) || (retiredBefore > 0 && Date.parse(ev.timestamp) <= retiredBefore);
          if (!retired && !['Agent', 'Task'].includes(b.name)) {
            if (!b.id || uses.has(b.id)) ambiguous = true;
            uses.set(b.id, { ...b, messageId, executionCwd: ev.cwd });
          }
          projected.push({ type: 'tool', name: String(b.name || 'tool') });
        }
      }
      if (!projected.length) continue;
      const role = ev.type === 'user' ? 'you' : 'claude';
      const last = turns[turns.length - 1];
      if (last?.role === role) last.blocks.push(...projected);
      else turns.push({ role, blocks: projected });
    }
    const unmatched = [...uses.values()].filter(b => !results.has(b.id));
    let pending = null;
    if (!ambiguous && unmatched.length === 1) {
      const b = unmatched[0], input = b.input || {};
      // Claude stamps sibling tool blocks with the cwd from before any ran.
      // Even a completed sibling may have changed the shell's directory.
      if (typeof b.messageId !== 'string' || !b.messageId || messageUses.get(b.messageId) > 1) delete b.executionCwd;
      const field = ['command', 'file_path', 'pattern', 'path', 'url', 'query'].find(k => typeof input[k] === 'string' && input[k]);
      if (typeof b.name === 'string') pending = { id: b.id, name: b.name, input, ...(typeof b.executionCwd === 'string' ? { executionCwd: b.executionCwd } : {}), command: (field ? input[field] : '') + (['Grep', 'Glob'].includes(b.name) && input.path ? ' ' + input.path : '') };
    }
    const projection = { turns: turns.slice(-400), pending };
    Object.defineProperty(projection, 'bindingAmbiguous', { value: ambiguous || unmatched.length > 1 });
    return projection;
  });
}

// Files actually changed by recently completed mutating tools. Used by duplicate-work detection;
// reads and failed/unpaired writes are deliberately excluded to avoid noisy false overlap.
function recentTouchedFiles(file, cwd, opts) {
  opts = opts || {};
  const real = resolveInJail(file);
  if (!real) return [];
  const now = Number(opts.now || Date.now());
  const recentMs = Number(opts.recentMs || 60 * 60 * 1000);
  const readCap = Number(opts.readCap || 4 * 1024 * 1024);
  // The parse depends only on the transcript; the time window and cwd apply per call.
  const edits = memoized('touchEvents', real, readCap, [], () => {
    const lines = readBounded(real, readCap).raw.split('\n'), results = new Map(), events = [];
    for (const line of lines) {
      let event; try { event = JSON.parse(line); } catch (e) { events.push(null); continue; }
      events.push(event);
      const content = event && event.message && event.message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) if (block && block.type === 'tool_result' && block.tool_use_id) results.set(block.tool_use_id, !block.is_error);
    }
    const mutating = new Set(['edit', 'write', 'multiedit', 'notebookedit']);
    const out = [];
    for (const event of events) {
      if (!event || event.isSidechain === true || event.isMeta === true) continue;
      const at = Date.parse(event.timestamp);
      if (!Number.isFinite(at)) continue;
      const content = event.message && event.message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!block || block.type !== 'tool_use' || !results.get(block.id) || !mutating.has(String(block.name || '').toLowerCase())) continue;
        const input = block.input || {}, value = input.file_path || input.path;
        if (typeof value === 'string' && value.trim()) out.push({ at, value });
      }
    }
    return out;
  });
  const touched = [];
  for (const { at, value } of edits) {
    if (now - at > recentMs || at > now + 60000) continue;
    const normalized = path.normalize(path.isAbsolute(value) ? value : path.resolve(cwd || '.', value));
    const prior = touched.indexOf(normalized);
    if (prior >= 0) touched.splice(prior, 1);
    touched.push(normalized);
  }
  return touched.slice(-20);
}

// Paths named in replies catch outputs made by Bash scripts. Candidates only: the caller checks each on disk.
const MENTION = /`(?<code>[^`\n]+)`|\]\(\s*<(?<angle>[^>\n]+)>\s*\)|\]\(\s*(?<link>[^)\s]+)\s*\)|(?:^|[\s"'(\[{=])(?<bare>(?:~\/|\/)[^\s`"'<>()[\]{}|,;*]+)/g;
function mentionedPaths(text, cwd) {
  const out = [];
  for (const { groups: g } of String(text || '').matchAll(MENTION)) {
    const linked = g.angle || g.link;
    let value = (g.code || linked || g.bare || '').trim();
    if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('#')) continue;
    if (!linked && !/^(~\/|\/)/.test(value)) continue;
    // Markdown link destinations are URL-encoded (`audit%20report.pdf`); a malformed escape keeps the raw text.
    if (linked) try { value = decodeURIComponent(value); } catch (_) {}
    value = value.replace(/[.,:;!?]+$/, '').replace(/:\d+(:\d+)?$/, '');
    if (value.startsWith('~/')) value = path.join(os.homedir(), value.slice(2));
    else if (!path.isAbsolute(value)) {
      if (!cwd) continue;
      value = path.resolve(cwd, value);
    }
    out.push(path.normalize(value));
  }
  return out;
}

// Candidates only, like mentions: the caller keeps those that exist inside the roots and changed during the chat.
const COMMAND_TOKEN_CAP = 20;
// Shell words with quotes and backslash escapes resolved, so `"/x/My Movies/a.mp4"` stays one path.
function shellWords(command) {
  const words = [], text = String(command || '').slice(0, 20000);
  let word = null, quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && /["\\$`]/.test(text[i + 1] || '')) word += text[++i];
      else word += c;
    } else if (c === "'" || c === '"') { quote = c; word = word || ''; }
    else if (c === '\\' && i + 1 < text.length) word = (word || '') + text[++i];
    else if (/[\s;|&<>()]/.test(c)) { if (word !== null) words.push(word); word = null; }
    else word = (word || '') + c;
  }
  if (word !== null) words.push(word);
  return words;
}
function commandPaths(command, cwd) {
  const out = [];
  for (let word of shellWords(command).slice(0, 400)) {
    // `--out=x.pdf` and `OUT=/x/y.pdf` name their value; a bare flag names nothing.
    if (word.startsWith('-') || /^\w+=/.test(word)) word = word.includes('=') ? word.slice(word.indexOf('=') + 1) : '';
    if (!word || word.length > 1024 || word.includes('\n')) continue;
    if (word.startsWith('~/')) out.push(path.join(os.homedir(), word.slice(2)));
    else if (path.isAbsolute(word)) out.push(path.normalize(word));
    else if (cwd && /^[\w.@+-][\w.@+/ -]*\.[A-Za-z0-9]{1,5}$/.test(word)) out.push(path.resolve(cwd, word));
    if (out.length >= COMMAND_TOKEN_CAP * 2) break;
  }
  return out;
}

function inputPaths(input) {
  const out = [], stack = [[input, 0]];
  while (stack.length && out.length < COMMAND_TOKEN_CAP) {
    const [value, depth] = stack.pop();
    if (typeof value === 'string') {
      if (value.length < 1024 && /^(~\/|\/)[^\n]+$/.test(value)) out.push(path.normalize(value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value));
    } else if (value && typeof value === 'object' && depth < 4) {
      for (const child of Object.values(value).slice(0, 100)) stack.push([child, depth + 1]);
    }
  }
  return out;
}

const resultText = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : '';

// Only an artifact tool that publishes returns the artifact's own page; a list or read result names other artifacts.
const ARTIFACT_PUBLISH = /artifact.*__(publish_\w+|edit_version|create_from_type)$/;
function artifactLinks(text) {
  let title = '', field = '';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.title === 'string') title = parsed.title;
    if (parsed && typeof parsed.url === 'string') field = parsed.url;
  } catch (_) {}
  const links = [];
  // The result's own `url` names the artifact; the text is scanned only when it has none.
  for (const raw of field ? [field] : [...String(text).matchAll(/https:\/\/[^\s"'<>\\)\]}]+/g)].map(m => m[0])) {
    let url;
    try { url = new URL(raw.replace(/[.,;:]+$/, '')); } catch (_) { continue; }
    if (url.protocol !== 'https:' || url.host !== 'claude.ai' || url.username || url.password) continue;
    if (!links.some(l => l.url === url.href)) links.push({ url: url.href, title });
    if (links.length >= 5) break;
  }
  return links;
}

// `startTs` is the oldest event in the parsed window: a command's file counts only if it changed since then.
const FILE_SOURCE_CAP = 100;
function chatFileScan(file, opts) {
  opts = opts || {};
  const empty = { touched: [], mentioned: [], commands: [], links: [], startTs: '' };
  const real = resolveInJail(file);
  if (!real) return empty;
  const readCap = Number(opts.readCap || 4 * 1024 * 1024);
  // No recorded cwd: relative paths have no base, so they are skipped rather than resolved against ours.
  const cwd = opts.cwd ? path.resolve(opts.cwd) : '';
  return memoized('chatFileScan\0' + cwd + '\0' + os.homedir(), real, readCap, empty, () => {
    let raw;
    try { raw = readBounded(real, readCap).raw; } catch (e) { return empty; }
    const events = [], success = new Set();
    for (const line of raw.split('\n')) {
      let event; try { event = JSON.parse(line); } catch (e) { continue; }
      const content = event && event.message && event.message.content;
      if (typeof content !== 'string' && !Array.isArray(content)) continue;
      events.push(event);
      if (Array.isArray(content)) for (const block of content) {
        if (block && block.type === 'tool_result' && block.tool_use_id && !block.is_error) success.add(block.tool_use_id);
      }
    }
    const mutating = new Set(['edit', 'write', 'multiedit', 'notebookedit']);
    const touched = new Map(), mentioned = new Map(), commands = new Map(), links = new Map(), tools = new Map();
    let startTs = '';
    const record = (map, file, kind, ref, ts, extra) => {
      const prior = map.get(file);
      if (prior && prior.events.some(e => e.ref === ref && e.kind === kind)) return;
      const list = [{ kind, ref, ts }, ...(prior ? prior.events : [])].slice(0, 50);
      map.delete(file);
      const title = (extra && extra.title) || (prior && prior.title);
      map.set(file, { ...(title ? { title } : {}), path: file, lastTs: ts, kind: list.some(e => e.kind === 'created') ? 'created' : kind, ref, events: list });
    };
    for (const event of events) {
      if (event.isSidechain === true || event.isMeta === true) continue;
      const content = event.message.content, ts = event.timestamp || '';
      if (Date.parse(ts) && (!startTs || Date.parse(ts) < Date.parse(startTs))) startTs = ts;
      if (event.type === 'assistant') {
        const texts = typeof content === 'string' ? [content] : content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text);
        for (const text of texts) for (const value of mentionedPaths(text, cwd)) record(mentioned, value, 'mentioned', String(event.uuid || ''), ts);
      }
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block && block.type === 'tool_result' && !block.is_error) {
          const tool = tools.get(block.tool_use_id) || '', text = resultText(block.content), ref = String(block.tool_use_id);
          if (tool !== 'bash' && !tool.startsWith('mcp__')) continue;
          for (const value of mentionedPaths(text, '').slice(0, COMMAND_TOKEN_CAP)) record(commands, value, 'command', ref, ts);
          if (ARTIFACT_PUBLISH.test(tool)) for (const link of artifactLinks(text)) record(links, link.url, 'artifact', ref, ts, { title: link.title });
          continue;
        }
        const tool = block && String(block.name || '').toLowerCase();
        if (!block || block.type !== 'tool_use') continue;
        tools.set(block.id, tool);
        if (!success.has(block.id)) continue;
        const input = block.input || {};
        if (tool === 'bash') {
          for (const value of commandPaths(input.command, cwd)) record(commands, value, 'command', String(block.id), ts);
          continue;
        }
        if (tool.startsWith('mcp__')) {
          for (const value of inputPaths(input)) record(commands, value, 'command', String(block.id), ts);
          continue;
        }
        if (!mutating.has(tool)) continue;
        const value = input.file_path || input.notebook_path || input.path;
        if (typeof value !== 'string' || !value.trim()) continue;
        if (!path.isAbsolute(value) && !cwd) continue;
        const normalized = path.normalize(path.isAbsolute(value) ? value : path.resolve(cwd, value));
        record(touched, normalized, tool === 'write' ? 'created' : 'edited', String(block.id), ts);
      }
    }
    const newestFirst = map => [...map.values()].reverse();
    return { touched: newestFirst(touched), mentioned: newestFirst(mentioned), commands: newestFirst(commands), links: newestFirst(links), startTs };
  });
}
const filesTouched = (file, opts) => chatFileScan(file, opts).touched.slice(0, FILE_SOURCE_CAP);
const filesMentioned = (file, opts) => chatFileScan(file, opts).mentioned.slice(0, FILE_SOURCE_CAP);

function completedActions(file, opts) {
  opts = opts || {};
  const real = resolveInJail(file);
  if (!real) return [];
  const readCap = opts.readCap || 4 * 1024 * 1024;
  return memoized('completedActions', real, readCap, [], () => {
    let raw;
    try { raw = readBounded(real, readCap).raw; } catch (e) { return []; }
    const lines = raw.split('\n'), success = new Set();
    for (const line of lines) {
      let event; try { event = JSON.parse(line); } catch (e) { continue; }
      const content = event && event.message && event.message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) if (block && block.type === 'tool_result' && block.tool_use_id && !block.is_error) success.add(block.tool_use_id);
    }
    const actions = [];
    for (const line of lines) {
      let event; try { event = JSON.parse(line); } catch (e) { continue; }
      if (event && (event.isSidechain === true || event.isMeta === true)) continue;
      const content = event && event.message && event.message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) if (block && block.type === 'tool_use' && success.has(block.id)) {
        actions.push({ name: String(block.name || 'tool').slice(0, 60), label: toolLabel(block.input, 120), ts: event.timestamp || '' });
      }
    }
    return actions.slice(-3);
  });
}

module.exports = {
  readTranscript, parseTranscript, readMcpTranscript, recentTouchedFiles, filesTouched, filesMentioned, chatFileScan, commandPaths, artifactLinks, completedActions, isAllowed,
  // Shared low-level primitives for other transcript-derived summaries. Additive exports keep the
  // existing public API intact; callers supply distinct memo kinds so their cached values cannot mix.
  readBounded, memoized,
};
