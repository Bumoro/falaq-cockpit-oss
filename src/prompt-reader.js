// prompt-reader.js — read a Claude Code TUI prompt out of a captured tmux pane and describe it as
// structured, answerable options. Pure, zero-deps, never throws; an unrecognized screen -> kind:'none'.
//
// SAFETY-CRITICAL: tapping a rendered option sends its KEY (a digit) to the real session, so a parsed
// label and key must NEVER disagree with the real on-screen menu — else a benign-looking button could
// select a destructive option (e.g. "Yes, and don't ask again"). The captured pane routinely contains
// numbered PROSE (Claude's own answer, "1. Delete / 2. Keep") ABOVE the real menu, sometimes with no
// separating line. We therefore identify the menu by STRUCTURE, not position:
//   * A menu is a run of option lines whose keys STRICTLY INCREMENT (1,2,3,…). Numbered prose above a
//     menu forms a SEPARATE run because the menu re-starts numbering at 1 — a reset ends the prose run.
//     So prose labels can never land on the menu's keys, even when contiguous.
//   * We accept only a run that carries the live selection cursor (❯/›), starts at option 1, and has
//     >=2 options — then take the LAST such run (the menu sits at the bottom of the frame).
//   * The cursor is ❯/› only. '>' is NOT a cursor: it collides with markdown blockquotes / quoted text
//     ("> 1. …"), which would fabricate a menu from prose.
// A parse miss yields kind:'none' (no buttons; the operator opens the panel) — always the safe fallback.

const crypto = require('crypto');

function promptId(pending, { scope = 'ui' } = {}) {
  if (pending?.evidenceStable === false) return null;
  if (!pending || !Array.isArray(pending.options) || !pending.options.length) return null;
  let identity;
  if (pending.provider === 'claude') {
    const tool = pending.toolUse;
    if (!tool?.id || !tool.name || !agrees(pending, tool, scope)) return null;
    identity = [tool.id, tool.name, tool.inputHash || crypto.createHash('sha256')
      .update(JSON.stringify(canonicalInput(tool.input))).digest('hex')];
  } else {
    // Providers without transcript tool_use evidence retain a weaker, best-effort
    // screen binding. This must never be used as a fallback for Claude.
    identity = [normalizeBody(pending.body ?? pending.dialog ?? '')];
  }
  const canon = JSON.stringify([
    clean(pending.bindingTitle ?? pending.title ?? ''), (pending.bindingOptions ?? pending.options).map(o => [String(o.key), clean(o.label)]),
    ...identity, pending.approvalScope ?? null,
  ]);
  return crypto.createHash('sha256').update(canon).digest('hex').slice(0, 16);
}

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;               // CSI/SGR escape sequences (capture-pane -e)
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;       // hyperlinks include changing, non-visible IDs
const CURSOR_RE = /^\s*[❯›]/;                               // real Claude selection cursor (NOT '>')
const OPTION_RE = /^[\t ]*(?:[❯›][\t ]*)?([1-9])[.)]\s+(.+?)\s*$/;    // "❯ 1. Yes"  or  "2) No"
const ASK_RE = /Do you want to|Would you like|Which |Choose |Select |proceed\??|\?\s*$/i;

function stripAnsi(s) { return String(s == null ? '' : s).replace(OSC_RE, '').replace(ANSI_RE, ''); }
function clean(s) { return stripAnsi(s).replace(/\s*\(esc\)\s*$/i, '').replace(/\s+/g, ' ').trim(); }

// Sorted object keys make the complete input identity independent of JSON key order.
function canonicalInput(value) {
  if (Array.isArray(value)) return value.map(canonicalInput);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, canonicalInput(value[key])]));
  return value;
}
const compact = text => String(text ?? '').replace(/\s+/g, ' ').trim();
const INPUT_KEYS = {
  Bash: ['command', 'description', 'timeout', 'run_in_background', 'dangerouslyDisableSandbox'],
  Read: ['file_path', 'offset', 'limit', 'pages'],
  Edit: ['file_path', 'old_string', 'new_string', 'replace_all'],
  Write: ['file_path', 'content'],
  Grep: ['pattern', 'path', 'glob', 'output_mode', '-B', '-A', '-C', 'context', '-n', '-i', 'type', 'head_limit', 'offset', 'multiline'],
  Glob: ['pattern', 'path'],
  WebFetch: ['url', 'prompt'],
};
function canonicalRendering(tool) {
  const input = tool?.input;
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(INPUT_KEYS, tool.name) ||
      Object.keys(input).some(key => !INPUT_KEYS[tool.name].includes(key))) return null;
  if (tool.name === 'Bash') return typeof input.command === 'string' && input.command ? input.command : null;
  if (tool.name === 'Read') return typeof input.file_path === 'string' && input.file_path ? input.file_path : null;
  if (['Edit', 'Write'].includes(tool.name) && typeof input.file_path === 'string' && input.file_path) {
    if (tool.name === 'Write' && typeof input.content === 'string') return input.file_path + input.content;
    if (tool.name === 'Edit' && typeof input.old_string === 'string' && typeof input.new_string === 'string') return input.file_path + input.old_string + input.new_string;
  }
  if (tool.name === 'Glob' && typeof input.pattern === 'string' && input.pattern) return input.pattern + (input.path ? ' ' + input.path : '');
  // Actual diff previews must match every canonical byte, or fail closed.
  if (tool.name === 'Grep' && typeof input.pattern === 'string' && typeof input.path === 'string') {
    // Claude displays literal strings, not JSON escapes. Without a captured,
    // unambiguous rendering for quotes/backslashes/control characters, fail closed.
    if (/["\\\r\n]/.test(input.pattern + input.path)) return null;
    return `Search(pattern: "${input.pattern}", path: "${input.path}")`;
  }
  return null;
}
function agrees(pending, tool, scope) {
  if (tool.name === 'ExitPlanMode' || tool.name === 'WebFetch' || /^mcp__[^\s]+__[^\s]+$/.test(tool.name)) {
    if (tool.evidenceSource !== 'hook' || !/^[a-f0-9]{64}$/.test(tool.inputHash || '') ||
        pending.screenMenuSafe !== true || pending.clipped) return false;
    if (tool.name === 'ExitPlanMode') return ['Ready to code?', 'Claude has written up a plan and is ready to execute. Would you like to proceed?'].includes(pending.dialogHeader) && pending.kind === 'permission';
    if (tool.name === 'WebFetch') return pending.dialogHeader === 'Fetch' &&
      typeof tool.input?.url === 'string' && pending.dialogFilePath === tool.input.url;
    const match = /^mcp__(.+?)__(.+)$/.exec(tool.name);
    return pending.dialogHeader === 'Tool use' && pending.dialogMcpName === `${match[1]} - ${match[2]} (MCP)` &&
      pending.dialogMcpInputHash === tool.inputHash;
  }
  if (['Edit', 'Write'].includes(tool.name)) {
    // Only the hook proves that the minimized file input belongs to this call.
    // Its complete input hash (including content) participates in promptId.
    if (tool.evidenceSource !== 'hook' || pending.dialogTool !== tool.name || pending.clipped ||
        !/^[a-f0-9]{64}$/.test(tool.inputHash || '')) return false;
    const file = tool.input?.file_path;
    const shown = pending.dialogFilePath;
    if (typeof file !== 'string' || !file || /[\x00-\x1f\x7f-\x9f]/.test(file) || !shown) return false;
    const path = require('node:path');
    const resolve = value => path.isAbsolute(value) ? path.normalize(value)
      : typeof pending.sessionCwd === 'string' && path.isAbsolute(pending.sessionCwd)
        ? path.resolve(pending.sessionCwd, value) : null;
    const expected = resolve(file);
    return expected !== null && expected === resolve(shown);
  }
  const rendering = canonicalRendering(tool);
  if (!rendering || pending.dialogTool !== tool.name) return false;
  let visible = pending.visible;
  if (tool.name === 'Read') visible = String(visible || '').trim().replace(/^Read\(([\s\S]*)\)$/, '$1');
  const evidence = compact(visible), command = compact(rendering);
  if (!command || evidence.length < Math.min(20, command.length)) return false;
  const normalizedLines = stripAnsi(visible).split('\n').map(line => compact(line));
  // A terminal wrap may split a token or consume its separating space. Keep
  // every horizontal space within each captured line; only the seam is optional.
  const escaped = normalizedLines.map(line => line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(' ?');
  if (pending.clipped) return tool.name === 'Bash' && scope === 'ui' && new RegExp(escaped + '$').test(command);
  return evidence === command || new RegExp('^' + escaped + '$').test(command);
}

// Extract visible evidence only: its bytes never participate in Claude's identity.
// The nearest structural start (or capture edge) bounds scrollback; paired UI
// fences separate the command from its description and permission-rule footer.
function visibleCommand(lines, menuStart) {
  let region = lines.slice(0, menuStart).map(stripAnsi);
  let start = -1, header = '';
  for (let i = region.length - 1; i >= 0; i--) {
    if (/^[─━]{8,}\s*$/.test(region[i]) && (region[i + 1] || '').trim()) { start = i + 2; header = region[i + 1].trim(); break; }
    if (/^[╭┌][─━]+ .*?[╮┐]\s*$/.test(region[i])) { start = i + 1; header = region[i].replace(/^[╭┌][─━]+ /, '').replace(/ [─━]+[╮┐]\s*$/, '').trim(); break; }
  }
  // A top-cut capture may retain its typed header while losing the top rule.
  // Only the capture edge can supply that header; never infer it from command lines.
  const edgeHeader = start < 0 && DIALOG_HEADERS.has((region[0] || '').trim());
  if (edgeHeader) { header = region[0].trim(); region = region.slice(1); }
  if (start >= 0) region = region.slice(start);
  // Current plan approval separates its menu from the plan with a second rule.
  if (header === 'Claude has written up a plan and is ready to execute. Would you like to proceed?' &&
      lines.slice(0, menuStart).some((line, i) => line.trim() === 'Ready to code?' && /^[─━]{8,}\s*$/.test(lines[i - 1] || ''))) header = 'Ready to code?';
  const boxed = !!header && region.some(line => /^[╰└][─━]+[╯┘]\s*$/.test(line));
  const fileDialog = /^(?:Edit|Write|Create)(?: file)?$/.test(header) || header === 'Fetch';
  const fileLine = fileDialog ? region.find(line => line.trim()) : null;
  const dialogFilePath = header === 'Fetch'
    ? region.find(line => /^\s*url: /.test(line))?.trim().slice(5) || fileLine?.trim() || null
    : fileLine?.trim() || null;
  const fences = region.flatMap((line, i) => /^╌{8,}\s*$/.test(line) ? [i] : []);
  if (fences.length >= 2) region = region.slice(fences[0] + 1, fences[fences.length - 1]);
  else {
    // In a clipped capture the single remaining fence ends the visible command.
    if (fences.length === 1) region = region.slice(0, fences[0]);
    while (region.length && !region.at(-1).trim()) region.pop();
    if (/^(?:Do you want to proceed|Would you like to proceed)\?$/i.test(clean(region.at(-1)))) region.pop();
  }
  if (boxed) region = region.filter(line => !/^[╰└][─━]+[╯┘]\s*$/.test(line)).map(line => line.replace(/^│ ?/, '').replace(/ ?│\s*$/, ''));
  // v2.1.291 may render an indented left rail on every command line,
  // both inside paired Bash fences and when clipping leaves only the closing
  // fence. Strip that structural edge only; interior box bytes remain content.
  const commandRails = (header === 'Bash command' && fences.length >= 2) || (start < 0 && fences.length === 1);
  if (!boxed && commandRails && region.length &&
      region.every(line => /^ │(?: |$)/.test(line))) region = region.map(line => line.replace(/^ │ ?/, ''));
  const visible = region.join('\n');
  let dialogTool = ({ 'Bash command': 'Bash', 'Read file': 'Read', Read: 'Read', 'Write file': 'Write', 'Create file': 'Write', Write: 'Write', 'Edit file': 'Edit', Edit: 'Edit', Grep: 'Grep', Search: 'Grep', 'Grep search': 'Grep', Glob: 'Glob', 'Glob search': 'Glob' })[header] || null;
  // The read-permission header is shared by Read and Grep; its typed
  // canonical wrapper disambiguates the actual requested tool.
  if (dialogTool === 'Read' && /^\s*Search\(pattern:/.test(visible)) dialogTool = 'Grep';
  let dialogMcpName = null, dialogMcpInputHash = null, dialogMcpInput = null;
  if (header === 'Tool use') {
    // shortcut: inline JSON values bind; add complex JS/block renderings after a verified pane capture.
    const detail = region.filter(line => line.trim());
    dialogMcpName = detail[0]?.trim().replace(/ Tool: \(MCP\)$/, ' (MCP)') || null;
    const jsonStart = detail.findIndex((line, i) => i > 0 && /^\s*\{/.test(line));
    if (jsonStart > 0) {
      try {
        const input = JSON.parse(detail.slice(jsonStart).join('\n'));
        if (input && typeof input === 'object' && !Array.isArray(input)) {
          dialogMcpInputHash = crypto.createHash('sha256').update(JSON.stringify(canonicalInput(input))).digest('hex');
          dialogMcpInput = input;
        }
      } catch (_) {} // Unrecognized argument rendering is not approval evidence.
    } else if (/ Tool: \(MCP\)$/.test(detail[0]?.trim() || '')) {
      try {
        const input = Object.create(null);
        const descriptionHeader = `About the ${detail[0].trim().replace(/ Tool: \(MCP\)$/, '')} Tool:`;
        let description = false;
        for (const line of region.slice(region.findIndex(line => line.trim()) + 1)) {
          if (!line.trim()) continue;
          if (line.trim() === descriptionHeader) { description = true; continue; }
          if (description) {
            if (!/^\s*│(?: |$)/.test(line)) throw new Error('unexpected description suffix');
            continue;
          }
          const entry = /^\s*([\w.-]+): (.+)$/.exec(line);
          if (!entry || Object.hasOwn(input, entry[1])) throw new Error('ambiguous arguments');
          input[entry[1]] = JSON.parse(entry[2]);
        }
        dialogMcpInputHash = crypto.createHash('sha256').update(JSON.stringify(canonicalInput(input))).digest('hex');
        dialogMcpInput = input;
      } catch (_) {}
    }
  }
  return { visible, dialogFilePath, dialogMcpName, dialogMcpInputHash, dialogMcpInput, dialogHeader: header || null, dialogTool, clipped: start < 0 || (!boxed && fences.length === 1) };
}

function normalizeBody(body) {
  // Content can itself be a rule, a box edge, or a blank line. None of those
  // are safe to discard without identifying the surrounding UI structure.
  return stripAnsi(body).split('\n').map(line => line.replace(/[\t \r]+$/, '')).join('\n');
}

const DIALOG_HEADERS = new Set([
  'Bash command', 'Read file', 'Write file', 'Edit file', 'Create file',
  'Read', 'Write', 'Edit', 'Grep', 'Search', 'Grep search', 'Glob', 'Glob search',
  'Ready to code?', 'Tool use', 'Fetch',
]);

function safeDialogTitle(value) {
  const title = clean(value);
  return DIALOG_HEADERS.has(title) ? title : '';
}
// Exact UI footer strings only: unknown trailing text remains dialog evidence.
// Claude 2.1.341 lower-cased (and reordered) them, so compare in lower case.
const DIALOG_FOOTERS = new Set([
  'esc to cancel · tab to amend',
  'tab to amend · ctrl+x r to report unwanted prompt · esc to cancel',
  'ctrl+x r to report unwanted prompt · esc to cancel',
  'tab to amend · ctrl+x ctrl+k twice to stop background agents · esc to cancel',
  'esc to cancel',
  'enter to confirm · esc to cancel',
  'enter to select · ↑/↓ to navigate · esc to cancel',
  '↑/↓ to navigate · enter to select · esc to cancel',
]);
const isDialogFooter = line => DIALOG_FOOTERS.has(line.trim().toLowerCase());

// The screen-answer path needs a complete visible dialog, independently of
// tool binding. Keep this stricter evidence private so legacy parsing is unchanged.
function screenMenuSafe(lines, menu) {
  const rule = line => /^\s*[─━]{8,}\s*$/.test(line) || /^\s*[╭┌╰└][─━].*[╮┐╯┘]\s*$/.test(line);
  let start = -1, end = -1;
  for (let i = 0; i < menu.start; i++) if (rule(lines[i])) start = i;
  for (let i = menu.start + 1; i < lines.length; i++) {
    if (rule(lines[i]) || isDialogFooter(lines[i])) { end = i; break; }
  }
  if (start < 0 || end < 0) return false;
  const region = lines.slice(start + 1, end);
  // One cursor, one contiguous numbered menu, and no omitted trailing options.
  if (region.filter(line => CURSOR_RE.test(line) && OPTION_RE.test(line)).length !== 1) return false;
  const optionLines = lines.slice(menu.start, end).filter(line => OPTION_RE.test(line));
  if (optionLines.length !== menu.opts.length) return false;
  const header = lines.slice(start + 1, menu.start).join('\n');
  const tail = lines.slice(menu.start).join('\n');
  // Current AskUserQuestion renders one checkbox-like tab per question. Its
  // multi-question footer explicitly advertises Tab/Arrow navigation.
  if ((header.match(/[☐☑☒✓✔]/g) || []).length > 1 ||
      /\b(?:question\s+\d+\s*(?:of|\/)\s*[2-9]|Tab\/Arrow keys to navigate)\b|←\/→ to switch/i.test(header + '\n' + tail) ||
      /\b(?:multi[- ]?select|select all that apply|space to (?:select|toggle)|space.*toggle)\b/i.test(header + '\n' + tail) ||
      menu.opts.some(option => /^\s*(?:[☐☑☒□■]|\[[ x✓]\])/.test(option.label))) return false;
  return true;
}

function claudeFolderTrustSelection(lines) {
  const rows = lines.map(line => line.trim().replace(/\s+/g, ' ')).filter(Boolean);
  const [rule, heading, folder, warning, no, yes, footer] = rows;
  if (rows.length !== 7 || !/^[─━]{8,}$/.test(rule) || heading !== 'Trust this folder?' ||
      !/^\/\S/.test(folder) || warning !== 'Files here can run code without asking. Learn more' ||
      footer !== 'enter to confirm · esc to cancel') return null;
  if (no === '❯ No, exit' && yes === 'Yes, I trust this folder') return 'no';
  if (no === 'No, exit' && yes === '❯ Yes, I trust this folder') return 'yes';
  return null;
}

// Structural dialog evidence for readiness guards. Keep this separate from
// answerable option parsing: the unnumbered startup trust selector has no digit
// keys, so parsePrompt must continue returning its existing response shape.
function hasDialogStructure(text, { replacesComposer = false } = {}) {
  const lines = normalizeBody(String(text || '')).split('\n');
  const trustStart = lines.findIndex(line => /^\s*(?:❯\s*)?No, exit\s*$/.test(line));
  if (trustStart >= 0 && /^\s*(?:❯\s*)?Yes, I trust this folder\s*$/.test(lines[trustStart + 1] || '')) {
    if (claudeFolderTrustSelection(lines)) return true;
    const options = lines.slice(trustStart, trustStart + 2);
    const before = lines.slice(0, trustStart);
    const after = lines.slice(trustStart + 2).find(line => line.trim());
    if (options.filter(line => /^\s*❯\s+/.test(line)).length === 1 &&
        before.some(line => /^\s*[─━]{8,}\s*$/.test(line)) &&
        before.some(line => /^\s*Accessing workspace:\s*$/.test(line)) &&
        before.some(line => /^\s*Quick safety check: Is this a project you created or one you trust\?/.test(line)) &&
        after?.trim().toLowerCase() === 'enter to confirm · esc to cancel') return true;
  }
  // Codex 0.159+ folder trust uses its own navigation row, without a box.
  // Require the complete known frame and exactly one cursor; startup handling
  // separately checks that the selected option is Trust, never Quit.
  const codexTrust = lines.findIndex(line => /^\s*(?:›\s*)?1\. Trust and continue\s*$/.test(line));
  if (codexTrust >= 0 && /^\s*(?:›\s*)?2\. Quit\s*$/.test(lines[codexTrust + 1] || '')) {
    const before = lines.slice(0, codexTrust);
    const options = lines.slice(codexTrust, codexTrust + 2);
    const after = lines.slice(codexTrust + 2).find(line => line.trim());
    if (options.filter(line => /^\s*›\s+/.test(line)).length === 1 &&
        before.some(line => /^\s*Folder access\s*$/.test(line)) &&
        before.some(line => /^\s*Trust this folder\?/.test(line)) &&
        after?.trim() === 'enter continue · esc quit') return true;
  }
  // Codex 0.175 asks to review new or changed hooks before the first prompt, also without a box.
  const hooks = lines.findIndex(line => /^\s*(?:›\s*)?1\. Review hooks\s*$/.test(line));
  if (hooks >= 0 && /^\s*(?:›\s*)?2\. Trust all and continue\s*$/.test(lines[hooks + 1] || '') &&
      /^\s*(?:›\s*)?3\. Continue without trusting \(hooks won't run\)\s*$/.test(lines[hooks + 2] || '')) {
    const after = lines.slice(hooks + 3).find(line => line.trim());
    if (lines.slice(hooks, hooks + 3).filter(line => /^\s*›\s+/.test(line)).length === 1 &&
        lines.slice(0, hooks).some(line => /^\s*Hooks need review\s*$/.test(line)) &&
        after?.trim() === 'enter confirm · esc skip') return true;
  }
  const parsed = parsePrompt(text);
  if (parsed.kind === 'none') return false;
  if (replacesComposer || lines.some(line => isDialogFooter(line) || line.trim() === 'Press enter to continue')) return true;
  return ['permission', 'choice'].includes(parsePrompt(text, { strict: true }).kind);
}

// parsePrompt(text) -> { kind:'permission'|'choice'|'none', title, options:[{label,key}] }
function parsePrompt(text, { strict = false, continuations = false, menuStart = false } = {}) {
  if (strict) return parseDialog(text);
  const none = { kind: 'none', title: '', options: [] };
  if (!text || typeof text !== 'string') return none;
  const lines = normalizeBody(text).split('\n');

  const runs = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = stripAnsi(lines[i]);
    const m = raw.match(OPTION_RE);
    if (m) {
      const key = m[1];
      const prev = cur && cur.opts.length ? Number(cur.opts[cur.opts.length - 1].key) : 0;
      if (!cur || Number(key) !== prev + 1) {        // menu start, or a numbering reset/gap -> new run
        cur = { start: i, opts: [], cursor: false };
        runs.push(cur);
      }
      cur.opts.push({ key, label: clean(m[2]) });
      if (CURSOR_RE.test(raw)) cur.cursor = true;
    } else if (cur && /^\s+\S/.test(raw)) {
      // an INDENTED non-option line is a wrapped continuation of the previous option's label:
      // keep the run open (don't add an option). A flush-left or blank line still ends the run.
      if (continuations) cur.opts[cur.opts.length - 1].label += '\n' + raw;
    } else {
      cur = null;
    }
  }

  // The real menu: the LAST run that carries the cursor, starts at option 1, and has >=2 options.
  let menu = null;
  for (const r of runs) if (r.cursor && r.opts.length >= 2 && r.opts[0].key === '1') menu = r;
  if (!menu) return none;

  // Title = nearest question line just ABOVE the menu run; stop at an earlier option line.
  let title = '';
  for (let i = menu.start - 1; i >= 0 && i >= menu.start - 6; i--) {
    if (OPTION_RE.test(stripAnsi(lines[i]))) break;
    const t = clean(lines[i]);
    if (t && ASK_RE.test(t)) { title = t; break; }
  }
  const first = menu.opts[0].label.toLowerCase();
  const kind = /^(yes|allow|proceed|approve)/.test(first) ? 'permission' : 'choice';
  const pending = { kind, title: title || (kind === 'permission' ? 'Approve this action?' : 'Choose an option'), options: menu.opts, ...(menuStart ? { menuStart: menu.start } : {}) };
  // Internal evidence must survive until promptId() runs, without adding command
  // text to the public pending response. Hash before spreading/serializing it.
  for (const [key, value] of Object.entries(visibleCommand(lines, menu.start))) Object.defineProperty(pending, key, { value, configurable: key === 'dialogTool' });
  Object.defineProperty(pending, 'body', { value: normalizeBody(lines.slice(0, menu.start).join('\n')) });
  Object.defineProperty(pending, 'screenMenuSafe', { value: screenMenuSafe(lines, menu) });
  // Positive AskUserQuestion shape evidence, independent of option wording.
  // A lone checkbox tab and the complete single-question navigation footer are
  // required; a generic choice/permission menu is not enough.
  // Only a flush-left frame and the tab's optional one-column UI margin count;
  // indented command output must not impersonate the question header.
  const frameStart = lines.slice(0, menu.start).findLastIndex(line => /^[─━]{8,}\s*$/.test(line));
  const questionHeader = lines.slice(frameStart + 1, menu.start).filter(line => line.trim());
  // Claude 2.1.341 replaced the checkbox tab with "  Ask · <header>" and reordered the footer.
  const lastLine = lines.slice(menu.start + 1).filter(line => line.trim()).at(-1)?.trim();
  Object.defineProperty(pending, 'singleQuestionDialog', { value:
    pending.screenMenuSafe && frameStart >= 0 && questionHeader.length >= 2 &&
    ((/^ ?☐\s+[^☐☑☒✓✔]+$/.test(questionHeader[0]) && lastLine === 'Enter to select · ↑/↓ to navigate · Esc to cancel') ||
      (/^ {2}Ask · [^·]+$/.test(questionHeader[0]) && lastLine === '↑/↓ to navigate · enter to select · esc to cancel')),
  });
  // Only publish text inside the recognized question header, never the raw
  // binding body, which can include earlier terminal history.
  // 2.1.341's tabbed several-question dialog is answered in the terminal; its first question still names the card.
  const multiQuestion = frameStart >= 0 && questionHeader.length >= 2 && /^ {2}Ask +\S.*\S {2,}Submit$/.test(questionHeader[0].trimEnd()) &&
    lastLine === '↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel';
  if (pending.singleQuestionDialog || multiQuestion) Object.defineProperty(pending, 'questionBody', {
    value: normalizeBody(questionHeader.slice(1).join('\n')).trim(), configurable: true,
  });
  return pending;
}

// MCP screen parsing supplies internal dialog evidence and options. Commands
// still originate in the transcript and must agree with this evidence. Multiple cursors/menus or an incomplete final region fail closed.
function parseDialog(text) {
  const { normalizeUntrusted } = require('./mcp-output');
  const raw = String(text || '');
  const capped = raw.length > 16000 ? raw.slice(-16000) : raw;
  const lines = normalizeUntrusted(capped).split('\n').slice(1);
  const plain = lines.map(line => line.replace(/^[\t ]*│ ?/, '').replace(/ ?│[\t ]*$/, ''));
  const legacy = parsePrompt(plain.join('\n'));
  const unparsed = { kind: 'unparsed', title: '', command: '', options: legacy.options };
  const rule = line => /^\s*[─━-]{8,}\s*$/.test(line) || /^\s*[╭┌╰└]─.*[╮┐╯┘]\s*$/.test(line);
  let cursor = -1, cursors = 0, start = -1, end = -1;
  for (let i = 0; i < plain.length; i++) {
    if (CURSOR_RE.test(plain[i]) && OPTION_RE.test(plain[i])) { cursor = i; cursors++; }
  }
  if (cursors !== 1) return unparsed;
  for (let i = 0; i < cursor; i++) if (rule(lines[i])) start = i;
  // Exclude known footers before parsing or validating options, including when
  // blank padding separates the last option from the footer.
  for (let i = cursor + 1; i < lines.length; i++) if (rule(lines[i]) || isDialogFooter(plain[i])) { end = i; break; }
  if (start < 0 || end < 0) return unparsed;
  if (/^\s*[╭┌]/.test(lines[start]) && lines.slice(start + 1, end).some(line => !/^\s*│.*│\s*$/.test(line))) return unparsed;
  const region = plain.slice(start + 1, end).join('\n');
  const menu = parsePrompt(region, { menuStart: true });
  if (menu.kind === 'none' || JSON.stringify(menu.options) !== JSON.stringify(legacy.options)) return unparsed;
  // Every line after the menu starts must be an option, an attached wrapped
  // label, or final blank padding. Unknown text must not disappear from proof.
  let menuEnded = false, nextKey = 1;
  for (const line of region.split('\n').slice(menu.menuStart)) {
    if (!line.trim()) { menuEnded = true; continue; }
    if (menuEnded) return unparsed;
    const option = line.match(OPTION_RE);
    if (option) {
      if (Number(option[1]) !== nextKey++) return unparsed;
    } else if (!/^\s+\S/.test(line)) return unparsed;
  }
  // Keep complete wrapped labels for redaction, but exclude borders and footers.
  const expanded = parsePrompt(region, { continuations: true });
  // Only the verified last cursor menu terminates command evidence. Earlier
  // option-shaped lines belong to the command and must participate in comparison.
  const detail = region.split('\n').slice(0, menu.menuStart);
  while (detail.length && !detail[detail.length - 1].trim()) detail.pop();
  // Remove only the final UI question, never question-like command lines.
  if (/^(?:Do you want to proceed|Would you like to proceed)\?$/i.test(clean(detail[detail.length - 1]))) detail.pop();
  return { kind: menu.kind, title: safeDialogTitle(detail.find(line => line.trim()) || ''), command: '', dialog: detail.join('\n'), options: expanded.options };
}
// Remote approval cards retain keys and opaque identity, but permission-rule
// previews can contain the private command/path even in otherwise safe labels.
function projectedOptions(options) {
  return (Array.isArray(options) ? options : []).map(option => {
    const label = clean(option.label);
    let safe = 'Option ' + String(option.key);
    if (/^No, keep planning$/i.test(label)) safe = 'No, keep planning';
    else if (/^No(?:$|\b)/i.test(label)) safe = 'No';
    else if (/^Yes, clear context(?: \(\d+% used\))? and (?:auto-accept edits|bypass permissions|use auto mode)$/i.test(label)) safe = label.replace(/ \(\d+% used\)/, '');
    else if (/^Yes,\s+(?:and )?(?:auto-accept|manually approve) edits$/i.test(label)) safe = label;
    else if (/^Yes, and (?:use|switch to) auto mode$/i.test(label)) safe = label;
    else if (/^Yes,\s+allow reading\b.*during this session$/i.test(label)) safe = 'Yes, allow reading during this session';
    else if (/^Yes,\s+(?:and )?switch to accept edits\b/i.test(label)) safe = 'Yes, switch to accept edits during this session';
    else if (/^Yes,\s+and\s+don['’]t ask again\b/i.test(label)) safe = "Yes, and don" + label.match(/don(['’])t/i)[1] + "t ask again";
    else if (/^Yes,.*\b(?:during|for) this session\b/i.test(label)) safe = 'Yes, for this session';
    else if (/^Yes,.*\bdon['’]t ask again\b/i.test(label)) safe = "Yes, don't ask again";
    else if (/^Yes,.*\b(?:bypass|skip|disable) permissions?\b/i.test(label)) safe = 'Yes, bypass permissions';
    else if (/^Yes(?:$|[,\s])/i.test(label)) safe = 'Yes';
    else if (/^(Allow|Approve|Proceed)\b/i.test(label)) safe = label.match(/^(Allow|Approve|Proceed)/i)[0];
    return { ...option, label: safe,
      ...(require('./readonly-classifier').persistentOption(label) ? { persistent: true } : {}) };
  });
}
module.exports = { parsePrompt, hasDialogStructure, claudeFolderTrustSelection, promptId, canonicalRendering, projectedOptions, INPUT_KEYS, safeDialogTitle, normalizeBody, canonicalInput };
