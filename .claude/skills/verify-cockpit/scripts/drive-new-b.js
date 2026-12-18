'use strict';
// The /new journey (features/new.md, Batch B): V1–V10 on an instance seeded by seed-new.js.
// Usage: NODE_PATH="$(npm root -g)" node drive-new-b.js <RUN dir>   -> EVIDENCE/new-b-result.json + screenshots
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const run = process.argv[2];
const env = Object.fromEntries(fs.readFileSync(path.join(run, 'run.env'), 'utf8').trim().split('\n').map(l => l.split(/=(.*)/s).slice(0, 2)));
const seed = JSON.parse(fs.readFileSync(path.join(run, 'seed.json'), 'utf8'));
const out = name => path.join(env.EVIDENCE, name);
const keysOf = key => { try { return fs.readFileSync(path.join(seed[key].dir, '.keys')); } catch (_) { return Buffer.alloc(0); } };
const result = { url: env.URL, checks: {}, shots: [] };
let shot = 1;
const check = (id, ok, detail) => { result.checks[id] = { ok: !!ok, ...detail }; };

async function open(browser, { width = 1440, height = 900, scheme = 'light', hash = '#/chats' } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme, hasTouch: width < 821, permissions: ['clipboard-read', 'clipboard-write'] });
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.goto(env.URL + '/' + hash);
  await page.waitForFunction(() => globalThis.CkStore && CkStore.status() === 'live', null, { timeout: 15000 });
  // 'live' comes before the data: topics load one by one, so the list can draw from chats alone first.
  await page.waitForFunction(() => CkStore.get('chats') && CkStore.get('sessions'), null, { timeout: 15000 });
  await page.waitForSelector('#ck-rows a.row');
  return page;
}
const go = (page, hash) => page.evaluate(h => { location.hash = h; }, hash).then(() => page.waitForTimeout(900));
const snap = async (page, name) => { const file = `${String(shot++).padStart(2, '0')}-${name}.png`; await page.screenshot({ path: out(file) }); result.shots.push(file); };
const chatHash = (key, sub = '') => '#/chats/' + seed[key].name + (sub ? '/' + sub : '');
const navBoxes = page => page.evaluate(() => [...document.querySelectorAll('#ck-nav [data-nav]')].map(el => { const r = el.getBoundingClientRect(); return [el.dataset.nav, r.x, r.y, r.width, r.height].map(v => (typeof v === 'number' ? Math.round(v) : v)).join(' '); }).join('|'));
async function step(id, fn) { try { await fn(); } catch (error) { check(id, false, { error: String(error && error.stack || error).slice(0, 800) }); } }

(async () => {
  const browser = await chromium.launch();
  try {
    await step('V1', async () => {
      const looks = {};
      for (const [look, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]]) for (const scheme of ['light', 'dark']) {
        const page = await open(browser, { width, height, scheme });
        const boxes = new Set(), scroll = [];
        for (const hash of ['#/chats', chatHash('long'), chatHash('keys', 'terminal'), '#/new', '#/more', chatHash('approve')]) {
          await go(page, hash);
          boxes.add(await navBoxes(page));
          scroll.push(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth || document.body.scrollWidth > innerWidth
            || [...document.querySelectorAll('#ck-main .scroll, #ck-main .page')].some(el => el.scrollWidth > el.clientWidth + 1)));
          if (scheme === 'light' || !['#/more', chatHash('approve')].includes(hash)) await snap(page, `${look}-${scheme}-${hash.split('/')[1]}${hash.includes('terminal') ? '-terminal' : hash.split('/')[2] ? '-chat' : ''}`);
        }
        looks[`${look}-${scheme}`] = { same: boxes.size === 1, horizontalScroll: scroll.some(Boolean), nav: [...boxes][0] };
        await page.close();
      }
      check('V1', Object.values(looks).every(l => l.same && !l.horizontalScroll), { looks });
    });

    const page = await open(browser);
    await step('V2', async () => {
      await page.waitForSelector('#ck-rows a.row[data-key*="@"]', { timeout: 5000 }).catch(() => {});
      const rows = await page.$$eval('#ck-rows a.row[data-key]', els => els.map(el => ({ key: el.dataset.key, readOnly: el.hasAttribute('data-readonly'), badge: el.querySelector('.badge')?.textContent || '', text: el.innerText })));
      const folds = await page.$$eval('#ck-rows details.fold', els => els.map(el => el.dataset.fold));
      const chips = await page.$$eval('.chips .chip', els => els.map(el => el.textContent.trim()));
      const peer = rows.find(r => r.key.includes('@'));
      await snap(page, 'v2-list');
      await go(page, '#/chats/s-' + seed.outside0.sid);
      const outside = await page.textContent('[data-part="col"]');
      await go(page, '#/chats');
      check('V2', /Outside answer 0/.test(outside) && rows[0].key === seed.approve.name && rows[0].badge === '1' && rows[1].key === seed.ask.name && rows[1].badge === '3' && folds.includes('external') && (!peer || (peer.readOnly && /read only/.test(peer.text))) && chips.length >= 3,
        { firstRows: rows.slice(0, 3), folds, chips, peer, outsideSession: outside.slice(0, 120) });
    });

    await step('V3', async () => {
      await go(page, chatHash('idle'));
      const append = marker => fs.appendFileSync(seed.idle.transcript, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: marker }] }, timestamp: new Date().toISOString(), uuid: marker }) + '\n');
      const live = 'live-' + Date.now(), t0 = Date.now();
      append(live);
      await page.waitForFunction(m => document.querySelector('[data-part="col"]').textContent.includes(m), live, { timeout: 5000 });
      const liveMs = Date.now() - t0;
      // Drop the open stream (the tab is hidden and shown again) while every new stream request fails.
      await page.route('**/api/stream**', route => route.abort());
      await page.evaluate(() => {
        const flip = hidden => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden }); document.dispatchEvent(new Event('visibilitychange')); };
        flip(true); flip(false);
      });
      await page.waitForFunction(() => /Reconnecting/.test(document.getElementById('ck-status').textContent), null, { timeout: 8000 });
      const reconnecting = await page.textContent('#ck-status');
      await page.waitForFunction(() => CkStore.status() === 'polling', null, { timeout: 12000 });
      await snap(page, 'v3-reconnecting');
      const polled = 'poll-' + Date.now(), t1 = Date.now();
      append(polled);
      await page.waitForFunction(m => document.querySelector('[data-part="col"]').textContent.includes(m), polled, { timeout: 12000 });
      const pollMs = Date.now() - t1;
      await page.unroute('**/api/stream**');
      await page.waitForFunction(() => CkStore.status() === 'live', null, { timeout: 15000 });
      const dupes = await page.evaluate(m => document.querySelector('[data-part="col"]').textContent.split(m).length - 1, live);
      check('V3', liveMs <= 500 && pollMs <= 10000 && dupes === 1, { liveMs, reconnecting, pollMs, liveAgain: true, liveMarkerCount: dupes });
    });

    await step('V4', async () => {
      await go(page, chatHash('long'));
      await page.waitForFunction(() => document.querySelectorAll('[data-part="col"] .msg').length >= 200);
      const first = await page.$$eval('[data-part="col"] .msg', els => els.length);
      await page.$eval('[data-part="scroll"]', el => { el.scrollTop = 0; });
      await page.waitForFunction(n => document.querySelectorAll('[data-part="col"] .msg').length > n, first, { timeout: 5000 });
      const second = await page.$$eval('[data-part="col"] .msg', els => els.length);
      await go(page, chatHash('codex'));
      await page.waitForTimeout(1500);
      const codex = await page.evaluate(() => ({ mode: document.querySelector('#ck-main .thread')?.dataset.mode, screen: !!document.querySelector('[data-part="term"] pre'), keysRow: !!document.querySelector('[data-part="term"] .keys'), composer: !document.querySelector('[data-part="composer"]').hidden, noMessagesNote: /No messages yet/.test(document.querySelector('#ck-main').innerText) }));
      await snap(page, 'v4-codex-screen');
      await go(page, chatHash('idle'));
      const view = await page.evaluate(() => {
        const col = document.querySelector('[data-part="col"]'), pre = col.querySelector('.md-code-block pre');
        return { imgs: col.querySelectorAll('img').length, scripts: col.querySelectorAll('script').length, xssText: col.textContent.includes('<img src=x onerror=alert(1)>'),
          copy: !!col.querySelector('.md-code-block [data-copy]'), wraps: pre && pre.scrollWidth <= pre.clientWidth + 1, foldedSteps: col.querySelectorAll('details.steps:not([open])').length };
      });
      await page.click('[data-part="col"] .md-code-block [data-copy]');
      // The label changes once the clipboard write resolves.
      await page.waitForFunction(() => document.querySelector('[data-part="col"] .md-code-block [data-copy]').textContent !== 'Copy', null, { timeout: 3000 }).catch(() => {});
      const copied = await page.textContent('[data-part="col"] .md-code-block [data-copy]');
      await snap(page, 'v4-conversation');
      check('V4', codex.mode === 'screen' && codex.screen && !codex.keysRow && codex.composer && !codex.noMessagesNote && first === 200 && second === 400 && !view.imgs && !view.scripts && view.xssText && view.copy && view.wraps && view.foldedSteps >= 1 && copied === 'Copied', { first, second, ...view, copied, codex });
    });

    await step('V5', async () => {
      const box = '[data-part="composer"] textarea';
      await go(page, chatHash('idle'));
      await page.fill(box, 'draft kept across chats');
      await go(page, chatHash('keys'));
      const other = await page.inputValue(box);
      await go(page, chatHash('idle'));
      const back = await page.inputValue(box);
      await page.reload();
      await page.waitForFunction(() => CkStore.status() === 'live');
      await page.waitForSelector(box);
      const reloaded = await page.inputValue(box);
      const sent = page.waitForResponse(r => r.url().endsWith(`/api/chats/${seed.idle.name}/input`));
      await page.click('[data-part="composer"] .send');
      const failed = await sent;
      await page.waitForSelector('[data-part="composer"] [data-error]:not([hidden])');
      const afterFail = { status: failed.status(), text: await page.inputValue(box), error: await page.textContent('[data-part="composer"] [data-error]') };
      await snap(page, 'v5-failed-send');
      await go(page, chatHash('busy'));
      const label = await page.getAttribute('[data-part="composer"] .send', 'aria-label');
      await page.fill(box, 'queued while busy');
      const queued = page.waitForRequest(r => r.url().endsWith(`/api/chats/${seed.busy.name}/input`));
      await page.click('[data-part="composer"] .send');
      const queueBody = JSON.parse((await queued).postData());
      const upload = page.waitForResponse(r => r.url().endsWith(`/api/chats/${seed.busy.name}/upload`));
      await page.setInputFiles('[data-part="composer"] [data-file]', { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
      const up = await upload;
      await page.waitForSelector('[data-part="composer"] .filechip');
      const withPath = await page.inputValue(box);
      await snap(page, 'v5-attach');
      check('V5', other === '' && back === 'draft kept across chats' && reloaded === back && afterFail.text === back && !!afterFail.error && label === 'Queue it' && queueBody.queue === true && up.status() === 200 && /note\.txt/.test(withPath),
        { other, back, reloaded, afterFail, label, queueBody, uploadStatus: up.status(), withPath });
    });

    await step('V6', async () => {
      await go(page, chatHash('approve'));
      const card = await page.evaluate(() => { const a = document.querySelector('.ask'); return { text: a.innerText, buttons: [...a.querySelectorAll('button')].map(b => b.textContent).filter(t => t !== 'Copy') }; });
      await snap(page, 'v6-approval');
      await page.dblclick('.ask [data-ck="answer"][data-key="1"]');
      await page.waitForFunction(() => /Answered|Already answered/.test(document.querySelector('.ask')?.innerText || ''), null, { timeout: 8000 });
      await page.waitForTimeout(800);
      const approveKeys = keysOf('approve').toString('hex');
      await go(page, chatHash('ask'));
      for (const label of ['Green', 'Cat', 'Fish']) await page.click(`.ask .opt:has-text("${label}")`);
      await page.click('.ask fieldset:nth-of-type(3) [data-ck="other"]');
      await page.fill('.ask .ask-text', 'Delta');
      await snap(page, 'v6-questions');
      const answers = page.waitForRequest(r => r.url().endsWith(`/api/chats/${seed.ask.name}/answers`));
      await page.dblclick('.ask [data-ck="send-answers"]');
      const body = JSON.parse((await answers).postData());
      await page.waitForTimeout(2500);
      const askKeys = keysOf('ask').toString();
      const entry = { id: '11111111-2222-4333-8444-555555555555', status: 'pending', createdAt: new Date().toISOString(), body: { title: 'Tidy the footer', prompt: 'Tidy the footer on every page', cwd: 'site', provider: 'claude' }, requestedBy: { scope: 'hermes', id: 'hermes' } };
      let decided = 0;
      await page.route('**/api/approvals', route => route.fulfill({ json: { approvals: decided ? [] : [entry] } }));
      await page.route('**/api/approvals/*/approve', route => { decided++; route.fulfill({ json: { ok: true, chatName: 'ck-h-footer' } }); });
      await page.evaluate(() => CkStore.refresh('approvals'));
      await page.waitForSelector(`#ck-rows a.row[data-key="req-${entry.id}"]`);
      const requestFirst = await page.$eval('#ck-rows a.row[data-key]', el => el.dataset.key);
      await go(page, '#/chats/req-' + entry.id);
      const requestButtons = await page.$$eval('.ask button', els => els.map(b => b.textContent).filter(t => t !== 'Copy'));
      await snap(page, 'v6-hermes-request');
      await page.dblclick('.ask [data-ck="request"][data-decision="approve"]');
      await page.waitForTimeout(800);
      await page.unroute('**/api/approvals');
      await page.unroute('**/api/approvals/*/approve');
      check('V6', card.buttons.join('|') === "Allow once|Don't allow" && /python3 tools\/list_unpaid\.py --older-than 30 --out \/private\/tmp\/(a-very-long-folder-name-without-spaces-){6}unpaid\.txt/.test(card.text) && /runs on laptop/.test(card.text)
        && approveKeys === '31' && body.answers.length === 3 && /^213\t3Delta[\r\n]1$/.test(askKeys) && decided === 1 && requestButtons.join('|') === "Allow once|Don't allow",
        { card, approveKeysHex: approveKeys, answersBody: body, askKeys: JSON.stringify(askKeys), requestFirst, requestButtons, decided, note: 'The Hermes request and its approve reply are stubbed with page.route; the card, row and single POST are real page behaviour.' });
    });

    await step('V7', async () => {
      await go(page, chatHash('keys', 'terminal'));
      await page.waitForSelector('[data-part="term"] pre');
      await page.click('[data-part="term"] pre');
      await page.keyboard.type('ab');
      for (const k of ['Backspace', 'Alt+Backspace', 'Control+Backspace', 'Meta+Backspace']) await page.keyboard.press(k);
      await page.click('[data-term-key="Escape"]');
      await page.click('[data-term-key="Tab"]');
      await page.waitForTimeout(1500);
      const hex = keysOf('keys').toString('hex');
      await snap(page, 'v7-terminal');
      const steps = {};
      await page.click('[data-part="menu"] summary');
      await page.click('[data-act="details"]');
      await page.waitForTimeout(2500);
      steps.detailsFromTerminal = await page.getAttribute('#ck-main .thread', 'data-mode');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(600);
      steps.escFromDetails = await page.getAttribute('#ck-main .thread', 'data-mode');
      await go(page, chatHash('keys'));
      for (const [act, sel] of [['files', '[data-part="files"]'], ['details', '[data-part="details"]']]) {
        await page.click('[data-part="menu"] summary');
        await page.click(`[data-act="${act}"]`);
        await page.waitForTimeout(600);
        steps[act] = (await page.textContent(sel)).slice(0, 600);
        await snap(page, 'v7-' + act);
        await page.click('[data-act="chat"]');
      }
      for (const act of ['wrap', 'wrap-save', 'end']) {
        await page.click('[data-part="menu"] summary');
        const [r] = await Promise.all([page.waitForResponse(x => x.url().includes(`/api/chats/${seed.keys.name}`) && x.request().method() !== 'GET'), page.click(`[data-act="${act}"]`)]);
        steps[act] = { url: r.url().replace(env.URL, ''), method: r.request().method(), status: r.status(), body: (await r.text()).slice(0, 160) };
      }
      await page.waitForSelector('[data-part="endbar"]:not([hidden])', { timeout: 8000 });
      steps.endbar = await page.textContent('[data-part="endbar"]');
      await page.waitForFunction(() => /Working on/.test(document.querySelector('[data-part="col"]').textContent), null, { timeout: 8000 });
      steps.closedKeepsMessages = true;
      steps.closedBanner = await page.textContent('[data-part="banner"]');
      await snap(page, 'v7-ended');
      steps.endedHasResume = !!(await page.$('[data-part="endbar"] [data-ck="resume"]'));
      // A chat whose terminal stopped by itself (not ended from Cockpit) offers Resume on its Ended bar.
      require('child_process').execFileSync(path.join(run, 'bin', 'tmux'), ['kill-session', '-t', '=' + seed.long.name], { env: { ...process.env, TMUX_TMPDIR: path.join(run, 'tmux'), TMUX: '' } });
      await go(page, chatHash('long'));
      await page.waitForSelector('[data-part="endbar"] [data-ck="resume"]', { timeout: 15000 });
      await snap(page, 'v7-resume-bar');
      const [resumed] = await Promise.all([page.waitForResponse(r => r.url().endsWith(`/api/chats/${seed.long.name}/resume`), { timeout: 120000 }), page.click('[data-part="endbar"] [data-ck="resume"]')]);
      steps.resume = { status: resumed.status(), body: (await resumed.text()).slice(0, 160) };
      const has = h => hex.includes(h);
      check('V7', hex.startsWith('6162') && has('7f') && has('1b7f') && has('15') && has('09') && steps.files && /tmux attach/.test(steps.details) && [200, 409].includes(steps.wrap.status) && steps['wrap-save'].url.endsWith('/input') && steps.end.method === 'DELETE' && /ended/.test(steps.endbar) && !steps.endedHasResume && steps.resume.status === 200 && steps.detailsFromTerminal === 'details' && steps.escFromDetails === 'chat' && steps.closedKeepsMessages && !/Read only/.test(steps.closedBanner),
        { keysHex: hex, expected: "61 62 · 7f (Backspace) · 1b7f (Option) · 1b7f (Ctrl) · 15 (Cmd=C-u) · 1b (Esc) · 09 (Tab); Ctrl-C would stop the stand-in pane", steps });
    });

    await step('V8', async () => {
      await go(page, '#/new');
      const posts = [];
      page.on('request', r => { if (r.url().endsWith('/api/chats') && r.method() === 'POST') posts.push(JSON.parse(r.postData())); });
      await page.fill('[name="prompt"]', 'é'.repeat(2049));
      await page.click('form [type="submit"]');
      await page.waitForTimeout(300);
      const blocked = { posts: posts.length, error: await page.textContent('[data-error]') };
      const macs = await page.$$eval('.mac', els => els.map(el => ({ text: el.innerText.replace(/\s+/g, ' '), href: el.getAttribute('href') || '' })));
      // The stand-in pane has no Claude composer, so a first message would hold the start for ~90 s; start with a title only.
      await page.fill('[name="prompt"]', '');
      await page.click('#ck-main details.fold > summary');
      await page.fill('[name="title"]', 'From the new page');
      const created = page.waitForResponse(r => r.url().endsWith('/api/chats') && r.request().method() === 'POST');
      await page.click('form [type="submit"]');
      const response = await created, name = (await response.json()).name;
      await page.waitForFunction(n => location.hash === '#/chats/' + n, name, { timeout: 5000 });
      await snap(page, 'v8-after-create');
      check('V8', blocked.posts === 0 && /4,096/.test(blocked.error) && response.status() === 201 && Object.keys(posts[0]).join() === 'title,prompt,provider,model,effort,ultracode,profile' && macs.some(m => m.href.endsWith('/new#/new') && /Opens New chat on/.test(m.text)),
        { blocked, body: posts[0], status: response.status(), name, macs, note: 'cwd is left out when empty, as JSON.stringify drops undefined on /m too; key order matches createChat in mobile.html (test/ck-newchat.test.js)' });
    });

    await step('V9', async () => {
      await go(page, '#/more');
      await page.waitForTimeout(1200);
      const before = await page.$$eval('#ck-main h2', els => els.map(e => e.textContent));
      const pairing = !!(await page.$('[data-more="pair"]'));
      await snap(page, 'v9-more');
      await page.click('[data-more="dev"]');
      await page.waitForFunction(() => [...document.querySelectorAll('#ck-main h2')].some(h => h.textContent === 'Automation'), null, { timeout: 5000 });
      const after = await page.$$eval('#ck-main h2', els => els.map(e => e.textContent));
      await page.screenshot({ path: out(`${String(shot++).padStart(2, '0')}-v9-more-dev.png`), fullPage: true });
      await page.click('[data-more="dev"]');
      check('V9', before.join('|') === 'Macs and usage|Tasks|Chats|Appearance|Phones and browsers|Alerts|This Cockpit' && ['Queue', 'Duplicates', 'Automation'].every(h => after.includes(h)) && pairing,
        { before, after, pairingOnThisMac: pairing, remote: 'pairing hidden on a remote device is proven by test/ck-more.test.js (the sandbox has no remote listener)' });
    });

    await step('V10', async () => {
      const pages = {};
      for (const p of ['/m', '/chat', '/live']) {
        const old = await browser.newPage();
        const errors = [];
        old.on('pageerror', e => errors.push(e.message));
        const r = await old.goto(env.URL + p);
        await old.waitForTimeout(1500);
        pages[p] = { status: r.status(), errors };
        await old.close();
      }
      check('V10', Object.values(pages).every(x => x.status === 200 && !x.errors.length) && !page.errors.length, { pages, newPageErrors: page.errors });
    });
  } catch (error) {
    result.error = String(error && error.stack || error);
  } finally {
    result.ok = Object.values(result.checks).length === 10 && Object.values(result.checks).every(c => c.ok);
    fs.writeFileSync(out('new-b-result.json'), JSON.stringify(result, null, 2));
    await browser.close();
  }
  console.log(JSON.stringify(Object.fromEntries(Object.entries(result.checks).map(([k, v]) => [k, v.ok]))));
  process.exit(result.ok ? 0 : 1);
})();
