'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const TIME_KEYS = new Set(['createdAt', 'lastActivityAt', 'decidedAt', 'terminalAt', 'startedAt']);
const APPROVAL_STATUSES = ['pending', 'approving', 'approved', 'denied', 'expired', 'failed'];
const approvalId = index => '00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0');
function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, TIME_KEYS.has(key) && typeof item === 'number' ? '<timestamp>' : normalize(item)]));
}
async function captureShapes(serverRoot) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-shape-'));
  let proc;
  try {
    const now = Date.now(), port = await freePort(), base = `http://127.0.0.1:${port}`;
    fs.mkdirSync(path.join(dir, 'sessions'));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ alwaysOn: true, hostId: 'mini', update: { check: false, auto: false }, notify: { enabled: false }, dispatch: { enabled: false } }));
    const chats = [{ name: 'ck-shape-none', title: 'No pending menu', createdBy: { scope: 'ui' }, createdAt: now }, { name: 'ck-h-shape-idle', title: 'Idle fixture', createdBy: { scope: 'hermes', id: 'fixture' }, createdAt: now }];
    fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(chats));
    for (const [index, chat] of chats.entries()) fs.writeFileSync(path.join(dir, 'sessions', index + '.json'), JSON.stringify({ sessionId: 'shape-' + index, chatName: chat.name, state: index ? 'idle' : 'needs_you', lastActivityAt: now, lastPrompt: 'Fixture prompt' }));
    fs.writeFileSync(path.join(dir, 'approvals.json'), JSON.stringify(APPROVAL_STATUSES.map((status, index) => ({ id: approvalId(index), requestedBy: { scope: 'peer', id: 'fixture', label: 'Fixture peer' }, body: { title: status + ' request', prompt: 'Fixture prompt', cwd: 'fixture', profile: 'dev', namePrefix: 'ck-h-' }, status, createdAt: now, ...(['approved', 'denied', 'expired', 'failed'].includes(status) ? { terminalAt: now } : {}), ...(status === 'approved' ? { chatName: 'ck-h-shape-idle' } : {}) }))));
    const tmux = path.join(dir, 'tmux');
    fs.writeFileSync(tmux, '#!/bin/sh\ncase "$1" in list-sessions) printf "ck-shape-none\\nck-h-shape-idle\\n";; capture-pane) printf "❯ ? for shortcuts\\n";; *) exit 1;; esac\n', { mode: 0o700 });
    proc = spawn(process.execPath, [path.join(serverRoot, 'server.js')], { env: { ...process.env, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_OLLAMA_URL: 'http://127.0.0.1:1', CK_TMUX_BIN: tmux, CK_PROJECTS_DIR: path.join(dir, 'projects'), CK_CODEX_DIR: path.join(dir, 'codex'), CK_ANTIGRAVITY_DIR: path.join(dir, 'antigravity'), CK_CCUSAGE_CMD: '/usr/bin/false', CK_MODELS_DISABLE_REFRESH: '1', CK_LAUNCHCTL: '/usr/bin/false' }, stdio: 'ignore' });
    await waitForServer(base, proc, 60000);
    const token = await (await fetch(base + '/api/token')).text();
    const shapes = {};
    for (const route of ['/api/sessions', '/api/chats', '/api/approvals', ...APPROVAL_STATUSES.map((_, index) => '/api/approvals/' + approvalId(index))]) {
      const response = await fetch(base + route, { headers: { 'x-cockpit-token': token } });
      if (response.status !== 200) throw new Error(route + ': ' + response.status);
      shapes[route] = normalize(await response.json());
    }
    return shapes;
  } finally { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); }
}
module.exports = { captureShapes, TIME_KEYS };
