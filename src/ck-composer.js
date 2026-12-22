// The message box of /new: Enter sends on a computer, the Send button on a phone; a draft is kept per
// chat until the server accepts it; a busy chat offers Queue it; + and paste attach files.
globalThis.CkComposer = (() => {
  'use strict';
  const { esc, enc } = Ck;
  const MAX = 4000;
  const draftKey = (mac, chat) => `ck-draft:${mac}:${chat}`;
  const store = () => globalThis.localStorage;
  function loadDraft(mac, chat) { try { return store().getItem(draftKey(mac, chat)) || ''; } catch (_) { return ''; } }
  function saveDraft(mac, chat, text) {
    try { if (text) store().setItem(draftKey(mac, chat), text); else store().removeItem(draftKey(mac, chat)); } catch (_) {}
  }
  async function base64(file) {
    const data = new Uint8Array(await file.arrayBuffer());
    let out = '';
    for (let i = 0; i < data.length; i += 0x8000) out += String.fromCharCode(...data.subarray(i, i + 0x8000));
    return btoa(out);
  }
  const phone = () => !!globalThis.matchMedia?.('(max-width:820px)').matches;

  function create(els, opts) {
    const state = { busy: !!opts.busy, sending: false, uploading: false };
    els.input.value = loadDraft(opts.mac, opts.chat);
    function showError(message, queueable) {
      els.error.innerHTML = message ? esc(message) + (queueable ? ' <button type="button" class="btn" data-ck="queue">Queue it</button>' : '') : '';
      els.error.hidden = !message;
    }
    function paint() {
      els.send.disabled = state.sending || state.uploading;
      els.send.setAttribute('aria-label', state.busy ? 'Queue it' : 'Send');
      els.send.classList?.toggle('queue', state.busy);
      els.input.placeholder = state.busy ? 'Message, sent when the chat is free' : 'Message';
    }
    function typed() { saveDraft(opts.mac, opts.chat, els.input.value); suggest(); }
    async function submit({ queue = state.busy } = {}) {
      const text = els.input.value.trim();
      if (!text || state.sending || state.uploading) return null;
      const long = opts.whole ? '' : ckList.tooLong(text);
      if (long) { showError(long); return null; }
      state.sending = true; showError(''); paint();
      const r = await Ck.call(`/api/chats/${enc(opts.chat)}/input`, { method: 'POST', body: queue ? { text, queue: true } : { text }, deadline: true });
      state.sending = false;
      if (r.ok) {
        if (els.input.value.trim() === text) { els.input.value = ''; els.chips.innerHTML = ''; }
        typed();
        if (r.body.panel) showPanel(r.body.panel);
        else showError(queue && r.body.queued !== false ? 'Queued: the chat gets it when it finishes the current step.' : '');
      } else if (r.body.error === 'panel open') {
        showPanel(r.body.panel, true);
      } else {
        showError(Ck.failure(r), r.status === 409 && r.body.error === 'busy' && !('detail' in r.body));
      }
      paint();
      return r;
    }
    async function attach(files) {
      const list = Array.from(files || []).filter(Boolean);
      if (!list.length || state.uploading) return;
      state.uploading = true; showError(''); paint();
      try {
        for (const file of list) {
          const r = await Ck.call(`/api/chats/${enc(opts.chat)}/upload`, { method: 'POST', body: { filename: file.name || 'paste.png', dataBase64: await base64(file) }, ms: 60000 });
          if (!r.ok || !r.body.path) throw new Error(r.body.error || 'Upload failed.');
          const value = els.input.value, next = value + (value && !/\s$/.test(value) ? ' ' : '') + r.body.path + ' ';
          if (!opts.whole && next.length > MAX) throw new Error('No room for the file path: shorten the message first.');
          els.input.value = next;
          els.chips.insertAdjacentHTML('beforeend', `<span class="filechip">${Ck.icon('file')}${esc(file.name || 'pasted file')}</span>`);
          typed();
          opts.onUploaded?.();
        }
      } catch (error) {
        showError(error.message || 'Upload failed.');
      } finally {
        state.uploading = false; paint();
      }
    }
    // A full-screen Claude panel (/cost, /config ...): its text, Close (Escape) and the way to the terminal.
    function showPanel(panel, refused) {
      if (!panel || typeof panel !== 'object') return showError('');
      els.error.innerHTML = `<div class="cmd-panel"><p>${refused ? 'A Claude panel is open. Close it first.' : 'Claude opened a panel.'}</p>`
        + `<pre>${esc(panel.text)}</pre><p class="cmd-panel-hint">${esc(panel.hint)}</p><div class="cmd-panel-actions">`
        + `<button type="button" class="btn" data-ck="panel-close">Close</button><a class="btn" href="#/chats/${enc(opts.chat)}/terminal">Open the terminal</a></div></div>`;
      els.error.hidden = false;
    }
    let closing = false;
    async function closePanel() {
      if (closing) return;
      closing = true;
      els.error.querySelector?.('[data-ck="panel-close"]')?.setAttribute('disabled', '');
      try {
        const r = await Ck.call(`/api/chats/${enc(opts.chat)}/panel`, { method: 'POST', body: {}, deadline: true });
        if (r.ok) showPanel(r.body.panel);
        else if (r.body.error === 'no panel') showError('');
        else Ck.toast(Ck.failure(r)); // the panel may still be open: keep its card and Close
      } finally {
        closing = false;
        els.error.querySelector?.('[data-ck="panel-close"]')?.removeAttribute('disabled');
      }
    }
    async function checkPanel() {
      const r = await Ck.call(`/api/chats/${enc(opts.chat)}/panel`);
      if (!r.ok) return;
      if (r.body.panel) showPanel(r.body.panel, true);
      else if (/class="cmd-panel"/.test(els.error.innerHTML)) showError(''); // only a stale panel card, never another note
    }
    const LIST_MAX_AGE_MS = 60000;
    const menu = { list: null, listAt: 0, loading: false, shown: [], at: 0, dismissedAt: '', value: '' };
    function suggest() {
      if (!els.cmds) return;
      const value = els.input.value, match = /^\/([\w.:-]*)$/.exec(value);
      if (value !== menu.value) { menu.value = value; menu.at = 0; if (value !== menu.dismissedAt) menu.dismissedAt = ''; }
      // A new "/" reads the list again once it is a minute old, so a skill added since shows up.
      if (match && !menu.loading && (!menu.list || (value === '/' && Date.now() - menu.listAt > LIST_MAX_AGE_MS))) {
        menu.loading = true;
        Ck.call(`/api/chats/${enc(opts.chat)}/commands`).then(r => {
          if (r.ok && Array.isArray(r.body)) { menu.list = r.body; menu.listAt = Date.now(); suggest(); }
        }).finally(() => { menu.loading = false; });
      }
      const prefix = match && menu.list && !menu.dismissedAt ? match[1].toLowerCase() : null;
      const matches = prefix === null ? [] : menu.list.filter(c => c.name.toLowerCase().startsWith(prefix));
      menu.shown = [...matches.filter(c => c.name.toLowerCase() === prefix), ...matches.filter(c => c.name.toLowerCase() !== prefix)].slice(0, 8);
      menu.at = Math.min(menu.at, Math.max(0, menu.shown.length - 1));
      els.cmds.innerHTML = menu.shown.map((c, i) => `<button type="button" role="option" id="ck-cmd-${i}" aria-selected="${i === menu.at}" data-cmd="${i}"><b>/${esc(c.name)}</b>${c.kind === 'built-in' ? '' : ` <small>${esc(c.kind)}</small>`}</button>`).join('');
      els.cmds.hidden = !menu.shown.length;
      els.cmds.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
      els.input.setAttribute('aria-expanded', String(!!menu.shown.length));
      if (menu.shown.length) els.input.setAttribute('aria-activedescendant', 'ck-cmd-' + menu.at); else els.input.removeAttribute('aria-activedescendant');
    }
    function pick(i) {
      els.input.value = '/' + menu.shown[i].name + ' ';
      typed();
      els.input.focus?.();
    }
    function key(event) {
      if (menu.shown.length && !event.isComposing) {
        const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
        if (move) { event.preventDefault(); menu.at = (menu.at + move + menu.shown.length) % menu.shown.length; suggest(); return; }
        const complete = els.input.value === '/' + menu.shown[menu.at].name;
        if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !complete)) { event.preventDefault(); pick(menu.at); return; }
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation?.(); menu.dismissedAt = els.input.value; suggest(); return; }
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !phone()) { event.preventDefault(); submit(); }
    }
    function paste(event) {
      const cb = event.clipboardData;
      let files = Array.from(cb?.files || []);
      if (!files.length) files = Array.from(cb?.items || []).filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
      if (files.length) { event.preventDefault(); attach(files); }
    }
    paint();
    return { submit, attach, typed, key, paste, pick, closePanel, checkPanel, setBusy(busy) { state.busy = !!busy; paint(); }, state };
  }

  function mount(container, opts) {
    container.innerHTML = `<div class="filechips" data-chips></div><div class="cmd-list" role="listbox" id="ck-cmds" aria-label="Commands" hidden data-cmds></div><form data-composer>`
      + `<button type="button" class="icon-btn" data-attach aria-label="Attach a file">${Ck.icon('clip')}</button><input type="file" multiple hidden data-file>`
      + `<textarea rows="1" role="combobox" aria-multiline="true" aria-label="Message this chat" spellcheck="true" autocorrect="on" autocapitalize="sentences" aria-controls="ck-cmds" aria-autocomplete="list" aria-expanded="false"></textarea>`
      + `<button type="submit" class="icon-btn send" aria-label="Send">${Ck.icon('up')}</button></form>`
      + '<div class="composer-note" role="status" data-error hidden></div><p class="hint"><kbd>Enter</kbd> sends · <kbd>Shift</kbd>+<kbd>Enter</kbd> new line</p>';
    const $ = s => container.querySelector(s);
    const ctl = create({ input: $('textarea'), error: $('[data-error]'), chips: $('[data-chips]'), send: $('.send'), cmds: $('[data-cmds]') }, opts);
    $('form').addEventListener('submit', event => { event.preventDefault(); ctl.submit(); });
    $('textarea').addEventListener('input', ctl.typed);
    $('textarea').addEventListener('keydown', ctl.key);
    $('textarea').addEventListener('paste', ctl.paste);
    $('[data-attach]').addEventListener('click', () => $('[data-file]').click());
    $('[data-file]').addEventListener('change', event => { ctl.attach(event.target.files); event.target.value = ''; });
    container.addEventListener('click', event => {
      if (event.target.closest('[data-ck="queue"]')) ctl.submit({ queue: true });
      if (event.target.closest('[data-ck="panel-close"]')) ctl.closePanel();
      const cmd = event.target.closest('[data-cmd]');
      if (cmd) ctl.pick(Number(cmd.dataset.cmd));
    });
    ctl.focus = () => $('textarea').focus({ preventScroll: true });
    ctl.checkPanel();
    return ctl;
  }

  return { mount, create, draftKey, loadDraft, saveDraft, onSuggest: null };
})();
