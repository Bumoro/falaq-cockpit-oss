'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const flush = () => new Promise(resolve => setImmediate(resolve));
for (const page of ['live', 'mobile']) for (const stalled of ['token', 'discovery', 'discovery-body']) {
  test(`${page}: stalled ${stalled} times out and subsequent ticks render`, async () => {
    const html = fs.readFileSync(path.join(process.env.CK_REPO_ROOT || path.join(__dirname, '..'), 'src', page + '.html'), 'utf8');
    const timers = new Map(), requests = [], signals = [], paints = [];
    let timerId = 0, tokenCalls = 0, now = 100000;
    const element = { classList: { add() {}, remove() {} } };
    const context = vm.createContext({
      AbortController, Date: class extends Date { static now() { return now; } }, TOKEN: '', H: () => ({}),
      setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
      clearTimeout(id) { timers.delete(id); },
      fetch: async (url, options = {}) => {
        requests.push(url);
        if ((url === '/api/token' && ++tokenCalls <= (page === 'live' ? 2 : 1) && stalled === 'token') || (url === '/api/peers' && stalled === 'discovery')) {
          signals.push(options.signal); return new Promise(() => {});
        }
        if (url === '/api/peers' && stalled === 'discovery-body') {
          signals.push(options.signal); return { ok: true, json: () => new Promise(() => {}) };
        }
        return { ok: true, text: async () => 'token', json: async () => url === '/api/peers' ? { peers: [] } : [] };
      },
      pairingTokenResponse: r => r.text(),
      document: { hidden: false, activeElement: null, getElementById: () => element },
      setClock() {}, loadAutoWrap() {}, loadDispatch() {}, loadUpdate() {}, loadPairDevices() {}, loadPeerApprovals() {},
      tickN: 0, fleetPeers: [], fleetBusy: false, fleetDiscoveryAt: 0, fleetDiscoveryBusy: false, fleetDiscoveryPromise: null,
      tickInFlight: false, loading: false, failCount: 0, chatsCacheLast: [], duplicateCache: [],
      // mobile tick state added for paced feeds, coalesced forced refreshes and the host label.
      tickPending: null, chatsAt: 0, feedsAt: 0, usageCacheLast: null, tasksCacheLast: [], showHost() {},
      setOffline() {}, renderPoll: () => paints.push('local'), renderSessions: () => paints.push('local'),
      renderNeeds() {}, renderDuplicates() {}, renderStrip() {}, renderUpdate() {}, renderTasks() {},
      json: async () => [],
    });
    const helperStart = html.indexOf('async function fleetRequest(');
    const bootstrapEnd = html.indexOf('\n', html.indexOf(page === 'live' ? 'const fleetTokenReady=' : 'const initialTokenReady=', helperStart));
    vm.runInContext(html.slice(helperStart, bootstrapEnd), context);
    const discoveryStart = html.indexOf('async function fleetDiscover(');
    vm.runInContext(html.slice(discoveryStart, html.indexOf('\nfunction ', discoveryStart)), context);
    const tickStart = html.indexOf('async function tick(');
    vm.runInContext(html.slice(tickStart, html.indexOf(page === 'live' ? '// One rendering path' : '// The answered-set', tickStart)), context);
    const first = vm.runInContext('tick()', context);
    await flush();
    assert.equal(paints.length, 0);
    const deadline = [...timers.values()].find(timer => timer.ms === 5000);
    assert.ok(deadline, 'startup has a five-second deadline');
    deadline.fn();
    await first; await flush();
    assert.ok(signals[0].aborted);
    assert.equal(paints.length, 1, 'timeout falls through to local rendering');
    for (let i = 0; i < 2; i++) { await vm.runInContext('tick()', context); await flush(); }
    assert.equal(paints.length, 3, 'later polls keep rendering');
    assert.equal(vm.runInContext('fleetDiscoveryBusy', context), false);
    if (page === 'live' && stalled === 'token') {
      assert.equal(tokenCalls, 1);
      assert.equal(vm.runInContext('TOKEN', context), '');
      assert.ok(!requests.includes('/api/peers'));
      assert.ok(!requests.includes('/api/chats'));
      now += 8999;
      await vm.runInContext('tick()', context); await flush();
      assert.equal(tokenCalls, 1, 'ticks before nine seconds do not retry');
      now++;
      const retry = vm.runInContext('tick()', context);
      const concurrent = vm.runInContext('tick()', context);
      await flush();
      assert.equal(tokenCalls, 2, 'concurrent ticks start just one retry');
      assert.equal(vm.runInContext('fleetEnsureToken() === fleetEnsureToken()', context), true, 'retry callers share the same promise');
      const retryDeadline = [...timers.values()].find(timer => timer.ms === 5000);
      assert.ok(retryDeadline, 'retries also have a five-second deadline');
      now += 5000;
      retryDeadline.fn();
      await Promise.all([retry, concurrent]); await flush();
      assert.ok(signals[1].aborted);
      assert.equal(vm.runInContext('fleetTokenPromise', context), null, 'timed-out retry releases the guard');
      now += 3999;
      await vm.runInContext('tick()', context); await flush();
      assert.equal(tokenCalls, 2, 'retry cooldown remains in effect after timeout');
      now++;
      await vm.runInContext('tick()', context); await flush();
      assert.equal(tokenCalls, 3);
      assert.equal(vm.runInContext('TOKEN', context), 'token');
      assert.ok(requests.includes('/api/peers'), 'discovery resumes after token recovery');
      assert.ok(requests.includes('/api/chats'), 'controlled chats load after token recovery');
      now += 9000;
      await vm.runInContext('tick()', context); await flush();
      assert.equal(tokenCalls, 3, 'a recovered token stops bootstrap retries');
    }
    if (page === 'mobile' && stalled === 'token') assert.ok(tokenCalls >= 2, 'token retry remains reachable');
  });
}
