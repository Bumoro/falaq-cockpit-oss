// live-models-ui.test.js — behavioural checks of the /live and /m model-picker glue, run in a vm with
// the page's own function sources (extracted by name) and a stub DOM.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = f => fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'src', f), 'utf8');
function fnSource(html, name) {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing function ' + name);
  let i = html.indexOf('{', start), depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error('unbalanced ' + name);
}
function el(value = '') { return { value, style: {}, innerHTML: '', title: '' }; }

function panelCtx() {
  const html = read('live.html');
  const els = { pModel: el(), pEffort: el() };
  const ctx = {
    document: { getElementById: id => els[id] },
    chatsCache: [], openChat: null, panelProviderHint: {}, panelSwitchFor: null,
    modelOptionsHtml: () => '<option value="opus">Opus</option>', catalogTitle: () => 't', modelEfforts: () => ['low'], esc: s => s,
  };
  vm.createContext(ctx);
  vm.runInContext(fnSource(html, 'openChatProvider') + '\n' + fnSource(html, 'syncPanelModelSwitch'), ctx);
  return { ctx, els, html };
}

test('/live panel model switch: hidden for a just-created codex/agy chat and for unknown providers', () => {
  const { ctx, els, html } = panelCtx();
  // createChat passes the provider into openPanel, which records it for the not-yet-listed chat
  assert.match(html, /openPanel\(chat\.name,chat\.provider\|\|body\.provider\)/);
  assert.match(html, /function openPanel\(name,provider\)\{[^}]*if\(provider\)panelProviderHint\[name\]=provider;/);
  ctx.openChat = 'ck-new';
  ctx.panelProviderHint['ck-new'] = 'codex';
  ctx.syncPanelModelSwitch();
  assert.equal(els.pModel.style.display, 'none');
  assert.equal(els.pEffort.style.display, 'none');
  // unknown provider (not in chatsCache, no hint) → hidden, never assumed claude
  ctx.openChat = 'ck-mystery';
  ctx.syncPanelModelSwitch();
  assert.equal(els.pModel.style.display, 'none');
  // claude hint → shown
  ctx.openChat = 'ck-claude';
  ctx.panelProviderHint['ck-claude'] = 'claude';
  ctx.syncPanelModelSwitch();
  assert.equal(els.pModel.style.display, '');
  // once tick() lists the chat, chatsCache wins (agy → hidden; legacy no-provider row → claude)
  ctx.chatsCache = [{ name: 'ck-claude', provider: 'agy' }, { name: 'ck-old' }];
  ctx.syncPanelModelSwitch();
  assert.equal(els.pModel.style.display, 'none');
  ctx.openChat = 'ck-old';
  ctx.syncPanelModelSwitch();
  assert.equal(els.pModel.style.display, '');
  // tick() re-syncs when the known provider for the open chat changes
  assert.match(html, /chatsCache=chats;\s*if\(openChat&&panelSwitchFor!==openChat\+'\|'\+openChatProvider\(\)\)syncPanelModelSwitch\(\);/);
});

for (const [page, openFn] of [['live.html', 'modalOpen'], ['mobile.html', 'sheetOpen']]) {
  const html = read(page);
  // The page's own picker functions over plain elements; `catalog` null = its built-in fallback list.
  function newChatForm(defaults) {
    const els = Object.fromEntries(['mProvider', 'mModel', 'mEffort', 'mSafe', 'mUltra'].map(id => [id, el()]));
    const ctx = { document: { getElementById: id => els[id] }, esc: s => s, modelCatalog: null, openChat: null,
      newChatDefaults: defaults, newChatTouched: false, newChatModelPicked: false, [openFn]: () => true };
    vm.createContext(ctx);
    const listeners = [...html.matchAll(/^document\.getElementById\('(mProvider|mModel|mEffort)'\)\.addEventListener\('change',(.*)\);$/gm)];
    assert.equal(listeners.length, 3);
    vm.runInContext([html.slice(html.indexOf('const FALLBACK_MODEL_CATALOG='), html.indexOf('let modelCatalog=')),
      ...['providerCatalog', 'catalogModel', 'modelEfforts', 'modelGroupLabel', 'modelOptionsHtml', 'pickModel', 'catalogTitle', 'setModelEfforts',
        'savedModel', 'setNewChatProvider', 'applyNewChatDefaults', 'onModelsLoaded'].map(name => fnSource(html, name)),
      ...listeners.map(([, id, fn]) => `on_${id}=${fn};`)].join('\n'), ctx);
    ctx.applyNewChatDefaults();
    return {
      change(id, value) { els[id].value = value; ctx['on_' + id]({ target: els[id] }); },
      load(catalog) { ctx.modelCatalog = catalog; ctx.onModelsLoaded(); },
      picks: () => [els.mProvider.value, els.mModel.value, els.mEffort.value],
    };
  }
  const live = {
    claude: { models: [{ id: 'opus' }, { id: 'haiku' }], default: 'opus', efforts: ['minimal', 'medium', 'high'] },
    codex: { models: [{ id: 'gpt-6-astra' }, { id: 'gpt-6.3-astra' }], default: 'gpt-6.3-astra', efforts: ['minimal', 'medium', 'high'] },
    ollama: { models: [{ id: 'qwen:32b' }, { id: 'qwen:7b' }], default: 'qwen:32b', efforts: [] },
  };

  test(`${page}: the live catalog moves an unpicked model to its default and keeps a picked one`, () => {
    const form = newChatForm({ provider: 'codex', effort: 'high' });
    assert.deepEqual(form.picks(), ['codex', 'gpt-6-astra', 'high']);
    form.load(live);
    assert.deepEqual(form.picks(), ['codex', 'gpt-6.3-astra', 'high']);
    form.change('mModel', 'gpt-6-astra');
    form.load(live);
    assert.deepEqual(form.picks(), ['codex', 'gpt-6-astra', 'high']);
    form.change('mProvider', 'claude');
    form.load(live);
    assert.equal(form.picks()[1], 'opus');
  });

  test(`${page}: a saved effort only the live catalog knows is restored unless the user changed something`, () => {
    for (const [provider, model] of [['claude', 'opus'], ['codex', 'gpt-6.3-astra']]) {
      const form = newChatForm({ provider, effort: 'minimal' });
      assert.equal(form.picks()[2], 'medium');
      form.load(live);
      assert.deepEqual(form.picks(), [provider, model, 'minimal']);
      const edited = newChatForm({ provider, effort: 'minimal' });
      edited.change('mEffort', 'high');
      edited.load(live);
      assert.deepEqual(edited.picks(), [provider, model, 'high']);
    }
  });

  test(`${page}: changing the agent before the live catalog arrives ends where a later change does`, () => {
    const levels = { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' };
    const leveled = { claude: { models: [{ id: 'opus', ...levels }], default: 'opus', ...levels }, codex: { models: [{ id: 'gpt-6.3-astra', ...levels }], default: 'gpt-6.3-astra', ...levels } };
    for (const effort of [undefined, 'low', 'medium', 'high']) {
      const early = newChatForm({ provider: 'claude', effort }), late = newChatForm({ provider: 'claude', effort });
      early.change('mProvider', 'codex'); early.load(leveled);
      late.load(leveled); late.change('mProvider', 'codex');
      assert.deepEqual(early.picks(), late.picks(), String(effort));
    }
  });

  test(`${page}: a remembered Ollama model survives other edits and a switch away and back`, () => {
    const form = newChatForm({ provider: 'ollama', model: 'qwen:7b', effort: 'medium' });
    form.change('mEffort', 'medium');
    form.load(live);
    assert.equal(form.picks()[1], 'qwen:7b');
    form.change('mProvider', 'codex');
    assert.equal(form.picks()[1], 'gpt-6.3-astra');
    form.change('mProvider', 'ollama');
    assert.equal(form.picks()[1], 'qwen:7b');
    form.change('mModel', 'qwen:32b');
    form.load(live);
    assert.equal(form.picks()[1], 'qwen:32b');
  });

  test(`${page}: opening the form resets the user's picks`, () => {
    assert.match(html, /newChatModelPicked=false;newChatTouched=false;applyNewChatDefaults\(\)/);
  });
}
