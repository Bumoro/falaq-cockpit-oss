'use strict';
// Drives /new in headless Chromium: the shell in four looks, then a chat started on /live must reach
// the open /new page through /api/stream within 500 ms.
// Usage: NODE_PATH="$(npm root -g)" node drive-new.js <RUN dir>
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const run = process.argv[2];
const env = Object.fromEntries(fs.readFileSync(path.join(run, 'run.env'), 'utf8').trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)));
const out = name => path.join(env.EVIDENCE, name);
const LOOKS = [['desktop', 1440, 900], ['phone', 390, 844]];

async function openNew(browser, width, height, colorScheme, hash = '#/chats') {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme });
  await page.goto(env.URL + '/' + hash);
  await page.waitForFunction(() => globalThis.CkStore && CkStore.status() === 'live', null, { timeout: 15000 });
  return page;
}
const navBoxes = page => page.evaluate(() => [...document.querySelectorAll('#ck-nav [data-nav]')]
  .map(el => { const r = el.getBoundingClientRect(); return [el.dataset.nav, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)].join(' '); }));

(async () => {
  const browser = await chromium.launch();
  const result = { url: env.URL, looks: {}, steps: [] };
  try {
    let n = 1;
    for (const [look, width, height] of LOOKS) {
      for (const scheme of ['light', 'dark']) {
        const page = await openNew(browser, width, height, scheme);
        const boxes = {};
        for (const hash of ['#/chats', '#/more', '#/new']) {
          await page.evaluate(h => { location.hash = h; }, hash);
          await page.waitForFunction(h => document.body.dataset.view === h.slice(2), hash);
          boxes[hash] = await navBoxes(page);
        }
        await page.evaluate(() => { location.hash = '#/chats'; });
        await page.waitForFunction(() => document.body.dataset.view === 'chats');
        const name = `${String(n++).padStart(2, '0')}-new-${look}-${scheme}.png`;
        await page.screenshot({ path: out(name) });
        result.steps.push(name);
        result.looks[`${look}-${scheme}`] = {
          navSameEveryView: new Set(Object.values(boxes).map(b => b.join('|'))).size === 1,
          nav: boxes['#/chats'],
          horizontalScroll: await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth),
        };
        await page.close();
      }
    }
    const watcher = await openNew(browser, 1440, 900, 'light');
    await watcher.evaluate(() => {
      window.ckSeen = [];
      CkStore.on('chats', list => window.ckSeen.push({ at: Date.now(), names: list.map(c => c.name) }));
      const es = new EventSource('/api/stream');
      window.ckChanges = [];
      es.addEventListener('change', e => window.ckChanges.push({ at: Date.now(), ...JSON.parse(e.data) }));
      return new Promise(resolve => es.addEventListener('hello', resolve));
    });
    const live = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await live.goto(env.URL + '/live');
    await live.waitForFunction(() => typeof TOKEN === 'string' && TOKEN.length > 0);
    await live.getByRole('button', { name: '+ New Chat' }).click();
    await live.locator('#mTitle').fill('ckv stream check');
    const created = live.waitForResponse(r => r.url().endsWith('/api/chats') && r.request().method() === 'POST');
    await live.locator('#mCreate').click();
    const response = await created;
    const createdAt = Date.now();
    result.createStatus = response.status();
    result.chat = (await response.json()).name;
    await watcher.waitForFunction(name => window.ckSeen.some(s => s.names.includes(name)), result.chat, { timeout: 5000 });
    const seen = await watcher.evaluate(() => ({ changes: window.ckChanges, seen: window.ckSeen }));
    const change = seen.changes.find(c => c.topic === 'chats');
    result.changeAfterCreateMs = change ? change.at - createdAt : null;
    result.storeHasChatAfterMs = seen.seen.find(s => s.names.includes(result.chat)).at - createdAt;
    await watcher.screenshot({ path: out(`${String(n).padStart(2, '0')}-new-after-create.png`) });
    const navOk = Object.values(result.looks).every(l => l.navSameEveryView && !l.horizontalScroll);
    result.ok = result.createStatus === 201 && navOk && Boolean(change) && result.changeAfterCreateMs <= 500;
  } catch (error) {
    result.ok = false;
    result.error = String(error && error.stack || error);
  } finally {
    fs.writeFileSync(out('new-result.json'), JSON.stringify(result, null, 2));
    await browser.close();
  }
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
})();
