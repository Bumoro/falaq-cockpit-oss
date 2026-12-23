#!/usr/bin/env node
// start.js — SessionStart hook: ensure the Falaq Cockpit dashboard server is running.
//
// The authoritative "is it up?" signal is the PORT, not the pid file. A stale or missing pid file
// must not block a needed start, and a live listener (whatever its pid) must not trigger a duplicate
// server. So we probe the port with a TCP connect: if something accepts, the server is up and we
// exit; otherwise we ask a loaded launchd job to start, or launch it ourselves. server.js owns
// server.pid (written only after it wins the bind) and
// exits on EADDRINUSE, so even a rare probe->spawn race self-heals to exactly one listener.

const { spawn, execFileSync } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const PORT = parseInt(process.env.AGENT_DASHBOARD_PORT || '3847');
const SERVER_FILE = path.join(DIR, 'server.js');
const ERROR_LOG = path.join(DIR, 'error.log');
const LAUNCHCTL = process.env.CK_LAUNCHCTL || 'launchctl';
if (process.platform === 'win32') {
  console.error('Cockpit requires a Unix shell and tmux. On Windows, run Cockpit inside WSL 2.');
  process.exit(1);
}
const LAUNCHD_JOB = `gui/${process.getuid()}/com.falaq.cockpit`;

// launchd must supervise the HTTP process itself: a detached hook child would leave KeepAlive
// watching a launcher that already exited successfully. Preserve the usual hook path below.
if (process.env.CK_LAUNCHD === '1') {
  delete process.env.CK_LAUNCHD;
  require(SERVER_FILE);
  return;
}

function log(message) {
  try { fs.appendFileSync(ERROR_LOG, `${new Date().toISOString()} start ${message}\n`); } catch (_) {}
}

function fail(message) {
  log(message);
  process.exit(1);
}

function verify(attempt = 1) {
  let finished = false;
  const retry = () => {
    if (finished) return;
    finished = true;
    if (attempt >= 12) fail(`server failed to serve /live on port ${PORT}`);
    else setTimeout(() => verify(attempt + 1), 250);
  };
  const req = http.get({ host: '127.0.0.1', port: PORT, path: '/live' }, res => {
    res.resume();
    if (res.statusCode === 200) {
      finished = true;
      process.exit(0);
    } else {
      retry();
    }
  });
  req.on('error', retry);
  req.setTimeout(200, () => { req.destroy(); retry(); });
}

function launch() {
  if (!fs.existsSync(SERVER_FILE)) process.exit(0); // not installed yet
  let job;
  try {
    job = execFileSync(LAUNCHCTL, ['print', LAUNCHD_JOB], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
  } catch (e) {
    if (e.code === 'ETIMEDOUT') fail('launchctl print timed out; assuming job present, refusing detached server');
    // SSH sessions can have no gui domain at all (112). That also proves this GUI job absent.
    const notFound = (process.platform === 'linux' && !process.env.CK_LAUNCHCTL && e.code === 'ENOENT') ||
      e.status === 112 || e.status === 113 || (e.status && /Could not find (?:service|job)\b/i.test(String(e.stderr || '')));
    if (!notFound) fail(`launchctl print failed; refusing detached server: ${e.message || e}`);
  }
  if (job !== undefined) {
    if (/^\s*(?:state = running|pid = [1-9][0-9]*)\s*$/m.test(job)) return verify();
    try {
      execFileSync(LAUNCHCTL, ['kickstart', LAUNCHD_JOB], { stdio: 'ignore', timeout: 2000 });
      return verify();
    } catch (e) {
      fail(`launchctl kickstart failed; refusing detached server behind a loaded job: ${e.message || e}`);
    }
  }
  let child;
  try {
    child = spawn(process.execPath, [SERVER_FILE], { detached: true, stdio: 'ignore', cwd: DIR });
  } catch (e) {
    fail(`spawn failed: ${e.message || e}`);
  }
  child.on('error', e => fail(`spawn failed: ${e.message || e}`));
  child.on('spawn', () => verify());
  child.unref();
}

const sock = net.createConnection({ port: PORT, host: '127.0.0.1' });
let settled = false;
function decide(isListening) {
  if (settled) return;
  settled = true;
  try { sock.destroy(); } catch (_) {}
  if (isListening) process.exit(0); // already serving — nothing to do
  else launch();                    // port is free — start the server
}
sock.on('connect', () => decide(true));
sock.on('error', () => decide(false));      // ECONNREFUSED etc. — nobody is listening
sock.setTimeout(1000, () => decide(false)); // unreachable in budget — treat as free (server.js guards EADDRINUSE)
