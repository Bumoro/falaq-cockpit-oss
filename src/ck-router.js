// Hash routes of /new: #/chats, #/chats/<key>[/terminal|/files], #/new, #/more[/<section>].
// A chat key is the chat name on this Mac, name@mac on another Mac, s-<id> for a session started
// outside Cockpit, and req-<id> for a request to start a chat.
globalThis.CkRouter = (() => {
  'use strict';
  const KEY = /^[A-Za-z0-9._@:-]{1,120}$/;
  const SUBS = ['terminal', 'files'];
  function decode(part) { try { return decodeURIComponent(part); } catch (_) { return ''; } }
  function parse(hash) {
    const parts = String(hash || '').replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean).map(decode);
    const view = ['chats', 'new', 'more'].includes(parts[0]) ? parts[0] : 'chats';
    const route = { view, chat: '', sub: '', section: '' };
    if (parts[0] === 'chats' && KEY.test(parts[1] || '')) {
      route.chat = parts[1];
      route.sub = SUBS.includes(parts[2]) ? parts[2] : '';
    }
    if (view === 'more' && /^[a-z-]{1,30}$/.test(parts[1] || '')) route.section = parts[1];
    return route;
  }
  const current = () => parse(globalThis.location?.hash);
  function go(path) { globalThis.location.hash = String(path).startsWith('#') ? path : '#' + path; }
  const chatPath = (key, sub = '') => '#/chats/' + encodeURIComponent(key) + (sub ? '/' + sub : '');
  function notify() {
    const route = current();
    globalThis.dispatchEvent?.(new CustomEvent('ck:route', { detail: route }));
    return route;
  }
  return { parse, current, go, chatPath, notify };
})();
