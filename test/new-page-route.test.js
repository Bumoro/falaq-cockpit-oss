'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');

const FLAT = path.join(__dirname, '..');
const REPO = process.env.CK_REPO_ROOT || FLAT;
const ckFiles = () => fs.readdirSync(path.join(REPO, 'src')).filter(f => /^ck-[a-z0-9-]+\.(?:js|css)$/.test(f));

async function startServer(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-new-page-'));
  const port = await freePort(), remotePort = await freePort();
  const peer = new TokenStore(stateDir).mint('peer', 'new-page-peer').token;
  const proc = spawn(process.execPath, [path.join(FLAT, 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: stateDir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(remotePort),
      CK_ALLOWED_HOSTS: 'test.ts.net', CK_CCUSAGE_CMD: '/usr/bin/false', CK_TMUX_BIN: '/bin/echo' },
    stdio: 'ignore',
  });
  t.after(async () => { await stopServer(proc); fs.rmSync(stateDir, { recursive: true, force: true }); });
  await waitForServer(`http://127.0.0.1:${port}`, proc);
  const req = (url, { remote = false, headers = {} } = {}) => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: remote ? remotePort : port, path: url,
      headers: { Host: remote ? 'test.ts.net' : `localhost:${port}`, ...headers } }, response => {
      let body = ''; response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.on('error', reject); request.end();
  });
  return { req, peer };
}

test('new page is served locally with the fixed nav and both panes', async t => {
  const { req } = await startServer(t);
  const page = await req('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.equal(page.headers['cache-control'], 'no-store');
  for (const id of ['ck-nav', 'ck-list', 'ck-main']) assert.match(page.body, new RegExp(`id="${id}"`), id);
  const nav = page.body.match(/<nav id="ck-nav"[\s\S]*?<\/nav>/);
  assert.ok(nav, 'nav element');
  assert.deepEqual([...nav[0].matchAll(/<a [^>]*href="([^"]+)"/g)].map(m => m[1]), ['#/chats', '#/more']);
  assert.match(nav[0], /<button [^>]*data-href="#\/new"[^>]*>[\s\S]*?New chat/);
});

test('/new redirects to / only after the pairing guard; the older chooser is at /home', async t => {
  const { req } = await startServer(t);
  const moved = await req('/new');
  assert.deepEqual([moved.status, moved.headers.location, moved.headers['cache-control']], [302, '/', 'no-store']);
  const home = await req('/home');
  assert.equal(home.status, 200);
  assert.match(home.body, /What do you want to do\?/);
  for (const url of ['/new', '/home']) {
    const unpaired = await req(url, { remote: true });
    assert.equal(unpaired.status, 401, url);
    assert.match(unpaired.body, /This device isn't paired/, url);
  }
});

test('new page asks a remote unpaired device to pair', async t => {
  const { req } = await startServer(t);
  const page = await req('/', { remote: true });
  assert.equal(page.status, 401);
  assert.match(page.body, /This device isn't paired/);
  assert.match(page.body, /once for each Mac.*At that Mac, open Cockpit.*already paired.*Open this page again/s);
  const odd = await req('/m?x=%22%3E%3Cscript%3Ealert(1)//', { remote: true });
  assert.equal(odd.body, page.body, 'the page never repeats the address');
});

test('peer key cannot load the new page', async t => {
  const { req, peer } = await startServer(t);
  for (const remote of [false, true]) for (const url of ['/', '/new', '/home']) {
    const page = await req(url, { remote, headers: { authorization: `Bearer ${peer}` } });
    assert.ok([401, 403].includes(page.status), `${url} remote=${remote} status ${page.status}`);
    assert.doesNotMatch(page.body, /id="ck-nav"/);
  }
});

test('every ck asset is served with its content type', async t => {
  const { req } = await startServer(t);
  const files = ckFiles();
  assert.ok(files.includes('ck-theme.css'), 'ck-theme.css exists');
  for (const file of files) {
    const asset = await req('/' + file);
    assert.equal(asset.status, 200, file);
    assert.match(asset.headers['content-type'], file.endsWith('.css') ? /^text\/css/ : /^text\/javascript/, file);
    assert.equal(asset.body, fs.readFileSync(path.join(REPO, 'src', file), 'utf8'), file);
  }
  assert.equal((await req('/ck-missing.js')).status, 404);
});

test('deploy ships every ck file, the page and the stream', () => {
  const whitelist = fs.readFileSync(path.join(REPO, 'files.whitelist'), 'utf8').trim().split(/\s+/);
  assert.ok(whitelist.includes('md.js'), 'shared assets ship through files.whitelist');
  for (const file of [...ckFiles(), 'new.html', 'stream.js']) assert.ok(whitelist.includes(file), `${file} missing from files.whitelist`);
});
