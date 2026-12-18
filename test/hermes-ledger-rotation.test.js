'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HermesLedger } = require('../hermes-ledger');

test('cross-midnight reservation timestamp, daily cap and merged status survive five rotations', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ledger-rotation-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let now = new Date(2026, 9, 6, 23, 59).getTime();
  const ledger = new HermesLedger({ stateDir, now: () => now, deferRecovery: true });
  const entry = { actorId: 'actor', host: 'laptop', reservationId: 'reservation' };
  const reserved = ledger.append({ ...entry, kind: 'create', status: 'reserved' });
  assert.equal(ledger.todayCreates(), 1);
  now += 2 * 60 * 1000;
  const approval = ledger.append({ ...entry, kind: 'approval', approvalId: 'approval', status: 'pending' });
  ledger.append({ ...entry, kind: 'approval', approvalId: 'approval', status: 'approving' });
  const check = () => {
    assert.equal(ledger.accounting()[0].ts, reserved.ts);
    assert.equal(ledger.todayCreates(), 0);
    assert.equal(ledger.accounting()[0].status, 'approving');
    assert.equal(ledger.entries().findLast(row => !row.accounting && row.status === 'pending').ts, approval.ts);
  };
  check();
  for (let n = 0; n < 5; n++) { ledger.rotate(); check(); }
});

test('earliest accounting timestamp wins regardless of row order and non-accounting timestamps', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ledger-timestamp-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let now = 100;
  const ledger = new HermesLedger({ stateDir, now: () => now, deferRecovery: true });
  const entry = { actorId: 'actor', host: 'laptop', kind: 'approval', approvalId: 'approval', status: 'pending' };
  ledger.append(entry);
  now = 300; ledger.append({ ...entry, accounting: true });
  now = 200; ledger.append({ ...entry, accounting: true });
  now = 50; ledger.append({ ...entry, status: 'approving' });
  assert.equal(ledger.accounting()[0].ts, 200);
  assert.equal(ledger.accounting()[0].status, 'approving');
});
