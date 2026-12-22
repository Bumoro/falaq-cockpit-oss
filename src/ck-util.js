// Shared plumbing for /new: escaping, the page token, requests stamped with a tap deadline, short notices.
globalThis.Ck = (() => {
  'use strict';
  const TAP_MS = 10000, GRACE_MS = 3000, CREATE_MS = 100000;
  const TAP_EXPIRED = "That tap took too long and wasn't sent. Try again.";
  let lastToken = '', skew = 0;

  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const enc = encodeURIComponent;
  const bytes = text => new TextEncoder().encode(String(text)).length;

  // The page has one token cache, in CkStore; a store read that meets a 403 renews it.
  const token = () => CkStore.token().then(value => { lastToken = value; return value; });
  const renewToken = () => CkStore.refresh('chats').catch(() => null).then(token);
  // deadline: true stamps now + 10 s on the server's clock, a number is a deadline stamped at the tap,
  // false sends none. Any failure or timeout answers status 504 (outcome unknown).
  async function call(url, { method = 'GET', body, deadline = false, ms, onceKey } = {}) {
    const stamp = typeof deadline === 'number' ? deadline : deadline ? Date.now() + skew + TAP_MS : null;
    const wait = ms ?? (stamp ? Math.max(0, stamp - Date.now() - skew) + GRACE_MS : 15000);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), wait);
    const send = key => fetch(url, {
      method, cache: 'no-store', signal: controller.signal,
      headers: { 'x-cockpit-token': key, 'Content-Type': 'application/json', ...(stamp ? { 'x-ck-deadline': String(stamp) } : {}), ...(onceKey ? { 'idempotency-key': onceKey } : {}) },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    let key;
    try { key = await token(); } catch (error) {
      clearTimeout(timer);
      return error.message === '401' ? { ok: false, status: 401, body: { error: 'pair this device' }, text: '' } : { ok: false, status: 504, body: {}, text: '' };
    }
    try {
      let response = await send(key);
      if (response.status === 403) response = await send(await renewToken());
      const date = Date.parse(response.headers?.get?.('date') || '');
      if (date) skew = date - Date.now();
      const text = await response.text();
      let data = {};
      try { data = JSON.parse(text); } catch (_) { data = {}; }
      if (data && data.error === 'request expired') data.error = TAP_EXPIRED;
      return { ok: response.ok, status: response.status, body: data || {}, text };
    } catch (_) {
      return { ok: false, status: 504, body: {}, text: '' };
    } finally {
      clearTimeout(timer);
    }
  }
  const tapDeadline = () => Date.now() + skew + TAP_MS;
  const headers = () => ({ 'x-cockpit-token': lastToken });

  function errorText(code, { host = 'this Mac', detail, state } = {}) {
    code = String(code || 'Could not complete the request.');
    if (code === 'draft present' || detail === 'left in input box') return `There's unsent text in that chat's input box on ${host}. Clear it there, then send again.`;
    if (code === 'busy') return detail === 'command' ? 'That chat is still working. Send it when the chat is free.' : 'That chat is still working.';
    if (code === 'panel open') return 'A Claude panel is open. Close it first.';
    if (code === 'approval pending') return 'That chat is waiting on a question. Answer it first.';
    if (code === 'pane unavailable') return "Couldn't read the chat screen.";
    if (code === 'offline' || code === 'stale' || state === 'offline' || state === 'stale') return `${host} is offline.`;
    if (code === '504' || code.includes('outcome unknown')) return 'Not sure it was delivered. Refresh before retrying.';
    if (code === 'pair this device') return 'This device needs to be paired again.';
    if (code.startsWith('text exceeds 4000 characters')) return 'Too long: keep it under 4,000 characters.';
    if (code === 'control characters are not allowed') return 'Remove control characters from the message, then send again.';
    return code;
  }
  const failure = result => errorText(result.status === 504 ? '504' : result.body.error || String(result.status), { detail: result.body.detail, state: result.body.state });

  function toast(message) {
    const doc = globalThis.document;
    if (!doc?.createElement) return;
    doc.querySelector('.ck-toast')?.remove();
    const el = doc.createElement('div');
    el.className = 'ck-toast';
    el.setAttribute('role', 'status');
    el.textContent = message;
    doc.body.appendChild(el);
    setTimeout(() => el.remove(), 5000);
  }
  const ask = message => (globalThis.confirm ? globalThis.confirm(message) : true);

  function ago(ts) {
    const at = Number(ts) || Date.parse(ts) || 0, elapsed = Date.now() - at;
    if (!at) return '';
    if (elapsed < 60000) return 'now';
    if (elapsed < 3600000) return Math.floor(elapsed / 60000) + 'm';
    if (elapsed < 86400000) return Math.floor(elapsed / 3600000) + 'h';
    return Math.floor(elapsed / 86400000) + 'd';
  }
  function stripAnsi(text) {
    return String(text ?? '')
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/\x1b[ -/]*[0-9=>@-Z\\-_a-z]/g, '')
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  }
  const icon = name => `<svg class="i" aria-hidden="true"><use href="#i-${name}"/></svg>`;

  return { TAP_MS, CREATE_MS, esc, enc, bytes, call, tapDeadline, headers, token, renewToken, errorText, failure, toast, ask, ago, stripAnsi, icon };
})();
