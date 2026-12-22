const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listCommands, isCommand, BUILT_IN } = require('../slash-commands.js');

test('lists built-ins, then user and project commands and skills by name only, symlinks included', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-slash-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const user = path.join(root, 'config'), cwd = path.join(root, 'repo'), shared = path.join(root, 'shared');
  const write = (file, text = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  write(path.join(user, 'commands/ship.md'));
  write(path.join(user, 'commands/notes.txt'));
  write(path.join(user, 'commands/bad name.md'));
  write(path.join(user, 'skills/review/SKILL.md'));
  fs.mkdirSync(path.join(user, 'skills/empty'), { recursive: true });
  write(path.join(shared, 'linked-skill/SKILL.md'));
  write(path.join(shared, 'linked.md'));
  fs.symlinkSync(path.join(shared, 'linked-skill'), path.join(user, 'skills/linked-skill'));
  fs.symlinkSync(path.join(shared, 'linked.md'), path.join(user, 'commands/linked.md'));
  fs.symlinkSync(path.join(shared, 'gone.md'), path.join(user, 'commands/dangling.md'));
  write(path.join(cwd, '.claude/commands/compact.md'));
  write(path.join(cwd, '.claude/skills/deploy/SKILL.md'));
  const list = listCommands(cwd, user);
  assert.deepEqual(list.slice(0, BUILT_IN.length).map(c => c.name), BUILT_IN);
  assert.deepEqual(list.slice(BUILT_IN.length).sort((a, b) => a.name.localeCompare(b.name)), [
    { name: 'deploy', kind: 'skill' }, { name: 'linked', kind: 'command' }, { name: 'linked-skill', kind: 'skill' },
    { name: 'review', kind: 'skill' }, { name: 'ship', kind: 'command' },
  ]);
  assert.equal(listCommands(path.join(root, 'missing'), path.join(root, 'none')).length, BUILT_IN.length);
  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = user;
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved; });
  assert.ok(listCommands(null).some(c => c.name === 'ship'), 'the user folder defaults to CLAUDE_CONFIG_DIR');
});

test('a command is "/" and a name with no further "/": an attached file path is not one', () => {
  for (const text of ['/compact', '/model sonnet', ' /clear', '/plugin:skill go', '/unknown-name']) assert.equal(isCommand(text), true, text);
  for (const text of ['/w/a.png', '/Users/alex/shot.png look at this', '/tmp/x', 'hi /compact', '/', '', null]) assert.equal(isCommand(text), false, String(text));
});


test('/cost is suggested, though the CLI menu hides it', () => {
  assert.ok(listCommands(null, '/nonexistent').some(command => command.name === 'cost' && command.kind === 'built-in'));
});
