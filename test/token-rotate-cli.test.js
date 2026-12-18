const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { TokenStore } = require('../security.js');
const script = path.join(process.env.CK_REPO_ROOT, 'scripts', 'ck-token.js');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-rotate-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, tokens: new TokenStore(dir), env: { ...process.env, COCKPIT_DIR: dir } };
}
test('CLI rotation prints one new secret, revokes every old same-label peer, preserves other actors and audits no secrets', t => {
  const { tokens, env, dir } = fixture(t);
  const old = [tokens.mint('peer', 'mini'), tokens.mint('peer', 'mini')];
  const other = [tokens.mint('peer', 'other-host'), tokens.mint('hermes', 'mini')];
  const revoked = tokens.mint('peer', 'mini'); tokens.revoke(revoked.id);
  const legacy = tokens.mint('peer', 'legacy'); other.push(legacy);
  const rows = tokens.read(); rows.find(row => row.id === legacy.id).label = 'Mini ';
  fs.writeFileSync(tokens.file, JSON.stringify(rows));
  const alreadyRevoked = tokens.list().find(row => row.id === revoked.id);
  const result = spawnSync(process.execPath, [script, 'rotate', '--scope', 'peer', '--label', 'mini'], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Revoked 2 token\(s\)/);
  assert.match(result.stdout, /^[a-f0-9]{64}\n$/);
  assert.deepEqual(tokens.list().find(row => row.id === revoked.id), alreadyRevoked);
  assert.equal(tokens.list().filter(row => row.revokedAt !== null).length, 3);
  const secret = result.stdout.trim();
  assert.equal(tokens.authenticate(secret).label, 'mini');
  for (const entry of old) assert.equal(tokens.authenticate(entry.token), null);
  for (const entry of other) assert.equal(tokens.authenticate(entry.token).id, entry.id);
  const disk = fs.readFileSync(path.join(dir, 'tokens.json'), 'utf8');
  const audit = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
  assert.deepEqual(audit.trim().split('\n').map(line => JSON.parse(line).path), ['/tokens/rotate']);
  for (const value of [secret, ...old.map(row => row.token), ...other.map(row => row.token)]) {
    assert.ok(!disk.includes(value)); assert.ok(!audit.includes(value)); assert.ok(!result.stderr.includes(value));
  }
});
test('invalid rotate options do not mint or revoke credentials', t => {
  const { tokens, env, dir } = fixture(t);
  tokens.mint('peer', 'mini');
  const before = fs.readFileSync(path.join(dir, 'tokens.json'), 'utf8');
  for (const args of [[], ['--scope', 'hermes', '--label', 'mini'], ['--scope', 'peer', '--label', ''], ['--label', 'mini', '--label', 'mini'], ['--scope', 'peer', '--label', 'mini', '--extra', 'x']]) {
    const result = spawnSync(process.execPath, [script, 'rotate', ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 1); assert.equal(result.stdout, '');
    assert.equal(fs.readFileSync(path.join(dir, 'tokens.json'), 'utf8'), before);
  }
});
test('concurrent CLI rotations serialize and leave exactly one active credential for the principal', async t => {
  const { tokens, env } = fixture(t);
  const old = tokens.mint('peer', 'mini');
  const results = await Promise.all(Array.from({ length: 3 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, 'rotate', '--scope', 'peer', '--label', 'mini'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => stdout += data); child.stderr.on('data', data => stderr += data);
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
  })));
  for (const result of results) { assert.equal(result.code, 0, result.stderr); assert.match(result.stdout, /^[a-f0-9]{64}\n$/); }
  assert.equal(tokens.authenticate(old.token), null);
  assert.equal(tokens.list().filter(row => row.scope === 'peer' && row.label === 'mini' && row.revokedAt === null).length, 1);
  assert.equal(results.filter(result => tokens.authenticate(result.stdout.trim())).length, 1);
});

test('rotation refuses missing active exact scope and label; list flags legacy labels', t => {
  const { tokens, env } = fixture(t);
  tokens.mint('hermes', 'mini');
  const revoked = tokens.mint('peer', 'mini'); tokens.revoke(revoked.id);
  const legacy = tokens.mint('peer', 'legacy');
  const rows = tokens.read(); rows.find(row => row.id === legacy.id).label = 'Mini ';
  fs.writeFileSync(tokens.file, JSON.stringify(rows));
  const before = fs.readFileSync(tokens.file, 'utf8');
  for (const label of ['mini', 'absent', 'Mini ', 'mini\u200b', 'e\u0301']) {
    const result = spawnSync(process.execPath, [script, 'rotate', '--scope', 'peer', '--label', label], { env, encoding: 'utf8' });
    assert.equal(result.status, 1); assert.equal(result.stdout, '');
    assert.match(result.stderr, /no active token matches|canonical lowercase ASCII/);
    assert.equal(fs.readFileSync(tokens.file, 'utf8'), before);
  }
  const result = spawnSync(process.execPath, [script, 'list'], { env, encoding: 'utf8' });
  assert.equal(result.status, 0);
  const listed = JSON.parse(result.stdout);
  assert.equal(listed.find(row => row.id === legacy.id).nonCanonicalLabel, true);
  assert.equal(listed.find(row => row.id === legacy.id).label, 'Mini ');
  assert.ok(listed.filter(row => row.id !== legacy.id).every(row => !row.nonCanonicalLabel));
  assert.equal(fs.readFileSync(tokens.file, 'utf8'), before);
  const usage = spawnSync(process.execPath, [script, 'rotate', '--scope', 'hermes', '--label', 'mini'], { env, encoding: 'utf8' });
  assert.match(usage.stderr, /requires --scope peer --label/);
});
