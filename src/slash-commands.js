// Claude Code built-ins as of CLI 2.1.355, then user and project commands and skills (names only).
// shortcut: built-ins are a fixed list and plugin commands are not listed; refresh after a CLI upgrade that adds commands.
const fs = require('fs');
const path = require('path');
const os = require('os');

// /cost is real (it opens the usage panel) though 2.1.355's own menu does not list it.
const BUILT_IN = ['compact', 'clear', 'context', 'cost', 'model', 'effort', 'usage', 'status', 'resume', 'rewind', 'rename',
  'export', 'copy', 'diff', 'plan', 'agents', 'skills', 'tasks', 'mcp', 'hooks', 'memory', 'permissions', 'config',
  'add-dir', 'init', 'security-review', 'doctor', 'help'];
const NAME_CHARS = '[\\w][\\w.:-]';
const NAME = new RegExp(`^${NAME_CHARS}{0,63}$`);
const CAP = 200;

function namesIn(dir, skills) {
  let names;
  try { names = fs.readdirSync(dir).sort(); } catch (_) { return []; }
  const is = (file, kind) => { try { return fs.statSync(file)[kind](); } catch (_) { return false; } };
  return names.flatMap(name => {
    if (skills) return is(path.join(dir, name, 'SKILL.md'), 'isFile') ? [name] : [];
    return name.endsWith('.md') && is(path.join(dir, name), 'isFile') ? [name.slice(0, -3)] : [];
  });
}

function listCommands(cwd, userDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')) {
  const seen = new Set(BUILT_IN);
  const out = BUILT_IN.map(name => ({ name, kind: 'built-in' }));
  // The project's own first: a user with hundreds of skills must not push them past the cap.
  const roots = [cwd && path.join(cwd, '.claude'), userDir].filter(Boolean);
  for (const root of [...new Set(roots)]) {
    for (const [sub, kind] of [['commands', 'command'], ['skills', 'skill']]) {
      for (const name of namesIn(path.join(root, sub), kind === 'skill')) {
        if (out.length >= CAP) return out;
        if (!NAME.test(name) || seen.has(name)) continue;
        seen.add(name);
        out.push({ name, kind });
      }
    }
  }
  return out;
}

// "/w/a.png note" starts with an attached file's path, not a command.
const COMMAND = new RegExp(`^/${NAME_CHARS}*(?:\\s|$)`);
const isCommand = text => COMMAND.test(String(text || '').trimStart());

module.exports = { listCommands, isCommand, BUILT_IN };
