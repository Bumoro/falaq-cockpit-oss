// node --test runs files concurrently, so two files spawning server.js on the same literal port
// race for it — and the loser's requests land on the winner's server with the winner's env. That
// once sent a stubbed-tmux test's POST /api/chats to a real-tmux server and launched a real claude.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('no two test files hardcode the same server port', () => {
  const dir = __dirname;
  const owners = new Map();
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.test.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const ports = new Set();
    for (const m of src.matchAll(/\bPORT\w*\s*=\s*(\d{4,5})\b/g)) ports.add(m[1]);
    for (const m of src.matchAll(/AGENT_DASHBOARD_PORT\s*(?:=|:)\s*'(\d{4,5})'/g)) ports.add(m[1]);
    for (const p of ports) owners.set(p, [...(owners.get(p) || []), f]);
  }
  const dupes = [...owners].filter(([, fs_]) => fs_.length > 1).map(([p, fs_]) => `${p}: ${fs_.join(', ')}`);
  assert.deepEqual(dupes, [], 'use freePort() from _server-helper.js instead of a shared fixed port');
});
