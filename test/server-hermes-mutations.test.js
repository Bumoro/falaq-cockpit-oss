'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');
const { parsePrompt, promptId } = require('../prompt-reader');
const IDLE = '──────\n❯ \n──────\n? for shortcuts\n';
async function fixture(t, { initialFailure = false, initialPane = IDLE } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hermes-mutations-')));
  const workspace = path.join(dir, 'workspace'), projects = path.join(dir, 'projects');
  for (const name of ['workspace', 'projects', 'sessions', 'panes']) fs.mkdirSync(path.join(dir, name));
  fs.writeFileSync(path.join(workspace, 'README.md'), 'test workspace\n');
  fs.copyFileSync(path.join(__dirname, '..', 'nondev-profile.json'), path.join(dir, 'nondev-profile.json'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ alwaysOn: true, update: { check: false, auto: false }, notify: { enabled: false }, dispatch: { enabled: false }, peerPolicy: { workspaces: { test: workspace } } }));
  const policy = { workspaces: { test: { host: 'mini', path: workspace } }, defaults: { model: 'haiku', effort: 'low', profile: 'nondev' }, allowModels: ['haiku'], caps: { createsPerDay: 20, liveHermesChats: 20, weeklyUsageStopPct: 85, callsPerMinute: 200 }, readMaxChars: 8000,
    approvals: { autonomous: 'readonly', operatorReply: 'off' }, privacy: { hideOperatorPrompts: true }, prompting: { operatorDevChats: 'refuse' } };
  const writePolicy = () => fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify(policy), { mode: 0o600 }); writePolicy();
  const script = path.join(dir, 'tmux');
  fs.writeFileSync(script, '#!' + process.execPath + '\n' + `
const fs=require('fs'),path=require('path'),args=process.argv.slice(2),dir=${JSON.stringify(dir)};
const get=k=>args[args.indexOf(k)+1], name=(get('-t')||'').replace(/^=/,'').split(':')[0];
fs.appendFileSync(path.join(dir,'tmux.log'),JSON.stringify(args)+'\\n');
if(args[0]==='new-session'){
 const chat=get('-s'),cwd=get('-c');
 fs.writeFileSync(path.join(dir,'sessions',chat+'.json'),JSON.stringify({sessionId:chat,chatName:chat,state:'idle',cwd,lastActivityAt:Date.now(),transcriptPath:path.join(dir,'projects',chat+'.jsonl')}));
 fs.writeFileSync(path.join(dir,'projects',chat+'.jsonl'),'');
}else if(args[0]==='list-sessions'){
 let chats=[];try{chats=JSON.parse(fs.readFileSync(path.join(dir,'chats.json')))}catch{}
 process.stdout.write(chats.filter(c=>!c.closed).map(c=>c.name).join('\\n'));
}else if(args[0]==='capture-pane'){
 let pane=${JSON.stringify(initialPane)};try{pane=fs.readFileSync(path.join(dir,'panes',name),'utf8')}catch{};process.stdout.write(pane);
}else if(args[0]==='load-buffer')fs.copyFileSync(args.at(-1),path.join(dir,'buffer'));
else if(args[0]==='paste-buffer'){
 fs.copyFileSync(path.join(dir,'buffer'),path.join(dir,'pasted'));
 if(fs.existsSync(path.join(dir,'post-paste')))fs.copyFileSync(path.join(dir,'post-paste'),path.join(dir,'panes',name));
}
else if(args[0]==='send-keys'){
 if(args.includes('-l')&&args.at(-1).length>1)fs.writeFileSync(path.join(dir,'pasted'),args.at(-1));
 if(args.at(-1)==='Enter'&&fs.existsSync(path.join(dir,'pasted'))){
  const text=fs.readFileSync(path.join(dir,'pasted'),'utf8');
  fs.appendFileSync(path.join(dir,'projects',name+'.jsonl'),JSON.stringify({type:'user',message:{content:text}})+'\\n'+JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'Test response'}]}})+'\\n');
 }
}
`, { mode: 0o755 });
  const tokens = new TokenStore(dir), actor = tokens.mint('hermes', 'integration'), other = tokens.mint('hermes', 'other'), peer = tokens.mint('peer', 'fixture');
  if (initialFailure) {
    const name = 'ck-h-recovery';
    fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name, cwd: workspace, model: 'haiku', profile: 'nondev', createdBy: { scope: 'hermes', id: actor.id }, pendingPrompt: 'undelivered Hermes text', promptUndelivered: true }]));
    fs.writeFileSync(path.join(dir, 'sessions', name + '.json'), JSON.stringify({ sessionId: name, chatName: name, state: 'idle', cwd: workspace, transcriptPath: path.join(projects, name + '.jsonl') }));
    fs.writeFileSync(path.join(projects, name + '.jsonl'), '');
    fs.writeFileSync(path.join(dir, 'hermes-ledger.jsonl'), JSON.stringify({ v: 1, ts: Date.now() - 1000, actorId: actor.id, host: 'mini', chat: name, kind: 'first_prompt', status: 'failed' }) + '\n', { mode: 0o600 });
  }
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, HOME: dir, COCKPIT_DIR: dir, CK_PROJECTS_DIR: projects, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_TMUX_BIN: script, CK_TEST_CMD: 'test-only', CK_NONDEV_ROOT: path.join(dir, 'nondev'), CK_CCUSAGE_CMD: '/usr/bin/false' };
  delete env.TMUX; delete env.TMUX_PANE;
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = ''; proc.stderr.on('data', data => errors += data);
  t.after(async () => { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });
  try { await waitForServer(base, proc); } catch (error) { throw Error(error.message + errors); }
  const ui = await (await fetch(base + '/api/token')).text();
  async function call(name, args = {}, token = actor.token) {
    const res = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const body = await res.json(); assert.equal(res.status, 200, JSON.stringify(body)); assert.ok(body.result, JSON.stringify(body));
    const text = body.result.content[0].text; let value; try { value = JSON.parse(text); } catch (_) { value = text; }
    return { error: body.result.isError === true, value };
  }
  const registry = () => JSON.parse(fs.readFileSync(path.join(dir, 'chats.json')));
  const log = () => fs.readFileSync(path.join(dir, 'tmux.log'), 'utf8').trim().split('\n').map(JSON.parse);
  return { dir, workspace, projects, base, ui, actor, other, peer, policy, writePolicy, call, registry, log };
}

test('HTTP MCP multiline create uses shared paste, stamps actor, hides manual owned-chat prompts', async t => {
  const f = await fixture(t), prompt = 'first line\nsecond line';
  const created = await f.call('cockpit_create', { workspace: 'test', title: 'multi', prompt });
  assert.equal(created.error, false, JSON.stringify(created)); assert.equal(created.value.status, 'started');
  const name = created.value.chat.split(':')[1], chat = f.registry().find(row => row.name === name);
  const reservation = fs.readFileSync(path.join(f.dir, 'hermes-ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find(row => row.chat === name && row.status === 'started').reservationId;
  assert.match(reservation, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(name, /^ck-h-/); assert.deepEqual(chat.createdBy, { scope: 'hermes', id: f.actor.id, reservationId: reservation });
  assert.equal(fs.readFileSync(path.join(f.dir, 'pasted'), 'utf8'), prompt);
  assert.ok(f.log().some(args => args[0] === 'load-buffer')); assert.ok(f.log().some(args => args[0] === 'paste-buffer' && args.includes('-p')));
  const ledger = fs.readFileSync(path.join(f.dir, 'hermes-ledger.jsonl'), 'utf8'); assert.doesNotMatch(ledger, /first line|second line/);
  assert.ok(ledger.includes('"kind":"prompt"'));
  fs.appendFileSync(path.join(f.projects, name + '.jsonl'), JSON.stringify({ type: 'user', message: { content: 'PRIVATE MANUAL PROMPT' } }) + '\n');
  const read = await f.call('cockpit_read', { chat: created.value.chat });
  assert.match(read.value, /first line\nsecond line/); assert.doesNotMatch(read.value, /PRIVATE MANUAL/); assert.match(read.value, /the operator's prompt/);
  const other = await f.call('cockpit_kill', { chat: created.value.chat }, f.other.token); assert.equal(other.error, true); assert.match(other.value, /only chats Hermes started/);
  assert.ok(!f.log().some(args => args.includes('C-c') || args.includes('Escape')));
});

test('HTTP dev approvals use UI-only decision, fresh workspace resolution and Hermes ownership', async t => {
  const f = await fixture(t);
  const requested = await f.call('cockpit_create', { workspace: 'test', title: 'approved dev', prompt: 'hello', profile: 'dev' });
  assert.equal(requested.error, false, JSON.stringify(requested)); assert.equal(requested.value.status, 'pending_approval');
  const id = requested.value.approvalId.split(':')[1];
  const approval = JSON.parse(fs.readFileSync(path.join(f.dir, 'approvals.json')))[0];
  assert.equal(approval.body.cwd, 'test'); assert.equal(approval.requestedBy.scope, 'hermes'); assert.equal(approval.requestedBy.label, 'Hermes · integration');
  const blocked = await fetch(f.base + '/api/approvals/' + id + '/approve', { method: 'POST', headers: { Authorization: 'Bearer ' + f.actor.token } }); assert.equal(blocked.status, 403);
  assert.equal((await f.call('cockpit_approval_status', { approvalId: id }, f.other.token)).value, 'approval not found');
  const accepted = await fetch(f.base + '/api/approvals/' + id + '/approve', { method: 'POST', headers: { 'x-cockpit-token': f.ui } });
  const data = await accepted.json(); assert.equal(accepted.status, 200, JSON.stringify(data)); assert.equal(data.status, 'approved');
  const reservation = fs.readFileSync(path.join(f.dir, 'hermes-ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find(row => row.approvalId === id && row.status === 'pending').reservationId;
  assert.match(reservation, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(f.registry().find(row => row.name === data.chatName).createdBy, { scope: 'hermes', id: f.actor.id, reservationId: reservation });
  assert.equal((await f.call('cockpit_approval_status', { approvalId: id })).value.chat, 'mini:' + data.chatName);
  assert.equal(data.chatCreatedAt, f.registry().find(row => row.name === data.chatName).createdAt);
  assert.equal((await f.call('cockpit_approval_status', { approvalId: id })).value.chatCreatedAt, data.chatCreatedAt);
  for (const tool of ['cockpit_status', 'cockpit_read']) {
    assert.equal((await f.call(tool, { chat: 'mini:' + data.chatName, chatCreatedAt: data.chatCreatedAt })).error, false);
    assert.equal((await f.call(tool, { chat: 'mini:' + data.chatName, chatCreatedAt: data.chatCreatedAt + 1 })).error, true);
  }
  const second = await f.call('cockpit_create', { workspace: 'test', prompt: 'hello', profile: 'dev' });
  f.policy.workspaces = { changed: { host: 'mini', path: f.workspace } }; f.writePolicy();
  const failed = await fetch(f.base + '/api/approvals/' + second.value.approvalId.split(':')[1] + '/approve', { method: 'POST', headers: { 'x-cockpit-token': f.ui } });
  assert.equal(failed.status, 400); assert.match((await failed.json()).error, /unknown workspace/);
  assert.equal((await f.call('cockpit_hosts')).value.todayCreates, 1, 'failed alias resolution releases only unstarted reservation');
  assert.equal((await f.call('cockpit_kill', { chat: 'mini:' + data.chatName })).error, false);
  const bound = { chat: 'mini:' + data.chatName, chatCreatedAt: data.chatCreatedAt };
  assert.equal((await f.call('cockpit_approval_status', { approvalId: id })).value.instance, undefined);
  assert.equal((await f.call('cockpit_status', bound)).value.state, 'ended');
  assert.equal((await f.call('cockpit_read', bound)).error, false, 'retained closed instance stays readable');
  fs.writeFileSync(path.join(f.dir, 'chats.json'), JSON.stringify(f.registry().filter(row => row.name !== data.chatName)));
  assert.deepEqual((await f.call('cockpit_approval_status', { approvalId: id })).value, { status: 'approved', ...bound, instance: 'gone' });
});

for (const evidenceSource of ['hook', 'transcript']) test(`HTTP ${evidenceSource} approval uses served native promptId, classifier, persistent ban and five-second suppression`, async t => {
  const f = await fixture(t), name = 'ck-h-owned', file = path.join(f.projects, 'approval.jsonl');
  fs.writeFileSync(path.join(f.dir, 'chats.json'), JSON.stringify([{ name, provider: 'claude', profile: 'nondev', cwd: f.workspace, createdBy: { scope: 'hermes', id: f.actor.id }, transcriptPath: file }]));
  fs.writeFileSync(path.join(f.dir, 'sessions', 'approval.json'), JSON.stringify({ sessionId: 'approval', chatName: name, state: 'needs_you', cwd: f.workspace, transcriptPath: file, lastActivityAt: Date.now(), needsYou: { at: 100, message: 'Claude needs your permission' } }));
  const command = 'wc -l ' + path.join(f.workspace, 'README.md');
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Bash', input: { command } }] } }) + '\n');
  const fence = '─'.repeat(60), pane = ['partial', fence, 'Bash command', command, '', 'Do you want to proceed?', '❯ 1. Yes', "  2. Yes, don't ask again", '  3. No', fence].join('\n');
  fs.writeFileSync(path.join(f.dir, 'panes', name), pane);
  const parsed = parsePrompt(pane);
  Object.defineProperties(parsed, { provider: { value: 'claude' }, approvalScope: { value: ['approval', 100] }, toolUse: { value: { id: 'tool1', name: 'Bash', input: { command } } } });
  const native = promptId(parsed, { scope: 'hermes' });
  if (evidenceSource === 'hook') require('../hook-evidence').appendEvidence(path.join(f.dir, 'sessions', 'approval.json'), { hook_event_name: 'PreToolUse', tool_use_id: 'tool1', tool_name: 'Bash', tool_input: { command } });
  const unserved = await f.call('cockpit_approve', { chat: name, promptId: native, choice: '1', basis: 'autonomous' });
  assert.equal(unserved.error, true); assert.equal(unserved.value, 'fetch cockpit_status first');
  const status = await f.call('cockpit_status', { chat: name }); assert.equal(status.error, false, JSON.stringify(status));
  assert.equal(status.value.pending.commandSource, evidenceSource);
  assert.equal(status.value.pending.promptId, native); assert.equal(status.value.pending.autonomous.eligible, true, JSON.stringify(status));
  const args = { chat: name, promptId: native, choice: '1', basis: 'operator_reply' };
  assert.match((await f.call('cockpit_approve', args)).value, /relaying approvals is off/);
  assert.match((await f.call('cockpit_approve', { ...args, choice: '2', basis: 'autonomous' })).value, /persistent options/);
  assert.match(JSON.stringify((await f.call('cockpit_approve', { ...args, promptId: 'a'.repeat(16) })).value), /prompt changed/);
  const approved = await f.call('cockpit_approve', { ...args, basis: 'autonomous' }); assert.equal(approved.error, false, JSON.stringify(approved));
  assert.equal((await f.call('cockpit_approve', { ...args, basis: 'autonomous' })).value, 'already answered');
  const answer = f.registry()[0].permissionAnswer; assert.equal(answer.sessionId, 'approval'); assert.equal(answer.episodeAt, 100); assert.equal(answer.promptId, native);
  assert.equal(f.log().filter(args => args[0] === 'send-keys').length, 1);
});


for (const earlierSubmit of [false, true]) {
test(`manual UI first-prompt recovery clears MCP failure without exposing or attributing Alex text (earlier submit: ${earlierSubmit})`, async t => {
  const f = await fixture(t, { initialFailure: true }), name = 'ck-h-recovery';
  const firstSubmitAt = Date.now() - 10000;
  if (earlierSubmit) {
    const registry = f.registry();
    const row = registry.find(row => row.name === name);
    row.firstPromptSentAt = firstSubmitAt;
    row.lastSubmitAt = firstSubmitAt;
    delete row.promptUndelivered;
    delete row.pendingPrompt;
    fs.writeFileSync(path.join(f.dir, 'chats.json'), JSON.stringify(registry));
  }
  assert.equal((await f.call('cockpit_status', { chat: name })).value.promptUndelivered, true);
  const before = fs.readFileSync(path.join(f.dir, 'hermes-ledger.jsonl'), 'utf8');
  const text = 'PRIVATE OPERATOR RECOVERY TEXT';
  const response = await fetch(f.base + '/api/chats/' + name + '/input', {
    method: 'POST', headers: { 'x-cockpit-token': f.ui, 'content-type': 'application/json' }, body: JSON.stringify({ text }),
  });
  assert.equal(response.status, 200, await response.text());
  const chat = f.registry().find(row => row.name === name);
  assert.ok(chat.firstPromptSentAt); assert.equal(chat.promptUndelivered, undefined);
  assert.ok(chat.lastSubmitAt > firstSubmitAt);
  if (earlierSubmit) assert.equal(chat.firstPromptSentAt, firstSubmitAt, 'recovery preserves the first submit timestamp');
  assert.doesNotMatch(JSON.stringify(chat), /PRIVATE OPERATOR RECOVERY TEXT/);
  const publicChats = await (await fetch(f.base + '/api/chats', { headers: { 'x-cockpit-token': f.ui } })).json();
  assert.equal(Object.hasOwn(publicChats.find(row => row.name === name), 'lastSubmitAt'), false);
  const status = await f.call('cockpit_status', { chat: name });
  assert.equal(status.value.promptUndelivered, false);
  assert.equal(Object.hasOwn(status.value, 'lastSubmitAt'), false);
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE OPERATOR RECOVERY TEXT/);
  const read = await f.call('cockpit_read', { chat: name });
  assert.match(read.value, /the operator's prompt/); assert.doesNotMatch(read.value, /PRIVATE OPERATOR RECOVERY TEXT/);
  assert.equal(fs.readFileSync(path.join(f.dir, 'hermes-ledger.jsonl'), 'utf8'), before);
});
}


const GHOST = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/suggestion-ghost-v2.1.29x.txt'), 'utf8');
const DRAFT = '──────\n❯ Alex typed draft\n──────\n? for shortcuts\n';
const inputMutations = args => ['load-buffer', 'paste-buffer', 'send-keys'].includes(args[0]);

for (const [kind, prompt] of [['short', 'say hello'], ['multiline', 'say hello\non a second line']]) {
  test(`HTTP MCP ${kind} create and say deliver over ghost; say refuses a real draft without inserting text`, async t => {
    const f = await fixture(t, { initialPane: GHOST });
    const created = await f.call('cockpit_create', { workspace: 'test', prompt });
    assert.equal(created.error, false, JSON.stringify(created));
    const name = created.value.chat.split(':')[1];
    assert.equal(fs.readFileSync(path.join(f.dir, 'pasted'), 'utf8'), prompt);
    assert.ok(f.registry().find(row => row.name === name).firstPromptSentAt);
    assert.equal(f.log().filter(args => args[0] === 'send-keys' && args.at(-1) === 'Enter').length, 1);

    fs.writeFileSync(path.join(f.dir, 'panes', name), DRAFT);
    const before = f.log().filter(inputMutations).length;
    const refused = await f.call('cockpit_say', { chat: created.value.chat, text: prompt });
    assert.equal(refused.error, true);
    assert.equal(refused.value, "draft present in the chat's input box; not sent");
    assert.equal(f.log().filter(inputMutations).length, before, 'draft refusal never loads, pastes, or sends a key');

    fs.writeFileSync(path.join(f.dir, 'panes', name), GHOST);
    const sent = await f.call('cockpit_say', { chat: created.value.chat, text: prompt });
    assert.equal(sent.error, false, JSON.stringify(sent));
    assert.equal(sent.value.status, 'sent');
    assert.equal(fs.readFileSync(path.join(f.dir, 'pasted'), 'utf8'), prompt);
    assert.equal(f.log().filter(args => args[0] === 'send-keys' && args.at(-1) === 'Enter').length, 2);
  });
}

test('HTTP MCP short inline create preserves failed chat identity and manual recovery after a real draft', async t => {
  const f = await fixture(t, { initialPane: DRAFT });
  const created = await f.call('cockpit_create', { workspace: 'test', prompt: 'first prompt' });
  assert.equal(created.error, true, JSON.stringify(created));
  assert.match(created.value.chat, /^mini:ck-h-/);
  assert.match(created.value.guidance, /do NOT create again/);
  const name = created.value.chat.split(':')[1], row = f.registry().find(row => row.name === name);
  assert.equal(row.pendingPrompt, 'first prompt');
  assert.equal(row.promptUndeliveredReason, 'draft present');
  assert.equal(row.firstPromptSentAt, undefined);
  assert.equal(f.log().filter(inputMutations).length, 0);
  fs.writeFileSync(path.join(f.dir, 'panes', name), GHOST);
  const recovered = await f.call('cockpit_say', { chat: created.value.chat, text: 'first prompt' });
  assert.equal(recovered.error, false, JSON.stringify(recovered));
  assert.equal(f.registry().length, 1, 'recovery uses the retained chat');
  assert.equal(f.registry()[0].promptUndelivered, undefined);
  assert.equal(f.registry()[0].pendingPrompt, undefined);
  assert.equal(f.log().filter(args => args[0] === 'send-keys' && args.at(-1) === 'Enter').length, 1);
});


test('HTTP MCP say submits a numbered prompt once after reading its real post-paste composer', async t => {
  const f = await fixture(t, { initialFailure: true }), name = 'ck-h-recovery';
  const text = '2) Reply only OK.';
  const postPaste = fs.readFileSync(path.join(__dirname, 'fixtures/blocked-create-after-paste.txt'), 'utf8');
  // Keep the captured borders/footer; replace only the composer content row.
  const rows = postPaste.split('\n');
  const composer = rows.findLastIndex(row => row.includes('❯'));
  assert.ok(composer >= 0);
  rows[composer] = '❯ ' + text;
  fs.writeFileSync(path.join(f.dir, 'post-paste'), rows.join('\n'));
  const sent = await f.call('cockpit_say', { chat: name, text });
  assert.equal(sent.error, false, JSON.stringify(sent));
  assert.equal(sent.value.status, 'sent');
  assert.equal(fs.readFileSync(path.join(f.dir, 'pasted'), 'utf8'), text);
  const calls = f.log();
  assert.equal(calls.filter(args => args[0] === 'paste-buffer').length, 1);
  assert.equal(calls.filter(args => args[0] === 'send-keys' && args.at(-1) === 'Enter').length, 1);
  const turns = fs.readFileSync(path.join(f.projects, name + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(turns.filter(turn => turn.type === 'user').map(turn => turn.message.content), [text]);
});


test('HTTP MCP say refuses real Claude 2.1.292 pasted draft despite idle paste footer', async t => {
  const f = await fixture(t, { initialFailure: true });
  const pane = fs.readFileSync(path.join(__dirname, 'fixtures/first-prompt-paste-expand-v2.1.292.txt'), 'utf8');
  assert.match(pane, /\[Pasted text #1\]/);
  fs.writeFileSync(path.join(f.dir, 'panes', 'ck-h-recovery'), pane);
  const before = fs.existsSync(path.join(f.dir, 'tmux.log')) ? f.log().filter(inputMutations).length : 0;
  const refused = await f.call('cockpit_say', { chat: 'mini:ck-h-recovery', text: 'do not append to this draft' });
  assert.equal(refused.error, true);
  assert.equal(refused.value, "draft present in the chat's input box; not sent");
  assert.equal(f.log().filter(inputMutations).length, before);
});

test('automation text cannot enter Claude Code bash mode or slash commands; UI and mid-line "!" stay allowed', async t => {
  const f = await fixture(t), probe = path.join(f.dir, 'ck-bang-probe');
  const log = () => fs.existsSync(path.join(f.dir, 'tmux.log')) ? f.log() : [];
  const sent = () => log().filter(args => ['send-keys', 'paste-buffer', 'load-buffer'].includes(args[0]));
  const post = (route, token, body, header = 'Authorization') => fetch(f.base + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json', [header]: header === 'Authorization' ? 'Bearer ' + token : token }, body: JSON.stringify(body) });
  const bangs = ['!touch ' + probe, 'fix the bug\n!rm x', '  !ls'];

  for (const prompt of bangs) {
    const refused = await f.call('cockpit_create', { workspace: 'test', prompt });
    assert.equal(refused.error, true); assert.match(refused.value, /bash mode/);
  }
  const slash = await f.call('cockpit_create', { workspace: 'test', prompt: '/compact' });
  assert.equal(slash.error, true); assert.match(slash.value, /slash command/);
  assert.ok(!log().some(args => args[0] === 'new-session'), 'a refused create never starts tmux');

  const peerCreate = await post('/api/chats', f.peer.token, { cwd: 'test', profile: 'nondev', prompt: '!touch ' + probe });
  assert.equal(peerCreate.status, 400); assert.match((await peerCreate.json()).error, /bash mode/);
  const peerDev = await post('/api/chats', f.peer.token, { cwd: 'test', prompt: 'ok\n!touch ' + probe });
  assert.equal(peerDev.status, 400, 'a dev request is refused before it reaches the approval queue');
  assert.ok(!fs.existsSync(path.join(f.dir, 'approvals.json')) || JSON.parse(fs.readFileSync(path.join(f.dir, 'approvals.json'))).length === 0);

  const created = await f.call('cockpit_create', { workspace: 'test', prompt: 'ship it!' });
  assert.equal(created.error, false, JSON.stringify(created));
  const id = created.value.chat, name = id.split(':')[1], before = sent().length;
  for (const text of [...bangs, '/clear']) {
    const said = await f.call('cockpit_say', { chat: id, text });
    assert.equal(said.error, true, text); assert.match(said.value, /bash mode|slash command/);
  }
  assert.equal(sent().length, before, 'no keys reach tmux for refused Hermes text');
  assert.equal((await f.call('cockpit_say', { chat: id, text: 'ship it! then report' })).error, false);

  const peerChat = await post('/api/chats', f.peer.token, { cwd: 'test', profile: 'nondev', title: 'peer', prompt: 'peer hello!' });
  assert.equal(peerChat.status, 201); const peerName = (await peerChat.json()).name;
  const beforePeer = sent().length;
  for (const text of bangs) {
    const refused = await post(`/api/chats/${peerName}/input`, f.peer.token, { text });
    assert.equal(refused.status, 400, text); assert.match((await refused.json()).error, /bash mode/);
  }
  assert.equal(sent().length, beforePeer, 'no keys reach tmux for refused peer text');
  assert.ok(!fs.existsSync(probe));

  assert.equal((await post(`/api/chats/${name}/input`, f.ui, { text: '!ls' }, 'x-cockpit-token')).status, 200, "the operator's own bash mode stays available");
  assert.equal(fs.readFileSync(path.join(f.dir, 'pasted'), 'utf8'), '!ls');
});
