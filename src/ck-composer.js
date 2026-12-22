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
    function typed() { saveDraft(opts.mac, opts.chat, els.input.value); }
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
        saveDraft(opts.mac, opts.chat, els.input.value);
        showError(queue && r.body.queued !== false ? 'Queued: the chat gets it when it finishes the current step.' : '');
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
    function key(event) {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !phone()) { event.preventDefault(); submit(); }
    }
    function paste(event) {
      const cb = event.clipboardData;
      let files = Array.from(cb?.files || []);
      if (!files.length) files = Array.from(cb?.items || []).filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
      if (files.length) { event.preventDefault(); attach(files); }
    }
    paint();
    return { submit, attach, typed, key, paste, setBusy(busy) { state.busy = !!busy; paint(); }, state };
  }

  function mount(container, opts) {
    container.innerHTML = `<div class="filechips" data-chips></div><form data-composer>`
      + `<button type="button" class="icon-btn" data-attach aria-label="Attach a file">${Ck.icon('clip')}</button><input type="file" multiple hidden data-file>`
      + `<textarea rows="1" aria-label="Message this chat" spellcheck="true" autocorrect="on" autocapitalize="sentences"></textarea>`
      + `<button type="submit" class="icon-btn send" aria-label="Send">${Ck.icon('up')}</button></form>`
      + '<p class="composer-note" role="status" data-error hidden></p><p class="hint"><kbd>Enter</kbd> sends · <kbd>Shift</kbd>+<kbd>Enter</kbd> new line</p>';
    const $ = s => container.querySelector(s);
    const ctl = create({ input: $('textarea'), error: $('[data-error]'), chips: $('[data-chips]'), send: $('.send') }, opts);
    $('form').addEventListener('submit', event => { event.preventDefault(); ctl.submit(); });
    $('textarea').addEventListener('input', ctl.typed);
    $('textarea').addEventListener('keydown', ctl.key);
    $('textarea').addEventListener('paste', ctl.paste);
    $('[data-attach]').addEventListener('click', () => $('[data-file]').click());
    $('[data-file]').addEventListener('change', event => { ctl.attach(event.target.files); event.target.value = ''; });
    container.addEventListener('click', event => { if (event.target.closest('[data-ck="queue"]')) ctl.submit({ queue: true }); });
    ctl.focus = () => $('textarea').focus({ preventScroll: true });
    return ctl;
  }

  return { mount, create, draftKey, loadDraft, saveDraft, onSuggest: null };
})();
