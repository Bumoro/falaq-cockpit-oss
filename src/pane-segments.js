const { stripVTControlCharacters } = require('node:util');
// Node's VT stripper leaves tails of colon-parameter CSI sequences. Strip
// complete CSI first for structural matching; composer rows retain raw SGR.
const plain = row => stripVTControlCharacters(String(row).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''));
const { hasDialogStructure } = require('./prompt-reader');

const border = row => /^\s*[─━]{3,}(?:[^─━]*[─━]+)?\s*$/.test(row);
// Only the model token is case-insensitive; footer labels stay exact.
const codexModelFooter = row => {
  const match = /^\s{2,}(\S+) (?:default|none|minimal|low|medium|high|xhigh|max|ultra) · (?:\/|~\/)\S.*$/.exec(row);
  return !!match && /^(?:gpt-[\w.-]+|o\d[\w.-]*|codex[\w.-]*)$/i.test(match[1]);
};
// A non-empty 0.162 composer hides shortcuts, leaving only the warning counter.
// 0.175 prefixes it with the agents hint.
const codexQueueFooter = row => /^\s*tab to queue message(?:\s{2,}⚠ [1-9]\d* warnings? · f2 to view)?\s*$/.test(row);
const codexShortcutFooter = row => /^(?:\s*(?:← for agents · )?\? for shortcuts(?:\s{2,}⚠ [1-9]\d* warnings? · f2 to view)?|\s+⚠ [1-9]\d* warnings? · f2 to view)\s*$/.test(row);

// The list Claude 2.1.346 draws under the mode row while background agents work, with the main thread
// selected. Returns where it starts, or -1: rows that are not exactly this stay in the footer.
// What an agent row reports is free text (a description, "waiting on 1 shell · … · since 5:19 PM", a time);
// its place and its ◯ are what make it one. A list longer than its window ends in how many rows are below.
const MAX_AGENT_ROWS = 40;
const AGENT_ROW = /^ {2}◯ [\w:.-]{1,60}(?: {2}.*)?\s*$/;
const MORE_ROW = /^ {2}↓ [1-9]\d{0,2} more\s*$/;
// The same rows whichever one is selected (❯) or viewed (⏺). "↑ 2 more" stands on the main row.
const LIST_ROW = /^\s*(?:❯\s*)?([◯⏺])\s+([\w:.-]{1,60})(?:\s{2,}.*)?\s*$/;
// Claude 2.1.346 writes "accept edits on" without "mode" (captured; "bypass permissions on" is inferred).
const MODE_LABEL = '(?:(?:⏸|⏵⏵|▸▸)\\s*)?(?:(?:manual|auto|plan) mode|(?:accept edits|bypass permissions)(?: mode)?) on';
const MODE_ROW = new RegExp('^\\s*(?:·\\s*)?(?:\\? for shortcuts|← (?:for agents|1 agent|(?:[2-9]|[1-9]\\d) agents)|' + MODE_LABEL + ')(?:\\s|$)');
// What stands above the agents list: the mode row, which loses "↓ to manage" while the box holds text, or the
// hint a large paste puts in its place for a few seconds.
const LIST_HINT = new RegExp('· ↓ to manage\\s*$|^\\s*(?:paste again to expand|' + MODE_LABEL + '(?: \\(shift\\+tab to cycle\\))?(?: · .*)?)\\s*$');
// Right-aligned notices Claude adds to the mode row.
function withoutNotices(raw) {
  return raw.replace(/\s+ctrl\+g to edit in Vim\s*$/, '').replace(/\s+tmux focus-events off · add 'set -g focus-events on' to ~\/\.tmux\.conf and reattach for focus tracking\s*$/, '').replace(/\s+✔ Update installed · (?:Restart to update|\/restart to apply)\s*$/, '').replace(/\s+✗ Auto-update failed · Try claude doctor\s*$/, '').replace(/\s+◯ IDE disconnected\s*$/, '')
    // Real 2.1.294 captures: right-aligned effort indicator and fast-mode promotion.
    .replace(/\s{2,}[◐◑◒◓◔◕○●] (?:low|medium|high|xhigh|max) · \/effort\s*$/, '').replace(/\s{2,}Fast mode is now available · \/fast to turn on\s*$/, '');
}
function agentsBlock(visible) {
  const start = visible.findLastIndex(row => /^ {2}⏺ main\s*$/.test(row));
  const agents = visible.slice(start + 1).filter(row => row.trim());
  if (agents.length && MORE_ROW.test(agents.at(-1))) agents.pop();
  const hint = visible.slice(0, Math.max(0, start)).findLast(row => row.trim()) || '';
  return start >= 0 && hint.length <= 512 && LIST_HINT.test(withoutNotices(hint)) && agents.length > 0 && agents.length <= MAX_AGENT_ROWS && agents.every(row => row.length <= 512 && AGENT_ROW.test(row)) ? start : -1;
}
// Claude lists its agents below the input box for as long as they exist, whichever one is selected or viewed. A
// screen without the input box tells nothing: null. A redraw can miss the list while the line above the box shows.
function agentsListed(pane) {
  const visible = String(pane ?? '').split('\n').map(plain), box = visible.findLastIndex(border);
  if (box >= 0 && visible.slice(box + 1).some(row => LIST_ROW.test(row))) return true;
  const parts = segment(pane);
  return parts.composer ? !!parts.agentsWait : null;
}
// The main turn is over and only its agents still run.
const AGENTS_WAIT = /^\s*✻ Waiting for (?:1 background agent|[1-9]\d? background agents) to finish\s*$/;
// One right-aligned row a Claude mod draws between the transcript and the composer, ending in its fold button.
const modBand = row => row.length <= 512 && /\[[-+]\]$/.test(row.trimEnd()) && row.includes('        ');

// Dialog parsing remains owned by prompt-reader. A menu in transcript prose is
// not a live dialog: it must also carry the frame/navigation evidence.
function dialog(rows, replacesComposer = false) {
  return hasDialogStructure(rows.join('\n'), { replacesComposer }) ? { rows } : null;
}

function composer(rows, start, end, styleRow = '') {
  const content = rows.slice(start, end);
  // SGR may start on the border and remain active on the first content row.
  // Preserve that state without exposing the border to draft readers.
  if (content.length) content[0] = (styleRow.match(/\x1b\[[0-9;:]*m/g) || []).join('') + content[0];
  return { rows: content, text: content.map((row, i) => i ? plain(row) : plain(row).replace(/^\s*[❯›]\s?/, '')).join('\n').trim() };
}

const agyHints = new Map([
  ['auto', 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'],
  ['plan', 'Plan mode: research & plan only (shift+tab to cycle)'],
  ['accept-edits', 'Accept-edits mode: file edits auto-approved (shift+tab to cycle)'],
]);

// AGY has no Claude session hooks. Typing replaces its shortcuts hint with blank space.
function agyComposer(pane) {
  const rows = plain(pane).trimEnd().split(/\r?\n/);
  const footer = /^(\? for shortcuts|esc to cancel)? {2,}([\w-]+)(?: · [\w][\w().+ -]{0,80}(?: · [\w-]+)?)?$/.exec(rows.pop());
  const rule = rows.pop();
  if (!footer || !agyHints.has(footer[2]) || !/^─{3,}$/.test(rule)) return null;
  const top = rows.lastIndexOf(rule);
  if (top < 0 || !/^>(?: |$)/.test(rows[top + 1]) || rows.slice(top + 2).some(row => !/^  /.test(row))) return null;
  if (footer[1] === 'esc to cancel' ||
      rows.slice(Math.max(0, top - 4), top).some(row => /^\s*[\u2801-\u28ff]\s+/.test(row))) return { draft: null };
  const draft = rows.slice(top + 1).map(row => row.slice(2)).join('\n');
  if (!footer[1]) return { draft: draft.trim() || null };
  return !draft || draft === agyHints.get(footer[2]) ? { draft: '' } : null;
}

function agyDraft(pane) {
  return agyComposer(pane)?.draft ?? null;
}

function segment(pane, provider = 'claude') {
  const rows = String(pane ?? '').split('\n');
  while (rows.length && !plain(rows.at(-1)).trim()) rows.pop();
  const visible = rows.map(plain);
  const agents = provider === 'claude' ? agentsBlock(visible) : -1;
  if (agents >= 0) {
    rows.length = visible.length = agents;
    while (!visible.at(-1).trim()) { rows.pop(); visible.pop(); }
  }
  const result = { transcript: rows, dialog: null, composer: null, status: [], footer: [] };
  let top = -1, bottom = -1;
  if (provider === 'codex') {
    const last = visible.length - 1;
    // 0.175 shows "tab to queue message" instead of shortcuts while busy; codexIdleFooter still treats that as not idle.
    const footer = codexShortcutFooter(visible[last] || '') || codexQueueFooter(visible[last] || '') ? last - 1 : last;
    // 0.175 draws the composer between two equal full-width rules, directly above the model footer.
    const rule = footer - 1, topRule = codexModelFooter(visible[footer] || '') && border(visible[rule] || '')
      ? visible.findLastIndex((row, i) => i < rule && border(row)) : -1;
    if (topRule >= 0 && visible[topRule].trim().length === visible[rule].trim().length &&
        /^›(?:\s|$)/.test(visible[topRule + 1] || '') && !visible.slice(topRule + 2, rule).some(row => /^›(?:\s|$)/.test(row))) {
      top = topRule;
      bottom = rule;
      result.composer = composer(rows, topRule + 1, rule);
      result.footer = rows.slice(footer);
    } else if (codexModelFooter(visible[footer] || '') && footer > 1 && !visible[footer - 1].trim()) {
      const welcomeEnd = visible.findLastIndex((row, i) => i < footer && /^\s*╰─+╯\s*$/.test(row));
      top = visible.findLastIndex((row, i) => i > welcomeEnd && i < footer - 1 && /^›(?:\s|$)/.test(row));
      // Only adjoining cursors can be part of the same ambiguous draft.
      // Blank rows and welcome-box borders separate historical transcript.
      // This relies on real Codex indenting continuation rows: re-capture and
      // re-check this ambiguity rule after any Codex TUI update.
      let start = top;
      while (start > 0 && visible[start - 1].trim() && !/^\s*╰─+╯\s*$/.test(visible[start - 1])) start--;
      if (top >= 0 && !visible.slice(start, top).some(row => /^›(?:\s|$)/.test(row))) {
        bottom = footer - 1;
        result.composer = composer(rows, top, bottom);
        result.footer = rows.slice(footer);
      }
    }
  } else if (provider === 'claude') {
    bottom = visible.findLastIndex(border);
    if (bottom >= 0) {
      const width = visible[bottom].trim().length;
      for (let i = bottom - 1; i >= 0; i--) {
        if (!border(visible[i]) || (visible[i].trim().length !== width && !/─+ History(?: \d+\/\d+)? ─+/.test(visible[i]))) continue;
        if (!/^\s*❯(?:\s|$)/.test(visible[i + 1] || '')) {
          if (/^\s*>\s/.test(visible[i + 1] || '')) continue; // quoted draft after an internal rule
          break;
        }
        top = i;
        // Adjoining extra rules make this pair ambiguous. Never select an
        // apparently empty/ghost suffix and discard the preceding draft.
        for (let prior = i - 1; prior >= 0; prior--) {
          if (!border(visible[prior])) continue;
          if (visible[prior].trim().length === width) top = -1;
          break;
        }
        if (top < 0) break;
        result.composer = composer(rows, top + 1, bottom, rows[top]);
        result.footer = rows.slice(bottom + 1);
        break;
      }
    }
  }
  // A top rule followed by a composer cursor still bounds draft text during
  // an incomplete redraw. Never offer those rows to the dialog matcher.
  const incomplete = provider === 'claude' && !result.composer
    ? visible.findIndex((row, i) => border(row) && /^\s*❯(?:\s|$)/.test(visible[i + 1] || '')) : -1;
  const above = result.composer ? rows.slice(0, top) : incomplete >= 0 ? rows.slice(0, incomplete) : rows;
  // Live-REPL evidence must not depend on parsing an unambiguous composer.
  // Startup menus above it are transcript, including during incomplete redraws.
  result.replLive = provider === 'agy' ? agyComposer(pane) !== null
    : provider === 'codex' ? visible.some(codexModelFooter)
    : provider === 'claude' && (!!result.composer || incomplete >= 0 || visible.slice(-3).some(row => MODE_ROW.test(row)));
  result.dialog = provider === 'codex' && result.replLive ? null
    : (result.replLive ? null : dialog(above, !result.composer && provider !== 'codex')) || dialog(result.footer, true);
  if (!result.composer) return result;
  const preceding = above.map(plain);
  let status = -1;
  if (provider === 'codex') {
    // Only the adjacent activity block owns status; older agent prose stays transcript.
    let end = preceding.length - 1;
    while (end >= 0 && !preceding[end].trim()) end--;
    for (let i = end; i >= 0; i--) {
      if (/^\s*[•◦]\s+/.test(preceding[i])) { status = i; break; }
      if (!preceding[i].trim() || !/^(?:\s+|[└↳])/.test(preceding[i])) break;
    }
  } else {
    let end = preceding.length - 1;
    while (end >= 0 && !preceding[end].trim()) end--;
    if (end > 0 && !preceding[end - 1].trim() && modBand(preceding[end])) {
      end--;
      while (end >= 0 && !preceding[end].trim()) end--;
    }
    let start = end;
    while (start > 0 && preceding[start - 1].trim()) start--;
    result.agentsWait = preceding.slice(start, end + 1).some(row => AGENTS_WAIT.test(row));
    for (let i = start; i <= end; i++) {
      if ((/^\s*[✢✳✶✻✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏·]\s+/.test(preceding[i]) && !/ · done\b/.test(preceding[i]) && !AGENTS_WAIT.test(preceding[i])) ||
          /^\s*esc to interrupt\b/i.test(preceding[i])) { status = i; break; }
    }
  }
  result.status = status < 0 ? [] : above.slice(status);
  result.transcript = status < 0 ? above : above.slice(0, status);
  return result;
}

// A cursor, a numbered choice, a call for a key, or any question mark but the shortcuts hint's.
const ASKING_ROW = /^[\s│]*(?:[❯›]|>\s*\d|\d+[.)]\s)|\?|\by\/n\b|\bpress enter\b|\b(?:esc|enter) to (?:cancel|confirm|continue|select|submit)\b/i;
const asking = row => ASKING_ROW.test(row.replace(/(^\s*|·\s*)\? for shortcuts(?=\s*(?:·|$)|\s{2})/, '$1'));
const agentViewed = row => { const item = LIST_ROW.exec(row); return !!item && (item[1] === '⏺') !== (item[2] === 'main'); };
// Claude draws a question in place of its input box: the box over its mode row means nothing is asked, unless a
// row of a half-drawn question shows there. While an agent is viewed ("◯ main", "⏺" on the agent) the box is the
// agent's and says nothing about the main thread.
function promptIsBack(pane) {
  const parts = segment(pane);
  const footer = parts.footer.map(plain);
  return !!parts.composer && !parts.dialog && footer.some(row => MODE_ROW.test(row)) && !footer.some(row => asking(row) || agentViewed(row));
}

// A full-screen Claude panel (2.1.355: /cost, /status, /config, /model, /resume, /help ...): no input box,
// and the last row is its key hint ending "esc to close", "esc to cancel" or "esc to go back".
function claudePanel(pane) {
  const rows = String(pane).split('\n').map(plain).filter(row => row.trim());
  const hint = (rows.at(-1) || '').trim();
  if (hint.length > 300 || !/(?:^|·\s)esc to (?:close|cancel|go back)$/.test(hint) || segment(pane, 'claude').composer) return null;
  const top = rows.findLastIndex(row => /^\s*▔{8,}/.test(row));
  return { text: rows.slice(top + 1, -1).join('\n').replace(/\s+$/, '').slice(-6000), hint };
}

module.exports = { segment, agyDraft, promptIsBack, agentsListed, claudePanel, MODE_LABEL, withoutNotices, visibleRow: plain, codexModelFooter, codexShortcutFooter, codexQueueFooter };
