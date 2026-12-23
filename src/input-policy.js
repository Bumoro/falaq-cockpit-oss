const { segment, agyDraft, MODE_LABEL, withoutNotices, codexModelFooter, codexShortcutFooter, codexQueueFooter, visibleRow: stripVTControlCharacters } = require('./pane-segments');

const SHORTCUTS_ROW = new RegExp('^\\s*(?:' + MODE_LABEL + '\\s*·\\s*|(?:⏸|⏵⏵|▸▸)\\s*)?\\? for shortcuts(?:\\s*·\\s*← for agents)?\\s*$');
const MODE_ITEM = new RegExp('^' + MODE_LABEL + '(?: \\(shift\\+tab to cycle\\))?$');
function idleFooter(pane) {
  const parts = segment(pane, 'claude');
  if (!parts.composer || parts.dialog) return false;
  const below = parts.footer.map(stripVTControlCharacters).filter(row => row.trim());
  const status = parts.status.map(stripVTControlCharacters);
  if (status.some(row => row.trim())) return false;
  // tmux rows are bounded by the pane width; an oversized row is not a real
  // footer, and rejecting it first keeps the suffix regexes below linear-time.
  if (below.some(row => row.length > 512)) return false;
  if (below.some(row => /esc to interrupt|Do you want|[✢✳✶✻✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]|^\s*[❯›>]\s*\d+[.)]/i.test(row))) return false;
  const footer = raw => {
    const row = withoutNotices(raw)
      .replace(/ · ↓ to manage\s*$/, '')
      // The navigation hint shows an agent count when background agents exist.
      .replace(/← (?:1 agent|(?:[2-9]|[1-9]\d) agents)\s*$/, '← for agents');
    // Real 2.1.291 startup capture: auto mode + cycle hint can briefly precede
    // the manual-mode redraw. Recognize footer grammar, never suggestion prose.
    // Real 2.1.292 replaces the mode footer with this hint after a large paste.
    if (/^\s*paste again to expand\s*$/.test(row) || /^\s*(?:·\s*)?← for agents\s*$/.test(row) || SHORTCUTS_ROW.test(row)) return true;
    // Real 2.1.294 capture: plugins append short items between the mode and the
    // agents hint ("⏵⏵ auto mode on (shift+tab to cycle) · ⧉ ladder · ← for agents").
    // Split on "·" and recognize every item positively (no nested quantifiers).
    const items = row.length <= 240 ? row.split('·').map(item => item.trim()) : [];
    if (!MODE_ITEM.test(items[0] || '')) return false;
    const rest = items.slice(1);
    if (rest.at(-1) === '← for agents') rest.pop();
    return rest.filter(item => item.startsWith('⧉ ')).length <= 3 && rest.every(pluginItem);
  };
  // Plugin names are bounded identifiers, never state words or instructions.
  // Claude 2.1.325 shell, monitor and background-task counters are separately recognized items.
  const pluginItem = item => item === '/tasks to see subagents' || (/^⧉ [\w.-]{1,40}$/.test(item) && !unsafe.test(item.slice(2))) || /^(?:1 (?:shell|monitor|background task)|(?:[2-9]|[1-9]\d) (?:shells|monitors|background tasks)|(?:1 shell|(?:[2-9]|[1-9]\d) shells), (?:1 monitor|(?:[2-9]|[1-9]\d) monitors))$/.test(item);
  const unsafe = /\b(?:enter|esc|press|continue|proceed|confirm|cancel|allow|deny|approve|select|permission|yes|no|working|processing|interrupt|waiting|running|thinking|y\/n)\b|[?…↵⏳]/i;
  // A configured statusLine renders its own row between the composer and the
  // mode footer. Recognize the mini context line or the GSD statusline grammar:
  // [update notice │] MODEL[ meter] [│ task] │ DIR[ meter][ │ last: /cmd],
  // e.g. "Opus 5.5 │ alexoperator ███░░░░░░░ 31%".
  const statusLine = row => {
    if (row.length > 240) return false;
    // Mini's configured statusline-command.sh uses this exact context/usage grammar.
    if (/^\s*(?:Opus|Sonnet|Haiku|Fable|Claude)(?: [\w.]{1,12}){0,3}  \|  ctx: (?:no data yet|\d{1,6}(?:\.\d{1,3})?k\/\d{1,6}(?:\.\d{1,3})?k \(\d{1,3}%\))(?:  \|  usage: (?:5h:\d{1,3}%(?:  7d:\d{1,3}%)?|7d:\d{1,3}%))?\s*$/.test(row)) return !unsafe.test(row.trim().split('  |  ')[0]);
    const segs = row.trim().split(' │ ');
    while (segs.length && /^(?:⬆ \/gsd:update|⚠ dev install — re-run installer to sync hooks|⚠ stale hooks — run \/gsd:update)$/.test(segs[0])) segs.shift();
    if (segs.length && /^last: \/[\w:-]{1,40}$/.test(segs.at(-1))) segs.pop();
    if (segs.length < 2 || segs.length > 3) return false;
    const meter = '(?: (?:💀 )?[█░]{10} \\d{1,3}%)?';
    if (!new RegExp('^(?:Opus|Sonnet|Haiku|Fable|Claude)(?: [\\w.]{1,12}){0,3}' + meter + '$').test(segs[0])) return false;
    // A folder name may hold single spaces.
    if (!new RegExp('^[\\w.@+-]{1,80}(?: [\\w.@+-]{1,80}){0,7}' + meter + '$').test(segs.at(-1)) || (/\w \w/.test(segs.at(-1)) && unsafe.test(segs.at(-1)))) return false;
    // The middle segment is the active todo / GSD state: free prose, bounded and
    // never a menu, confirmation or running hint.
    return segs.length === 2 || (segs[1].length <= 80 && !unsafe.test(segs[1]) && !/[❯›>│]/.test(segs[1]));
  };
  const last = below.length - 1;
  return below.length > 0 && below.length - 1 <= 3 && footer(below[last]) &&
    below.slice(0, last).every(row => footer(row) || statusLine(row));
}

// What a chat's screen says about the main thread: 'idle', 'running' or '' when neither is plain.
function screenState(pane) {
  if (idleFooter(pane)) return 'idle';
  const parts = segment(pane);
  return [...parts.status, ...parts.footer].map(stripVTControlCharacters).some(row => /esc to interrupt|^\s*(?:[✢✳✶✻✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \S[^…]*|· \S+)…/.test(row)) ? 'running' : '';
}

// Codex indents wrapped rows and replaces big pastes with a character count.
// Only compare a fresh paste into a verified empty composer, never an append.
function codexDraftMatches(text, value) {
  if (!text || !value) return false;
  if (text === value.trim()) return true;
  if (/^\[Pasted Content \d+ chars\]$/.test(text)) {
    const length = Array.from(value).length;
    return length > 1000 && text === '[Pasted Content ' + length + ' chars]';
  }
  return wrappedDraftMatches(text, value);
}

function wrappedDraftMatches(text, value) {
  const expected = value.trim();
  let offset = 0;
  for (const row of text.split('\n')) {
    for (const part of row.trim().match(/[^ \t]+|[ \t]+/g) || []) {
      if (/^[ \t]/.test(part)) {
        const start = offset;
        while (expected[offset] === ' ' || expected[offset] === '\t') offset++;
        const gap = expected.slice(start, offset);
        if (gap !== part && !gap.includes('\t')) return false;
      } else {
        if (!expected.startsWith(part, offset)) return false;
        offset += part.length;
      }
    }
    while (offset < expected.length && /\s/.test(expected[offset])) offset++;
  }
  return offset === expected.length;
}

// Codex has an unboxed composer, a model footer below it, and
// a live activity row immediately above it. Composer prose is never status.
function codexIdleFooter(pane, parts = segment(pane, 'codex'), expectedDraft = '') {
  if (!parts.composer || parts.dialog) return false;
  // 0.162 adds a shortcuts row, optionally with a warning counter; a non-empty
  // composer can leave only the right-aligned warning counter on that row.
  // Every footer row must match the allowlist; unknown suffixes fail closed.
  const footer = parts.footer.map(stripVTControlCharacters);
  const owned = codexDraftMatches(parts.composer.text, expectedDraft);
  if (footer.length < 1 || footer.length > 2 || !codexModelFooter(footer[0]) ||
      (footer.length === 2 && !codexShortcutFooter(footer[1]) && !(owned && codexQueueFooter(footer[1])))) return false;
  const status = parts.status.map(stripVTControlCharacters);
  return !status.some(row => /esc to interrupt/i.test(row)) &&
    !/^\s*[•◦]\s+(?:Working\b|.*\(\d+(?:[smh]|\s*(?:seconds?|minutes?|hours?))\b)/i.test(status.join(' '));
}

function checkInput({ actor, queue, expectedDraft, pending, state, pane, provider = 'claude', session = {}, chat = {}, settling = false, answeredRecovery = false, hookChanged = false }) {
  if (hookChanged) return { error: 'busy', state };
  const queued = actor === 'ui' && queue === true;
  if (provider === 'codex' && !queued) {
    if (pending.kind !== 'none') return { error: 'approval pending', pending };
    return state === 'idle' && codexIdleFooter(pane, undefined, expectedDraft) ? null : { error: 'busy', state };
  }
  if (pending.kind !== 'none') return { error: 'approval pending', pending };
  if (provider === 'agy') {
    const draft = agyDraft(pane);
    if (draft && !expectedDraft) return { error: 'draft present' };
    const idle = actor === 'ui' && !settling && (state == null || state === 'idle');
    if (idle && expectedDraft && draft === '') return { error: 'busy', state, detail: 'awaiting paste' };
    const ready = idle && (expectedDraft ? draft && wrappedDraftMatches(draft, expectedDraft) : draft === '');
    return ready ? null : { error: 'busy', state, detail: 'not queueable' };
  }
  // Compatibility with upstream PR #7:
  // it leaves idle_prompt notifications in idle.
  // Until then, accept only the exact idle notice, with a fresh no-dialog result.
  const notice = session.needsYou;
  const idleNotice = state === 'needs_you' && (notice?.message === 'Claude is waiting for your input' ||
    notice?.message === 'idle_prompt' || notice?.notification_type === 'idle_prompt' || notice?.type === 'idle_prompt');
  // Current SessionStart records omit promptCount. lastPrompt is written on
  // UserPromptSubmit; require a real start record and no tool activity as well.
  // A first message Cockpit gave up on may be sent again by hand from the composer.
  // A resumed chat keeps its last run's prompt and tool fields, so only this launch's evidence counts
  // (as ck-list startup()). Hooks stamp no tool time, but a Claude tool runs only inside a prompted turn.
  const resumedAt = Number(chat.resumedAt) || 0;
  const noPrompt = resumedAt ? !(Number(session.lastPromptAt) > resumedAt) && !(Number(chat.lastSubmitAt) > resumedAt)
    : !chat.firstPromptSentAt && !session.lastPrompt && (session.promptCount ?? 0) === 0 && !session.lastTool;
  const unprompted = (!chat.pendingPrompt || chat.promptUndelivered) && !settling &&
    state === 'running' && !!session.startedAt && noPrompt;
  if (!queued && (!(state === 'idle' || idleNotice || unprompted || answeredRecovery) || !idleFooter(pane))) {
    return { error: 'busy', state };
  }
  return null;
}
module.exports = { idleFooter, screenState, codexIdleFooter, codexDraftMatches, checkInput };
