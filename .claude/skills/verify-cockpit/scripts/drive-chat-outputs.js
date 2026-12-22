'use strict';
// Usage: NODE_PATH="$(npm root -g)" node drive-chat-outputs.js <RUN dir> [before]
// The /new Files journey for chat outputs (features/chat-files.md, "outputs" and "contrast"): contrast of
// every file surface in light and dark at 1440 and 390 px, Bash/ffmpeg/artifact rows, video seeking with
// Range, composer uploads, Cmd+Ctrl+N. `before` only measures contrast and takes screenshots.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const run = process.argv[2], before = process.argv[3] === 'before';
const env = Object.fromEntries(fs.readFileSync(path.join(run, 'run.env'), 'utf8').trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)));
const seed = JSON.parse(fs.readFileSync(path.join(run, 'outputs.json'), 'utf8'));
const out = name => path.join(env.EVIDENCE, name);
const result = { url: env.URL, chat: seed.chat, mode: before ? 'before' : 'after', contrast: {}, checks: {}, errors: [] };
const check = (name, ok, detail) => { result.checks[name] = { ok: !!ok, ...(detail === undefined ? {} : { detail }) }; if (!ok) result.errors.push(name); };

// WCAG contrast of each matched element's text against the first opaque background behind it.
const CONTRAST = selectors => {
  const rgb = s => (s.match(/[\d.]+/g) || []).map(Number);
  const lum = ([r, g, b]) => [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
  const bgOf = el => { for (let e = el; e; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c.length === 3 || c[3] > 0.5) return c; } return [255, 255, 255]; };
  const res = {};
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (!el || !el.getClientRects().length) continue;
    const fg = lum(rgb(getComputedStyle(el).color)), bg = lum(bgOf(el));
    res[sel] = Math.round(((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)) * 100) / 100;
  }
  return res;
};
const SURFACES = ['.ckf-card', '.ckf-card code', '.ckf-row .ckf-name', '.ckf-row .ckf-meta', '.ckf-empty', '.filechip'];
const SHEET = ['#ckfTitle', '.ckf-title small', '.ckf-btn[data-ckf-copy]', '.ckf-primary', '.ckf-close', '.ckf-md p'];

(async () => {
  const browser = await chromium.launch({ channel: 'chromium' });
  try {
    for (const [scheme, width] of [['light', 1440], ['dark', 1440], ['light', 390], ['dark', 390]]) {
      const context = await browser.newContext({ viewport: { width, height: width > 400 ? 900 : 844 }, colorScheme: scheme, acceptDownloads: true });
      const page = await context.newPage();
      const tag = `${scheme}-${width}`;
      await page.goto(env.URL + '/new#/chats/' + seed.chat);
      await page.locator('.ckf-card').first().waitFor({ timeout: 20000 });
      await page.locator('[data-file]').setInputFiles({ name: 'phone-photo.png', mimeType: 'image/png', buffer: fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'src', 'falaq-icon-1024.png')) });
      await page.locator('.filechip').first().waitFor({ timeout: 10000 });
      await page.screenshot({ path: out(`${tag}-1-conversation.png`) });
      const conv = await page.evaluate(CONTRAST, SURFACES);
      await page.goto(env.URL + '/new#/chats/' + seed.chat + '/files');
      await page.reload();
      await page.locator('.files .ckf-row, [data-part=files] .ckf-row').first().waitFor({ timeout: 20000 });
      await page.screenshot({ path: out(`${tag}-2-files.png`) });
      const list = await page.evaluate(CONTRAST, SURFACES);
      await page.locator('.ckf-row[data-ckf-path$="report.md"]').first().click();
      await page.locator('.ckf-md').waitFor({ timeout: 10000 });
      await page.screenshot({ path: out(`${tag}-3-preview.png`) });
      const sheet = await page.evaluate(CONTRAST, SHEET);
      await page.keyboard.press('Escape');
      result.contrast[tag] = { ...conv, ...list, ...sheet };
      await context.close();
    }
    const low = Object.entries(result.contrast).flatMap(([tag, m]) => Object.entries(m).filter(([, r]) => r < 4.5).map(([sel, r]) => `${tag} ${sel} ${r}`));
    if (!before) check('V1/V2 every file surface >= 4.5:1', !low.length, low);
    else result.below = low;

    if (!before) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', acceptDownloads: true });
      const page = await context.newPage();
      const ranged = [];
      page.on('response', r => { if (/\/file\?.*out\.mp4/.test(r.url())) ranged.push({ status: r.status(), range: r.headers()['content-range'] || '' }); });
      await page.goto(env.URL + '/new#/chats/' + seed.chat + '/files');
      await page.locator('[data-part=files] .ckf-row').first().waitFor({ timeout: 20000 });
      const names = await page.locator('[data-part=files] .ckf-row .ckf-name').allTextContents();
      check('V4 Bash output on the Desktop listed', names.includes('x.pdf'), names);
      check('V5 ffmpeg output listed', names.includes('out.mp4'));
      check('V6 artifact listed, look-alike not', names.includes('Launch page') && !names.includes('Look-alike'), names);
      check('V7 settings.json mention refused', !names.includes('settings.json'));
      check('V9 ls /etc adds nothing', !names.some(n => ['hosts', 'passwd', 'etc'].includes(n)));
      const link = page.locator('a.ckf-row', { hasText: 'Launch page' });
      check('V6 link opens claude.ai in a new tab with noopener', await link.evaluate(a => a.href === 'https://claude.ai/artifact/0f2c6c3e-seeded' && a.target === '_blank' && /noopener/.test(a.rel)));
      await page.locator('.ckf-row[data-ckf-path$="x.pdf"]').click();
      await page.locator('.ckf-body.ckf-pdf iframe').waitFor({ timeout: 10000 });
      await page.waitForTimeout(800);
      await page.screenshot({ path: out('20-pdf-preview.png') });
      check('V4 PDF previews', true);
      await page.keyboard.press('Escape');
      await page.locator('.ckf-row[data-ckf-path$="out.mp4"]').click();
      const video = page.locator('.ckf-body video');
      await video.waitFor({ timeout: 10000 });
      await page.waitForFunction(() => document.querySelector('.ckf-body video').readyState >= 1, null, { timeout: 15000 });
      const seeked = await video.evaluate(v => new Promise(resolve => { v.muted = true; v.addEventListener('seeked', () => resolve(v.currentTime), { once: true }); v.currentTime = 15; setTimeout(() => resolve(-1), 10000); }));
      await page.waitForTimeout(500);
      await page.screenshot({ path: out('21-video-seeked.png') });
      check('V5 video seeks', seeked >= 14, { seeked, bytes: seed.videoBytes });
      check('V5 Range 206 responses', ranged.some(r => r.status === 206 && /^bytes \d+-\d+\/\d+$/.test(r.range)), ranged.slice(0, 6));
      // An expired ticket: every request on the current ticket now fails, the way a 10-minute-old one does.
      const firstTicket = new URL(await video.evaluate(v => v.src)).searchParams.get('t');
      await page.route(u => u.searchParams.get('t') === firstTicket, r => r.fulfill({ status: 403, body: '{"error":"forbidden"}' }));
      await video.evaluate(v => { v.currentTime = 3; });
      await page.waitForFunction(t => { const v = document.querySelector('.ckf-body video'); return v && !v.src.includes(t) && v.readyState >= 1; }, firstTicket, { timeout: 15000 }).catch(() => {});
      const renewed = await page.evaluate(t => { const v = document.querySelector('.ckf-body video'); return { video: !!v, fresh: !!v && !v.src.includes(t), at: v ? v.currentTime : -1, message: document.querySelector('.ckf-body .ckf-empty')?.textContent || '' }; }, firstTicket);
      check('V5 an expired ticket is renewed once and playback resumes at the same time', renewed.video && renewed.fresh && Math.abs(renewed.at - 3) < 1 && !renewed.message, renewed);
      await page.keyboard.press('Escape');

      await page.goto(env.URL + '/new#/chats/' + seed.chat);
      await page.locator('[data-file]').setInputFiles({ name: 'from-phone.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') });
      await page.locator('.filechip').first().waitFor({ timeout: 10000 });
      await page.locator('[data-part=menu] summary').click();
      await page.locator('[data-act=files]').click();
      await page.waitForFunction(() => [...document.querySelectorAll('[data-part=files] .ckf-name')].some(n => n.textContent.endsWith('from-phone.png')), null, { timeout: 10000 }).catch(() => {});
      const after = await page.locator('[data-part=files] .ckf-row .ckf-name').allTextContents();
      check('V7 composer upload listed in this chat', after.some(n => n.endsWith('from-phone.png')), after);
      await page.screenshot({ path: out('22-files-with-upload.png') });

      const hash = () => page.evaluate(() => location.hash);
      const press = async where => { await page.goto(env.URL + '/new' + where); await page.waitForTimeout(500); };
      await press('#/chats');
      await page.keyboard.press('Meta+Control+KeyN');
      check('V3 shortcut from the chat list', (await hash()) === '#/new', await hash());
      await press('#/chats/' + seed.chat);
      await page.locator('[data-part=composer] textarea').focus();
      await page.keyboard.press('Meta+Control+KeyN');
      check('V3 shortcut with the composer focused', (await hash()) === '#/new', await hash());
      await press('#/chats/' + seed.chat + '/files');
      await page.keyboard.press('Meta+Control+KeyN');
      check('V3 shortcut from Files', (await hash()) === '#/new', await hash());
      const token = await (await fetch(env.URL + '/api/token')).text();
      const screen = async () => (await fetch(`${env.URL}/api/chats/${seed.chat}/screen`, { headers: { 'x-cockpit-token': token } })).text();
      await press('#/chats/' + seed.chat + '/terminal');
      await page.locator('[data-part=term] [tabindex]').first().focus().catch(() => {});
      const before1 = await screen();
      await page.keyboard.press('Meta+Control+KeyN');
      await page.waitForTimeout(1500);
      check('V3 shortcut from the terminal sends no key', (await hash()) === '#/new' && (await screen()) === before1, { hash: await hash(), screen: before1.trim().slice(-80) });
      const prevented = await page.evaluate(() => {
        const seen = [];
        addEventListener('keydown', e => seen.push(e.defaultPrevented), { once: false });
        for (const init of [{ key: 'n', metaKey: true }, { key: 'n', ctrlKey: true }, { key: 'N', metaKey: true, ctrlKey: true, shiftKey: true }]) document.body.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }));
        return seen;
      });
      check('V3 plain Cmd+N, Ctrl+N and Cmd+Ctrl+Shift+N are not intercepted', prevented.length === 3 && prevented.every(p => !p), prevented);
      check('V3 hint on the New chat button', (await page.locator('#ck-nav [data-nav=new]').getAttribute('title')) === 'New chat (⌘⌃N)');
      await context.close();

      // Context in the chat header: hidden without usage data, then fed usage lines at 40%, 72% and 90%.
      const { limitFor, usedFraction } = require(path.join(run, 'app', 'context.js'));
      const model = 'claude-sonnet-4-5', limit = limitFor(model);
      const tokensFor = target => { let t = 1; while (usedFraction(t, limit) < target) t += 500; return t; };
      const feed = target => fs.appendFileSync(seed.transcript, JSON.stringify({ type: 'assistant', uuid: 'ctx-' + target, timestamp: new Date().toISOString(),
        message: { role: 'assistant', model, content: [{ type: 'text', text: 'Turn at ' + target }], usage: { input_tokens: tokensFor(target), cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + '\n')
        // A real turn also ends with the hook touching the session file, which is what refreshes the card.
        || touchSession();
      const sessionFile = path.join(run, 'state', 'sessions', path.basename(seed.transcript, '.jsonl') + '.json');
      const touchSession = () => fs.writeFileSync(sessionFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(sessionFile, 'utf8')), lastActivityAt: Date.now() }));
      const ctxText = p => p.evaluate(() => document.querySelector('[data-part=sub] .ctx')?.textContent || '');
      for (const [scheme, width] of [['light', 1440], ['dark', 1440], ['light', 390], ['dark', 390]]) {
        const ctx2 = await browser.newContext({ viewport: { width, height: width > 400 ? 900 : 844 }, colorScheme: scheme });
        const p = await ctx2.newPage();
        const tag = `${scheme}-${width}`;
        if (tag === 'light-1440') {
          await p.goto(env.URL + '/new#/chats/' + seed.chat);
          await p.locator('[data-part=sub]').waitFor();
          await p.waitForTimeout(1500);
          check('V12 hidden without context data', (await ctxText(p)) === '', await ctxText(p));
        }
        for (const target of [0.4, 0.72, 0.9]) {
          feed(target);
          await p.goto(env.URL + '/new#/chats/' + seed.chat);
          const want = 'Context ' + Math.round(target * 100) + '%';
          await p.waitForFunction(w => (document.querySelector('[data-part=sub] .ctx')?.textContent || '').startsWith(w), want, { timeout: 20000 }).catch(() => {});
          const text = await ctxText(p);
          const info = await p.evaluate(sel => {
            const el = document.querySelector(sel);
            if (!el) return { cls: '', missing: true, fits: false };
            const r = el.getBoundingClientRect(), box = el.closest('.th-t').getBoundingClientRect(), state = el.parentElement.querySelector('.sl').getBoundingClientRect();
            const hint = el.parentElement.querySelector('.ctx-hint'), hr = hint && hint.getBoundingClientRect(), sl = el.parentElement.querySelector('.sl');
            return { cls: el.className, color: getComputedStyle(el).color, fits: r.right <= box.right + 0.5 && r.left >= box.left && (!hr || (hr.right <= box.right + 0.5 && hr.left >= box.left)),
              right: r.right, boxRight: box.right, stateWidth: Math.round(state.width), hintShown: !!hr && hr.width > 0, hintOwnLine: !!hr && hr.top >= r.bottom - 1,
              ellipsis: getComputedStyle(sl).textOverflow === 'ellipsis' && getComputedStyle(sl.querySelector('.state')).display === 'inline' };
          }, '[data-part=sub] .ctx');
          const contrast = await p.evaluate(CONTRAST, ['[data-part=sub] .ctx']);
          await p.screenshot({ path: out(`30-context-${tag}-${Math.round(target * 100)}.png`) });
          const level = target >= 0.85 ? 'full' : target >= 0.7 ? 'warm' : '';
          const hintExpected = level === 'full';
          check(`V10/V11 ${tag} ${want}`, text.startsWith(want) && info.cls.trim() === ('ctx ' + level).trim() && info.hintShown === hintExpected
            && (!hintExpected || info.hintOwnLine === (width <= 480)) && info.ellipsis, { text, ...info });
          check(`V11 ${tag} ${want} contrast >= 4.5`, Object.values(contrast)[0] >= 4.5, contrast);
          check(`V13 ${tag} ${want} fits inside the title and keeps the state visible`, info.fits && info.stateWidth >= 60, info);
          if (tag === 'light-1440' && target === 0.9) {
            await p.goto(env.URL + '/new#/chats/' + seed.chat);
            await p.locator('[data-part=menu] summary').click();
            await p.locator('[data-act=details]').click();
            await p.waitForTimeout(800);
            const details = await p.evaluate(() => document.body.innerText);
            check('V10 Details matches the header', /Context used\s*90%/.test(details) || details.includes('Context used') && details.includes('90%'), details.match(/Context used[\s\S]{0,12}/)?.[0]);
            await p.screenshot({ path: out('31-details-context.png') });
          }
        }
        await ctx2.close();
      }

      // V14/V15: chat colours. A second chat in the same folder and one in another folder.
      const token2 = await (await fetch(env.URL + '/api/token')).text();
      const other = path.join(run, 'home', 'other');
      fs.mkdirSync(other, { recursive: true });
      const make = async (title, cwd) => (await (await fetch(env.URL + '/api/chats', { method: 'POST', headers: { 'x-cockpit-token': token2, 'content-type': 'application/json' },
        body: JSON.stringify({ title, prompt: '', cwd, provider: 'claude', model: 'sonnet', effort: 'medium' }) })).json()).name;
      const sibling = await make('Same folder chat', path.dirname(seed.files.report)), stranger = await make('Other folder chat', other);
      const STRIPE = keys => {
        const rgb = s => (s.match(/[\d.]+/g) || []).map(Number);
        const lum = ([r, g, b]) => [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
        const bgOf = el => { for (let e = el; e; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c.length === 3 || c[3] > 0.5) return c; } return [255, 255, 255]; };
        const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100; };
        const out = {};
        for (const k of keys) {
          const el = document.querySelector(`#ck-rows .row[data-key="${k}"]`);
          if (!el) { out[k] = null; continue; }
          const c = getComputedStyle(el).borderLeftColor;
          out[k] = { color: c, width: getComputedStyle(el).borderLeftWidth, contrast: ratio(rgb(c), bgOf(el.parentElement)) };
        }
        return out;
      };
      const palette = await (async () => {
        const out = {};
        for (const scheme of ['light', 'dark']) {
          const c = await browser.newContext({ colorScheme: scheme }), p = await c.newPage();
          await p.goto(env.URL + '/new#/chats');
          await p.locator('#ck-rows').waitFor({ timeout: 20000 });
          out[scheme] = await p.evaluate(() => {
            const rgb = s => (s.match(/[\d.]+/g) || []).map(Number);
            const lum = ([r, g, b]) => [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
            const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100; };
            const probe = document.createElement('i');
            document.body.appendChild(probe);
            const colourOf = v => { probe.style.color = `var(${v})`; return rgb(getComputedStyle(probe).color); };
            const bgs = ['--bg', '--card'].map(colourOf), res = [];
            for (let i = 0; i < 12; i++) res.push(Math.min(...bgs.map(bg => ratio(colourOf('--hue-' + i), bg))));
            probe.remove();
            return res;
          });
          await c.close();
        }
        return out;
      })();
      check('O1 all 12 chat colours >= 3:1 against the list and card backgrounds, light and dark', [...palette.light, ...palette.dark].every(r => r >= 3), palette);
      const colours = {};
      for (const [scheme, width] of [['light', 1440], ['dark', 1440], ['light', 390], ['dark', 390]]) {
        const c3 = await browser.newContext({ viewport: { width, height: width > 400 ? 900 : 844 }, colorScheme: scheme });
        const p = await c3.newPage();
        const tag = `${scheme}-${width}`;
        await p.goto(env.URL + '/new#/chats');
        await p.locator(`#ck-rows .row[data-key="${stranger}"]`).waitFor({ timeout: 20000 });
        const rowsInfo = await p.evaluate(STRIPE, [seed.chat, sibling, stranger]);
        await p.screenshot({ path: out(`40-colours-${tag}-list.png`) });
        check(`V14 ${tag} same folder shares a colour, another folder differs`, rowsInfo[seed.chat].color === rowsInfo[sibling].color && rowsInfo[seed.chat].color !== rowsInfo[stranger].color, rowsInfo);
        check(`V15 ${tag} stripes >= 3:1`, Object.values(rowsInfo).every(r => r && r.contrast >= 3), rowsInfo);
        await p.reload();
        await p.locator(`#ck-rows .row[data-key="${stranger}"]`).waitFor({ timeout: 20000 });
        const again = await p.evaluate(STRIPE, [seed.chat, sibling, stranger]);
        check(`V14 ${tag} colour holds after a reload`, JSON.stringify(again) === JSON.stringify(rowsInfo));
        if (colours[scheme]) check(`V14 ${tag} same colour on the phone and the desktop`, colours[scheme] === rowsInfo[stranger].color, [colours[scheme], rowsInfo[stranger].color]);
        else colours[scheme] = rowsInfo[stranger].color;
        await p.goto(env.URL + '/new#/chats/' + stranger);
        await p.locator('.th [data-part=title]').waitFor({ timeout: 20000 });
        await p.waitForTimeout(500);
        const head = await p.evaluate(() => getComputedStyle(document.querySelector('.th')).borderLeftColor);
        await p.screenshot({ path: out(`41-colours-${tag}-header.png`) });
        check(`V15 ${tag} the open chat header matches its row`, head === rowsInfo[stranger].color, [head, rowsInfo[stranger].color]);
        await c3.close();
      }

      // V16: the Developer view switch, with /api/usage held 8 s the way a slow ccusage holds it.
      for (const width of [1440, 390]) {
        const c4 = await browser.newContext({ viewport: { width, height: width > 400 ? 900 : 844 } });
        const p = await c4.newPage();
        await p.goto(env.URL + '/new#/more');
        await p.locator('[data-more=dev]').waitFor({ timeout: 20000 });
        await p.route('**/api/usage', async r => { await new Promise(x => setTimeout(x, 8000)); r.continue().catch(() => {}); });
        const has = () => p.evaluate(() => [...document.querySelectorAll('.more-sec h2')].map(h => h.textContent).filter(t => ['Queue', 'Automation'].includes(t)).length);
        let t0 = Date.now();
        await p.locator('[data-more=dev]').click();
        await p.waitForFunction(() => document.querySelectorAll('.more-sec[aria-label=Queue]').length === 1, null, { timeout: 5000 }).catch(() => {});
        const onMs = Date.now() - t0, onCount = await has(), onChecked = await p.locator('[data-more=dev]').getAttribute('aria-checked');
        await p.screenshot({ path: out(`50-dev-on-${width}.png`) });
        t0 = Date.now();
        await p.locator('[data-more=dev]').click();
        await p.waitForFunction(() => !document.querySelector('.more-sec[aria-label=Queue]'), null, { timeout: 5000 }).catch(() => {});
        const offMs = Date.now() - t0, offCount = await has();
        check(`V16 ${width} on shows Queue and Automation at once`, onCount === 2 && onChecked === 'true' && onMs < 1500, { onMs, onCount, onChecked });
        check(`V16 ${width} off hides them at once`, offCount === 0 && offMs < 1500, { offMs, offCount });
        await p.locator('[data-more=dev]').click();
        await p.unroute('**/api/usage');
        await p.reload();
        await p.waitForFunction(() => document.querySelectorAll('.more-sec[aria-label=Queue]').length === 1, null, { timeout: 20000 }).catch(() => {});
        check(`V16 ${width} the setting holds after a reload`, (await has()) === 2 && (await p.locator('[data-more=dev]').getAttribute('aria-checked')) === 'true');
        await c4.close();
      }
    }
  } catch (e) {
    result.errors.push('exception: ' + e.message);
  } finally {
    await browser.close();
    result.ok = !result.errors.length;
    fs.writeFileSync(out(`chat-outputs-${result.mode}.json`), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
})();
