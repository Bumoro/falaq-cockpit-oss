// Question and approval cards of /new. An answer is sent once, only for the request on screen
// (promptId / menuHash / questionsHash), and the card turns "Answered" at once.
globalThis.CkCards = (() => {
  'use strict';
  const { esc, enc } = Ck;
  const REFUSAL = /^(?:\d+\.\s*)?(?:no|cancel|esc|deny|reject|decline|don['’]t allow|do not allow|not now)\b/i;
  const ASK_PARTIAL = 'Not sure all answers were delivered: check the terminal.';
  const SETTLED = /^(?:already answered|prompt changed|nothing pending|approval is )/;
  const NOT_CONFIRMED = 'Not confirmed: check the terminal';
  const done = new Map(), forms = new Map(), problems = new Map();
  let onChange = () => {};

  const bound = p => (p.promptId != null && p.promptId !== '') || !!p.menuHash;
  const sigOf = (name, p) => JSON.stringify([name, p.questionsHash ?? null, p.promptId ?? null, p.menuHash ?? null, p.title || '', (p.options || []).map(o => o.key)]);
  function answered(sig) { const d = done.get(sig); return d && (d.state === 'sending' || Date.now() - d.at < 120000) ? d : null; }
  function mark(sig, state, label) { done.set(sig, { state, label, at: Date.now() }); onChange(); }

  function code(label, text) {
    return `<div class="code"><header><span>${esc(label)}</span><button type="button" data-copy>Copy</button></header><pre>${esc(text)}</pre></div>`;
  }
  const head = (text, lampOn = true) => `<h3>${lampOn ? '<i class="lamp needs"></i>' : ''}${esc(text)}</h3>`;
  const termLink = key => `<a class="btn quiet" href="${CkRouter.chatPath(key, 'terminal')}">Open the terminal to answer</a>`;
  const answerThere = (mac, href) => (href ? `<a class="btn signal" href="${esc(href)}" rel="noopener">Answer on ${esc(mac)}</a>` : `<span>Answer at ${esc(mac)}.</span>`);
  const unreadableHtml = ({ key, mac, readOnly, pageHref }) => `<section class="ask" aria-label="Question in the terminal">${head('Waiting for you')}<p>Cockpit can't show what this chat is asking.</p><div class="ask-foot">${readOnly ? answerThere(mac, pageHref) : termLink(key)}</div></section>`;
  function doneHtml(d) { return `<div class="ask-foot"><span class="state">${esc(d.label)}</span></div>`; }
  const problemHtml = (sig, key) => (problems.has(sig) ? `<p class="why" role="alert">${esc(problems.get(sig))}</p>${key ? `<div class="ask-foot">${termLink(key)}</div>` : ''}` : '');
  // A refusal that sent nothing keeps the card live with its reason; one that is settled or unknown locks it.
  function settle(sig, r, okLabel, key) {
    problems.delete(sig);
    if (r.ok) return mark(sig, 'done', okLabel);
    if (r.status === 504) return mark(sig, 'done', NOT_CONFIRMED);
    if (r.status === 409 && SETTLED.test(r.body.error || '')) return mark(sig, 'done', 'Already answered');
    done.delete(sig);
    problems.set(sig, ['prompt not bindable', 'use the chat', 'use approve', 'pane unavailable'].includes(r.body.error) ? 'This one needs the terminal.' : Ck.failure(r));
    onChange();
  }

  function approvalHtml({ key, name, pending: p, mac, agent, readOnly, pageHref }) {
    const sig = sigOf(name, p), d = answered(sig);
    const command = String(p.displayCommand || p.dialogText || '').trim(), cut = /(?:…|\.\.\.)$/.test(command);
    const options = (p.options || []).filter(o => !(p.menuHash && o.persistent));
    const allow = options.find(o => !o.persistent && !o.freeText && !REFUSAL.test(String(o.label || '').trim()));
    const deny = options.find(o => REFUSAL.test(String(o.label || '').trim()));
    const usable = bound(p) && command && !cut && allow && deny;
    const foot = d ? doneHtml(d) : readOnly ? `<div class="ask-foot">${answerThere(mac, pageHref)}</div>`
      : usable ? `<div class="ask-foot"><button type="button" class="btn signal" data-ck="answer" data-key="${esc(allow.key)}">Allow once</button><button type="button" class="btn" data-ck="answer" data-key="${esc(deny.key)}">Don't allow</button><a class="btn quiet" href="${CkRouter.chatPath(key, 'terminal')}">Answer in the terminal</a></div>`
      : `<div class="ask-foot">${termLink(key)}</div>`;
    return `<section class="ask" aria-label="Approval needed" data-sig="${esc(sig)}" data-name="${esc(name)}" data-key="${esc(key || name)}">${head('Needs your OK · runs on ' + mac)}`
      + `<div><p><strong>${esc(agent)} wants to run a command on ${esc(mac)}</strong></p>${p.title && p.title !== command ? `<p class="why" dir="auto">${esc(p.title)}</p>` : ''}</div>`
      + (command ? code('Full command · runs on ' + mac, command) : '<p class="why">Cockpit can\'t show what this approves.</p>') + foot + problemHtml(sig, key) + '</section>';
  }
  function choiceHtml({ key, name, pending: p, mac, readOnly, pageHref }) {
    const sig = sigOf(name, p), d = answered(sig);
    const text = String(p.questionBody || p.body || p.title || 'A question for you').trim();
    const options = (p.options || []).filter(o => !(p.menuHash && o.persistent));
    const buttons = d ? doneHtml(d) : readOnly ? `<div class="ask-foot">${answerThere(mac, pageHref)}</div>`
      : !bound(p) || !options.length ? `<div class="ask-foot">${termLink(key)}</div>`
      : '<div class="q">' + options.map(o => (o.freeText ? termLink(key) : `<button type="button" class="opt" data-ck="answer" data-key="${esc(o.key)}"><span dir="auto">${esc(o.label)}</span></button>`)).join('') + '</div>';
    return `<section class="ask" aria-label="Question for you" data-sig="${esc(sig)}" data-name="${esc(name)}" data-key="${esc(key || name)}">${head('A question for you')}<p dir="auto">${esc(text)}</p>${buttons}${problemHtml(sig, key)}</section>`;
  }
  function formFor(name, hash) {
    let form = forms.get(name);
    if (!form || form.hash !== hash) forms.set(name, form = { hash, picks: new Map(), sending: false, sent: false, status: '' });
    return form;
  }
  // One single-select question answers in one tap; several questions or a multi-select keep the form.
  const oneTap = p => p.questions.length === 1 && !p.questions[0].multiSelect;
  const complete = (questions, form) => questions.every(q => { const pick = form.picks.get(q.index); return !!pick && (pick.other ? !!String(pick.text || '').trim() : pick.keys.length > 0); });
  function questionsHtml({ key, name, pending: p, mac, readOnly, pageHref }) {
    if (!p.questionsHash) {
      return `<section class="ask" aria-label="Questions for you">${head(p.questions.length + ' questions for you')}${p.questions.map(q => `<p dir="auto">${esc(q.text)}</p>`).join('')}`
        + `<div class="ask-foot">${readOnly ? answerThere(mac, pageHref) : termLink(key || name)}</div></section>`;
    }
    const form = formFor(key || name, p.questionsHash), off = form.sending || form.sent || readOnly ? ' disabled' : '', n = p.questions.length;
    const got = p.questions.filter(q => complete([q], form)).length;
    const fields = p.questions.map((q, i) => {
      const pick = form.picks.get(q.index) || { keys: [], other: false };
      return `<fieldset class="q"><legend><small>${i + 1} of ${n}${q.header ? ' · ' + esc(q.header) : ''}${q.multiSelect ? ' · choose any' : ''}</small><span dir="auto">${esc(q.text)}</span></legend>`
        + q.options.map(o => `<button type="button" class="opt${q.multiSelect ? ' multi' : ''}" data-ck="pick" data-index="${Number(q.index)}" data-key="${esc(o.key)}" aria-pressed="${pick.keys.includes(o.key)}"${off}><span dir="auto">${esc(o.label)}</span></button>`).join('')
        + (q.allowsFreeText ? `<button type="button" class="opt" data-ck="other" data-index="${Number(q.index)}" aria-pressed="${!!pick.other}"${off}><span>Type an answer…</span></button>`
          + (pick.other ? `<input class="ask-text" data-index="${Number(q.index)}" maxlength="2000" dir="auto" aria-label="Your answer" value="${esc(pick.text || '')}"${off}>` : '') : '')
        + '</fieldset>';
    }).join('');
    const label = form.sending ? 'Sending…' : form.sent ? (form.status === ASK_PARTIAL ? 'Not confirmed' : form.status || 'Answered') : 'Send answers';
    const typed = p.questions.some(q => form.picks.get(q.index)?.other);
    const foot = readOnly ? answerThere(mac, pageHref)
      : oneTap(p) && !typed && !form.sending && !form.sent ? '<span>Tap an answer to send it.</span>'
      : oneTap(p) && !typed ? `<span class="state">${esc(label)}</span>`
      : `<button type="button" class="btn signal" data-ck="send-answers"${off || (complete(p.questions, form) ? '' : ' disabled')}>${esc(label)}</button><span data-count>${got} of ${n} answered</span>`;
    return `<section class="ask" aria-label="Questions for you" data-sig="${esc(sigOf(name, p))}" data-name="${esc(name)}" data-key="${esc(key || name)}">${head(n === 1 ? 'A question for you' : n + ' questions for you')}${fields}`
      + `<div class="ask-foot">${foot}</div>${form.status ? `<p class="why" role="status">${esc(form.status)}</p>` : ''}${form.status && !form.sent && key ? `<div class="ask-foot">${termLink(key)}</div>` : ''}</section>`;
  }
  function requestHtml({ entry, mac }) {
    const body = entry.body || {}, who = entry.requestedBy || {}, d = answered('req:' + entry.id);
    const meta = [`Folder: ${body.cwd || 'none'}`, `Agent: ${body.provider || 'claude'}`, `Model: ${body.model || 'default'}`, `Effort: ${body.effort || 'default'}`, `Mode: ${body.profile === 'nondev' ? 'safe' : 'full access'}`].join(' · ');
    const sig = 'req:' + entry.id, foot = entry.status === 'failed' ? doneHtml({ label: "Couldn't start the chat: " + (entry.error || 'no reason given') })
      : d ? doneHtml(d) : entry.status === 'approving' ? doneHtml({ label: 'Starting…' })
      : `<div class="ask-foot"><button type="button" class="btn signal" data-ck="request" data-decision="approve">Allow once</button><button type="button" class="btn" data-ck="request" data-decision="deny">Don't allow</button></div>`;
    return `<section class="ask" aria-label="Request to start a chat" data-request="${esc(entry.id)}">${head('Needs your OK · starts a chat on ' + mac)}`
      + `<div><p><strong>${esc(who.scope === 'hermes' ? 'Hermes' : who.label || who.id || 'Another Mac')} asks to start a chat: ${esc(body.title || 'untitled')}</strong></p><p class="why">${esc(meta)}</p></div>`
      + code('Full first message', body.prompt || 'No first message.') + foot + problemHtml(sig) + '</section>';
  }

  function html(opts) {
    if (opts.entry) return requestHtml(opts);
    const p = opts.pending;
    if (!p) return opts.unreadable ? unreadableHtml(opts) : '';
    if (p.questions?.length) return questionsHtml(opts);
    if (p.kind === 'permission') return approvalHtml(opts);
    return choiceHtml(opts);
  }
  function render(container, opts) { container.innerHTML = html(opts); }

  async function answer(el, current) {
    const card = el.closest('[data-sig]'), name = card.dataset.name, sig = card.dataset.sig, p = current(name);
    if (!p || sigOf(name, p) !== sig) return onChange();
    if (answered(sig)) return;
    mark(sig, 'sending', 'Sending…');
    const body = p.menuHash ? { key: el.dataset.key, menuHash: p.menuHash } : { choice: el.dataset.key, promptId: p.promptId };
    const r = await Ck.call(`/api/chats/${enc(name)}/${p.menuHash ? 'menu-key' : 'approve'}`, { method: 'POST', body, deadline: true });
    settle(sig, r, 'Answered', card.dataset.key);
  }
  // Safari keeps focus in the answer box when a button is tapped, and a focused box holds back the redraw.
  function blurAnswerBox() { const active = globalThis.document?.activeElement; if (active?.matches?.('.ask-text')) active.blur(); }
  function pick(el, current) {
    const card = el.closest('[data-sig]'), name = card.dataset.name, p = current(name);
    if (el.dataset.ck !== 'other') blurAnswerBox();
    if (!p?.questions || !p.questionsHash || sigOf(name, p) !== card.dataset.sig) return onChange();
    const form = formFor(card.dataset.key || name, p.questionsHash), index = Number(el.dataset.index), q = p.questions.find(x => x.index === index);
    if (!q || form.sending || form.sent) return;
    const choice = form.picks.get(index) || { keys: [], other: false, text: '' };
    if (el.dataset.ck === 'other') Object.assign(choice, { other: true, keys: [] });
    else if (q.multiSelect) choice.keys = choice.keys.includes(el.dataset.key) ? choice.keys.filter(k => k !== el.dataset.key) : [...choice.keys, el.dataset.key];
    else Object.assign(choice, { keys: [el.dataset.key], other: false });
    if (el.dataset.ck !== 'other') choice.other = false;
    form.picks.set(index, choice);
    if (oneTap(p) && el.dataset.ck === 'pick') return send(name, p, form);
    onChange();
  }
  function type(input, current) {
    const name = input.closest('[data-sig]').dataset.name, p = current(name);
    if (!p?.questions) return;
    const form = formFor(input.closest('[data-sig]').dataset.key || name, p.questionsHash), choice = form.picks.get(Number(input.dataset.index));
    if (!choice) return;
    choice.text = input.value;
    // The form is not redrawn while its text box has focus, so the Send button follows the text here.
    const send = input.closest('[data-sig]').querySelector('[data-ck="send-answers"]');
    if (send) send.disabled = form.sending || form.sent || !complete(p.questions, form);
    const counter = input.closest('[data-sig]').querySelector('[data-count]');
    if (counter) counter.textContent = `${p.questions.filter(q => complete([q], form)).length} of ${p.questions.length} answered`;
  }
  async function sendAnswers(el, current) {
    const card = el.closest('[data-sig]'), name = card.dataset.name, p = current(name);
    blurAnswerBox();
    if (!p?.questions || !p.questionsHash || sigOf(name, p) !== card.dataset.sig) return onChange();
    return send(name, p, formFor(card.dataset.key || name, p.questionsHash));
  }
  async function send(name, p, form) {
    if (form.sending || form.sent || !complete(p.questions, form)) return;
    const answers = p.questions.map(q => { const c = form.picks.get(q.index); return c.other ? { index: q.index, text: c.text } : { index: q.index, keys: c.keys.slice().sort() }; });
    form.sending = true; form.status = ''; onChange();
    const r = await Ck.call(`/api/chats/${enc(name)}/answers`, { method: 'POST', body: { questionsHash: p.questionsHash, answers }, deadline: Ck.tapDeadline() + 10000 });
    form.sending = false;
    if (r.ok) form.sent = true;
    else if (r.body.partial || r.status === 504) { form.sent = true; form.status = ASK_PARTIAL; }
    else if (r.status === 409 && SETTLED.test(r.body.error || '')) { form.sent = true; form.status = 'Already answered'; }
    else form.status = Ck.failure(r);
    onChange();
  }
  async function decide(el) {
    const id = el.closest('[data-request]').dataset.request, sig = 'req:' + id, approve = el.dataset.decision === 'approve';
    if (answered(sig)) return;
    mark(sig, 'sending', approve ? 'Starting the chat…' : 'Saying no…');
    const r = await Ck.call(`/api/approvals/${enc(id)}/${approve ? 'approve' : 'deny'}`, { method: 'POST', body: {}, deadline: true, ms: Ck.CREATE_MS });
    settle(sig, r, approve ? 'Allowed · chat started' : 'Not allowed');
  }
  const count = p => (p?.questions?.length || (p ? 1 : 0));
  const decidedRequests = () => new Set([...done.keys(), ...problems.keys()].filter(k => k.startsWith('req:')).map(k => k.slice(4)));
  return { html, render, answerThere, decidedRequests, answer, pick, type, sendAnswers, decide, count, set onChange(fn) { onChange = fn; } };
})();
