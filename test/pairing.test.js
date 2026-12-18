const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPairing, isLoopbackHost } = require('../pairing.js');

test('pair codes expire, are single use, and persist only a hashed device secret', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-pair-unit-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let time = 100000;
  const pairing = createPairing({ stateDir, allowedHosts: ['test.ts.net'], now: () => time, ttlMs: 100 });
  const expired = pairing.start('Phone');
  assert.match(expired.code, /^[A-Z2-7]{8}$/);
  assert.equal(expired.url, `https://test.ts.net/pair?code=${expired.code}`);
  time += 100;
  assert.equal(pairing.consume(expired.code), null);
  const active = pairing.start('Phone');
  assert.equal(pairing.valid(active.code), true);
  assert.equal(pairing.valid(active.code), true);
  const { secret, device } = pairing.consume(active.code);
  assert.equal(pairing.valid(active.code), false);
  assert.equal(pairing.consume(active.code), null);
  const file = path.join(stateDir, 'paired-devices.json');
  const stored = fs.readFileSync(file, 'utf8');
  assert.ok(!stored.includes(secret));
  assert.match(JSON.parse(stored)[0].hash, /^[a-f0-9]{64}$/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(pairing.list()[0].hash, undefined);
  const request = () => ({ headers: { cookie: `other=foo; ck_device=${secret}` } });
  assert.equal(pairing.device(request()).id, device.id);
  time += 59999;
  assert.equal(pairing.device(request()).lastSeenAt, device.createdAt);
  time += 1;
  assert.equal(pairing.device(request()).lastSeenAt, time);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].lastSeenAt, time);
  assert.equal(pairing.device({ headers: { cookie: `ck_device=${secret}; ck_device=${secret}` } }), null);
  assert.equal(pairing.device({ headers: { cookie: 'ck_device=invalid' } }), null);
  assert.equal(pairing.revoke(device.id), true);
  assert.equal(pairing.device(request()), null);
  assert.equal(pairing.revoke('unknown'), false);
  assert.equal(createPairing({ stateDir }).start().url, null);
});

test('loopback hostname selection for URLs supports bracketed IPv6', () => {
  for (const host of ['localhost', '127.0.0.1:12345', '[::1]:12345', 'LOCALHOST:12345']) assert.equal(isLoopbackHost({ headers: { host } }), true);
  for (const host of ['test.ts.net', 'localhost.evil', '127.0.0.1.evil', '::1', undefined]) assert.equal(isLoopbackHost({ headers: { host }, socket: { remoteAddress: '127.0.0.1' } }), false);
});


test('pairHost selects this machine and private writes use unique atomic temporary files', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-pair-host-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const pairing = createPairing({ stateDir, allowedHosts: ['localhost', 'mini.ts.net', 'laptop.ts.net'], pairHost: 'laptop.ts.net' });
  const started = pairing.start('Phone');
  assert.equal(started.url, `https://laptop.ts.net/pair?code=${started.code}`);
  assert.equal(fs.existsSync(path.join(stateDir, 'paired-devices.json')), false, 'constructor cannot mutate shared state before bind');
  const fixedTemp = path.join(stateDir, 'paired-devices.json.tmp');
  fs.writeFileSync(fixedTemp, 'unrelated writer');
  pairing.consume(started.code);
  assert.equal(fs.readFileSync(fixedTemp, 'utf8'), 'unrelated writer');
  assert.deepEqual(fs.readdirSync(stateDir).sort(), ['paired-devices.json', 'paired-devices.json.tmp']);
  assert.equal(fs.statSync(path.join(stateDir, 'paired-devices.json')).mode & 0o777, 0o600);
});
