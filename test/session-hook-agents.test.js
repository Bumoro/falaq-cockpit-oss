'use strict';
// Background agents share the parent's session_id in their hook events and add an agent_id.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOOK = path.join(__dirname, '..', 'session-hook.js');
const agent = id => ({ agent_id: id, agent_type: 'general-purpose', tool_name: 'Bash' });
const running = (...ids) => ({ background_tasks: [{ type: 'shell', id: 's1' }, ...ids.map(id => ({ type: 'subagent', id }))] });
function session(t, { chat = 'ck-sample' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hook-agents-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sessions', 'sid.json'), read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const env = { ...process.env, COCKPIT_DIR: dir, CK_CHAT: chat };
  delete env.TMUX_PANE;
  const hook = (hook_event_name, fields = {}) => { execFileSync('node', [HOOK], { input: JSON.stringify({ session_id: 'sid', hook_event_name, ...fields }), env }); return read(); };
  const age = () => { const s = read(); s.lastActivityAt -= 60000; fs.writeFileSync(file, JSON.stringify(s)); };
  const ask = () => assert.equal(hook('Notification', { notification_type: 'permission_prompt', message: 'ok?' }).state, 'needs_you');
  return { dir, file, hook, age, ask };
}

test('an agent\'s tool use never changes the state of the chat, only its activity time', t => {
  const { hook, age } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' });
  assert.equal(hook('PostToolUse', agent('a1')).state, 'running', 'the main turn is still going');
  assert.equal(hook('Stop', running('a1')).state, 'idle');
  for (const event of ['PostToolUse', 'PostToolUseFailure']) {
    age();
    const s = hook(event, agent('a1'));
    assert.equal(s.state, 'idle', event);
    assert.ok(Date.now() - s.lastActivityAt < 10000);
  }
  age();
  assert.equal(hook('PostToolUse', { tool_name: 'Bash', agent_type: 'main-agent' }).state, 'running', 'agent_type alone is the main thread of an --agent session');
});

test('the main thread\'s next tool use is not throttled away by an agent\'s', t => {
  const { hook } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' }); hook('PostToolUse', { tool_name: 'Bash' }); hook('Stop'); hook('PostToolUse', agent('a1'));
  assert.equal(hook('PostToolUse', { tool_name: 'Bash' }).state, 'running');
});

test('with agents running, no hook event hides a question: the screen decides', t => {
  const { hook, ask } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' });
  hook('SubagentStart', { agent_id: 'a1' }); hook('SubagentStart', { agent_id: 'a2' });
  ask();
  for (const [event, fields] of [['PostToolUse', agent('a1')], ['PostToolUseFailure', agent('a2')], ['PostToolUse', { tool_name: 'Edit' }], ['Stop', running('a1', 'a2')],
    ['SubagentStop', { agent_id: 'a1', ...running('a1', 'a2') }], ['UserPromptSubmit', { prompt: 'a1 finished' }], ['Stop', running('a2')]]) {
    const s = hook(event, fields);
    assert.deepEqual([s.state, s.needsYou?.message], ['needs_you', 'ok?'], event);
  }
  const s = hook('Stop', running('a2'));
  assert.equal(s.finishedPromptCount, 2, 'the turns still count as finished');
});

test('Stop alone is enough to know agents run (a SubagentStart was missed)', t => {
  const { hook, ask } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' }); ask();
  assert.equal(hook('Stop', running('a1')).state, 'needs_you');
});

test('without agents, the main thread ends its own prompt as before', t => {
  const { hook, ask } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' }); ask();
  assert.equal(hook('PostToolUse', { tool_name: 'Bash' }).state, 'running');
  ask();
  assert.equal(hook('Stop', running()).state, 'idle');
  ask();
  assert.equal(hook('UserPromptSubmit', { prompt: 'more' }).state, 'running');
});

test('a session outside Cockpit has no screen to ask: an agent\'s tool use ends the prompt', t => {
  const { hook, ask } = session(t, { chat: '' });
  hook('UserPromptSubmit', { prompt: 'go' }); ask();
  assert.equal(hook('PostToolUse', agent('a1')).state, 'running');
  hook('Stop', running('a1')); ask();
  assert.equal(hook('PostToolUse', agent('a1')).state, 'idle');
});

test('endPrompt ends only the prompt that was on screen', t => {
  const { file, hook, ask } = session(t), { endPrompt } = require('../session-completions');
  hook('UserPromptSubmit', { prompt: 'go' }); hook('SubagentStart', { agent_id: 'a1' }); ask();
  const at = JSON.parse(fs.readFileSync(file, 'utf8')).needsYou.at;
  endPrompt(file, at - 1, '', 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'needs_you', 'a newer prompt stays');
  endPrompt(file, at, 'running', 1);
  assert.deepEqual([hook('PostToolUse', agent('a1')).state, JSON.parse(fs.readFileSync(file, 'utf8')).needsYou], ['running', null]);
  hook('Stop', running('a1')); ask();
  endPrompt(file, JSON.parse(fs.readFileSync(file, 'utf8')).needsYou.at, '', 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'idle', 'the main turn had finished');
  hook('UserPromptSubmit', { prompt: 'go' }); ask();
  endPrompt(file, JSON.parse(fs.readFileSync(file, 'utf8')).needsYou.at, 'idle', 2);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'idle', 'a No ends the turn without a Stop; the idle screen shows it');
});

test('the Hermes observer keeps an agent\'s open prompt through the main turn\'s Stop', t => {
  const { dir, hook, ask, file } = session(t), { HermesEvents } = require('../events-hermes');
  const observer = new HermesEvents({ stateDir: dir, policy: { chats: 'all', quietHours: null, maxPerHour: 100 } });
  const look = () => observer.observe([JSON.parse(fs.readFileSync(file, 'utf8'))], [{ name: 'ck-sample', title: 'Sample' }]);
  observer.observe([], []);
  hook('UserPromptSubmit', { prompt: 'go' }); ask(); look();
  hook('Stop', running('a1')); look();
  const types = observer.read().events.map(e => e.type);
  assert.ok(types.includes('chat.needs_you') && types.includes('chat.finished'), types.join());
  assert.ok(!types.includes('chat.cleared'), types.join());
});

test('a prompt an event may have ended is marked for a look at the screen, also after the last agent', t => {
  const { hook, ask } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' }); ask();
  assert.equal(hook('Stop', running('a1')).needsYou.held, true, 'no SubagentStart was seen');
  hook('SubagentStart', { agent_id: 'a1' }); ask();
  const s = hook('SubagentStop', { agent_id: 'a1' });
  assert.deepEqual([s.state, s.subagents, s.needsYou.held], ['needs_you', 0, true], 'the agent ended after a No');
});

test('an agent\'s tool use asks for a look at the screen when its start was missed, and is not throttled away', t => {
  const { hook, ask } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' }); hook('Stop'); ask();
  const s = hook('PostToolUse', agent('a1'));
  assert.deepEqual([s.state, s.subagents || 0, s.needsYou.held], ['needs_you', 0, true]);
  assert.equal(hook('PostToolUse', { tool_name: 'Edit' }).state, 'needs_you', 'the mark itself says agents run');
});

test('a finished turn with a visibly running screen is neither idle nor stuck: the next look decides', t => {
  const { file, hook, ask } = session(t), { endPrompt } = require('../session-completions'), read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  hook('UserPromptSubmit', { prompt: 'go' }); hook('Stop', running('a1')); ask();
  const at = read().needsYou.at;
  endPrompt(file, at, 'running', 1);
  assert.equal(read().state, 'needs_you');
  endPrompt(file, at, 'idle', 1);
  assert.equal(read().state, 'idle');
});

test('V22: a look taken before a new turn started changes nothing', t => {
  const { file, hook, ask } = session(t), { endPrompt } = require('../session-completions'), read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  hook('UserPromptSubmit', { prompt: 'go' }); hook('SubagentStart', { agent_id: 'a1' }); hook('Stop', running('a1')); ask();
  const { needsYou: { at }, promptCount } = read();
  hook('UserPromptSubmit', { prompt: 'more' });
  endPrompt(file, at, 'idle', promptCount);
  assert.equal(read().state, 'needs_you', 'the old idle screen is not this turn');
  endPrompt(file, at, 'running', read().promptCount);
  assert.equal(read().state, 'running');
});

test('V28: a finished turn on a screen with a braille spinner is not recorded as idle', t => {
  const { file, hook, ask } = session(t), { endPrompt } = require('../session-completions'), { screenState } = require('../input-policy');
  hook('UserPromptSubmit', { prompt: 'go' }); hook('Stop', running('a1')); ask();
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  endPrompt(file, s.needsYou.at, screenState('⠋ Thinking…\n\n──────\n❯ \n──────\n? for shortcuts'), s.promptCount);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'needs_you');
});

test('V27: agents reported once are remembered until an event says otherwise', t => {
  const { hook, ask } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' });
  hook('Stop', running('a1')); ask();
  let s = hook('UserPromptSubmit', { prompt: 'a wake-up' });
  assert.deepEqual([s.state, s.needsYou?.held], ['needs_you', true], 'the question stays and the screen is asked');
});

test('a repeated Stop still updates the agents report', t => {
  const { hook } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' }); hook('Stop', running());
  assert.equal(hook('Stop', running('a1')).agentsReport.running, true);
});

test('V27: a report of no agents, a new start and an end forget them', t => {
  for (const [event, fields] of [['Stop', running()], ['SubagentStop', { agent_id: 'a1', ...running('a1') }], ['SessionStart', {}], ['SessionEnd', {}]]) {
    const { hook, ask } = session(t);
    hook('UserPromptSubmit', { prompt: 'go' }); hook('Stop', running('a1'));
    hook(event, fields);
    if (event === 'SessionEnd') hook('SessionStart');
    ask();
    assert.equal(hook('UserPromptSubmit', { prompt: 'more' }).state, 'running', event);
  }
});

test('an older event never brings back an older agents report', t => {
  const { file, hook } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' }); hook('Stop', running('a1'));
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...s, agentsReport: { at: Date.now() + 60000, running: true } }));
  assert.equal(hook('SubagentStop', { agent_id: 'a1', ...running('a1') }).agentsReport.running, true, 'the file is newer than this event');
});

test('V36: an agent\'s own tool event does not turn the report off, its end does', t => {
  const { hook, age } = session(t);
  hook('UserPromptSubmit', { prompt: 'go' }); hook('Stop', running('a1'));
  age();
  assert.equal(hook('PostToolUse', { ...agent('a1'), ...running('a1') }).agentsReport.running, true);
  assert.equal(hook('SubagentStop', { agent_id: 'a1', ...running('a1') }).agentsReport.running, false);
});
