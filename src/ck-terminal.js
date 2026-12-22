// The chat ⋯ menu of /new: the terminal (screen plus keys), Files, Chat details, Wrap up, Wrap & save,
// End chat and Resume. Keys leave one at a time, in order, each with the deadline of its own tap.
globalThis.CkTerminal = (() => {
  'use strict';
  const { esc, enc } = Ck;
  const NAMED = { Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'BSpace', Delete: 'DC', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left',
    ArrowRight: 'Right', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'IC', ' ': 'Space' };
  const KEYS = [['Esc', 'Escape'], ['Tab', 'Tab'], ['↑', 'Up'], ['↓', 'Down'], ['←', 'Left'], ['→', 'Right'], ['⏎', 'Enter'], ['⌫', 'BSpace'], ['Space', 'Space'], ['Ctrl-C', 'C-c'],
    // A menu takes a digit at once; typed in the box it would be followed by Enter, which answers the next question too.
    ...['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(n => [n, n])];
  const WRAP_SAVE = "We're low on context. Follow your session-close protocol now: write the session log / update your task tracker as your setup dictates, then give me the exact resume prompt to continue in a fresh session. Then stop — I'll close this chat.";
  const KEY_FAILED = "That key didn't go through. The keys after it were dropped; try again.";

  function keyToSpec(e) {
    if (e.key === 'Backspace') return { t: 'key', v: e.metaKey ? 'C-u' : e.altKey || e.ctrlKey ? 'M-BSpace' : 'BSpace' };
    if (e.metaKey) return null;
    const mod = (e.ctrlKey ? 'C-' : '') + (e.altKey ? 'M-' : '');
    if (NAMED[e.key]) return { t: 'key', v: mod + NAMED[e.key] };
    if (/^F([1-9]|1[0-2])$/.test(e.key)) return { t: 'key', v: mod + e.key };
    if (mod) {
      const m = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(e.code || ''), base = m ? m[1] || m[2] : e.key;
      return base.length === 1 ? { t: 'key', v: mod + base.toLowerCase() } : null;
    }
    return e.key.length === 1 ? { t: 'text', v: e.key } : null;
  }

  function createQueue(name, after) {
    const queue = [];
    let draining = false;
    function push(spec) {
      if (!spec || (spec.t === 'text' && !spec.v)) return;
      const last = queue[queue.length - 1];
      if (spec.t === 'text' && last?.spec.t === 'text' && last.spec.v.length + spec.v.length <= 8192) last.spec = { t: 'text', v: last.spec.v + spec.v };
      else queue.push({ spec, deadline: Ck.tapDeadline() });
      return drain();
    }
    async function drain() {
      if (draining) return;
      draining = true;
      try {
        while (queue.length) {
          const item = queue.shift();
          const r = await Ck.call(`/api/chats/${enc(name)}/term`, { method: 'POST', body: item.spec, deadline: item.deadline });
          if (!r.ok) { queue.length = 0; Ck.toast(r.body.error && r.status !== 504 ? Ck.failure(r) : KEY_FAILED); break; }
          after();
        }
      } finally { draining = false; }
    }
    return { push, drain, get size() { return queue.length; } };
  }

  // 220-column rule rows would force sideways scroll: draw them as CSS lines, wrap the rest.
  // Pure horizontal rules only; table rows with junctions (├─┼─┤) stay text.
  const RULE_ROW = /^\s*[─━┄┅┈┉╌╍═]{8,}\s*$/;
  function screenHtml(text) {
    return Ck.stripAnsi(text).trimEnd().split('\n')
      .map(row => (RULE_ROW.test(row) ? '<span class="rule"></span>' : esc(row.trimEnd()) + '\n')).join('');
  }

  function mount(container, { chat, mac, readOnly = false }) {
    container.innerHTML = `<div class="term-bar"><span>${esc(mac)} · ${readOnly ? 'the chat\'s screen · type in the box below' : 'live terminal · keys go straight to the chat'}</span>`
      + '<button type="button" data-zoom="-1" aria-label="Smaller text">A−</button><button type="button" data-zoom="1" aria-label="Larger text">A+</button></div>'
      + '<pre tabindex="0" aria-label="Terminal screen. Keys you type go straight to the chat."></pre>'
      + (readOnly ? '' : '<div class="keys" role="group" aria-label="Terminal keys"><input aria-label="Type into the terminal" placeholder="Type, then Enter" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="send">'
      + KEYS.map(([label, v]) => `<button type="button" data-term-key="${v}" aria-label="${v === 'BSpace' ? 'Backspace' : v}">${label}</button>`).join('') + '</div>');
    const screen = container.querySelector('pre'), input = container.querySelector('input');
    let alive = true, timer = null, reading = false, echo = null, size = 13;
    async function read() {
      if (!alive || reading || globalThis.document?.hidden) return;
      reading = true;
      const r = await Ck.call(`/api/chats/${enc(chat)}/screen`);
      reading = false;
      if (!alive) return;
      const atBottom = screen.scrollTop + screen.clientHeight >= screen.scrollHeight - 40;
      screen.innerHTML = r.ok ? screenHtml(r.text) : "Couldn't read the chat screen.";
      if (atBottom) screen.scrollTop = screen.scrollHeight;
    }
    const queue = createQueue(chat, () => { clearTimeout(echo); echo = setTimeout(read, 150); });
    if (!readOnly) screen.addEventListener('keydown', event => { const spec = keyToSpec(event); if (!spec) return; event.preventDefault(); event.stopPropagation(); queue.push(spec); });
    if (!readOnly) screen.addEventListener('paste', event => { const text = event.clipboardData?.getData('text'); if (!text) return; event.preventDefault(); queue.push({ t: 'text', v: text.slice(0, 8192) }); });
    input?.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') { event.preventDefault(); queue.push({ t: 'text', v: input.value }); queue.push({ t: 'key', v: 'Enter' }); input.value = ''; }
      else if (event.key === 'Backspace' && !input.value) { event.preventDefault(); queue.push(keyToSpec(event)); }
    });
    const tap = event => {
      const key = event.target.closest('[data-term-key]'), zoom = event.target.closest('[data-zoom]');
      if (key) queue.push({ t: 'key', v: key.dataset.termKey });
      if (zoom) {
        const pinned = screen.scrollTop + screen.clientHeight >= screen.scrollHeight - 40;
        size = Math.max(10, Math.min(20, size + Number(zoom.dataset.zoom)));
        screen.style.fontSize = size + 'px';
        if (pinned) screen.scrollTop = screen.scrollHeight;
      }
    };
    container.addEventListener('click', tap);
    read();
    timer = setInterval(read, 1000);
    return { focus: () => screen.focus({ preventScroll: true }), destroy() { alive = false; clearInterval(timer); clearTimeout(echo); container.removeEventListener('click', tap); }, queue };
  }

  function filesView(card) {
    const name = card.chat.name, tp = card.transcriptPath || card.chat.transcriptPath || '';
    const route = suffix => `/api/chats/${enc(name)}/${suffix}?path=${enc(tp)}`;
    return ckFiles.create({ listUrl: () => (tp ? route('files') : ''), fileUrl: (file, download) => route('file') + '&file=' + enc(file.path) + (download ? '&download=1' : ''),
      headers: Ck.headers, markdown: text => (globalThis.ckMd ? ckMd.render(text) : esc(text)) });
  }

  async function act(action, name) {
    const route = `/api/chats/${enc(name)}`;
    let r;
    if (action === 'wrap') {
      if (!Ck.ask('Send the wrap-up and stop instruction to this chat?')) return null;
      r = await Ck.call(route + '/wrap', { method: 'POST', body: {}, deadline: true });
    } else if (action === 'wrap-save') {
      if (!Ck.ask('Ask this chat to save its session log and give a resume prompt? You end it afterwards.')) return null;
      r = await Ck.call(route + '/input', { method: 'POST', body: { text: WRAP_SAVE, queue: true }, deadline: true });
    } else if (action === 'end') {
      if (!Ck.ask('End this chat? Its terminal closes; you can resume it later from its saved conversation.')) return null;
      r = await Ck.call(route, { method: 'DELETE', deadline: true });
    } else if (action === 'resume') {
      r = await Ck.call(route + '/resume', { method: 'POST', body: {}, ms: Ck.CREATE_MS });
    } else return null;
    Ck.toast(r.ok ? { wrap: 'Wrap-up sent', 'wrap-save': 'Asked the chat to save its log', end: 'Chat ended', resume: 'Chat resumed' }[action] : Ck.failure(r));
    return r;
  }
  async function resumeAll(names) {
    if (!names.length || !Ck.ask(`Resume ${names.length} stopped chats? They restart one at a time and continue where they left off.`)) return 0;
    let ok = 0;
    for (const name of names) if ((await Ck.call(`/api/chats/${enc(name)}/resume`, { method: 'POST', body: {}, ms: Ck.CREATE_MS })).ok) ok++;
    Ck.toast(`Resumed ${ok} of ${names.length} chats`);
    return ok;
  }

  function detailsHtml(card, mac) {
    const c = card.chat || {}, ctx = card.context, actions = card.completedActions || [];
    const pct = ctx && Number.isFinite(ctx.pct) ? Math.round(ctx.pct * 100) : null;
    const rows = [['Mac', mac], ['Agent', [card.provider || c.provider || 'claude', card.model || c.model].filter(Boolean).join(' · ')], ['Folder', card.cwd || c.cwd || 'none'],
      ['Context used', pct === null ? 'not known' : pct + '%'], ['State', ckList.section(card) === 'needs' ? 'Needs you' : card._d || card.state || 'unknown']];
    return `<div class="page-in narrow"><div class="list-rows">${rows.map(([k, v]) => `<div class="lr"><div>${esc(k)}<small>${esc(v)}</small></div></div>`).join('')}</div>`
      + `<div><h2>While you were away</h2><div class="list-rows">${actions.length ? actions.map(a => `<div class="lr"><div>${esc(a.name)}${a.label ? `<small>${esc(a.label)}</small>` : ''}</div></div>`).join('') : '<div class="lr"><div>No completed actions yet</div></div>'}</div></div>`
      + (c.name ? `<div><h2>Open it in Terminal on ${esc(mac)}</h2><div class="code"><header><span>Command</span><button type="button" data-copy>Copy</button></header><pre>tmux attach -t ${esc(c.name)}</pre></div></div>` : '') + '</div>';
  }

  return { keyToSpec, createQueue, mount, screenHtml, filesView, act, resumeAll, detailsHtml, WRAP_SAVE };
})();
