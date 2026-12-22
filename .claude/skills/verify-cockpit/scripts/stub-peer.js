// A minimal peer Cockpit ("mini") for fleet-mode checks: one chat that has new activity every 20 s.
// Usage: node stub-peer.js PORT   (answers the peer API with X-Cockpit-Peer-Api: 1)
const http = require('http');
const port = Number(process.argv[2]), started = Date.now();
http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const tick = Math.floor((Date.now() - started) / 20000), url = req.url.split('?')[0];
    const reply = url === '/api/whoami' ? { scope: 'peer', id: 'stub-peer', label: 'mini' }
      : url === '/api/sessions' ? [{ sessionId: 'mini-1', chatName: 'ck-mini-report', provider: 'claude', state: tick % 2 ? 'running' : 'idle', client: 'Example-App', purposeTitle: 'Mini report run', lastActivityAt: started + tick * 20000, lastPrompt: 'Run the mini report' }]
      : url === '/api/chats' ? [{ name: 'ck-mini-report', title: 'Mini report', alive: true, createdAt: started, createdBy: { scope: 'ui' } }]
      : url.endsWith('/screen') ? 'Mini screen ' + tick
      : url.endsWith('/messages') ? [{ role: 'you', blocks: [{ type: 'text', text: 'Run the mini report' }] }, { role: 'claude', blocks: [{ type: 'text', text: 'Mini reply #' + tick }] }]
      : url === '/api/approvals' ? { approvals: [] } : { ok: true };
    res.setHeader('X-Cockpit-Peer-Api', '1');
    res.setHeader('Content-Type', typeof reply === 'string' ? 'text/plain' : 'application/json');
    res.end(typeof reply === 'string' ? reply : JSON.stringify(reply));
  });
}).listen(port, '127.0.0.1', () => console.log('stub peer on ' + port));
