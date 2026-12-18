'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '..', 'mobile.html'), 'utf8');
const code = html.slice(html.indexOf('// Target-side dev approvals.'), html.indexOf('function esc('));
const id = '00000000-0000-4000-8000-000000000001';
function fixture(status = 'approved') {
  let now = 1000, writes = 0;
  const nodes = new Map(), timers = [], requests = [];
  const document = { activeElement: null, getElementById: key => nodes.get(key) || null };
  function node(key) {
    const classes = new Set();
    const el = { textContent: '', hidden: false, classList: { toggle(k, on) { on ? classes.add(k) : classes.delete(k); }, contains: k => classes.has(k) }, focus() { document.activeElement = el; }, scrollIntoView() { el.scrolled = true; } };
    nodes.set(key, el); return el;
  }
  node('peerApprovals'); node('peerApprovalStatus');
  const list = node('peerApprovalList'); let markup = '';
  Object.defineProperty(list, 'innerHTML', { get: () => markup, set(value) { writes++; markup = value; for (const key of nodes.keys()) if (key.startsWith('approval-')) nodes.delete(key); document.activeElement = null; for (const match of value.matchAll(/id="(approval-[^"]+)"/g)) node(match[1]); } });
  const ctx = vm.createContext({ document, TOKEN: 'fixture', openStatus() {}, renderChatList() {}, location: { hash: '' }, window: { addEventListener() {} }, Date: { now: () => now }, setTimeout: (fn, delay) => { timers.push({ fn, at: now + delay }); return timers.length; }, clearTimeout: timer => { if (timers[timer - 1]) timers[timer - 1].cancelled = true; }, AbortController, H: () => ({}), esc: String, fetch: async url => { requests.push(url); return { ok: true, json: async () => url === '/api/approvals' ? { approvals: [] } : { status } }; } });
  vm.runInContext(code, ctx);
  return { ctx, document, nodes, requests, timers, get writes() { return writes; }, advance(ms) { now += ms; timers.forEach(timer => { if (!timer.cancelled && timer.at <= now) { timer.cancelled = true; timer.fn(); } }); }, run(s) { return vm.runInContext(s, ctx); } };
}
test('card has escaped anchor identity, focus target and Hermes requester label', () => {
  assert.match(html, /id="approval-\$\{esc\(entry.id\)\}" tabindex="-1"/);
  assert.match(html, /Requested by Hermes: /);
  const handler = code.slice(code.indexOf('// ---- Phase 5b'), code.indexOf('// ---- end Phase 5b'));
  assert.doesNotMatch(handler, /decidePeerApproval|\.click\(/);
});
test('anchor survives identical and changed renders without approving; highlight expires', () => {
  const f = fixture();
  f.run(`TOKEN=''; location.hash='#approval-${id}';openApprovalFromHash();`);
  const rows = [{ id, status: 'pending', body: {} }];
  f.ctx.rows = rows;
  f.run('renderPeerApprovals(rows)');
  let card = f.nodes.get('approval-' + id);
  assert.equal(f.document.activeElement, card); assert.ok(card.scrolled); assert.ok(card.classList.contains('approval-highlight'));
  f.run('renderPeerApprovals(rows);renderPeerApprovals(rows)'); assert.equal(f.writes, 1);
  f.advance(3100);
  rows.push({ id: '00000000-0000-4000-8000-000000000002', status: 'pending', body: {} });
  f.run('renderPeerApprovals(rows)'); card = f.nodes.get('approval-' + id);
  assert.equal(f.document.activeElement, card); assert.ok(card.classList.contains('approval-highlight'));
  assert.equal(f.run('approvalAnchor.until'), 5000);
  f.advance(899); assert.ok(card.classList.contains('approval-highlight'));
  f.advance(2); assert.ok(!card.classList.contains('approval-highlight')); assert.deepEqual(f.requests, []);
});
test('changed renders keep the anchor highlight without stealing unrelated focus', () => {
  const f = fixture();
  f.run(`TOKEN=''; location.hash='#approval-${id}';openApprovalFromHash();renderPeerApprovals([{id:'${id}',status:'pending'}]);`);
  f.nodes.get('peerApprovalStatus').focus();
  f.advance(3100);
  f.run(`renderPeerApprovals([{id:'${id}',status:'pending',body:{title:'Updated'}}])`);
  assert.notEqual(f.document.activeElement, f.nodes.get('approval-' + id));
  assert.ok(f.nodes.get('approval-' + id).classList.contains('approval-highlight'));
});
test('hash rejects injected/non-UUID values and never focuses unrelated cards', () => {
  const f = fixture();
  for (const hash of ['#approval-<script>', '#approval-123', '#approval-' + id.toUpperCase() + 'X']) {
    f.ctx.hash = hash; f.run('location.hash=hash;openApprovalFromHash()'); assert.equal(f.run('approvalAnchor'), null);
  }
  f.run(`renderPeerApprovals([{id:'${id}',status:'pending'}])`); assert.equal(f.document.activeElement, null);
});
test('terminal or absent requests show a readable status', async () => {
  for (const status of ['approved', 'denied', 'expired', 'failed', 'unknown']) {
    const f = fixture(status);
    await f.run(`approvalAnchor={id:'${id}',until:0,waiting:true};resolveApprovalAnchor()`);
    assert.equal(f.nodes.get('peerApprovalStatus').textContent, 'This request is ' + (status === 'unknown' ? 'not found' : status));
    assert.equal(f.nodes.get('peerApprovals').hidden, false);
    assert.equal(f.requests.length, 1);
  }
});
