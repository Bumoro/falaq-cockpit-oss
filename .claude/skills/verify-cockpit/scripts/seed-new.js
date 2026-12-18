'use strict';
// Seeds an isolated ckv instance (launched with CKV_CHAT_CMD=<scripts>/new-chat.sh) for the /new journey:
// a Bash approval, the recorded 3-question dialog (ask-sim.js), a key-logging chat for the terminal,
// a running chat, an idle chat with a 2,000-message transcript, one more idle chat and two outside sessions.
// Usage: node seed-new.js RUN URL   -> writes RUN/seed.json
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const [RUN, URL] = process.argv.slice(2);
if (!/^\/private\/tmp\/ckv\.[^/]+$/.test(RUN || '') || !/^http:\/\/127\.0\.0\.1:\d+$/.test(URL || '')) { console.error('usage: seed-new.js /private/tmp/ckv.XXXX http://127.0.0.1:PORT'); process.exit(2); }
const H = RUN + '/home', STATE = RUN + '/state', PROJ = H + '/.claude/projects/-work';
const FIX = path.join(__dirname, '../../../../test/fixtures/ask-multi/');
const LONG_CMD = 'node scripts/build-report.js --week 49 --source data/orders-week-49.csv --compare data/orders-week-48.csv --group-by product,day --exclude-refunds --chart reports/chart-orders.png --out reports/weekly-numbers.md';
// A long unbroken path: the approval card must not scroll sideways at 390 px.
const LONG_PATH_CMD = 'python3 tools/list_unpaid.py --older-than 30 --out /private/tmp/' + 'a-very-long-folder-name-without-spaces-'.repeat(6) + 'unpaid.txt';
const bash = (cmd, desc) => '────────────────────────\n Bash command\n ' + desc + '\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\n ' + cmd + '\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don\'t ask again for: ' + cmd.split(' ')[0] + ' *\n   3. No\n\n Esc to cancel · Tab to amend\n';
const ask = JSON.parse(fs.readFileSync(FIX + 'tool-inputs.json', 'utf8')).ask;
const min = 60000, now = Date.now();
const specs = [
  { key: 'approve', title: 'Invoice reminder emails', client: 'Billing', pane: bash(LONG_PATH_CMD, 'List unpaid invoices'), state: 'needs_you', at: 10 * min,
    tool: { id: 'toolu_b1', name: 'Bash', input: { command: LONG_PATH_CMD, description: 'List unpaid invoices' } }, message: 'Claude needs your permission to use Bash' },
  { key: 'ask', title: 'Spring menu page', client: 'Bakery site', sim: true, state: 'needs_you', at: 2 * min, tool: ask, message: 'Claude has a question for you' },
  { key: 'keys', title: 'Terminal keys check', client: 'Reports', keylog: true, state: 'idle', ago: 3 * min },
  { key: 'busy', title: 'Weekly numbers report', client: 'Reports', state: 'running', ago: 1 * min },
  { key: 'long', title: 'Checkout page speed', client: 'Bakery site', state: 'idle', ago: 20 * min, turns: 2000 },
  { key: 'idle', title: 'Newsletter signup form', client: 'Bakery site', state: 'idle', ago: 60 * min },
  { key: 'codex', title: 'Codex screen check', client: 'Reports', state: 'idle', ago: 90 * min, provider: 'codex', model: 'gpt-6-astra' },
];
const line = (type, content, ts) => ({ type, message: { role: type, content }, timestamp: ts, uuid: crypto.randomUUID() });
function transcript(s, dir, ts) {
  const lines = [line('user', 'Please help with ' + s.title, ts),
    line('assistant', [{ type: 'text', text: '**Working on** ' + s.title + '.\n\nRun this from the reports folder:\n\n```bash\n' + LONG_CMD + '\n```' }], ts),
    line('assistant', [{ type: 'tool_use', id: 'toolu_read_' + s.key, name: 'Read', input: { file_path: dir + '/notes.md' } }], ts),
    line('user', [{ type: 'tool_result', tool_use_id: 'toolu_read_' + s.key, content: 'ok' }], ts),
    line('assistant', [{ type: 'tool_use', id: 'toolu_bash_' + s.key, name: 'Bash', input: { command: 'ls reports' } }], ts),
    line('user', [{ type: 'tool_result', tool_use_id: 'toolu_bash_' + s.key, content: 'ok' }], ts),
    line('assistant', [{ type: 'text', text: 'XSS check: <img src=x onerror=alert(1)> and <script>alert(1)</script>' }], ts)];
  for (let i = 0; i < (s.turns || 0); i++) lines.push(line(i % 2 ? 'assistant' : 'user', i % 2 ? [{ type: 'text', text: 'update ' + i }] : 'message ' + i, ts));
  if (s.tool) lines.push(line('assistant', [{ type: 'tool_use', ...s.tool }], ts));
  return lines;
}
(async () => {
  const token = await (await fetch(URL + '/api/token')).text(), out = {};
  for (const s of specs) {
    const dir = H + '/work/' + s.key;
    fs.mkdirSync(dir, { recursive: true });
    if (s.pane) { fs.writeFileSync(dir + '/.pane', s.pane); fs.writeFileSync(dir + '/.keylog', '1'); }
    if (s.keylog) fs.writeFileSync(dir + '/.keylog', '1');
    if (s.sim) fs.writeFileSync(dir + '/.sim', '1');
    const r = await fetch(URL + '/api/chats', { method: 'POST', headers: { 'x-cockpit-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ title: s.title, prompt: '', cwd: dir, provider: s.provider || 'claude', model: s.model || 'sonnet', effort: 'medium' }) });
    out[s.key] = { status: r.status, name: (await r.json()).name, dir };
  }
  for (const s of specs) {
    const name = out[s.key].name;
    if (!name || s.provider) continue;
    const sid = crypto.randomUUID(), tp = PROJ + '/' + sid + '.jsonl', dir = fs.realpathSync(out[s.key].dir);
    const ts = new Date(now - (s.at || s.ago || min)).toISOString();
    fs.mkdirSync(PROJ, { recursive: true });
    fs.writeFileSync(tp, transcript(s, dir, ts).map(l => JSON.stringify(l)).join('\n') + '\n');
    fs.writeFileSync(STATE + '/sessions/' + sid + '.json', JSON.stringify({ sessionId: sid, chatName: name, provider: 'claude', transcriptPath: tp, cwd: dir, client: s.client, state: s.state,
      // A stand-in that draws its dialog at launch is a session already active after that launch (as a real
      // permission prompt or question always is), so its activity is stamped now, not before the chat began.
      startedAt: now - 3600000, lastActivityAt: s.pane || s.sim ? Date.now() : now - (s.at || s.ago || min), lastPrompt: 'Please help with ' + s.title,
      ...(s.state === 'needs_you' ? { needsYou: { message: s.message, at: now - s.at }, lastNotification: { message: s.message, at: now - s.at } } : {}) }));
    Object.assign(out[s.key], { sid, transcript: tp });
  }
  for (let i = 0; i < 2; i++) {
    const sid = crypto.randomUUID(), dir = H + '/work/outside' + i, tp = PROJ + '/' + sid + '.jsonl', ts = new Date(now - 30 * min).toISOString();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tp, [line('user', 'Outside question ' + i, ts), line('assistant', [{ type: 'text', text: 'Outside answer ' + i }], ts)].map(l => JSON.stringify(l)).join('\n') + '\n');
    fs.writeFileSync(STATE + '/sessions/' + sid + '.json', JSON.stringify({ sessionId: sid, provider: 'claude', cwd: fs.realpathSync(dir), client: 'Reports', purposeTitle: 'Outside session ' + i,
      transcriptPath: tp, state: i ? 'ended' : 'idle', startedAt: now - 7200000, lastActivityAt: now - (30 + i) * min }));
    out['outside' + i] = { sid, transcript: tp };
  }
  fs.writeFileSync(RUN + '/seed.json', JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out));
})();
