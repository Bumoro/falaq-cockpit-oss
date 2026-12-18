'use strict';
// The phone journey across two Macs (features/phone-laptop.md): "mini" (the page the phone has) and "laptop".
// Usage: NODE_PATH="$(npm root -g)" node drive-phone-laptop.js <mini RUN> <laptop RUN> <evidence dir>
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { chromium } = require('playwright');

const [miniRun, laptopRun, OUT] = process.argv.slice(2);
const env = run => Object.fromEntries(fs.readFileSync(path.join(run, 'run.env'), 'utf8').trim().split('\n').map(l => l.split(/=(.*)/s).slice(0, 2)));
const mini = { run: miniRun, ...env(miniRun) }, laptop = { run: laptopRun, ...env(laptopRun) };
const FIX = path.join(__dirname, '../../../../test/fixtures/'), fixture = name => fs.readFileSync(FIX + name, 'utf8').replace(/\n+$/, '');
const result = {}, errors = [];
const pageOf = kind => (kind === 'm' ? '/m' : '/');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 10000) { const end = Date.now() + ms; let v; while (!(v = await fn()) && Date.now() < end) await sleep(100); return v; }
const check = (id, name, ok, detail) => { (result[id] ||= []).push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) }); console.log((ok ? 'PASS ' : 'FAIL ') + id + ' ' + name + (ok || detail === undefined ? '' : ' ' + JSON.stringify(detail).slice(0, 600))); };

async function api(mac, route, { method = 'GET', body, headers } = {}) {
  mac.token ||= await (await fetch(mac.URL + '/api/token')).text();
  const r = await fetch(mac.URL + route, { method, headers: headers || { 'x-cockpit-token': mac.token, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch (_) { return { status: r.status, body: text }; }
}
const session = async name => (await api(laptop, '/api/sessions')).body.filter(s => s.chatName === name).sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
const folder = (mac, key) => { const dir = path.join(mac.run, 'home/work', key); fs.mkdirSync(dir, { recursive: true }); return dir; };
const sim = (chat, value) => fs.writeFileSync(chat.dir + '/.sim.json', JSON.stringify(value));
const lines = (chat, file) => { try { return fs.readFileSync(path.join(chat.dir, file), 'utf8'); } catch (_) { return ''; } };
const sent = chat => lines(chat, '.sent').split('\n').filter(Boolean).map(l => JSON.parse(l));
async function newChat(key, title, setup) {
  const dir = folder(laptop, key);
  if (setup) setup(dir);
  const r = await api(laptop, '/api/chats', { method: 'POST', body: { title, cwd: dir, provider: 'claude', model: 'sonnet', effort: 'medium' } });
  if (r.status !== 201) throw new Error(JSON.stringify(r));
  const chat = { dir, name: r.body.name, title };
  return chat;
}
// The stand-in's own UserPromptSubmit and Stop hooks have run for its n-th message.
const settled = async (chat, n) => { await until(async () => sent(chat).length >= n && (await session(chat.name)).state === 'idle'); await sleep(600); };
function hook(chat, hook_event_name, fields = {}) {
  spawnSync(process.execPath, [path.join(laptop.run, 'app/session-hook.js')], { env: { PATH: process.env.PATH, HOME: laptop.run + '/home', COCKPIT_DIR: laptop.run + '/state', CK_CHAT: chat.name },
    input: JSON.stringify({ session_id: chat.sid, hook_event_name, cwd: fs.realpathSync(chat.dir), transcript_path: chat.transcript, ...fields }) });
}
async function live(key, title, value = { screen: 'idle' }) {
  const chat = await newChat(key, title, dir => fs.writeFileSync(dir + '/.sim.json', JSON.stringify(value)));
  const s = await until(() => session(chat.name));
  return Object.assign(chat, { sid: s.sessionId, transcript: s.transcriptPath });
}
// A waiting dialog with the evidence Claude leaves: transcript tool_use, PreToolUse record and the notification.
async function dialog(key, title, pane, tool, type = 'permission_prompt') {
  const chat = await live(key, title);
  if (tool) {
    hook(chat, 'UserPromptSubmit', { prompt: 'Please ' + title });
    fs.appendFileSync(chat.transcript, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', ...tool }] }, timestamp: new Date().toISOString(), uuid: 'u' + key }) + '\n');
    hook(chat, 'PreToolUse', { tool_use_id: tool.id, tool_name: tool.name, tool_input: tool.input });
  }
  sim(chat, { screen: 'pane', pane, then: { screen: 'idle' } });
  await sleep(400);
  hook(chat, 'Notification', { notification_type: type, message: 'Claude needs your attention' });
  return chat;
}
async function asked(key, title) {
  const ask = JSON.parse(fixture('ask-multi/tool-inputs.json')).ask, chat = await newChat(key, title, dir => fs.writeFileSync(dir + '/.sim', '1'));
  Object.assign(chat, { sid: require('crypto').randomUUID() });
  chat.transcript = laptop.run + '/home/.claude/projects/-work/' + chat.sid + '.jsonl';
  fs.mkdirSync(path.dirname(chat.transcript), { recursive: true });
  hook(chat, 'UserPromptSubmit', { prompt: title });
  fs.writeFileSync(chat.transcript, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', ...ask }] }, timestamp: new Date().toISOString(), uuid: 'a' + key }) + '\n');
  hook(chat, 'PreToolUse', { tool_use_id: ask.id, tool_name: ask.name, tool_input: ask.input });
  await sleep(600);
  hook(chat, 'Notification', { notification_type: 'permission_prompt', message: 'Claude has a question for you' });
  return chat;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch(), phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, desk = { viewport: { width: 1280, height: 860 } };
  const open = async (url, look = phone) => { const context = await browser.newContext(look), page = await context.newPage(); page.on('pageerror', e => errors.push(page.url() + ' ' + e.message)); page.on('dialog', d => d.accept()); await page.goto(url); return page; };
  const snap = async (page, name) => {
    await page.screenshot({ path: path.join(OUT, name + '.png') });
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (wide > 0) check('V14', 'no sideways scroll ' + name, false, wide);
    const small = await page.evaluate(() => [...document.querySelectorAll('.peer-link,.mac-choice,a.mac,.ask a.btn,.banner a')].filter(el => el.offsetParent).map(el => [el.textContent, Math.round(el.getBoundingClientRect().height)]).filter(([, h]) => h < 44));
    if (small.length) check('V14', 'tap targets ' + name, false, small);
  };
  const step = async (id, fn) => { try { await fn(); } catch (error) {
    check(id, 'ran to the end', false, String(error.stack || error).slice(0, 900));
    for (const [i, page] of browser.contexts().flatMap(c => c.pages()).entries()) await page.screenshot({ path: path.join(OUT, `failed-${id}-${i}.png`) }).catch(() => {});
  }
  for (const context of browser.contexts()) await context.close(); };
  const rowM = (page, chat) => page.locator(`[id="row-laptop/${chat.name}"]`); // by name: a purpose title can rename the row
  const rowN = (page, chat) => page.locator(`#ck-rows a.row[data-key="${chat.name}@laptop"]`);
  const tool = { agent_id: 'a1', agent_type: 'general-purpose', tool_name: 'Bash' };
  const peerInput = (chat, body) => api(mini, `/api/peers/laptop/chats/${chat.name}/input`, { method: 'POST', body });

  await until(async () => (await api(mini, '/api/fleet')).body.hosts?.find(h => h.alias === 'laptop')?.status === 'online', 20000);

  const agents = await live('agents', 'Agents at work');
  await step('V1', async () => {
    sim(agents, { screen: 'idle', agents: true });
    hook(agents, 'UserPromptSubmit', { prompt: 'go' }); hook(agents, 'Stop');
    await sleep(5200); // past the hook's 5 s activity throttle
    hook(agents, 'PostToolUse', tool);
    check('V1', 'state stays idle after an agent tool event', (await session(agents.name)).state === 'idle');
    const one = await peerInput(agents, { text: 'from the mini' });
    check('V1', 'peer send is delivered', one.status === 200, one);
    await settled(agents, 1);
    hook(agents, 'PostToolUse', tool);
    const two = await api(laptop, `/api/chats/${agents.name}/input`, { method: 'POST', body: { text: 'from the laptop page' } });
    check('V1', 'UI send is delivered', two.status === 200, two);
    await until(() => sent(agents).length >= 2); await sleep(800);
    check('V1', 'each arrived once', JSON.stringify(sent(agents)) === '["from the mini","from the laptop page"]', sent(agents));
  });

  await step('V3', async () => {
    const busy = await live('busy', 'Main thread busy', { screen: 'running', agents: true });
    hook(busy, 'UserPromptSubmit', { prompt: 'long work' });
    const page = await open(mini.URL + '/m');
    await rowM(page, busy).tap();
    await page.fill('#fleetInput', 'after this please');
    await page.tap('[data-fleet-action="send"]');
    await page.waitForSelector('[data-fleet-action="queue-send"]');
    check('V3', 'busy offers Queue it and the link', await page.locator('#fleetNotice .peer-link').isVisible(), await page.innerText('#fleetNotice'));
    await snap(page, 'v03-mini-m-busy');
    await page.tap('[data-fleet-action="queue-send"]');
    await until(async () => /Queued/.test(await page.innerText('#fleetNotice')));
    check('V3', 'nothing is sent while it runs', sent(busy).length === 0);
    sim(busy, { screen: 'idle', agents: true }); hook(busy, 'Stop'); hook(busy, 'PostToolUse', tool);
    await until(() => sent(busy).length, 70000); await sleep(3000);
    check('V3', 'the queued message arrives once, agents still running', JSON.stringify(sent(busy)) === '["after this please"]', sent(busy));
    for (const [kind, hash] of [['m', '/m#chat=/' + busy.name], ['new', '/#/chats/' + busy.name]]) {
      sim(busy, { screen: 'running', agents: true }); hook(busy, 'UserPromptSubmit', { prompt: 'more' });
      const own = await open(laptop.URL + hash), n = sent(busy).length;
      if (kind === 'm') {
        await own.waitForSelector('#fleetInput'); await own.fill('#fleetInput', 'own queue m'); await own.tap('[data-fleet-action="send"]'); await own.tap('[data-fleet-action="queue-send"]');
      } else { await own.waitForSelector('.composer textarea'); await own.waitForSelector('.send[aria-label="Queue it"]'); await own.fill('.composer textarea', 'own queue new'); await own.tap('.send'); }
      await sleep(1500); await snap(own, 'c4-laptop-' + kind + '-queued');
      sim(busy, { screen: 'idle', agents: true }); hook(busy, 'Stop');
      await settled(busy, n + 1);
      check('C4', 'Queue it on the laptop /' + kind + ' arrives once', sent(busy).length === n + 1, sent(busy));
      hook(busy, 'PostToolUse', tool);
      if (kind === 'm') { await own.fill('#fleetInput', 'agents only m'); await own.tap('[data-fleet-action="send"]'); } else { await own.waitForSelector('.send[aria-label="Send"]'); await own.fill('.composer textarea', 'agents only new'); await own.tap('.send'); }
      await settled(busy, n + 2);
      check('C4', 'with only agents running /' + kind + ' sends at once', sent(busy).length === n + 2, sent(busy));
      await own.context().close();
    }
    await page.context().close();
  });

  // With agents running the screen ends a prompt, not a hook: a few seconds after the dialog is gone.
  const stateIs = (chat, state, ms = 8000) => until(async () => (await session(chat.name)).state === state, ms);
  const agentDialog = fixture('dialogs/agent-bash-v2.1.346.txt');
  await step('V4', async () => {
    for (const [turn, after] of [['a finished turn', 'idle'], ['a running turn', 'running']]) {
      if (after === 'running') hook(agents, 'UserPromptSubmit', { prompt: 'x' });
      hook(agents, 'SubagentStart', { agent_id: 'a1' });
      sim(agents, { screen: 'pane', pane: agentDialog, then: { screen: after, agents: true } });
      await sleep(400);
      hook(agents, 'Notification', { notification_type: 'permission_prompt', message: 'An agent asks' });
      check('V4', `an agent prompt shows needs_you (${turn})`, (await session(agents.name)).state === 'needs_you');
      await api(laptop, `/api/chats/${agents.name}/term`, { method: 'POST', body: { t: 'key', v: '1' } });
      check('V4', `answered during ${turn}: ${after}`, await stateIs(agents, after), (await session(agents.name)).state);
      hook(agents, 'SubagentStop', { agent_id: 'a1' });
    }
    sim(agents, { screen: 'idle', agents: true });
    hook(agents, 'Stop');
  });

  await step('V16', async () => {
    const real = await live('shell', 'Agent waits on a shell');
    hook(real, 'UserPromptSubmit', { prompt: 'go' }); hook(real, 'Stop');
    sim(real, { screen: 'pane', pane: fixture('agents-waiting-on-shell-v2.1.346.txt') });
    await sleep(600);
    const one = await peerInput(real, { text: 'from the mini' }), two = await api(laptop, `/api/chats/${real.name}/input`, { method: 'POST', body: { text: 'from the laptop' } });
    check('V16', 'the real 2.1.346 screen takes a peer send and a page send', one.status === 200 && two.status === 200, [one, two]);
    await sleep(500);
    check('V16', 'each reached the pane once', lines(real, '.keys') === 'from the mini\rfrom the laptop\r', lines(real, '.keys'));
  });

  for (const [id, key, title, capture] of [['V31', 'accept', 'Accept edits on', 'accept-edits'], ['V38', 'many', 'Nine agents', 'agents-many-waiting']]) await step(id, async () => {
    const chat = await live(key, title);
    hook(chat, 'UserPromptSubmit', { prompt: 'go' }); hook(chat, 'Stop');
    sim(chat, { screen: 'pane', pane: fixture(capture + '-v2.1.346.txt') });
    for (const [kind, hash, input, send] of [['m', '/m#chat=/', '#fleetInput', '[data-fleet-action="send"]'], ['new', '/#/chats/', '.composer textarea', '.send[aria-label="Send"]']]) {
      const page = await open(laptop.URL + hash + chat.name);
      await page.waitForSelector(input); await page.fill(input, 'from ' + kind); await page.tap(send);
      check(id, kind + ': ' + title + ' takes the message', await until(() => lines(chat, '.keys').includes('from ' + kind + '\r'), 8000), [lines(chat, '.keys'), await page.innerText('body')]);
      await snap(page, id.toLowerCase() + '-' + kind + '-' + key);
      await page.context().close();
    }
    check(id, 'each reached the pane once', lines(chat, '.keys') === 'from m\rfrom new\r', lines(chat, '.keys'));
  });

  await step('V17', async () => {
    const two = await live('two', 'Two agents ask'), run = (...ids) => ({ background_tasks: ids.map(id => ({ type: 'subagent', id })) });
    const use = (id, agent_id, command) => ({ tool_use_id: id, agent_id, agent_type: 'general-purpose', tool_name: 'Bash', tool_input: { command } });
    hook(two, 'UserPromptSubmit', { prompt: 'go' });
    hook(two, 'SubagentStart', { agent_id: 'a1' }); hook(two, 'SubagentStart', { agent_id: 'a2' });
    hook(two, 'PreToolUse', use('t1', 'a1', 'sleep 2')); hook(two, 'PreToolUse', use('t2', 'a2', 'touch sample-file')); hook(two, 'PreToolUse', use('t3', 'a2', 'sleep 3'));
    sim(two, { screen: 'pane', pane: agentDialog, then: { screen: 'pane', pane: agentDialog.replaceAll('sample-file', 'second-file'), then: { screen: 'idle', agents: true } } });
    await sleep(400);
    hook(two, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
    const still = async what => check('V17', 'still asking after ' + what, (await session(two.name)).state === 'needs_you');
    hook(two, 'PostToolUse', use('t1', 'a1')); await still('the other agent\'s tool ended');
    hook(two, 'PostToolUse', use('t3', 'a2')); await still('a parallel tool of the same agent ended');
    hook(two, 'Stop', run('a1', 'a2')); await still('the main turn ended');
    hook(two, 'SubagentStop', { agent_id: 'a1', ...run('a1', 'a2') }); hook(two, 'UserPromptSubmit', { prompt: 'a1 finished' }); hook(two, 'Stop', run('a2'));
    await sleep(5000); await still('a wake-up turn and 5 s');
    const page = await open(mini.URL + '/m');
    await page.waitForSelector('.needs-row[id="row-laptop/' + two.name + '"]', { timeout: 20000 }); await rowM(page, two).tap();
    await page.locator('#fleetPending .peer-link').tap();
    await page.waitForURL(url => url.href.startsWith(laptop.URL));
    const answer = page.locator('#fleetPending .option-row, #fleetPending [data-free-text]').first();
    await answer.waitFor({ timeout: 15000 });
    await snap(page, 'v17-laptop-m-first');
    const viaKeys = await answer.getAttribute('data-free-text');
    const yes = async n => { if (viaKeys) { if (n === 1) await answer.tap(); await page.locator('[data-fleet-action="key"][data-v="1"]').tap(); } else await page.locator('#fleetPending .option-row:not([disabled])').first().tap({ timeout: 20000 }); await until(() => lines(two, '.keys').length >= n, 15000); };
    await yes(1);
    check('V17', 'the first answer reaches the pane', lines(two, '.keys') === '1', lines(two, '.keys'));
    await sleep(5000); await still('the first answer, with the second prompt up');
    await snap(page, 'v17-laptop-m-second');
    await yes(2);
    const answeredAt = Date.now();
    check('V17', 'over within seconds of the last answer', await stateIs(two, 'idle'), (await session(two.name)).state);
    check('V17', `it took ${Date.now() - answeredAt} ms`, Date.now() - answeredAt < 6000);
    check('V17', 'two answers, one key each', lines(two, '.keys') === '11', lines(two, '.keys'));
    await page.context().close();
  });

  await step('V19', async () => {
    const missed = await live('missed', 'Agent start was missed');
    hook(missed, 'UserPromptSubmit', { prompt: 'go' }); hook(missed, 'Stop');
    sim(missed, { screen: 'pane', pane: agentDialog, then: { screen: 'idle', agents: true } });
    await sleep(400);
    hook(missed, 'Notification', { notification_type: 'permission_prompt', message: 'An agent asks' });
    hook(missed, 'PostToolUse', { ...tool, tool_use_id: 'other' });
    await sleep(5000);
    check('V19', 'the open prompt stays', (await session(missed.name)).state === 'needs_you');
    await api(laptop, `/api/chats/${missed.name}/term`, { method: 'POST', body: { t: 'key', v: '1' } });
    hook(missed, 'PostToolUse', { ...tool, tool_use_id: 'asked' });
    check('V19', 'the answered one clears', await stateIs(missed, 'idle'), (await session(missed.name)).state);
  });

  await step('V20', async () => {
    hook(agents, 'SubagentStart', { agent_id: 'a1' });
    hook(agents, 'Notification', { notification_type: 'permission_prompt', message: 'An agent asks' });
    sim(agents, { screen: 'pane', pane: fixture('agents-viewed-v2.1.346.txt') });
    await sleep(6000);
    check('V20', 'a chat viewed through an agent keeps its question', (await session(agents.name)).state === 'needs_you');
    sim(agents, { screen: 'idle', agents: true });
    check('V20', 'back on main with the input box: cleared', await stateIs(agents, 'idle'), (await session(agents.name)).state);
    hook(agents, 'SubagentStop', { agent_id: 'a1' });
  });

  await step('V5', async () => {
    const tmux = (...args) => spawnSync(laptop.run + '/bin/tmux', args, { env: { PATH: process.env.PATH, TMUX_TMPDIR: laptop.run + '/tmux' } });
    tmux('send-keys', '-t', '=' + agents.name + ':0', '-l', 'half typed');
    await sleep(600);
    const n = sent(agents).length, r = await peerInput(agents, { text: 'must not go' });
    check('V5', 'a draft refuses the peer send', r.status === 409 && r.body.error === 'draft present' && sent(agents).length === n, r);
    for (let i = 0; i < 10; i++) tmux('send-keys', '-t', '=' + agents.name + ':0', 'BSpace');
  });

  await step('V6', async () => {
    const cmd = 'python3 tools/list_unpaid.py --older-than 30';
    const bash = '────────────────────────\n Bash command\n List unpaid\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\n ' + cmd + '\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don\'t ask again for: python3 *\n   3. No\n\n Esc to cancel · Tab to amend';
    for (const kind of ['m', 'new']) {
      const chats = {
        questions: await asked('ask-' + kind, 'Menu questions ' + kind),
        permission: await dialog('perm-' + kind, 'Permission check ' + kind, bash, { id: 'toolu_p' + kind, name: 'Bash', input: { command: cmd, description: 'List unpaid' } }),
        plan: await dialog('plan-' + kind, 'Plan approval ' + kind, fixture('dialogs/exit-plan-v2.1.317.txt'), { id: 'toolu_x' + kind, name: 'ExitPlanMode', input: { plan: 'Rename the sample file.' } }),
        unknown: await dialog('odd-' + kind, 'Odd dialog ' + kind, '────────────────────────\n Pick a colour with the arrows\n\n   ( ) red   (•) green\n\n press enter when done\n'),
      };
      for (const [what, chat] of Object.entries(chats)) {
        const id = what === 'unknown' ? 'V9' : 'V6', page = await open(mini.URL + pageOf(kind));
        const row = kind === 'm' ? rowM(page, chat) : rowN(page, chat);
        await row.waitFor({ timeout: 20000 }); await row.tap();
        const link = page.locator(kind === 'm' ? '#fleetPending .peer-link' : '.ask a.btn').first();
        await link.waitFor({ timeout: 15000 });
        check(id, `${kind} ${what}: says Answer on laptop`, (await link.innerText()) === 'Answer on laptop', await link.innerText());
        if (kind === 'm') check(id, `${kind} ${what}: Open on laptop is always there`, await page.locator('#threadPeer .peer-link').isVisible());
        await snap(page, `v06-mini-${kind}-${what}`);
        await link.tap();
        await page.waitForURL(url => url.href.startsWith(laptop.URL));
        const title = page.locator(kind === 'm' ? '#fleetTitle' : '[data-part="title"]');
        await title.waitFor({ timeout: 15000 });
        check(id, `${kind} ${what}: lands in the right chat`, (await title.innerText()).includes(chat.title), await title.innerText());
        if (what === 'questions') {
          const ask = page.locator(kind === 'm' ? '#fleetPending' : '.ask'), pickQ = (q, n) => kind === 'm' ? ask.locator('.approve').nth(q).locator('.option-row').nth(n).tap() : ask.locator('fieldset').nth(q).locator('.opt').nth(n).tap();
          await page.locator(kind === 'm' ? '#fleetPending .ask' : '.ask fieldset').first().waitFor({ timeout: 15000 });
          await pickQ(0, 1); await pickQ(1, 0); await pickQ(1, 2);
          await page.locator(kind === 'm' ? '[data-action="ask-other"]' : '[data-ck="other"]').last().tap();
          await page.fill('.ask-text', 'Gamma zeta');
          await snap(page, `v06-laptop-${kind}-${what}`);
          await page.tap(kind === 'm' ? '.ask-send' : '[data-ck="send-answers"]');
          await until(() => lines(chat, '.keys').endsWith('\r1'), 20000);
          check(id, `${kind} several questions, multi-select and a typed answer reach the pane once`, lines(chat, '.keys') === '213\t3Gamma zeta\r1', lines(chat, '.keys'));
        } else if (what === 'unknown') {
          const terminal = page.locator(kind === 'm' ? '#fleetPending [data-free-text]' : '.ask a[href$="/terminal"]');
          await terminal.waitFor({ timeout: 15000 });
          await snap(page, `v09-laptop-${kind}-card`);
          await terminal.tap();
          const key = label => page.locator(kind === 'm' ? `[data-fleet-action="key"][data-v="${label}"]` : `[data-term-key="${label}"]`);
          await key('Right').waitFor();
          await key('Right').tap(); await key('2').tap();
          await until(() => lines(chat, '.keys').endsWith('2'));
          await snap(page, `v09-laptop-${kind}-keys`);
          check('V9', `${kind}: arrows and digits reach the pane`, lines(chat, '.keys') === '\x1b[C2' || lines(chat, '.keys') === '\x1bOC2', lines(chat, '.keys'));
        } else {
          const screen = kind === 'm' && what === 'plan', button = screen ? page.locator('#fleetPending [data-free-text]') : kind === 'm' ? page.locator('#fleetPending .option-row').first() : page.locator('[data-ck="answer"], .ask a[href$="/terminal"]').first();
          await button.waitFor({ timeout: 15000 });
          await snap(page, `v06-laptop-${kind}-${what}`);
          await button.tap();
          if (screen) await page.tap('[data-fleet-action="key"][data-v="1"]');
          if (kind === 'new' && /terminal/.test(page.url())) await page.tap('[data-term-key="1"]');
          await until(() => lines(chat, '.keys'));
          check(id, `${kind} ${what}: the approving key reaches the pane once`, /^1\r?$/.test(lines(chat, '.keys')), lines(chat, '.keys'));
        }
        await page.context().close();
      }
    }
    for (const height of [844, 664]) for (const via of ['own', 'link']) {
      const name = `plan ${via} ${height}`, chat = await dialog(`plan-${via}-${height}`, 'Plan ' + via + ' ' + height, fixture('dialogs/exit-plan-v2.1.317.txt'), { id: `toolu_${via}${height}`, name: 'ExitPlanMode', input: { plan: 'Rename the sample file.' } });
      const page = await open(via === 'own' ? laptop.URL + '/m' : mini.URL + '/m', { ...phone, viewport: { width: 390, height } });
      const row = via === 'own' ? page.locator(`.chat-row[id*="${chat.name}"], .chat-row:has-text("${chat.title}")`).first() : rowM(page, chat);
      await row.waitFor({ timeout: 20000 }); await row.tap();
      if (via === 'link') { await page.locator('#fleetPending .peer-link').first().tap(); await page.waitForURL(url => url.href.startsWith(laptop.URL)); }
      const toScreen = page.locator('#fleetPending [data-free-text]');
      await toScreen.waitFor({ timeout: 15000 });
      check('V40', name + ': Yes stays hidden, the screen is one tap away', /Yes is hidden/.test(await page.innerText('#fleetPending')) && await page.locator('#fleetPending .option-row', { hasText: 'Yes' }).count() === 0, await page.innerText('#fleetPending'));
      await snap(page, `v40-${via}-${height}-card`);
      await toScreen.tap();
      await page.locator('#fleetScreen', { hasText: 'Yes, auto-accept edits' }).waitFor({ timeout: 10000 }); await sleep(3500);
      check('V40', name + ': the keys hint stays', /use the keys under it/.test(await page.innerText('#fleetHint')));
      await snap(page, `v40-${via}-${height}-screen`);
      await page.tap('[data-fleet-action="key"][data-v="1"]');
      await until(() => lines(chat, '.keys')); await sleep(800);
      check('V40', name + ': the approving key arrives once', lines(chat, '.keys') === '1', lines(chat, '.keys'));
      check('V40', name + ': the card clears', await until(async () => !(await page.locator('#fleetPending').textContent()).trim(), 15000), await page.locator('#fleetPending').textContent());
      await page.context().close();
    }
    const page = await open(mini.URL + '/', desk);
    await rowN(page, agents).click();
    await page.locator('.banner a').waitFor();
    await snap(page, 'v06-mini-new-desktop');
    await page.keyboard.press('Tab');
    check('V14', 'the link takes keyboard focus', await page.evaluate(() => { const a = document.querySelector('.banner a'); a.focus(); return document.activeElement === a; }));
    await page.context().close();
  });

  await step('V41', async () => {
    const chat = await live('long', 'Long messages');
    for (const [kind, hash, input, send, note] of [['m', '/m#chat=/', '#fleetInput', '[data-fleet-action="send"]', '#fleetNotice'], ['new', '/#/chats/', '.composer textarea', '.send[aria-label="Send"]', '.composer [data-error]']]) {
      const page = await open(laptop.URL + hash + chat.name);
      await page.waitForSelector(input);
      for (const [text, count] of [['a'.repeat(4001), '4,001'], ['a'.repeat(5000), '5,000'], ['ا'.repeat(4001), '4,001'], ['😀'.repeat(2001), '4,002']]) {
        const n = sent(chat).length;
        await page.fill(input, text); await page.tap(send); await sleep(700);
        check('V41', `${kind}: ${count} of ${text.slice(0, 2)} is refused, kept and not sent`, (await page.innerText(note)).includes(`Too long: ${count} of 4,000 characters.`) && await page.inputValue(input) === text && sent(chat).length === n, await page.innerText(note));
      }
      await snap(page, `v41-${kind}-too-long`);
      await page.context().close();
      // A chat each: the stand-in prints every message whole, and a few of these are taller than its pane.
      for (const [name, text] of [['latin', 'b'.repeat(4000)], ['arabic', 'ا'.repeat(4000)], ['emoji', '😀'.repeat(2000)]]) {
        const fresh = await live(`long-${kind}-${name}`, `Long ${name} ${kind}`);
        hook(fresh, 'UserPromptSubmit', { prompt: 'go' }); hook(fresh, 'Stop');
        const own = await open(laptop.URL + hash + fresh.name);
        await own.waitForSelector(input); await own.waitForSelector(send); await own.fill(input, text); await own.tap(send);
        await settled(fresh, 1);
        check('V41', `${kind}: 4,000 ${name} arrives whole, once`, sent(fresh).length === 1 && sent(fresh)[0] === text, [sent(fresh).length, sent(fresh)[0]?.length, await own.innerText(note)]);
        await own.context().close();
      }
    }
  });

  const names = async mac => (await api(mac, '/api/chats')).body.map(c => c.name);
  await step('V7', async () => {
    for (const kind of ['m', 'new']) {
      const page = await open(mini.URL + (kind === 'm' ? '/m#new-chat' : '/#/new'));
      const link = page.locator(kind === 'm' ? '#mMacs a' : '.macs a.mac');
      await link.waitFor({ timeout: 15000 }); await sleep(400);
      check('V7', kind + ': the Mac choice comes first', await page.evaluate(sel => document.querySelector(sel[0]).getBoundingClientRect().top < document.querySelector(sel[1]).getBoundingClientRect().top, kind === 'm' ? ['#mMacs', '#mProvider'] : ['.macs', '#nc-prompt']));
      await snap(page, `v07-mini-${kind}-newchat`);
      await link.tap();
      await page.waitForURL(url => url.href.startsWith(laptop.URL));
      const prompt = kind === 'm' ? '#mPrompt' : '#nc-prompt', dir = folder(laptop, 'made-' + kind);
      await page.waitForSelector(prompt, { state: 'visible' });
      const before = await names(laptop);
      await page.fill(prompt, 'Sort the sample list'); await page.fill(kind === 'm' ? '#mCwd' : '#nc-cwd', dir);
      await snap(page, `v07-laptop-${kind}-newchat`);
      await page.tap(kind === 'm' ? '#startChat' : 'form [type="submit"]');
      await page.waitForSelector(kind === 'm' ? '#fleetPanel #fleetTitle' : '.thread [data-part="title"]', { timeout: 30000 });
      const added = (await names(laptop)).filter(n => !before.includes(n));
      check('V7', kind + ': one chat on the laptop, opened', added.length === 1 && page.url().startsWith(laptop.URL), added);
      await until(() => sent({ dir }).length);
      check('V7', kind + ': its first message arrived once', JSON.stringify(sent({ dir })) === '["Sort the sample list"]', sent({ dir }));
      await snap(page, `v07-laptop-${kind}-opened`);
      await page.context().close();

      const here = await open(mini.URL + (kind === 'm' ? '/m#new-chat' : '/#/new')), mdir = folder(mini, 'here-' + kind);
      await here.waitForSelector(prompt, { state: 'visible' });
      await here.fill(prompt, 'Stay on the mini'); await here.fill(kind === 'm' ? '#mCwd' : '#nc-cwd', mdir);
      await here.tap(kind === 'm' ? '#startChat' : 'form [type="submit"]');
      await here.waitForSelector(kind === 'm' ? '#fleetPanel #fleetTitle' : '.thread [data-part="title"]', { timeout: 30000 });
      await until(() => sent({ dir: mdir }).length);
      check('V7', kind + ': the mini still starts its own chat', here.url().startsWith(mini.URL) && sent({ dir: mdir }).length === 1);
      await here.context().close();
    }
  });

  await step('V8', async () => {
    const pane = '─'.repeat(40) + '\n Pick a theme\n ❯ 1. Dark\n   2. Light\n enter to confirm · esc to cancel\n';
    for (const kind of ['m', 'new']) {
      const dir = folder(laptop, 'startup-' + kind), before = await names(laptop);
      fs.writeFileSync(dir + '/.sim.json', JSON.stringify({ screen: 'pane', pane, then: { screen: 'idle' } }));
      const page = await open(laptop.URL + (kind === 'm' ? '/m#new-chat' : '/#/new'));
      await page.waitForSelector(kind === 'm' ? '#mPrompt' : '#nc-prompt', { state: 'visible' });
      await page.fill(kind === 'm' ? '#mPrompt' : '#nc-prompt', 'Make the sample report'); await page.fill(kind === 'm' ? '#mCwd' : '#nc-cwd', dir);
      const tapped = Date.now();
      await page.tap(kind === 'm' ? '#startChat' : 'form [type="submit"]');
      const way = page.locator(kind === 'm' ? '#fleetPending [data-free-text]' : '.ask a[href$="/terminal"]');
      await way.waitFor({ timeout: 30000 });
      const ms = Date.now() - tapped;
      check('V8', `${kind}: answerable after ${ms} ms`, ms <= 10000, ms);
      await snap(page, `v08-laptop-${kind}-question`);
      await way.tap();
      const enter = page.locator(kind === 'm' ? '[data-fleet-action="key"][data-v="Enter"]' : '[data-term-key="Enter"]');
      await enter.waitFor(); await snap(page, `v08-laptop-${kind}-keys`); await enter.tap();
      await until(() => sent({ dir }).length, 20000); await sleep(1500);
      check('V8', kind + ': the first message arrives once', JSON.stringify(sent({ dir })) === '["Make the sample report"]', sent({ dir }));
      check('V8', kind + ': one chat', (await names(laptop)).filter(n => !before.includes(n)).length === 1);
      await snap(page, `v08-laptop-${kind}-after`);
      await page.context().close();
    }
  });

  await step('V12', async () => {
    for (const action of ['answers', 'keys', 'term']) check('V12', `/${action} is not forwarded`, (await api(mini, `/api/peers/laptop/chats/${agents.name}/${action}`, { method: 'POST', body: { key: 'Enter' } })).status === 403);
  });

  await step('V10', async () => {
    const plain = async (kind, strip) => {
      const context = await browser.newContext(phone), page = await context.newPage();
      page.on('pageerror', e => errors.push(e.message));
      if (strip) for (const route of ['**/api/fleet*', '**/api/peers']) await page.route(route, async r => { const response = await r.fetch(), body = await response.json(); for (const row of body.hosts || body.peers || []) delete row.pageUrl; await r.fulfill({ response, json: body }); });
      await page.goto(mini.URL + pageOf(kind));
      const row = kind === 'm' ? rowM(page, agents) : rowN(page, agents);
      await row.waitFor({ timeout: 20000 }); await row.tap(); await sleep(1200);
      return page;
    };
    for (const kind of ['m', 'new']) {
      const page = await plain(kind, true);
      check('V10', kind + ': no page origin, no link', await page.locator('.peer-link, .banner a').count() === 0);
      await snap(page, `v10-mini-${kind}-no-page`); await page.context().close();
      const alone = await open(laptop.URL + (kind === 'm' ? '/m#new-chat' : '/#/new'));
      await sleep(1500);
      check('V10', kind + ': no peers, no other Mac offered', await alone.locator(kind === 'm' ? '#mMacs a' : '.macs a').count() === 0 && (kind !== 'm' || !await alone.locator('#mMacs').isVisible()));
      await snap(alone, `v10-laptop-${kind}-no-peers`); await alone.context().close();
    }
    const identity = spawnSync('/bin/ps', ['-o', 'lstart=', '-o', 'command=', '-p', laptop.SERVER_PID], { encoding: 'utf8' }).stdout.trim();
    if (!identity || identity !== fs.readFileSync(laptopRun + '/server.identity', 'utf8').trim()) throw new Error('pid ' + laptop.SERVER_PID + ' is not the server this run started');
    const away = await live('away', 'Asleep'), WENT = /laptop went offline\. Your text is kept\. Check the chat before you send it again\./;
    const queued = async () => (await api(mini, '/api/peers/queue')).body.items.filter(item => item.chat === away.name && !['delivered', 'cancelled'].includes(item.status)).length;
    hook(away, 'UserPromptSubmit', { prompt: 'go' }); hook(away, 'Stop');
    await until(async () => (await api(mini, '/api/fleet')).body.chats?.some(c => c.name === away.name), 20000);
    let waiting;
    process.kill(Number(laptop.SERVER_PID), 'SIGSTOP');
    try {
      await until(async () => (await api(mini, '/api/fleet')).body.hosts.find(h => h.alias === 'laptop').status === 'offline', 40000);
      for (const kind of ['m', 'new']) {
        const page = await plain(kind);
        const text = await page.innerText(kind === 'm' ? '#threadPeer' : '.banner');
        check('V10', kind + ': says it may be asleep and keeps the link', /laptop is offline\. It may be asleep\./.test(text) && /Open on laptop/.test(text), text);
        await snap(page, `v10-mini-${kind}-offline`); await page.context().close();
      }
      waiting = await open(mini.URL + '/m');
      await rowM(waiting, away).waitFor({ timeout: 20000 }); await rowM(waiting, away).tap();
      await waiting.locator('#threadMessages', { hasText: 'Could not read' }).waitFor({ timeout: 25000 });
      check('V43', 'the page promises no queue', /Could not read this chat\. laptop is offline\. It may be asleep\./.test(await waiting.innerText('#threadMessages')) && !/queue/i.test(await waiting.innerText('#fleetPanel')), await waiting.innerText('#fleetPanel'));
      await waiting.fill('#fleetInput', 'when you are back'); await waiting.tap('[data-fleet-action="send"]');
      check('V43', 'the refusal keeps the text and offers no resend', await until(async () => WENT.test(await waiting.innerText('#fleetNotice')), 20000) && await waiting.locator('[data-fleet-action="queue-send"]').count() === 0 && await waiting.inputValue('#fleetInput') === 'when you are back', await waiting.innerText('#fleetNotice'));
      check('V43', 'nothing is queued', await queued() === 0);
      await snap(waiting, 'v43-mini-m-offline');
      const form = await open(mini.URL + '/m#new-chat'); await form.locator('#mMacs a').waitFor({ timeout: 15000 }); await sleep(3500);
      check('V10', 'New chat says it may be asleep', /asleep/.test(await form.innerText('#mMacs')), await form.innerText('#mMacs'));
      await snap(form, 'v10-mini-m-newchat-offline'); await form.context().close();
    } finally { process.kill(Number(laptop.SERVER_PID), 'SIGCONT'); }
    await until(async () => (await api(mini, '/api/fleet')).body.hosts.find(h => h.alias === 'laptop').status === 'online', 60000); await sleep(10000);
    check('V43', 'nothing arrives by itself after the laptop is back', sent(away).length === 0 && await queued() === 0, sent(away));
    await waiting.tap('[data-fleet-action="send"]');
    await settled(away, 1); await sleep(2000);
    check('V43', 'sending again arrives once', JSON.stringify(sent(away)) === '["when you are back"]', [sent(away), await waiting.innerText('#fleetNotice')]);
    // The message is delivered, then its answer is lost.
    await waiting.route('**/api/peers/laptop/chats/*/input', async r => { await r.fetch(); await r.fulfill({ status: 503, json: { error: 'laptop offline', host: 'laptop' } }); });
    await waiting.fill('#fleetInput', 'only once please'); await waiting.tap('[data-fleet-action="send"]');
    check('V43', 'a lost answer says to check first and offers no resend', await until(async () => WENT.test(await waiting.innerText('#fleetNotice')), 20000) && await waiting.locator('[data-fleet-action="queue-send"]').count() === 0 && await waiting.inputValue('#fleetInput') === 'only once please', await waiting.innerText('#fleetNotice'));
    await sleep(3000);
    check('V43', 'that message arrived once', JSON.stringify(sent(away)) === '["when you are back","only once please"]' && await queued() === 0, sent(away));
    await snap(waiting, 'v43-mini-m-lost-answer'); await waiting.context().close();
  });

  check('V14', 'no page errors', errors.length === 0, errors);
  await browser.close();
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 1));
  const failed = Object.entries(result).flatMap(([id, list]) => list.filter(c => !c.ok).map(c => id + ' ' + c.name));
  console.log(failed.length ? 'FAILED: ' + failed.join('; ') : 'ALL PASS');
  process.exit(failed.length ? 1 : 0);
})();
