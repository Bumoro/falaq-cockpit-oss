// New chat form of /new. Posts the same body /m does and starts the chat on this Mac; another Mac has its own form.
globalThis.CkNewChat = (() => {
  'use strict';
  const { esc } = Ck;
  const MAX_PROMPT_BYTES = 4096;
  const AGENTS = [['claude', 'Claude'], ['codex', 'Codex'], ['ollama', 'Ollama'], ['agy', 'Antigravity']];
  const FALLBACK = {
    claude: { models: [{ id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }, { id: 'haiku', label: 'Haiku (fast)' }], default: 'opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    codex: { models: [{ id: 'gpt-6-astra', label: 'GPT-6 Astra' }], default: 'gpt-6-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    ollama: { models: [{ id: 'qwen2.5-coder:32b', label: 'Qwen 2.5 Coder 32B' }], default: 'qwen2.5-coder:32b', efforts: [] },
    agy: { models: [{ id: 'antigravity', label: "Default (agy's choice)" }], default: 'antigravity', efforts: [] },
  };
  let catalog = null, defaults = {};

  const provider = p => (catalog?.[p]?.models?.some(m => m?.id) ? catalog[p] : FALLBACK[p] || FALLBACK.claude);
  function efforts(p, model) {
    if (p === 'ollama' || p === 'agy') return [];
    const m = provider(p).models.find(x => x?.id === model), list = m?.efforts?.length ? m.efforts : provider(p).efforts;
    return (Array.isArray(list) ? list : []).filter(e => typeof e === 'string' && e);
  }
  function pickModel(p, wanted) {
    const c = provider(p), ids = c.models.filter(m => m?.id).map(m => m.id);
    return ids.includes(wanted) ? wanted : ids.includes(c.default) ? c.default : ids[0];
  }
  async function load() {
    const [models, saved] = await Promise.all([Ck.call('/api/models'), Ck.call('/api/new-chat-defaults')]);
    if (models.ok && models.body && typeof models.body === 'object' && !Array.isArray(models.body)) catalog = models.body;
    if (saved.ok && saved.body && typeof saved.body === 'object') defaults = saved.body;
  }

  // The request body, built exactly as /m builds it.
  function body(form) {
    const v = name => form.querySelector(`[name="${name}"]`);
    return { title: v('title').value.trim() || undefined, prompt: v('prompt').value.trim(), cwd: v('cwd').value.trim() || undefined,
      provider: v('provider').value, model: v('model').value, effort: v('effort').value, ultracode: v('ultracode').checked, profile: v('safe').checked ? 'nondev' : 'dev' };
  }
  function check(b) {
    if (!b.prompt && !b.title) return 'Say what this chat should do.';
    if (Ck.bytes(b.prompt) > MAX_PROMPT_BYTES) return `That first message is too long (${Ck.bytes(b.prompt).toLocaleString()} bytes; the limit is 4,096). Start with a shorter one and paste the rest once the chat is open.`;
    return '';
  }

  function macsHtml(fleet) {
    const hosts = fleet?.hosts?.length ? fleet.hosts : [{ alias: CkList.localMac(fleet), local: true }];
    return hosts.map(h => {
      const online = h.local || h.status === 'online', page = ckList.pageHref(h, '/new#/new');
      const note = h.local ? 'This Mac' : !page ? 'Coming next' : online ? 'Opens New chat on ' + h.alias : ckList.offlineNote(h.alias);
      const text = `<b><i class="dot${online ? '' : ' off'}"></i>${esc(h.alias)}</b><small>${esc(note)}</small>`;
      return page ? `<a class="mac" href="${esc(page)}" rel="noopener">${text}</a>`
        : `<label class="mac"><input type="radio" name="mac" value="${esc(h.alias)}"${h.local ? ' checked' : ' disabled'}>${text}</label>`;
    }).join('');
  }
  function modelOptions(p, wanted) {
    const chosen = pickModel(p, wanted);
    return provider(p).models.filter(m => m?.id).map(m => `<option value="${esc(m.id)}"${m.id === chosen ? ' selected' : ''}>${esc(m.label || m.id)}</option>`).join('');
  }
  function effortOptions(p, model, wanted) {
    const list = efforts(p, model);
    if (!list.length) return '<option value="medium">Not used by this agent</option>';
    const own = provider(p).models.find(m => m?.id === model)?.defaultEffort;
    const chosen = [wanted, provider(p).defaultEffort, own, 'medium'].find(e => e && list.includes(e)) || list[0];
    return list.map(e => `<option value="${esc(e)}"${e === chosen ? ' selected' : ''}>${esc(e)}</option>`).join('');
  }
  function syncAgent(form, p, model, effort) {
    const $ = s => form.querySelector(s);
    $('[name="provider"]').value = p;
    for (const b of form.querySelectorAll('[data-agent]')) b.setAttribute('aria-pressed', String(b.dataset.agent === p));
    $('[name="model"]').innerHTML = modelOptions(p, model);
    $('[name="effort"]').innerHTML = effortOptions(p, $('[name="model"]').value, effort);
    $('[name="effort"]').disabled = !efforts(p, $('[name="model"]').value).length;
    const safe = $('[name="safe"]');
    if (p !== 'claude') safe.checked = false;
    safe.disabled = p !== 'claude';
  }

  function mount(container, { fleet, folders = [] } = {}) {
    container.innerHTML = `<div class="page"><form class="page-in narrow" novalidate>
<div><h1>New chat</h1><p class="lede">Say what you need in everyday words. You can change anything later.</p></div>
<fieldset class="field"><legend>Which Mac should run it?</legend><div class="macs">${macsHtml(fleet)}</div></fieldset>
<div class="field"><label for="nc-prompt">What should this chat do?</label><textarea id="nc-prompt" name="prompt" placeholder="Write captions for the ten new product photos" spellcheck="true"></textarea></div>
<fieldset class="field"><legend>Who does the work?</legend><div class="seg" role="group">${AGENTS.map(([id, label]) => `<button type="button" data-agent="${id}" aria-pressed="false">${label}</button>`).join('')}</div><input type="hidden" name="provider" value="claude"></fieldset>
<div class="field"><label for="nc-cwd">Folder</label><input id="nc-cwd" name="cwd" list="nc-folders" placeholder="Leave empty for general help" autocapitalize="off" spellcheck="false"><datalist id="nc-folders">${folders.map(f => `<option value="${esc(f)}">`).join('')}</datalist></div>
<details class="fold"><summary class="sec">Advanced</summary><div class="list-rows">
<div class="lr"><div><label for="nc-title">Title</label><small>Optional; the chat names itself otherwise</small></div><input id="nc-title" name="title" maxlength="80"></div>
<div class="lr"><div><label for="nc-model">Model</label><small>The default suits most work</small></div><select id="nc-model" name="model"></select></div>
<div class="lr"><div><label for="nc-effort">Effort</label><small>More effort thinks longer</small></div><select id="nc-effort" name="effort"></select></div>
<div class="lr"><div><label for="nc-safe">Safe mode</label><small>Works only inside its folder</small></div><input type="checkbox" class="switch" role="switch" id="nc-safe" name="safe"></div>
<div class="lr"><div><label for="nc-ultra">Ultra</label><small>Longest, most thorough work</small></div><input type="checkbox" class="switch" role="switch" id="nc-ultra" name="ultracode"></div>
</div></details>
<p class="composer-note" role="alert" data-error hidden></p>
<div class="form-end"><button class="btn primary" type="submit">Start chat</button><a class="btn" href="#/chats">Cancel</a></div></form></div>`;
    const form = container.querySelector('form'), error = form.querySelector('[data-error]');
    // agentPicked: a choice that belongs to the agent on screen, so the remembered agent no longer replaces it.
    let agentPicked = false, modelPicked = false, ultraPicked = false;
    let effortFrom = 'saved'; // 'picked' once the user sets it, 'default' once an agent or model change rebuilds its list
    const apply = () => {
      syncAgent(form, AGENTS.some(([id]) => id === defaults.provider) ? defaults.provider : 'claude', defaults.model, defaults.effort);
      if (!ultraPicked) form.querySelector('[name="ultracode"]').checked = !!defaults.ultracode;
    };
    const savedModel = p => (p === defaults.provider ? defaults.model : undefined);
    apply();
    form.addEventListener('change', event => {
      if (event.target.matches('[name="model"],[name="effort"],[name="safe"]')) agentPicked = true;
      if (event.target.matches('[name="effort"]')) effortFrom = 'picked';
      if (event.target.matches('[name="ultracode"]')) ultraPicked = true;
    });
    load().then(() => {
      const p = form.querySelector('[name="provider"]').value, model = form.querySelector('[name="model"]').value, effort = form.querySelector('[name="effort"]').value;
      const savedEffort = p === defaults.provider ? defaults.effort : undefined;
      if (agentPicked) syncAgent(form, p, modelPicked ? model : savedModel(p), { picked: effort, saved: savedEffort }[effortFrom]); else apply();
    }).catch(() => {});
    form.addEventListener('click', event => {
      const b = event.target.closest('[data-agent]');
      if (b) { agentPicked = true; modelPicked = false; effortFrom = 'default'; syncAgent(form, b.dataset.agent, savedModel(b.dataset.agent)); }
    });
    form.querySelector('[name="model"]').addEventListener('change', () => { modelPicked = true; effortFrom = 'default'; syncAgent(form, form.querySelector('[name="provider"]').value, form.querySelector('[name="model"]').value); });
    form.querySelector('[name="prompt"]').addEventListener('input', () => { if (!error.hidden && !check(body(form))) { error.textContent = ''; error.hidden = true; } });
    form.addEventListener('submit', event => { event.preventDefault(); submit(form, error); });
    return form;
  }
  // Macs and folders arrive with the store after a direct load of #/new; the form keeps what was typed.
  function update(container, { fleet, folders = [] } = {}) {
    const macs = container?.querySelector?.('.macs'), list = container?.querySelector?.('#nc-folders');
    if (!macs || !list) return;
    const html = macsHtml(fleet), options = folders.map(f => `<option value="${esc(f)}">`).join('');
    if (macs.ckHtml !== html) { macs.innerHTML = html; macs.ckHtml = html; }
    if (list.ckHtml !== options) { list.innerHTML = options; list.ckHtml = options; }
  }

  async function submit(form, error) {
    const b = body(form), problem = check(b), start = form.querySelector('[type="submit"]');
    error.textContent = problem; error.hidden = !problem;
    if (problem || start.disabled) return null;
    start.disabled = true; start.textContent = 'Starting…';
    const r = await Ck.call('/api/chats', { method: 'POST', body: b, ms: Ck.CREATE_MS, onceKey: ckList.createKey(b) });
    start.disabled = false; start.textContent = 'Start chat';
    if (!r.ok || !r.body.name) {
      error.textContent = r.status === 504 ? 'Still starting after 100 s, or the reply was lost. Check the chat list before trying again.' : Ck.failure(r);
      error.hidden = false;
      return r;
    }
    ckList.createKey(null);
    form.reset();
    globalThis.CkStore?.refresh('chats').catch(() => null);
    CkRouter.go(CkRouter.chatPath(r.body.name));
    return r;
  }

  return { mount, update, body, check, submit, MAX_PROMPT_BYTES };
})();
