'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const DENY = require('./nondev-profile.json').permissions.deny;
const LIMIT = 1024 * 1024;
const no = reason => ({ readonly: false, reason });
const yes = () => ({ readonly: true, reason: 'workspace-confined read-only inspection' });
function persistentOption(label) {
  if (typeof label !== 'string' || label.length > LIMIT) return true;
  const matches = value => {
    const s = value.toLowerCase().replace(/\s+/g, ' ');
    // "all" is a permission quantifier, not the substring in "manually".
    return /\ball\b/.test(s) || ["don't", 'don’t', 'dont', 'always', 'session', 'remember', 'auto', 'allow', 'this project', 'working director', 'never ask', 'do not ask', 'ask again',
      'accept edits', 'bypass permission', 'skip permission', 'disable permission'].some(word => s.includes(word));
  };
  const normalized = label.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\u2018\u2019\u02bc\uff07]/g, "'");
  // Keep the raw match too: normalization must never remove an existing refusal.
  return matches(label) || matches(normalized);
}
function affirmativeOption(label) { return label === 'Yes' && !persistentOption(label); }
function tokenize(text) {
  if (typeof text !== 'string' || text.length > LIMIT) return null;
  const out = []; let word = '', quote = null, active = false;
  for (const ch of text) {
    if (';|&><$`(){}*?[]~^\n\r\\!#'.includes(ch) || (ch.charCodeAt(0) < 32 && ch !== '\t') || ch.charCodeAt(0) === 127) return null;
    if (ch === '=' && word.length === 0) return null;
    if (ch === '"' || ch === "'") {
      if (!quote) { quote = ch; active = true; continue; }
      if (quote === ch) { quote = null; continue; }
    }
    if (!quote && (ch === ' ' || ch === '\t')) { if (active) { out.push(word); word = ''; active = false; } }
    else { word += ch; active = true; }
    if (out.length > 4096 || word.length > 16384) return null;
  }
  if (quote) return null;
  if (active) out.push(word);
  return out;
}
// Linear wildcard matching within a segment; ** is handled at the segment level.
function segmentMatch(pattern, value) {
  let p = 0, v = 0, star = -1, mark = 0;
  while (v < value.length) {
    if (pattern[p] === value[v] || pattern[p] === '?') { p++; v++; }
    else if (pattern[p] === '*') { star = p++; mark = v; }
    else if (star >= 0) { p = star + 1; v = ++mark; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}
function globMatch(pattern, value) {
  const parts = pattern.split('/').filter(Boolean), names = value.split('/').filter(Boolean);
  let current = new Set([0]);
  for (const part of parts) {
    const next = new Set();
    for (const at of current) {
      if (part === '**') for (let i = at; i <= names.length; i++) next.add(i);
      else if (at < names.length && segmentMatch(part, names[at])) next.add(at + 1);
    }
    current = next;
  }
  return current.has(names.length);
}
function classifyReadOnly(tool, { cwd, workspaceRoot, settingsRoot = workspaceRoot, home = os.homedir(), realpath = fs.realpathSync, denyRules = DENY } = {}) {
  if (!tool || !tool.input || typeof tool.input !== 'object' || Array.isArray(tool.input)) return no('unparsed command');
  if (typeof workspaceRoot !== 'string') return no('chat not in an allowlisted workspace');
  let root; try { root = realpath(workspaceRoot); } catch (_) { return no('workspace unavailable'); }
  // Cheap fail-closed guard, not proof of the execution-time shell environment.
  for (const directory of new Set([workspaceRoot, settingsRoot])) {
    for (const name of ['settings.json', 'settings.local.json']) {
      try {
        const settings = JSON.parse(fs.readFileSync(path.join(directory, '.claude', name), 'utf8'));
        if (settings.env && Object.keys(settings.env).some(key =>
          ['BASH_ENV', 'ENV', 'RIPGREP_CONFIG_PATH', 'GREP_OPTIONS', 'CLAUDE_CODE_SHELL_PREFIX', 'CLAUDE_CODE_SHELL', 'ZDOTDIR', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'SHELL', 'PATH'].includes(key) || key.endsWith('_OPTIONS')))
          return no('workspace settings modify the shell environment');
      } catch (error) {
        if (error.code !== 'ENOENT') return no('workspace settings unavailable');
      }
    }
  }

  let execution;
  try { if (typeof cwd === 'string') execution = realpath(cwd); } catch (_) {}
  const checkPath = operand => {
    if (typeof operand !== 'string' || operand.length > 4096 || operand.split('/').length > 256 || operand.split('/').includes('..') || operand.includes('\0') || operand.startsWith('~')) return 'path outside workspace';
    let resolved;
    const requested = path.isAbsolute(operand) ? operand : execution && path.resolve(execution, operand || '.');
    if (!path.isAbsolute(operand) && !execution) return 'execution directory unavailable';
    try { resolved = realpath(requested); } catch (_) { return 'path unavailable'; }
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return 'path outside workspace';
    for (const candidate of [requested, resolved]) {
      const names = candidate.toLowerCase().split(path.sep);
      const extra = ['.env*','*.key','id_*','.secrets','credentials*','*token*','.git-credentials','.codex','.pgpass','.slack-webhook','*secret*','service-account*','*.p12','*.pfx','*.ppk','*.pem','.npmrc','.dev.vars','*.tfstate*','.terraform','kubeconfig','.pypirc','.s3cfg','.boto','.htpasswd','auth.json'];
      if (names.some(name => extra.some(pattern => segmentMatch(pattern, name)))) return 'credential path denied';
      const normalized = candidate.toLowerCase().split(path.sep).join('/');
      if (['**/.docker/config.json', '**/.kube/config', '**/.git/**/config', '**/library/application support/**/cookies'].some(pattern => globMatch(pattern, normalized))) return 'credential path denied';
      for (const rule of denyRules) {
        if (!rule.startsWith('Read(') || !rule.endsWith(')')) continue;
        let pattern = rule.slice(5, -1).split('__HOME__').join(home);
        if (pattern.startsWith('//')) pattern = pattern.slice(1);
        else if (pattern.startsWith('~/')) pattern = path.join(home, pattern.slice(2));
        else {
          if (globMatch(path.join(workspaceRoot, pattern).toLowerCase(), candidate.toLowerCase())) return 'credential path denied';
          pattern = path.join(root, pattern);
        }
        if (globMatch(pattern.toLowerCase(), candidate.toLowerCase())) return 'credential path denied';
      }
    }
    return null;
  };
  // Directory searches can traverse symlinks or credential files even when the
  // named operand is safe. Bound the proof and fail closed if it is incomplete.
  const checkTree = operand => {
    const denied = checkPath(operand); if (denied) return denied;
    const pending = [path.isAbsolute(operand) ? operand : path.resolve(execution, operand || '.')]; let visited = 0;
    while (pending.length) {
      if (++visited > 1000) return 'directory search too broad to verify';
      const file = pending.pop(); let stat;
      try { stat = fs.lstatSync(file); } catch (_) { return 'directory search unavailable'; }
      if (stat.isSymbolicLink()) return 'directory search contains symlink';
      const error = checkPath(file); if (error) return error;
      if (stat.isDirectory()) {
        let entries; try { entries = fs.readdirSync(file); } catch (_) { return 'directory search unavailable'; }
        if (entries.length + pending.length + visited > 1000) return 'directory search too broad to verify';
        for (const name of entries) pending.push(path.join(file, name));
      }
    }
    return null;
  };
  if (['Read', 'Grep', 'Glob'].includes(tool.name)) {
    const fields = { Read: ['file_path','offset','limit'], Grep: ['pattern','path','glob','type','output_mode','-i','-n','head_limit'], Glob: ['pattern','path','glob','type','output_mode','-i','-n','head_limit'] };
    if (Object.keys(tool.input).some(k => !fields[tool.name].includes(k))) return no('unparsed command');
    if (tool.name === 'Glob') {
      const pattern = tool.input.pattern;
      if (typeof pattern !== 'string' || pattern.length > 16384 || pattern.startsWith('/') || pattern.startsWith('~') || pattern.split('/').includes('..')) return no('path outside workspace');
    }
    const denied = tool.name === 'Read' ? checkPath(tool.input.file_path) : checkTree(tool.input.path || '.');
    return denied ? no(denied) : yes();
  }
  if (tool.name !== 'Bash' || Object.keys(tool.input).some(k => !['command','description','timeout'].includes(k))) return no('command not allowed');
  const argv = tokenize(tool.input.command);
  if (!argv?.length) return no('shell syntax not allowed');
  const command = argv.shift();
  if (command === 'rg') return no('rg requires operator approval');
  const simple = { ls: '1aAlhtrSFdR', cat: 'n', head: '', tail: '', wc: 'lwcm', pwd: '', grep: 'nivclLrRwxEFhHsI' };
  if (!Object.hasOwn(simple, command)) return no('command not allowed');
  // Claude's embedded ugrep ignores GREP_OPTIONS/UGREP_OPTIONS and cwd .ugrep.
  // Flags selecting the BSD-grep fallback are outside this grammar.
  // The wrapper scans every argument, including patterns and operands after --.
  if (command === 'grep' && argv.some(arg =>
    /^-.*-(?:filter|pager|view|format-open|config|save-config)/.test(arg) ||
    /^(?:---|-@|-[Zz]|-[^-].*[Zz])/.test(arg) || ['--null', '--null-data'].includes(arg)))
    return no('grep fallback flag not allowed');
  if (command === 'pwd') { const denied = checkPath('.'); return argv.length ? no('flag/command not allowed') : denied ? no(denied) : yes(); }
  const numeric = value => { if (!value) return false; for (const ch of value) if (ch < '0' || ch > '9') return false; return true; };
  const paths = [], operands = [];
  const search = command === 'grep';
  let literal = false, explicitPattern = false, searchRecursive = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!literal && arg === '--') { literal = true; continue; }
    if (!literal && arg.startsWith('-')) {
      if (['head','tail'].includes(command) && numeric(arg.slice(1))) continue;
      if (search) {
        // Only the handoff's separated value flags are authorized. Clusters
        // may contain no-value flags only; attached and long aliases refuse.
        if (['-e','-A','-B','-C','-m'].includes(arg)) {
          const value = argv[++i];
          if (value === undefined) return no('missing flag value');
          if (arg === '-e') explicitPattern = true;
          else if (!numeric(value)) return no('flag value not allowed');
          continue;
        }
        if (arg.length < 2 || arg.startsWith('--') || ![...arg.slice(1)].every(flag => simple[command].includes(flag))) return no('flag not allowed');
        if (command === 'grep' && [...arg.slice(1)].some(flag => 'rR'.includes(flag))) searchRecursive = true;
        continue;
      }
      if (['head','tail'].includes(command) && ['-n','-c'].includes(arg)) {
        if (!numeric(argv[++i])) return no('flag value not allowed');
        continue;
      }
      if (arg.length > 1 && !arg.startsWith('--') && [...arg.slice(1)].every(ch => simple[command].includes(ch))) continue;
      return no('flag not allowed');
    }
    operands.push(arg);
  }
  // Only decide the positional pattern after ALL options (including late -e).
  if (search && !explicitPattern) {
    if (!operands.length) return no('missing pattern');
    operands.shift();
  }
  paths.push(...operands);
  // Absent search targets imply cwd.
  if (search && !operands.length) paths.push('.');
  if (search && paths.some(operand => !operand || operand === '-')) return no('path unavailable');
  if (!paths.length) paths.push('.');
  const recursive = command === 'ls' && argv.some(arg => arg.startsWith('-') && (arg.includes('R') || arg.includes('l'))) || searchRecursive;
  for (const operand of paths) { const denied = recursive ? checkTree(operand) : checkPath(operand); if (denied) return no(denied); }
  return yes();
}
module.exports = { classifyReadOnly, persistentOption, affirmativeOption, tokenize, globMatch };
