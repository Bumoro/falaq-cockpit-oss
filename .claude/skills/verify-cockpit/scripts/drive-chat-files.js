'use strict';
// Usage: NODE_PATH="$(npm root -g)" node drive-chat-files.js <RUN dir> <chat name>
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const run = process.argv[2], chat = process.argv[3];
const env = Object.fromEntries(fs.readFileSync(path.join(run, 'run.env'), 'utf8').trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)));
const seed = JSON.parse(fs.readFileSync(path.join(run, 'seed.json'), 'utf8'));
const out = name => path.join(env.EVIDENCE, name);
const result = { url: env.URL, chat, checks: {}, console: [], dialogs: [], errors: [] };
const check = (name, ok, detail) => { result.checks[name] = { ok: !!ok, ...(detail === undefined ? {} : { detail }) }; if (!ok) result.errors.push(name); };

async function openPreview(page, selector, shot) {
  await page.locator(selector).first().click();
  await page.locator('.ckf-overlay:not([hidden])').waitFor();
  await page.waitForFunction(() => !/Loading/.test(document.querySelector('.ckf-body').textContent));
  await page.waitForTimeout(400);
  if (shot) await page.screenshot({ path: out(shot) });
}
async function closePreview(page) {
  await page.keyboard.press('Escape');
  await page.locator('.ckf-overlay[hidden]').waitFor({ state: 'attached' });
}
async function downloadName(page) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('[data-ckf-download]').click()]);
  return download.suggestedFilename();
}

(async () => {
  const browser = await chromium.launch({ channel: 'chromium' }); // full Chromium headless renders PDFs; the shell does not
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: env.URL });
    const requests = [];
    context.on('request', r => requests.push(r.url()));
    const page = await context.newPage();
    page.on('console', m => result.console.push(m.type() + ': ' + m.text() + ' @ ' + (m.location().url || '')));
    page.on('dialog', d => { result.dialogs.push(d.message()); d.dismiss(); });
    await page.goto(env.URL + '/chat?name=' + chat);
    await page.locator('.ckf-card').first().waitFor({ timeout: 20000 });
    await page.screenshot({ path: out('10-chat-timeline-cards.png'), fullPage: false });
    const cards = await page.locator('.ckf-card').allTextContents();
    check('V5 created card', cards.some(t => /Created\s*report\.md/.test(t)), cards);
    check('V5 edited card', cards.some(t => /Edited\s*a\.js/.test(t)));
    check('V5 mentioned cards', ['REPORT.pdf', 'index.html', 'chart.png'].every(n => cards.some(t => t.includes('Mentioned') && t.includes(n))));
    check('V2 no secret cards', !cards.some(t => /\.env|id_ed25519|tokens\.json/.test(t)));

    const filesButton = page.locator('#filesButton');
    const box = await filesButton.boundingBox();
    check('V6/L9 files button >= 44x44', box.width >= 44 && box.height >= 44, box);
    check('files count badge', (await page.locator('#filesCount').textContent()) === '8', await page.locator('#filesCount').textContent());

    await openPreview(page, '.ckf-card:has-text("report.md")', '11-chat-markdown-preview.png');
    check('V4 markdown renders heading+table+code', await page.evaluate(() => !!document.querySelector('.ckf-md h1') && !!document.querySelector('.ckf-md table') && !!document.querySelector('.ckf-md pre')));
    check('V5 focus moves into preview', await page.evaluate(() => document.activeElement.matches('[data-ckf-close]')));
    await page.locator('[data-ckf-copy]').click();
    check('Copy path', (await page.evaluate(() => navigator.clipboard.readText())) === seed.files.report);
    check('V4 download markdown', (await downloadName(page)) === 'report.md');
    await closePreview(page);
    check('V5 Esc closes and returns focus to the card', await page.evaluate(() => document.querySelector('.ckf-overlay').hidden && document.activeElement.matches('.ckf-card') && document.activeElement.textContent.includes('report.md')));

    await filesButton.click();
    await page.locator('#filesPanel:not([hidden]) .ckf-row').first().waitFor();
    await page.screenshot({ path: out('12-chat-files-panel.png') });
    const rows = await page.locator('#filesList .ckf-row .ckf-name').allTextContents();
    check('V1 list newest first with all sources', JSON.stringify(rows) === JSON.stringify(['chart.png', 'index.html', 'REPORT.pdf', 'link', 'disguised.pdf', path.basename(seed.files.outside), 'a.js', 'report.md']), rows);
    const metas = await page.locator('#filesList .ckf-row .ckf-meta').allTextContents();
    check('V9 size display', metas.some(m => /Created · \d+ B/.test(m)), metas);

    await openPreview(page, '#filesList .ckf-row:has-text("a.js")', '13-code-line-numbers.png');
    const trap = [];
    const focused = () => page.evaluate(() => ['data-ckf-close', 'data-ckf-copy', 'data-ckf-download'].find(a => document.activeElement.hasAttribute(a)) || document.activeElement.tagName);
    for (let i = 0; i < 4; i++) { await page.keyboard.press('Tab'); trap.push(await focused()); }
    await page.keyboard.press('Shift+Tab');
    trap.push(await focused());
    check('V5 Tab cycles Close -> Copy path -> Download and wraps inside the dialog', JSON.stringify(trap) === JSON.stringify(['data-ckf-copy', 'data-ckf-download', 'data-ckf-close', 'data-ckf-copy', 'data-ckf-close']), trap);
    check('V4 code with line numbers', await page.evaluate(() => document.querySelectorAll('.ckf-code > span').length === 5 && getComputedStyle(document.querySelector('.ckf-code > span'), '::before').content !== 'none'));
    check('V4 download code', (await downloadName(page)) === 'a.js');
    await closePreview(page);

    await openPreview(page, '#filesList .ckf-row:has-text("disguised.pdf")', '19-disguised-pdf.png');
    check('V2 disguised symlink pdf -> html is download-only', await page.evaluate(() => !document.querySelector('.ckf-body iframe') && /Download it/.test(document.querySelector('.ckf-body').textContent)));
    await closePreview(page);
    await openPreview(page, '#filesList .ckf-row:has-text("chart.png")', '14-image-inline.png');
    check('V4 image inline', await page.evaluate(() => { const img = document.querySelector('.ckf-body img'); return !!img && img.complete && img.naturalWidth === 120; }));
    check('V4 download image', (await downloadName(page)) === 'chart.png');
    await closePreview(page);

    await openPreview(page, '#filesList .ckf-row:has-text("REPORT.pdf")', '15-pdf-inline.png');
    check('V4 pdf inline (blob iframe)', await page.evaluate(async () => { const f = document.querySelector('.ckf-body.ckf-pdf iframe'); if (!f || !f.src.startsWith('blob:')) return false; return (await (await fetch(f.src)).blob()).type === 'application/pdf'; }));
    check('V4 download pdf', (await downloadName(page)) === 'REPORT.pdf');
    await closePreview(page);

    const dialogsBefore = result.dialogs.length;
    await openPreview(page, '#filesList .ckf-row:has-text("index.html")', '16-html-sandboxed.png');
    const frameInfo = await page.evaluate(() => { const f = document.querySelector('.ckf-body.ckf-html iframe'); return f && { sandbox: f.getAttribute('sandbox'), hasSrcdoc: !!f.srcdoc }; });
    check('V4 html iframe sandbox="" (no allow-scripts, no allow-same-origin)', frameInfo && frameInfo.sandbox === '' && frameInfo.hasSrcdoc, frameInfo);
    const frame = page.frames().find(f => f !== page.mainFrame() && f.parentFrame() === page.mainFrame());
    // Read #out and the body's own text nodes: the body's textContent also holds the script source.
    const frameText = frame ? await frame.locator('#out').textContent() : '';
    const frameBody = frame ? await frame.locator('h1').textContent() : '';
    const onerror = frame ? await frame.getByText('ONERROR RAN').count() : 1;
    check('V4 html rendered', /Seeded HTML page/.test(frameBody), frameBody);
    check('V4 <script> and <img onerror> did not run', frameText === 'scripts did not run' && onerror === 0 && result.dialogs.length === dialogsBefore,
      { out: frameText, onerror, console: result.console.filter(l => /Blocked script execution|Content Security Policy/.test(l)) });
    check('V4 download html', (await downloadName(page)) === 'index.html');
    const srcdoc = await page.evaluate(() => document.querySelector('.ckf-body.ckf-html iframe').srcdoc);
    check('V4 srcdoc: meta refresh stripped, CSP meta in <head>, doctype kept', !/http-equiv="?refresh/i.test(srcdoc) && /^<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"/i.test(srcdoc), srcdoc.slice(0, 160));
    await page.waitForTimeout(1500);
    check('V4 meta refresh did not navigate the frame', frame && /Seeded HTML page/.test(await frame.locator('h1').textContent().catch(() => '')));
    check('V4 frame in standards mode', frame && (await frame.evaluate(() => document.compatMode).catch(e => 'evaluate failed: ' + e.message)) === 'CSS1Compat');
    const linkInfo = await frame.locator('#ext').evaluate(a => ({ href: a.getAttribute('href'), title: a.title })).catch(e => ({ error: e.message }));
    await frame.locator('#ext').click();
    await page.waitForTimeout(1000);
    check('V4 a link in the preview has no href and does not navigate', linkInfo.href === null && linkInfo.title === 'https://example.com/clicked-link' && ['', 'about:srcdoc'].includes(frame.url()) && !requests.some(u => u.includes('example.com')), { linkInfo, frameUrl: frame.url(), external: requests.filter(u => !u.startsWith(env.URL) && !u.startsWith('blob:') && !u.startsWith('data:')) });
    check('V5 preview frame is not focusable and the close hint shows', await page.evaluate(() => document.querySelector('.ckf-body iframe').tabIndex === -1 && !!document.querySelector('.ckf-hint').getClientRects().length));
    // A click inside the frame strands focus there; the next click on the chrome brings it back so Esc works.
    await frame.locator('h1').click();
    await page.locator('.ckf-title').click();
    check('V5 focus returns to Close after a click inside the frame', await page.evaluate(() => document.activeElement.matches('[data-ckf-close]')));
    await closePreview(page);
    check('V5 Esc after clicking chrome closes only the preview', await page.evaluate(() => document.querySelector('.ckf-overlay').hidden && !document.getElementById('filesPanel').hidden));
    await page.keyboard.press('Escape');

    // A direct tab open must still get the CSP sandbox (opaque origin).
    const token = await page.evaluate(() => TOKEN);
    const direct = await context.newPage();
    direct.on('dialog', d => { result.dialogs.push('direct: ' + d.message()); d.dismiss(); });
    await direct.setExtraHTTPHeaders({ 'x-cockpit-token': token });
    const fileUrl = `${env.URL}/api/chats/${chat}/file?path=${encodeURIComponent(seed.transcript)}&file=${encodeURIComponent(seed.files.html)}`;
    const response = await direct.goto(fileUrl);
    await direct.waitForTimeout(500);
    const directText = await direct.locator('#out').textContent();
    const directOnerror = await direct.getByText('ONERROR RAN').count();
    const directProbe = await direct.evaluate(() => { let cookie; try { cookie = document.cookie; } catch (e) { cookie = 'blocked: ' + e.name; } return { origin: self.origin, cookie }; }).catch(e => ({ evaluateBlocked: String(e.message).slice(0, 120) }));
    await direct.screenshot({ path: out('17-html-direct-tab.png') });
    check('V4 direct tab CSP header', /sandbox/.test(response.headers()['content-security-policy'] || ''), response.headers()['content-security-policy']);
    check('V4 direct tab scripts blocked', directText === 'scripts did not run' && directOnerror === 0 && !result.dialogs.some(d => d.startsWith('direct')), { out: directText, directOnerror });
    check('V4 direct tab document.cookie inaccessible', /^blocked/.test(directProbe.cookie || '') || directProbe.origin === 'null', directProbe);
    await direct.close();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(env.URL + '/chat?name=' + chat);
    await page.locator('.ckf-card').first().waitFor({ timeout: 20000 });
    await page.screenshot({ path: out('20-chat-390-timeline.png') });
    check('V8 the chat title is not squeezed at 390 px', await page.evaluate(() => { const h = document.getElementById('heading'); return h.scrollWidth <= h.clientWidth; }), await page.evaluate(() => document.getElementById('heading').getBoundingClientRect().width));
    await page.locator('#filesButton').click();
    await page.locator('#filesPanel:not([hidden]) .ckf-row').first().waitFor();
    await page.screenshot({ path: out('21-chat-390-files.png') });
    await openPreview(page, '#filesList .ckf-row:has-text("report.md")', '22-chat-390-preview.png');
    const mobile = await page.evaluate(() => {
      const sheet = document.querySelector('.ckf-sheet').getBoundingClientRect();
      const small = [...document.querySelectorAll('.ckf-overlay button, #filesList .ckf-row')].filter(b => { const r = b.getBoundingClientRect(); return r.width < 44 || r.height < 44; }).map(b => b.textContent);
      return { sheetWidth: sheet.width, sheetHeight: sheet.height, small, overflow: document.querySelector('.ckf-head').scrollWidth > document.querySelector('.ckf-head').clientWidth };
    });
    check('V8 full-screen preview, >=44px targets, nothing clipped', mobile.sheetWidth === 390 && mobile.sheetHeight === 844 && !mobile.small.length && !mobile.overflow, mobile);
    await closePreview(page);

    const live = await context.newPage();
    live.on('dialog', d => { result.dialogs.push('live: ' + d.message()); d.dismiss(); });
    await live.setViewportSize({ width: 1440, height: 900 });
    await live.goto(env.URL + '/live');
    await live.waitForFunction(() => typeof TOKEN === 'string' && TOKEN.length > 0);
    await live.locator(`.card[data-chat="${chat}"]`).first().waitFor({ timeout: 20000 });
    await live.evaluate(name => openPanel(name), chat);
    await live.locator('#panel.open').waitFor();
    await live.locator('#pFilesBtn').click();
    await live.locator('#pFiles .ckf-row').first().waitFor({ timeout: 15000 });
    await live.screenshot({ path: out('30-live-files.png') });
    const liveRows = await live.locator('#pFiles .ckf-row .ckf-name').allTextContents();
    check('V6 /live lists the same files', JSON.stringify(liveRows) === JSON.stringify(rows), liveRows);
    await openPreview(live, '#pFiles .ckf-row:has-text("report.md")', '31-live-markdown-preview.png');
    check('V6 /live preview renders markdown', await live.evaluate(() => !!document.querySelector('.ckf-md table')));
    await closePreview(live);
    check('V6 /live Esc keeps the panel open', await live.evaluate(() => document.getElementById('panel').classList.contains('open') && document.activeElement.matches('.ckf-row')));
    await live.setViewportSize({ width: 390, height: 844 });
    await live.waitForTimeout(300);
    await live.screenshot({ path: out('32-live-390-files.png') });
    await openPreview(live, '#pFiles .ckf-row:has-text("a.js")', '33-live-390-preview.png');
    await closePreview(live);
    // The sandbox and CSP report what they blocked; anything else is a real page error.
    const expected = /Blocked script execution in 'about:srcdoc'|violates the following Content Security Policy directive: "img-src data: blob:"|Failed to load resource: the server responded with a status of 404 \(Not Found\) @ \S+\/favicon\.ico$/;
    check('no unexpected page errors', !result.console.some(line => /^error/.test(line) && !expected.test(line)), result.console.filter(l => /^error/.test(l)));
  } catch (e) {
    result.errors.push('exception: ' + e.message);
  } finally {
    await browser.close();
    result.ok = !result.errors.length;
    fs.writeFileSync(out('chat-files-result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ ok: result.ok, errors: result.errors }, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
})();
