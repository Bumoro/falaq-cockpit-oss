// HTML previews run in an iframe with an empty sandbox (no scripts, opaque origin) plus a CSP that
// blocks every network load, so an output page can neither run code nor phone home.
(function () {
  'use strict';
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const VERB = { created: 'Created', edited: 'Edited', mentioned: 'Mentioned', command: 'Made by a command', uploaded: 'Uploaded', artifact: 'Artifact' };
  const ICON = { created: '✎', edited: '✎', mentioned: '📎', command: '⚙', uploaded: '⇪', artifact: '↗' };
  const isLink = file => file.type === 'link' && /^https:\/\/claude\.ai\//.test(file.path);
  const linkHTML = (file, cls, inner) => `<a class="${cls}" href="${esc(file.path)}" target="_blank" rel="noopener noreferrer" title="${esc(file.path)}" aria-label="Open ${esc(file.name)} in a new tab">${inner}</a>`;
  const REASON = { missing: 'No longer on disk', outside: 'Outside the folders Cockpit can show', offline: 'Not downloaded on this Mac' };
  // Same directives as chat-files.js HTML_CSP, minus `sandbox` (the iframe attribute supplies it).
  const HTML_CSP = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:";
  // The served Content-Type must be the one the listed type implies, so a disguised file can never
  // be mounted as a same-origin PDF or image.
  const EXPECTED = { image: /^image\/(png|jpeg|gif|webp)$/, pdf: /^application\/pdf$/, html: /^text\/html$/, markdown: /^text\/plain$/, text: /^text\/plain$/ };
  // Preview iframes are tabindex=-1: an empty sandbox cannot forward keys, so focus never parks there.
  const TABBABLE = 'button:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])';
  const MAX_CODE_LINES = 20000;

  function size(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }
  function age(ms) {
    const elapsed = Math.max(0, Date.now() - Number(ms));
    if (!Number.isFinite(elapsed)) return '';
    if (elapsed < 60000) return 'just now';
    if (elapsed < 3600000) return Math.round(elapsed / 60000) + 'm ago';
    if (elapsed < 48 * 3600000) return Math.round(elapsed / 3600000) + 'h ago';
    return Math.round(elapsed / 86400000) + 'd ago';
  }

  // opts: { listUrl() -> url|'' , fileUrl(file, download) -> url, headers() -> object,
  //         markdown(text) -> safe html, onChange(files) }
  function create(opts) {
    let files = [], total = 0, key = '', refs = new Map(), overlay = null, opener = null, blobUrl = '', current = null;

    function set(list) {
      files = Array.isArray(list) ? list : [];
      const next = JSON.stringify([total, ...files.map(f => [f.path, f.exists, f.mtime, f.reason, f.type, (f.events || []).map(e => e.kind + ':' + e.ref)])]);
      if (next === key) return false;
      key = next;
      refs = new Map();
      for (const file of files) for (const event of file.events || []) {
        if (!event.ref) continue;
        const cards = refs.get(event.ref) || [];
        if (!cards.some(card => card.file === file)) cards.push({ file, kind: event.kind });
        refs.set(event.ref, cards);
      }
      if (opts.onChange) opts.onChange(files);
      return true;
    }
    let asked = 0;
    async function refresh() {
      const url = opts.listUrl(), mine = ++asked;
      if (!url) return set([]);
      const response = await fetch(url, { headers: opts.headers() });
      if (!response.ok) throw new Error('Could not load files.');
      const list = await response.json();
      // Only the newest request paints: an older reply (or one for a chat the page has left) is dropped.
      if (mine !== asked || opts.listUrl() !== url) return false;
      total = Number(response.headers.get('x-files-total')) || 0;
      return set(list);
    }

    function rowHTML(file) {
      if (file.type === 'link') return isLink(file) ? linkHTML(file, 'ckf-row', `<span class="ckf-icon" aria-hidden="true">${ICON.artifact}</span><span class="ckf-row-text"><span class="ckf-name">${esc(file.name)}</span><span class="ckf-meta">Artifact · opens claude.ai</span></span>`) : '';
      const meta = file.exists ? [VERB[file.kind] || '', size(file.size), file.mtime ? age(file.mtime) : ''].filter(Boolean).join(' · ') : (REASON[file.reason] || 'Unavailable');
      return `<button class="ckf-row" type="button" data-ckf-path="${esc(file.path)}" title="${esc(file.path)}" aria-label="Open ${esc(file.name)}"><span class="ckf-icon" aria-hidden="true">${ICON[file.kind] || '•'}</span><span class="ckf-row-text"><span class="ckf-name">${esc(file.name)}</span><span class="ckf-meta">${esc(meta)}</span></span></button>`;
    }
    function listHTML() {
      if (!files.length) return '<div class="ckf-empty">Files this chat creates will appear here.</div>';
      return files.map(rowHTML).join('') + (total ? `<div class="ckf-empty">Showing the newest ${files.length} of ${total} files.</div>` : '');
    }
    function cardsHTML(blockId) {
      return (refs.get(blockId) || []).map(({ file, kind }) => file.type === 'link' ? (isLink(file) ? linkHTML(file, 'ckf-card', `<span class="ckf-icon" aria-hidden="true">${ICON.artifact}</span>Artifact <code>${esc(file.name)}</code>`) : '') : `<button class="ckf-card${file.exists ? '' : ' ckf-off'}" type="button" data-ckf-path="${esc(file.path)}" title="${esc(file.path)}" aria-label="Open ${esc(file.name)}"><span class="ckf-icon" aria-hidden="true">${ICON[kind]}</span>${esc(VERB[kind])} <code>${esc(file.name)}</code></button>`).join('');
    }

    function handleClick(event) {
      const el = event.target.closest && event.target.closest('[data-ckf-path]');
      if (!el || (overlay && overlay.contains(el))) return false;
      event.preventDefault();
      open(el.getAttribute('data-ckf-path'), el);
      return true;
    }

    function build() {
      overlay = document.createElement('div');
      overlay.className = 'ckf-overlay';
      overlay.hidden = true;
      overlay.innerHTML = '<div class="ckf-sheet" role="dialog" aria-modal="true" aria-labelledby="ckfTitle"><div class="ckf-head"><button class="ckf-btn ckf-close" type="button" data-ckf-close aria-label="Close preview">×</button><div class="ckf-title"><span id="ckfTitle"></span><small></small><small class="ckf-hint">Esc or ✕ to close</small></div><button class="ckf-btn" type="button" data-ckf-copy>Copy path</button><button class="ckf-btn ckf-primary" type="button" data-ckf-download>Download</button></div><div class="ckf-body" tabindex="-1"></div></div>';
      document.body.appendChild(overlay);
      // A click inside a preview frame strands focus there (the frame swallows keys); the next click on the chrome brings it back.
      overlay.addEventListener('pointerup', event => {
        if (!event.target.closest('iframe,button') && !overlay.contains(document.activeElement)) overlay.querySelector('[data-ckf-close]').focus();
      });
      overlay.addEventListener('click', event => {
        if (event.target === overlay || event.target.closest('[data-ckf-close]')) close();
        else if (event.target.closest('[data-ckf-copy]')) copyPath(event.target.closest('[data-ckf-copy]'));
        else if (event.target.closest('[data-ckf-download]')) download();
      });
      // Capture phase on document: works after a click on non-focusable chrome, and the page's own
      // Escape handlers behind the dialog never see the key.
      document.addEventListener('keydown', event => {
        if (overlay.hidden) return;
        if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(); return; }
        if (event.key !== 'Tab') return;
        const tabbable = [...overlay.querySelectorAll(TABBABLE)].filter(el => el.getClientRects().length);
        const first = tabbable[0], last = tabbable[tabbable.length - 1], active = document.activeElement;
        if (!tabbable.includes(active)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
        else if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
      }, true);
    }
    function body() { return overlay.querySelector('.ckf-body'); }
    function message(text) { body().className = 'ckf-body'; body().innerHTML = `<div class="ckf-empty">${esc(text)}</div>`; }

    async function open(filePath, from) {
      const file = files.find(f => f.path === filePath);
      if (!file) return;
      if (!overlay) build();
      revoke();
      current = file;
      opener = from || document.activeElement;
      overlay.querySelector('#ckfTitle').textContent = file.name;
      overlay.querySelector('.ckf-title small').textContent = file.path;
      overlay.querySelector('[data-ckf-download]').disabled = !file.exists;
      overlay.hidden = false;
      document.documentElement.classList.add('ckf-locked');
      overlay.querySelector('[data-ckf-close]').focus();
      if (!file.exists) return message(REASON[file.reason] || 'This file is unavailable.');
      if (file.type === 'download') return message("Preview isn't available for this file type. Download it to open it.");
      message('Loading…');
      if (file.type === 'video') return playVideo(file);
      try {
        const response = await fetch(opts.fileUrl(file, false), { headers: opts.headers() });
        if (current !== file) return;
        if (!response.ok) {
          const error = (await response.json().catch(() => ({}))).error;
          return message(response.status === 413 ? 'Too large to preview; open it on the Mac.' : response.status === 409 ? (error || REASON.offline) : 'Could not open this file.');
        }
        const type = (response.headers.get('content-type') || '').split(';')[0].trim();
        if (!EXPECTED[file.type] || !EXPECTED[file.type].test(type)) return message("Preview isn't available for this file. Download it to open it.");
        const blob = new Blob([await response.arrayBuffer()], { type });
        if (current !== file) return;
        await render(file, blob);
      } catch (_) { if (current === file) message('Could not open this file.'); }
    }
    async function ticketUrl(file, download) {
      const response = await fetch(opts.fileUrl(file, false).replace('/file?', '/ticket?'), { headers: opts.headers() });
      if (!response.ok) throw new Error('ticket');
      return opts.fileUrl(file, download) + '&t=' + encodeURIComponent((await response.json()).ticket);
    }
    async function playVideo(file) {
      try {
        const src = await ticketUrl(file, false);
        if (current !== file) return;
        const el = body(), video = document.createElement('video');
        el.innerHTML = '';
        el.className = 'ckf-body ckf-video';
        video.controls = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.title = file.name;
        // A ticket lives 10 minutes: the first error fetches a fresh one and resumes where playback stopped.
        let renewed = false;
        video.addEventListener('error', async () => {
          if (current !== file) return;
          if (renewed) return message("This video can't play here. Download it to open it.");
          renewed = true;
          const at = video.currentTime, playing = !video.paused;
          try {
            const src = await ticketUrl(file, false);
            if (current !== file || !video.isConnected) return;
            video.src = src;
            video.addEventListener('loadedmetadata', () => { video.currentTime = at; if (playing) video.play().catch(() => {}); }, { once: true });
          } catch (_) { if (current === file) message("This video can't play here. Download it to open it."); }
        });
        video.src = src;
        el.appendChild(video);
      } catch (_) { if (current === file) message('Could not open this file.'); }
    }
    async function render(file, blob) {
      const el = body();
      el.innerHTML = '';
      el.className = 'ckf-body ckf-' + file.type;
      if (file.type === 'image' || file.type === 'pdf') {
        blobUrl = URL.createObjectURL(blob);
        const node = document.createElement(file.type === 'image' ? 'img' : 'iframe');
        if (file.type === 'image') node.alt = file.name; else { node.title = file.name; node.tabIndex = -1; }
        node.src = blobUrl;
        el.appendChild(node);
        return;
      }
      const text = await blob.text();
      if (current !== file) return;
      if (file.type === 'html') {
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', '');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.title = file.name;
        frame.tabIndex = -1;
        frame.srcdoc = sandboxedDocument(text);
        el.appendChild(frame);
      } else if (file.type === 'markdown') {
        const div = document.createElement('div');
        div.className = 'md ckf-md';
        div.innerHTML = opts.markdown(text);
        el.appendChild(div);
      } else {
        const pre = document.createElement('pre');
        pre.className = 'ckf-code';
        for (const line of text.replace(/\n$/, '').split('\n').slice(0, MAX_CODE_LINES)) {
          const row = document.createElement('span');
          row.textContent = line + '\n';
          pre.appendChild(row);
        }
        el.appendChild(pre);
      }
    }
    // Inert parse (no scripts, no loads), then drop every http-equiv meta: `refresh` could navigate
    // the frame to an outside URL, which neither the sandbox nor default-src stops. The CSP meta
    // goes first in <head>, and the doctype is kept so the page is not forced into quirks mode.
    function sandboxedDocument(html) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      doc.querySelectorAll('meta[http-equiv],base').forEach(node => node.remove());
      // A plain link click would load the target into the frame (sandbox allows self-navigation).
      // Links keep their text; the URL moves to a tooltip. Forms lose their action.
      doc.querySelectorAll('a,area').forEach(link => {
        const href = link.getAttribute('href') || link.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        if (href) link.setAttribute('title', href);
        link.removeAttribute('href');
        link.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
      });
      doc.querySelectorAll('form[action],[formaction]').forEach(node => { node.removeAttribute('action'); node.removeAttribute('formaction'); });
      const csp = doc.createElement('meta');
      csp.setAttribute('http-equiv', 'Content-Security-Policy');
      csp.setAttribute('content', HTML_CSP);
      doc.head.prepend(csp);
      return (doc.doctype ? new XMLSerializer().serializeToString(doc.doctype) : '') + doc.documentElement.outerHTML;
    }
    function revoke() { if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = ''; } }
    function close() {
      if (!overlay || overlay.hidden) return;
      revoke();
      current = null;
      overlay.hidden = true;
      body().innerHTML = '';
      document.documentElement.classList.remove('ckf-locked');
      const back = opener;
      opener = null;
      if (back && back.isConnected) back.focus();
      else if (back && back.getAttribute && back.getAttribute('data-ckf-path')) {
        const same = document.querySelector(`[data-ckf-path="${CSS.escape(back.getAttribute('data-ckf-path'))}"]`);
        if (same) same.focus();
      }
    }
    async function copyPath(button) {
      if (!current) return;
      try { await navigator.clipboard.writeText(current.path); button.textContent = 'Copied'; }
      catch (_) { button.textContent = 'Copy failed'; }
      setTimeout(() => { button.textContent = 'Copy path'; }, 1500);
    }
    async function download() {
      const file = current;
      if (!file || !file.exists) return;
      let url = '';
      try {
        if (file.type === 'video') {
          const a = document.createElement('a');
          a.href = await ticketUrl(file, true); a.download = file.name || 'download';
          document.body.appendChild(a); a.click(); a.remove();
          return;
        }
        const response = await fetch(opts.fileUrl(file, true), { headers: opts.headers() });
        if (!response.ok) {
          if (current === file) message(response.status === 413 ? 'Too large to download from here; open it on the Mac.' : 'Could not download this file.');
          return;
        }
        url = URL.createObjectURL(await response.blob());
        const a = document.createElement('a');
        a.href = url; a.download = file.name || 'download';
        document.body.appendChild(a); a.click(); a.remove();
      } catch (_) {
        if (current === file) message('Could not download this file.');
      } finally {
        if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    }

    return {
      refresh, set, listHTML, cardsHTML, handleClick, close, sandboxedDocument,
      get files() { return files; }, get key() { return key; }, isOpen: () => !!overlay && !overlay.hidden,
    };
  }

  window.ckFiles = { create };
})();
