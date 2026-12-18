'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ckPage, El } = require('./_ck-page.js');
const { html: mobile } = require('./_mobile-page.js');

function form(values) {
  const fields = Object.fromEntries(Object.entries(values).map(([k, v]) => [`[name="${k}"]`, typeof v === 'boolean' ? new El({ checked: v }) : new El({ value: v })]));
  const start = new El();
  return Object.assign(new El({ children: { ...fields, '[type="submit"]': start } }), { reset() { this.wasReset = true; } });
}
const values = { title: '', prompt: 'Write the captions', cwd: '/w/site', provider: 'claude', model: 'sonnet', effort: 'high', ultracode: false, safe: true };

test('posts the same body shape as mobile.html', async () => {
  const page = ckPage({ respond: () => ({ status: 201, body: { name: 'ck-new1' } }) });
  const mobileKeys = [.../const body=\{([^}]*)\};/.exec(mobile.slice(mobile.indexOf('async function createChat')))[1].matchAll(/(\w+):/g)].map(m => m[1]);
  const body = JSON.parse(JSON.stringify(page.ctx.CkNewChat.body(form({ ...values, title: 'Captions' }))));
  assert.deepEqual(Object.keys(body), mobileKeys);
  assert.deepEqual(body, { title: 'Captions', prompt: 'Write the captions', cwd: '/w/site', provider: 'claude', model: 'sonnet', effort: 'high', ultracode: false, profile: 'nondev' });
  const empty = JSON.parse(JSON.stringify(page.ctx.CkNewChat.body(form({ ...values, cwd: ' ', safe: false }))));
  assert.equal('title' in empty || 'cwd' in empty, false);
  assert.equal(empty.profile, 'dev');
});

test('prompt over 4,096 bytes is blocked before sending', async () => {
  const page = ckPage({ respond: () => ({ status: 201, body: { name: 'ck-x' } }) });
  const error = new El();
  await page.ctx.CkNewChat.submit(form({ ...values, prompt: 'é'.repeat(2049) }), error);
  assert.deepEqual(page.fetches, []);
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /too long \(4,098 bytes; the limit is 4,096\)/);
  await page.ctx.CkNewChat.submit(form({ ...values, prompt: 'a'.repeat(4096) }), error);
  assert.equal(page.fetches.filter(f => f.options.method === 'POST').length, 1);
});

test('success routes to #/chats/<new name>', async () => {
  const page = ckPage({ respond: () => ({ status: 201, body: { name: 'ck-new1' } }) });
  const f = form(values), error = new El();
  await page.ctx.CkNewChat.submit(f, error);
  assert.equal(page.fetches[0].url, '/api/chats');
  assert.equal(page.fetches[0].options.method, 'POST');
  assert.equal(page.ctx.location.hash, '#/chats/ck-new1');
  assert.ok(f.wasReset);
  assert.equal(error.hidden, true);
});

test('a failed start keeps the form and says why', async () => {
  const page = ckPage({ respond: () => ({ status: 400, body: { error: 'invalid effort' } }) });
  const f = form(values), error = new El();
  await page.ctx.CkNewChat.submit(f, error);
  assert.equal(page.ctx.location.hash, '');
  assert.equal(f.wasReset, undefined);
  assert.equal(error.textContent, 'invalid effort');
});

// mount() over named elements; a <select> takes its value from the option marked selected.
function mounted(page) {
  const on = () => { const l = {}; return { addEventListener: (type, fn) => { (l[type] ||= []).push(fn); }, fire: (type, event = {}) => (l[type] || []).forEach(fn => fn(event)) }; };
  const els = {};
  const form = { ...on(), querySelector: sel => (els[sel] ||= Object.assign(new El(), on())), querySelectorAll: () => [] };
  for (const name of ['model', 'effort']) {
    const select = form.querySelector(`[name="${name}"]`);
    Object.defineProperty(select, 'innerHTML', { set(html) { this.value = (/value="([^"]*)" selected/.exec(html) || /value="([^"]*)"/.exec(html))[1]; } });
  }
  page.ctx.CkNewChat.mount({ querySelector: () => form });
  return {
    value: name => els[`[name="${name}"]`].value,
    change(name, value) { const target = els[`[name="${name}"]`]; if (value !== undefined) target.value = value; target.fire('change'); form.fire('change', { target: { matches: sel => sel.includes(`[name="${name}"]`) } }); },
    ultra: () => els['[name="ultracode"]'].checked,
    tickUltra() { els['[name="ultracode"]'].checked = true; this.change('ultracode'); },
    agent(id) { form.fire('click', { target: { closest: () => ({ dataset: { agent: id } }) } }); },
  };
}
const catalog = {
  claude: { models: [{ id: 'sonnet' }, { id: 'opus' }], default: 'opus', efforts: ['medium', 'high'] },
  codex: { models: [{ id: 'gpt-6-astra' }, { id: 'gpt-6.3-astra' }], default: 'gpt-6.3-astra', efforts: ['medium', 'high'] },
  ollama: { models: [{ id: 'qwen:32b' }, { id: 'qwen:7b' }], default: 'qwen:32b', efforts: [] },
  agy: { models: [{ id: 'antigravity' }, { id: 'gemini-low' }], default: 'antigravity', efforts: [] },
};
const serving = saved => ckPage({ respond: url => (url === '/api/models' ? catalog : saved) });

for (const [provider, model] of [['ollama', 'qwen:7b'], ['agy', 'gemini-low']]) {
  test(`editing another field while the lists load keeps the remembered ${provider} model`, async () => {
    for (const field of ['ultracode', 'safe', 'effort']) {
      const page = serving({ provider, model, effort: 'medium' });
      mounted(page); await page.flush();
      page.hold(true);
      const form = mounted(page);
      assert.equal(form.value('model'), model);
      form.change(field);
      await page.flush(); await page.release();
      assert.equal(form.value('model'), model, field);
    }
  });
}

test('Ultra clicked before the remembered settings first arrive keeps the click and still restores them', async () => {
  const page = serving({ provider: 'ollama', model: 'qwen:7b', effort: 'medium', ultracode: false });
  page.hold(true);
  const form = mounted(page);
  form.tickUltra();
  await page.flush(); await page.release();
  assert.deepEqual([form.value('provider'), form.value('model'), form.ultra()], ['ollama', 'qwen:7b', true]);
});

test('while the lists load: an unpicked Claude or Codex model moves to the live default, a picked one stays', async () => {
  for (const [agent, builtIn, live] of [['claude', 'opus', 'opus'], ['codex', 'gpt-6-astra', 'gpt-6.3-astra']]) {
    const page = serving({ provider: 'ollama', model: 'qwen:7b' });
    page.hold(true);
    const form = mounted(page);
    form.agent(agent); form.change('ultracode');
    assert.equal(form.value('model'), builtIn);
    await page.flush(); await page.release();
    assert.equal(form.value('model'), live);
  }
  const page = serving({});
  page.hold(true);
  const form = mounted(page);
  form.change('model', 'sonnet');
  await page.flush(); await page.release();
  assert.equal(form.value('model'), 'sonnet');
});

test('a configured effort the model does not list gives way to the model\'s own default', async () => {
  const codex = { models: [{ id: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }], default: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high'], defaultEffort: 'ultra' };
  const page = ckPage({ respond: url => (url === '/api/models' ? { ...catalog, codex } : {}) });
  const form = mounted(page);
  await page.flush();
  form.agent('codex');
  assert.equal(form.value('effort'), 'high');
});

// Each edit is made while the lists still load; the built-in lists show medium until the live ones arrive.
const levels = { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' };
const leveled = { ...catalog, claude: { ...catalog.claude, ...levels }, codex: { models: [{ id: 'gpt-6.3-astra', ...levels }, { id: 'gpt-6-astra', ...levels }], default: 'gpt-6.3-astra', ...levels } };
for (const [name, saved, edit, want] of [
  ['an agent click takes the live default effort', { provider: 'claude', effort: 'low' }, f => f.agent('codex'), ['codex', 'gpt-6.3-astra', 'high']],
  ['clicking the remembered agent too, as it does once loaded', { provider: 'codex', effort: 'low' }, f => f.agent('codex'), ['codex', 'gpt-6.3-astra', 'high']],
  ['a picked effort is kept', { provider: 'claude', effort: 'low' }, f => { f.agent('codex'); f.change('effort', 'medium'); }, ['codex', 'gpt-6.3-astra', 'medium']],
  ['an agent click after it drops the picked effort', { provider: 'claude', effort: 'low' }, f => { f.change('effort', 'medium'); f.agent('codex'); }, ['codex', 'gpt-6.3-astra', 'high']],
  ['a model change after it drops the picked effort', { provider: 'claude', effort: 'low' }, f => { f.change('effort', 'medium'); f.change('model', 'sonnet'); }, ['claude', 'sonnet', 'high']],
  ['Safe mode only keeps the remembered effort', { provider: 'claude', effort: 'low' }, f => f.change('safe'), ['claude', 'opus', 'low']],
]) {
  test('edits before the lists arrive: ' + name, async () => {
    const page = ckPage({ respond: url => (url === '/api/models' ? leveled : saved) });
    page.hold(true);
    const form = mounted(page);
    edit(form);
    await page.flush(); await page.release();
    assert.deepEqual(['provider', 'model', 'effort'].map(form.value), want);
  });
}
