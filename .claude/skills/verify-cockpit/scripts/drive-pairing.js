'use strict';
// The main page and pairing across two Macs, over https names under ts.net as on a tailnet (features/phone-laptop.md).
// Both instances are ckv launches with CKV_REMOTE_HOST=mini.example-net.ts.net / laptop.example-net.ts.net.
// A CONNECT proxy and a TLS front on loopback stand in for Tailscale Serve; nothing leaves this machine.
// Usage: NODE_PATH="$(npm root -g)" node drive-pairing.js <mini RUN> <laptop RUN> <evidence dir>
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const playwright = require('playwright');

const [miniRun, laptopRun, OUT] = process.argv.slice(2);
const env = run => Object.fromEntries(fs.readFileSync(path.join(run, 'run.env'), 'utf8').trim().split('\n').map(l => l.split(/=(.*)/s).slice(0, 2)));
const mini = env(miniRun), laptop = env(laptopRun);
const result = [];
const check = (name, ok, detail) => { result.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok || detail === undefined ? '' : ' ' + JSON.stringify(detail).slice(0, 500))); };

function tlsFront(mac, requests) {
  const dir = path.join(miniRun, 'tls');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=ckv', '-keyout', dir + '/key', '-out', dir + '/cert'], { stdio: 'ignore' });
  }
  const server = https.createServer({ key: fs.readFileSync(dir + '/key'), cert: fs.readFileSync(dir + '/cert') }, (req, res) => {
    requests.push({ host: req.headers.host, url: req.url, cookie: /ck_device=/.test(req.headers.cookie || '') });
    const up = http.request({ host: '127.0.0.1', port: mac.REMOTE_PORT, path: req.url, method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => res.destroy());
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const requests = [], fronts = { [mini.REMOTE_HOST]: await tlsFront(mini, requests), [laptop.REMOTE_HOST]: await tlsFront(laptop, requests) };
  const proxy = http.createServer((_, res) => { res.writeHead(502); res.end(); });
  proxy.on('connect', (req, socket) => {
    const front = fronts[req.url.split(':')[0]];
    if (!front) return socket.end('HTTP/1.1 502 Not here\r\n\r\n');
    const up = net.connect(front.address().port, '127.0.0.1', () => { socket.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(socket); socket.pipe(up); });
    up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy());
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const pairCode = async mac => {
    const token = await (await fetch(mac.URL + '/api/token')).text();
    return (await (await fetch(mac.URL + '/api/pair/start', { method: 'POST', headers: { 'x-cockpit-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ label: 'drive-pairing' }) })).json()).code;
  };
  const laptopToken = await (await fetch(laptop.URL + '/api/token')).text();
  const dir = path.join(laptopRun, 'home/work/paired'); fs.mkdirSync(dir, { recursive: true });
  const chat = await (await fetch(laptop.URL + '/api/chats', { method: 'POST', headers: { 'x-cockpit-token': laptopToken, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Paired phone chat', cwd: dir, provider: 'claude', model: 'sonnet', effort: 'medium' }) })).json();

  for (const name of ['chromium', 'webkit']) {
    const browser = await playwright[name].launch({ proxy: { server: 'http://127.0.0.1:' + proxy.address().port, bypass: '<-loopback>' } });
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
      const page = await context.newPage(), home = mac => 'https://' + mac.REMOTE_HOST;
      const snap = file => page.screenshot({ path: path.join(OUT, `v15-${name}-${file}.png`) });
      await page.goto(home(laptop) + '/');
      check(name + ': an unpaired device sees the pairing page at /', /This device isn't paired/.test(await page.innerText('body')));
      await snap('unpaired');
      for (const mac of [mini, laptop]) {
        await page.goto(home(mac) + '/pair?code=' + await pairCode(mac));
        await page.getByRole('button', { name: 'Pair this browser' }).tap();
        await page.waitForURL(home(mac) + '/');
        await page.waitForSelector('#ck-rows');
        check(name + ': pairing lands on / of ' + mac.REMOTE_HOST.split('.')[0], true);
      }
      await snap('paired');
      await page.goto(home(laptop) + '/new#/chats/' + chat.name);
      await page.waitForSelector('.thread [data-part="title"]');
      check(name + ': /new keeps the chat across the redirect', page.url() === `${home(laptop)}/#/chats/${chat.name}` && (await page.innerText('[data-part="title"]')).includes('Paired phone chat'), page.url());
      for (const route of ['/home', '/m', '/live', '/chat', '/classic']) check(`${name}: ${route} still opens`, (await page.goto(home(laptop) + route)).status() === 200);

      // The mini's peer is configured with the loopback URL here; the page gets the tailnet name instead.
      for (const route of ['**/api/fleet*', '**/api/peers']) await page.route(route, async r => { const response = await r.fetch(), body = await response.json(); for (const row of body.hosts || body.peers || []) if (row.pageUrl) row.pageUrl = home(laptop); await r.fulfill({ response, json: body }); });
      await page.goto(home(mini) + '/');
      await page.locator(`#ck-rows a.row[data-key="${chat.name}@laptop"]`).tap({ timeout: 30000 });
      const before = requests.length;
      await page.locator('.banner a').tap();
      await page.waitForURL(url => url.href.startsWith(home(laptop)));
      await page.waitForSelector('.thread [data-part="title"]');
      const first = requests.slice(before).find(r => r.host === laptop.REMOTE_HOST);
      check(name + ': a tap from the mini sends the laptop its SameSite=Strict cookie', first?.url === '/new' && first.cookie, first);
      check(name + ': and opens the chat there', page.url() === `${home(laptop)}/#/chats/${chat.name}`, page.url());
      await snap('tapped');

      await page.route('https://elsewhere.other-net.ts.net/**', r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><meta name="viewport" content="width=device-width"><a style="display:block;padding:40px" href="${home(laptop)}/new?from=elsewhere#/chats/${chat.name}">go</a>` }));
      await page.goto('https://elsewhere.other-net.ts.net/');
      const control = requests.length;
      await page.locator('a').tap();
      await page.waitForURL(url => url.href.startsWith(home(laptop)));
      check(name + ': control, a tap from another tailnet does not send it', requests.slice(control).find(r => r.host === laptop.REMOTE_HOST)?.cookie === false);
      check(name + ': so a paired browser is told it may be paired', /already paired/.test(await page.innerText('body')));
      await snap('reopen');
      const tapped = requests.length;
      await page.locator('#reopen').tap();
      await page.waitForSelector('.thread [data-part="title"]');
      const again = requests.slice(tapped).find(r => r.host === laptop.REMOTE_HOST);
      check(name + ': one tap reopens the same address with the cookie and opens the chat', again.url === '/new?from=elsewhere' && again.cookie && page.url() === `${home(laptop)}/#/chats/${chat.name}`, [again, page.url()]);

      const fresh = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true })).newPage();
      for (const where of [`/m?a=1#chat=/${chat.name}`, '/new#/chats/' + chat.name]) {
        await fresh.goto(home(laptop) + where);
        const from = requests.length;
        await fresh.locator('#reopen').tap();
        await fresh.waitForTimeout(1500);
        const pages = requests.slice(from).filter(r => r.host === laptop.REMOTE_HOST && /^\/(?:m|new|help)/.test(r.url));
        check(name + ': an unpaired browser gets the same page once, no loop: ' + where.split('#')[0], pages.length === 1 && fresh.url() === home(laptop) + where && /This device isn't paired/.test(await fresh.innerText('body')), [pages, fresh.url()]);
      }
    } catch (error) { check(name + ': ran to the end', false, String(error.stack || error).slice(0, 700)); }
    await browser.close();
  }
  for (const server of [proxy, ...Object.values(fronts)]) { server.closeAllConnections?.(); server.close(); }
  fs.writeFileSync(path.join(OUT, 'v15-result.json'), JSON.stringify(result, null, 1));
  const failed = result.filter(r => !r.ok);
  console.log(failed.length ? 'FAILED: ' + failed.map(r => r.name).join('; ') : 'ALL PASS');
  process.exit(failed.length ? 1 : 0);
})();
