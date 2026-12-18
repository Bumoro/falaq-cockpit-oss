'use strict';
// Events name a changed topic only; the page re-reads the JSON route itself. A client watches one
// chat (?chat=<name>, fingerprinted by chatSource) and reconnects to watch another.
const CHAT_NAME = /^ck-[a-z0-9-]{1,40}$/;

function createStream({ sources, chatSource = null, intervalMs = 250, pingMs = 15000, maxClients = 20, mac = () => '' }) {
  const clients = new Set(), seen = new Map();
  let version = 0, timer = null, ping = null, checking = false, epoch = 0;

  function topics() {
    const list = Object.keys(sources);
    if (chatSource) for (const client of clients) if (client.chat) list.push('chat:' + client.chat);
    return [...new Set(list)];
  }
  async function fingerprint(topic) {
    try { return String(await (topic.startsWith('chat:') ? chatSource(topic.slice(5)) : sources[topic]())); }
    catch (_) { return null; }
  }
  function drop(client) {
    clients.delete(client);
    if (!clients.size) idle();
  }
  function sendOrDrop(client, text) {
    if (!client.ready) return;
    if (client.res.writableEnded || client.res.destroyed) return drop(client);
    try { client.res.write(text); } catch (_) { drop(client); }
  }
  async function seedBaseline() {
    const unseeded = topics().filter(topic => !seen.has(topic)), started = epoch;
    const prints = await Promise.all(unseeded.map(fingerprint));
    if (started !== epoch) return;
    unseeded.forEach((topic, i) => { if (prints[i] !== null && !seen.has(topic)) seen.set(topic, prints[i]); });
  }
  function broadcast(topic) {
    const event = `event: change\ndata: ${JSON.stringify({ topic, v: ++version })}\n\n`;
    for (const client of [...clients]) if (!topic.startsWith('chat:') || topic === 'chat:' + client.chat) sendOrDrop(client, event);
  }
  async function check() {
    timer = null;
    checking = true;
    const list = topics(), started = epoch;
    for (const topic of seen.keys()) if (!list.includes(topic)) seen.delete(topic);
    const prints = await Promise.all(list.map(fingerprint));
    checking = false;
    if (!clients.size) { seen.clear(); return; }
    const readBeforeIdle = started !== epoch;
    if (readBeforeIdle) { if (!timer) timer = setTimeout(check, intervalMs); return; }
    for (let i = 0; i < list.length && started === epoch; i++) {
      if (prints[i] === null) continue;
      const before = seen.get(list[i]);
      seen.set(list[i], prints[i]);
      // A topic with no baseline yet (seeding was cut short, or its read failed) may already have
      // changed since a client's hello: name it once rather than lose that change.
      if (before !== prints[i]) broadcast(list[i]);
    }
    if (clients.size) timer = setTimeout(check, intervalMs);
  }
  function idle() {
    clearTimeout(timer); clearInterval(ping);
    timer = ping = null;
    seen.clear();
    epoch++;
  }
  async function handle(req, res) {
    if (clients.size >= maxClients) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '5' });
      return res.end(JSON.stringify({ error: 'too many open streams' }));
    }
    const chat = new URL(req.url, 'http://stream').searchParams.get('chat') || '';
    const client = { res, chat: CHAT_NAME.test(chat) ? chat : '', ready: false };
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    clients.add(client);
    res.on('close', () => { if (clients.has(client)) drop(client); });
    await seedBaseline();
    if (!clients.has(client)) return;
    client.ready = true;
    sendOrDrop(client, `retry: 2000\nevent: hello\ndata: ${JSON.stringify({ v: version, mac: mac() })}\n\n`);
    if (!clients.has(client)) return;
    if (!ping) ping = setInterval(() => { for (const c of [...clients]) sendOrDrop(c, ': ping\n\n'); }, pingMs);
    if (!timer && !checking) timer = setTimeout(check, intervalMs);
  }
  function stop() {
    for (const client of clients) { try { client.res.end(); } catch (_) {} }
    clients.clear();
    idle();
  }
  return { handle, clients: () => clients.size, stop };
}

module.exports = { createStream };
