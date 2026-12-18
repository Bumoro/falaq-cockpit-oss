// The conversation pane of /new: one bubble per update, tool steps folded, code with Copy, file cards,
// banners and the Ended bar. Shows the newest 200 updates; scrolling to the top shows 200 more.
globalThis.CkConversation = (() => {
  'use strict';
  const { esc } = Ck;
  const PAGE = 200, SERVER_WINDOW = 400;
  const STEP = { Edit: 'Edited', MultiEdit: 'Edited', NotebookEdit: 'Edited', Write: 'Wrote', Read: 'Read', Bash: 'Ran', Grep: 'Searched', Glob: 'Searched',
    WebFetch: 'Opened', WebSearch: 'Searched the web for', Task: 'Started a helper:', Agent: 'Started a helper:', TodoWrite: 'Updated the plan',
    AskUserQuestion: 'Asked you a question', ExitPlanMode: 'Shared a plan' };
  const shown = new Map();

  function stepText(block) {
    const name = String(block.name || 'tool'), label = String(block.label || '').trim();
    const object = /^(?:TodoWrite|AskUserQuestion|ExitPlanMode)$/.test(name) ? '' : /^(?:Edit|MultiEdit|NotebookEdit|Write|Read)$/.test(name) ? label.split('/').pop() : label;
    const verb = STEP[name] || (/^mcp__/.test(name) ? 'Used an app' : name);
    const line = (verb + ' ' + object).trim();
    return block.status === 'error' ? "Couldn't finish: " + line : block.status === 'running' ? line + '…' : line;
  }
  function items(turns) {
    const out = [];
    for (const turn of Array.isArray(turns) ? turns : []) for (const block of turn.blocks || []) {
      if (block.type === 'text' && String(block.text || '').trim()) out.push({ kind: turn.role === 'you' ? 'me' : 'them', text: Ck.stripAnsi(block.text), ts: turn.ts, id: block.id || '' });
      else if (block.type === 'tool') out.push({ kind: 'step', text: stepText(block), ts: turn.ts, id: block.id || '' });
    }
    return out;
  }
  function clock(ts) {
    const at = Date.parse(ts) || Number(ts) || 0;
    return at ? new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  }
  function prose(text) {
    let html;
    try { html = globalThis.ckMd ? ckMd.render(text) : esc(text); } catch (_) { html = esc(text); }
    return html.replaceAll('<div class="md-code-block">', '<div class="md-code-block"><button type="button" class="copy" data-copy>Copy</button>');
  }
  const cards = (files, list) => (files ? list.map(item => (item.id ? files.cardsHTML(item.id) : '')).join('') : '');

  function bodyHtml(list, { agent = 'Claude', files = null } = {}) {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (item.kind === 'step') {
        const steps = [];
        while (i < list.length && list[i].kind === 'step') steps.push(list[i++]);
        i--;
        const summary = steps.length === 1 ? steps[0].text : `${steps.length} steps · ${steps[steps.length - 1].text}`;
        out.push(`<details class="steps"><summary>${esc(summary)}</summary><ol>${steps.map(s => `<li dir="auto">${esc(s.text)}</li>`).join('')}</ol></details>`);
        const fileCards = cards(files, steps);
        if (fileCards) out.push(`<div class="filecards">${fileCards}</div>`);
        continue;
      }
      if (item.kind === 'me') out.push(`<div class="msg me"><div class="bubble" dir="auto">${esc(item.text)}</div><time>${esc(clock(item.ts))}</time></div>`);
      else {
        out.push(`<div class="msg them"><span class="who">${esc(agent)}</span><div class="bubble prose" dir="auto">${prose(item.text)}</div><time>${esc(clock(item.ts))}</time></div>`);
        const fileCards = cards(files, [item]);
        if (fileCards) out.push(`<div class="filecards">${fileCards}</div>`);
      }
    }
    return out.join('');
  }

  // tick() patches the time in place so the thread never re-renders each second.
  function elapsed(since) {
    const s = Math.max(0, Math.floor((Date.now() - since) / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60);
    return h ? `${h}h ${String(m % 60).padStart(2, '0')}m` : m ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
  }
  let ticker = null;
  function tick() {
    const els = globalThis.document?.querySelectorAll('.working-now [data-since]') || [];
    for (const el of els) el.textContent = '· ' + elapsed(Number(el.dataset.since));
    if (!els.length && ticker) { clearInterval(ticker); ticker = null; }
  }
  function undeliveredHtml(state) {
    if (state.undelivered == null || state.startup === 'question') return '';
    const agent = esc(state.agent || 'Claude');
    const here = state.local && !state.readOnly, inBox = state.inBox && !state.ended && here;
    const why = state.ended ? `${agent} closed right after it started, so your first message was not sent. Run it in Terminal on ${esc(state.mac)} to see why.`
      : !here ? `${agent} did not get your first message${state.inBox ? ' (it was left in its input box)' : ''}. Open this chat on ${esc(state.mac)} to send it.`
      : inBox ? `${agent} did not take your first message: it was left in its input box. Check the draft in the terminal and press Enter.`
      : `${agent} did not get ready in time, so your first message was not sent. Send it again below.`;
    const terminal = inBox ? `<div class="ask-foot"><a class="btn signal" href="${CkRouter.chatPath(state.key, 'terminal')}">Open the terminal</a></div>` : '';
    return `<section class="ask" role="alert" aria-label="First message not sent"><h3><i class="lamp needs"></i>First message not sent</h3><p>${why}</p>`
      + (state.undelivered ? `<div class="code"><header><span>Your first message</span><button type="button" data-copy>Copy</button></header><pre>${esc(state.undelivered)}</pre></div>` : '') + terminal + '</section>';
  }
  function liveHtml(state) {
    const agent = esc(state.agent || 'Claude');
    const terminal = `<a class="btn signal" href="${CkRouter.chatPath(state.key, 'terminal')}">Open the terminal to answer</a>`;
    if (state.startup === 'question') {
      return `<section class="ask" aria-label="Question in the terminal"><h3><i class="lamp needs"></i>${esc(CkList.QUESTION)}</h3>`
        + `<p>${agent} is asking something before it starts. Cockpit can't answer this one for you.</p>`
        + `<div class="ask-foot">${state.local && !state.readOnly ? terminal : CkCards.answerThere(state.mac, state.pageHref)}</div></section>`;
    }
    if (state.startup === 'starting') return `<p class="note starting" role="status">Starting ${agent}…</p>`;
    if (!state.working) return '';
    return `<div class="working-now" role="status"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>${agent} is working`
      + (state.since ? `<time aria-hidden="true" data-since="${Number(state.since)}"></time>` : '') + '</div>';
  }

  function html(turns, state = {}) {
    const list = items(turns), limit = shown.get(state.key) || PAGE, start = Math.max(0, list.length - limit);
    const lastThem = [...list].reverse().find(i => i.kind === 'them');
    const signedOut = !state.ended && ckList.signedOutNote(lastThem?.text, state.mac);
    const there = state.pageHref ? ` <a class="btn" href="${esc(state.pageHref)}" rel="noopener">Open on ${esc(state.mac)}</a>` : '';
    const banner = state.offline ? `<b>${esc(state.pageHref ? ckList.offlineNote(state.mac) : state.mac + ' is offline.')}</b> You can read what was synced. Answers and messages work again when it is back.${there}`
      : state.viewOnly ? `<b>View only.</b> This session was not started from Cockpit. Open it at ${esc(state.mac)} to type.`
      : state.ended && there ? `This chat is on ${esc(state.mac)}.${there}`
      : state.readOnly && !state.local && !state.ended ? (state.pageHref ? `This chat runs on ${esc(state.mac)}. Answer and type on its own page.${there}` : `<b>Read only here for now.</b> This chat runs on ${esc(state.mac)}; answer and type at that Mac.`)
      : signedOut ? esc(signedOut) : '';
    const more = start > 0 ? `<button type="button" class="btn quiet older" data-older>Show ${Math.min(PAGE, start)} earlier updates</button>`
      : list.length && (turns?.length || 0) >= SERVER_WINDOW ? "<p class=\"note\">Older messages aren't available here yet.</p>" : '';
    const body = more + (bodyHtml(list.slice(start), state) || `<p class="note">${esc(state.empty || 'No messages yet.')}</p>`)
      + (state.ended ? '' : state.pendingHtml || '')
      + undeliveredHtml(state) + (state.ended ? '' : liveHtml(state));
    const endbar = state.ended ? `<span>This chat has ended.</span>${state.canResume ? '<button type="button" class="btn primary" data-ck="resume">Resume chat</button>' : ''}` : '';
    return { banner, body, endbar, total: list.length, start };
  }

  function part(container, name) { return container.querySelector(`[data-part="${name}"]`); }
  // Keeps the reader's place: follows new updates only when already at the bottom.
  function render(container, turns, state) {
    const view = html(turns, state), scroll = part(container, 'scroll'), col = part(container, 'col');
    const banner = part(container, 'banner'), endbar = part(container, 'endbar');
    banner.innerHTML = view.banner; banner.hidden = !view.banner;
    endbar.innerHTML = view.endbar; endbar.hidden = !view.endbar;
    const typing = globalThis.document?.activeElement?.matches?.('.ask-text') && col.contains?.(document.activeElement);
    if (col.ckHtml === view.body || typing) return view;
    const atBottom = !col.ckHtml || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80;
    const fromBottom = scroll.scrollHeight - scroll.scrollTop;
    const openSteps = new Set([...col.querySelectorAll('details.steps[open]')].map(d => d.textContent));
    col.innerHTML = view.body;
    col.ckHtml = view.body;
    for (const d of col.querySelectorAll('details.steps')) if (openSteps.has(d.textContent)) d.open = true;
    scroll.scrollTop = atBottom ? scroll.scrollHeight : scroll.scrollHeight - fromBottom;
    if (col.querySelector('.working-now [data-since]')) { tick(); ticker ||= setInterval(tick, 1000); }
    // A new question or approval card is lined up at its first line once; after that the reader owns the scroll.
    const ask = col.querySelector('.ask'), sig = ask?.dataset.sig || ask?.dataset.request || '';
    if (scroll.clientHeight !== 0) {
      if (ask && container.ckAsk !== sig) ask.scrollIntoView?.({ block: 'start' });
      container.ckAsk = sig;
    }
    return view;
  }
  function showOlder(key) { shown.set(key, (shown.get(key) || PAGE) + PAGE); }
  function nearTop(scroll) { return scroll.scrollTop < 40; }

  return { PAGE, items, html, render, showOlder, nearTop, stepText };
})();
