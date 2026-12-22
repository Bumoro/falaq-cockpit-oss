const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { once } = require('events');
const { TokenStore, AuditLog, authScope, principalOf, tokenEquals } = require('../security.js');
function state(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-security-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test('scoped token lifecycle stores only hashes in a private file and reloads revocation', t => {
  const dir = state(t); let now = Date.now();
  const tokens = new TokenStore(dir, { now: () => now });
  const minted = tokens.mint('hermes', 'hermes');
  const file = path.join(dir, 'tokens.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(minted.token));
  assert.equal(tokens.authenticate(minted.token).id, minted.id);
  const first = fs.readFileSync(file, 'utf8'); now += 1000;
  tokens.authenticate(minted.token); assert.equal(fs.readFileSync(file, 'utf8'), first);
  now += 60000; tokens.authenticate(minted.token); assert.notEqual(fs.readFileSync(file, 'utf8'), first);
  assert.equal(tokens.list()[0].hash, undefined);
  new TokenStore(dir).revoke(minted.id);
  assert.equal(tokens.authenticate(minted.token), null);
  assert.equal(tokens.authenticate('invalid'), null);
  fs.writeFileSync(file, 'broken'); assert.equal(tokens.authenticate(minted.token), null);
});
test('authScope distinguishes UI, scoped, and absent credentials', t => {
  const tokens = new TokenStore(state(t));
  const { token, id } = tokens.mint('peer', 'other-cockpit');
  assert.equal(authScope({ headers: { 'x-cockpit-token': 'ui-secret' } }, 'ui-secret', tokens), 'ui');
  assert.deepEqual(authScope({ headers: { authorization: `Bearer ${token}` } }, 'ui-secret', tokens), { scope: 'peer', id, label: 'other-cockpit', principal: 'peer:other-cockpit' });
  assert.equal(authScope({ headers: {} }, 'ui-secret', tokens), null);
  assert.equal(authScope({ headers: { 'x-cockpit-token': token } }, 'ui-secret', tokens), null);
  assert.throws(() => tokens.mint('ui', 'Invalid'), /scope/);
});
test('audit appends only approved fields, rotates at 5 MiB, and protects both files', async t => {
  const dir = state(t); const audit = new AuditLog(dir);
  const file = path.join(dir, 'audit.jsonl');
  const event = { scope: 'ui', actorId: null, method: 'POST', path: '/api/chats/ck-demo/input', chat: 'ck-demo', status: 200,
    body: 'private prompt', token: 'secret token' };
  await audit.append(event);
  const line = fs.readFileSync(file, 'utf8');
  assert.ok(!line.includes('private prompt')); assert.ok(!line.includes('secret token'));
  assert.equal(JSON.parse(line).chat, 'ck-demo');
  fs.appendFileSync(file, ' '.repeat(5 * 1024 * 1024));
  await audit.append({ ...event, status: 403 });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).status, 403);
  assert.ok(fs.readFileSync(file + '.1', 'utf8').startsWith(line));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(file + '.1').mode & 0o777, 0o600);
});
test('CLI mints once, lists without secrets, revokes, and audits administrative events', t => {
  const dir = state(t);
  const script = path.join(process.env.CK_REPO_ROOT, 'scripts', 'ck-token.js');
  function cli(...args) { return spawnSync(process.execPath, [script, ...args], { env: { ...process.env, COCKPIT_DIR: dir }, encoding: 'utf8' }); }
  const mint = cli('mint', '--scope', 'hermes', '--label', 'test-hermes');
  assert.equal(mint.status, 0, mint.stderr); const secret = mint.stdout.trim();
  assert.match(secret, /^[a-f0-9]{64}$/);
  const listed = cli('list'); assert.equal(listed.status, 0, listed.stderr);
  assert.ok(!listed.stdout.includes(secret)); assert.ok(!listed.stdout.includes('hash'));
  const [{ id }] = JSON.parse(listed.stdout);
  assert.equal(cli('revoke', id).status, 0);
  assert.equal(new TokenStore(dir).authenticate(secret), null);
  const audit = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
  assert.deepEqual(audit.trim().split('\n').map(line => JSON.parse(line).path), ['/tokens/mint', '/tokens/revoke']);
  assert.ok(!audit.includes(secret));
  assert.equal(cli('mint', '--scope', 'invalid', '--label', 'No').status, 1);
});

test('concurrent telemetry, mint and revoke preserve revocation and all token records', async t => {
  const dir = state(t); const tokens = new TokenStore(dir);
  const original = tokens.mint('hermes', 'original');
  const modulePath = path.join(__dirname, '..', 'security.js');
  const worker = spawn(process.execPath, ['-e', `
    const { TokenStore } = require(process.argv[1]);
    let time = Date.now();
    const store = new TokenStore(process.argv[2], { now: () => time += 60001 });
    for (let i = 0; i < 250; i++) store.authenticate(process.argv[3]);
  `, modulePath, dir, original.token], { stdio: ['ignore', 'pipe', 'pipe'] });
  const workerExit = once(worker, 'exit');
  const cliPath = path.join(process.env.CK_REPO_ROOT, 'scripts', 'ck-token.js');
  const commands = [ ['revoke', original.id], ...Array.from({ length: 4 }, (_, i) => ['mint', '--scope', 'peer', '--label', `peer-${i}`]) ];
  await Promise.all(commands.map(args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env: { ...process.env, COCKPIT_DIR: dir }, stdio: ['ignore', 'ignore', 'pipe'] });
    let error = ''; child.stderr.on('data', chunk => error += chunk);
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(error)));
  })));
  assert.equal((await workerExit)[0], 0);
  assert.equal(tokens.authenticate(original.token), null);
  assert.equal(tokens.list().length, 5);
  assert.equal(fs.existsSync(path.join(dir, 'tokens.json.lock')), false);
});
test('stale token locks from interrupted writes are recovered', t => {
  const dir = state(t); const file = path.join(dir, 'tokens.json.lock');
  fs.writeFileSync(file, '');
  const stale = new Date(Date.now() - 120000); fs.utimesSync(file, stale, stale);
  const store = new TokenStore(dir); assert.ok(store.mint('peer', 'recovered').id);
  assert.equal(fs.existsSync(file), false);
});
test('concurrent audit writers serialize rotation and preserve every appended event', async t => {
  const dir = state(t); const file = path.join(dir, 'audit.jsonl');
  fs.writeFileSync(file, ' '.repeat(5 * 1024 * 1024));
  const modulePath = path.join(__dirname, '..', 'security.js');
  await Promise.all(Array.from({ length: 3 }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', `
      const { AuditLog } = require(process.argv[1]);
      const audit = new AuditLog(process.argv[2]);
      for (let j = 0; j < 20; j++) audit.append({ scope: 'local', actorId: process.argv[3], method: 'CLI', path: '/tokens/mint', status: 201 });
    `, modulePath, dir, String(i)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let error = ''; child.stderr.on('data', chunk => error += chunk);
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(error)));
  })));
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 60);
  for (let i = 0; i < 3; i++) assert.equal(rows.filter(row => row.actorId === String(i)).length, 20);
  assert.equal(fs.statSync(file + '.1').size, 5 * 1024 * 1024);
});


test('UI token equality rejects different lengths and source contains no direct TOKEN comparisons', () => {
  assert.equal(tokenEquals('same', 'same'), true);
  assert.equal(tokenEquals('', ''), false);
  for (const value of ['same!', 'Same', null, undefined, ['same']]) assert.equal(tokenEquals(value, 'same'), false);
  for (const file of ['security.js', 'server.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(source, /(?:!==|===)\s*(?:TOKEN|uiToken)\b/);
  }
});

test('Bearer scheme and hex accept mixed case while UI token remains exact', t => {
  const tokens = new TokenStore(state(t));
  const minted = tokens.mint('hermes', 'mixed-case');
  assert.equal(authScope({ headers: { authorization: `bEaReR ${minted.token.toUpperCase()}` } }, 'UiToken', tokens).id, minted.id);
  assert.equal(authScope({ headers: { 'x-cockpit-token': 'uitoken' } }, 'UiToken', tokens), null);
});

test('async audit queue retains ordering and exactly five rotated generations', async t => {
  const dir = state(t), audit = new AuditLog(dir, { maxBytes: 1 });
  await Promise.all(Array.from({ length: 8 }, (_, i) => audit.append({ method: 'POST', path: `/event/${i}`, status: 200 })));
  const file = path.join(dir, 'audit.jsonl');
  for (let generation = 0; generation <= 5; generation++) {
    const current = file + (generation ? `.${generation}` : '');
    assert.equal(JSON.parse(fs.readFileSync(current, 'utf8')).path, `/event/${7 - generation}`);
    assert.equal(fs.statSync(current).mode & 0o777, 0o600);
  }
  assert.equal(fs.existsSync(file + '.6'), false);
});

test('credential-free requests aggregate into one timed summary with top five paths', async t => {
  const dir = state(t), audit = new AuditLog(dir, { summaryMs: 30 });
  t.after(() => clearInterval(audit.summaryTimer));
  for (let i = 0; i < 50; i++) audit.unauth('/pair');
  for (let i = 0; i < 7; i++) audit.unauth(`/api/path${i}`);
  assert.equal(fs.existsSync(path.join(dir, 'audit.jsonl')), false);
  await new Promise(resolve => setTimeout(resolve, 80));
  await audit.queue;
  const lines = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const summary = JSON.parse(lines[0]);
  assert.equal(summary.kind, 'unauth'); assert.equal(summary.count, 57);
  assert.equal(summary.paths['/pair'], 50); assert.equal(Object.keys(summary.paths).length, 5);
  await audit.flushUnauth();
  assert.equal(fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('request authentication uses a lock-free snapshot and reloads atomic revocation', t => {
  const dir = state(t), tokens = new TokenStore(dir);
  const minted = tokens.mint('peer', 'snapshot');
  const req = { headers: { authorization: 'Bearer ' + minted.token } };
  const file = path.join(dir, 'tokens.json'), before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file + '.lock', JSON.stringify({ pid: process.pid }));
  assert.equal(authScope(req, 'ui', tokens).id, minted.id);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'request reads never write telemetry');
  fs.unlinkSync(file + '.lock');
  new TokenStore(dir).revoke(minted.id);
  assert.equal(authScope(req, 'ui', tokens), null);
  fs.unlinkSync(file);
  assert.equal(authScope(req, 'ui', tokens), null, 'missing file cannot reuse cached grant');
});


for (const scope of ['peer', 'hermes']) test(`${scope} read authentication defers telemetry and writes at most once per minute across stores`, async t => {
  const dir = state(t); let now = Date.now();
  const tokens = new TokenStore(dir, { now: () => now });
  const other = new TokenStore(dir, { now: () => now });
  const minted = tokens.mint(scope, 'read-telemetry');
  const file = path.join(dir, 'tokens.json');
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const authenticate = store => store.authenticate(minted.token, { readOnly: true });
  const initial = fs.statSync(file).ino;
  for (let i = 0; i < 5; i++) { assert.equal(authenticate(tokens).id, minted.id); authenticate(other); }
  assert.equal(fs.statSync(file).ino, initial, 'read path does not write');
  await flush();
  assert.equal(tokens.list()[0].lastUsedAt, new Date(now).toISOString());
  const first = fs.statSync(file).ino;
  now += 59999; authenticate(tokens); authenticate(other); await flush();
  assert.equal(fs.statSync(file).ino, first, 'no write before one minute');
  now += 1; authenticate(tokens); authenticate(other); await flush();
  assert.notEqual(fs.statSync(file).ino, first);
  assert.equal(tokens.list()[0].lastUsedAt, new Date(now).toISOString());
  now += 60000;
  fs.writeFileSync(file + '.lock', JSON.stringify({ pid: process.pid }));
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(authenticate(tokens).id, minted.id);
  await flush();
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'busy writer is skipped without waiting');
  fs.unlinkSync(file + '.lock');
  authenticate(tokens); other.revoke(minted.id); await flush();
  assert.ok(tokens.list()[0].revokedAt, 'deferred telemetry preserves concurrent revocation');
  assert.equal(tokens.list()[0].lastUsedAt, new Date(now - 60000).toISOString());
  assert.equal(authenticate(tokens), null);
});

// Phase 3b fix-up 5: credential replacement preserves actor identity.
test('token principals stay stable across rotation and separate labels and scopes', t => {
  const tokens = new TokenStore(state(t));
  const before = tokens.mint('peer', 'mini');
  let printed;
  const after = tokens.rotate('peer', 'mini', entry => {
    printed = entry.token;
    assert.equal(tokens.authenticate(before.token, { readOnly: true }).id, before.id);
  });
  assert.equal(printed, after.token);
  assert.notEqual(before.id, after.id);
  assert.equal(principalOf(before), principalOf(after));
  assert.equal(principalOf(after), 'peer:mini');
  assert.equal(tokens.authenticate(before.token), null);
  assert.equal(tokens.authenticate(after.token).id, after.id);
  assert.notEqual(principalOf(tokens.mint('peer', 'laptop')), principalOf(after));
  assert.notEqual(principalOf(tokens.mint('hermes', 'mini')), principalOf(after));
  assert.equal(principalOf('ui'), null);
});
test('rotation output failure keeps previous bearer active', t => {
  const tokens = new TokenStore(state(t));
  const before = tokens.mint('peer', 'mini');
  assert.throws(() => tokens.rotate('peer', 'mini', () => { throw new Error('output failed'); }), /output failed/);
  assert.equal(tokens.authenticate(before.token).id, before.id);
  const replacement = tokens.list().find(row => row.id !== before.id);
  assert.ok(replacement.revokedAt);
  assert.equal(tokens.list().filter(row => row.revokedAt === null).length, 1);
});

test('rotation preserves the original output error when replacement revocation fails', t => {
  const tokens = new TokenStore(state(t));
  const before = tokens.mint('peer', 'mini');
  const outputError = new Error('output failed');
  let rename;
  try {
    assert.throws(() => tokens.rotate('peer', 'mini', () => {
      rename = t.mock.method(fs, 'renameSync', () => { throw new Error('revocation write failed'); });
      throw outputError;
    }), error => error === outputError);
  } finally { if (rename) rename.mock.restore(); }
  assert.equal(tokens.authenticate(before.token).id, before.id);
  assert.equal(fs.existsSync(tokens.file + '.lock'), false);
});

test('mint and rotate reject every noncanonical label without changing credentials', t => {
  const tokens = new TokenStore(state(t));
  tokens.mint('peer', 'mini');
  const before = fs.readFileSync(tokens.file, 'utf8');
  for (const label of ['Mini', 'Mini ', ' mini', 'mini ', 'mini\n', 'mi\tn i', 'mi\0ni', 'mini\u200b', '\u00e9', 'e\u0301', '', '-mini', 'a'.repeat(64), null, 7]) {
    for (const scope of ['peer', 'hermes']) assert.throws(() => tokens.mint(scope, label), /canonical lowercase ASCII/);
    assert.throws(() => tokens.rotate('peer', label, () => assert.fail('must not emit')), /canonical lowercase ASCII/);
    assert.equal(fs.readFileSync(tokens.file, 'utf8'), before);
  }
  for (const label of ['0', 'mini', 'a._-0', 'a'.repeat(63)]) assert.ok(tokens.mint('peer', label).id);
});
test('authScope rejects malformed labels but preserves exact legacy identities', t => {
  const tokens = new TokenStore(state(t));
  for (const scope of ['peer', 'hermes']) {
    for (const label of [undefined, null, 42, {}, '', ' \t\n', 'Mini ', 'e\u0301', 'mini\u200b']) {
      const minted = tokens.mint(scope, 'mini');
      const rows = tokens.read(); rows.find(row => row.id === minted.id).label = label;
      fs.writeFileSync(tokens.file, JSON.stringify(rows));
      const actor = authScope({ headers: { authorization: `Bearer ${minted.token}` } }, 'ui-secret', tokens);
      if (typeof label === 'string' && label.trim()) assert.equal(actor.principal, `${scope}:${label}`);
      else assert.equal(actor, null);
    }
  }
});


test('question audit retains only bound relay metadata and bounded actor identity', async t => {
  const dir = state(t), audit = new AuditLog(dir);
  const event = { scope: 'peer', actorId: 'peer-token', method: 'POST', path: '/api/chats/ck-one/approve',
    chat: 'ck-one', status: 200, kind: 'hermes-question', basis: 'operator_reply', menuHash: 'a'.repeat(16), key: '1',
    actor: { scope: 'hermes', id: 'hermes-token', label: 'SECRET LABEL', token: 'SECRET TOKEN' },
    body: 'SECRET BODY', title: 'SECRET QUESTION' };
  await audit.append(event);
  const rows = () => fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const saved = rows()[0];
  assert.equal(saved.kind, 'hermes-question'); assert.equal(saved.basis, 'operator_reply');
  assert.equal(saved.menuHash, event.menuHash); assert.equal(saved.key, '1');
  assert.deepEqual(saved.actor, { scope: 'hermes', id: 'hermes-token' });
  assert.doesNotMatch(JSON.stringify(saved), /SECRET/);
  for (const overrides of [
    { basis: 'autonomous' }, { scope: 'ui' }, { key: 'Enter' }, { menuHash: 'raw menu text' },
    { actor: { scope: 'ui', id: 'actor' } }, { actor: { scope: 'hermes', id: 'x'.repeat(101) } },
    { actor: { scope: 'hermes', id: 'bad\nactor' } },
  ]) {
    await audit.append({ ...event, ...overrides });
    const rejected = rows().at(-1);
    for (const field of ['kind', 'menuHash', 'key', 'basis', 'actor']) assert.equal(Object.hasOwn(rejected, field), false);
  }
});

test('menu-key intent is durable, bounded, and rejects unbound key metadata', async t => {
  const dir = state(t), audit = new AuditLog(dir);
  const event = { scope: 'ui', method: 'POST', path: '/api/chats/ck-one/menu-key', chat: 'ck-one',
    status: 'pending', kind: 'menu-key-intent', menuHash: 'a'.repeat(16), key: '1', body: 'SECRET BODY' };
  await audit.append(event);
  const file = path.join(dir, 'audit.jsonl');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.kind, 'menu-key-intent');
  assert.equal(saved.menuHash, event.menuHash);
  assert.equal(saved.key, event.key);
  assert.doesNotMatch(JSON.stringify(saved), /SECRET/);
  await audit.append({ ...event, key: 'Enter' });
  const rejected = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));
  for (const field of ['kind', 'menuHash', 'key']) assert.equal(Object.hasOwn(rejected, field), false);
});

test('status tokens never write lastUsedAt, locked or lock-free', t => {
  const dir = state(t), tokens = new TokenStore(dir);
  const status = tokens.mint('status', 'phone'), peer = tokens.mint('peer', 'laptop');
  assert.equal(tokens.authenticate(status.token).scope, 'status');
  assert.equal(tokens.authenticate(status.token, { readOnly: true }).scope, 'status');
  assert.equal(tokens.authenticate(peer.token).scope, 'peer');
  const rows = new TokenStore(dir).list();
  assert.equal(rows.find(row => row.id === status.id).lastUsedAt, null);
  assert.ok(rows.find(row => row.id === peer.id).lastUsedAt, 'other scopes keep telemetry');
});
