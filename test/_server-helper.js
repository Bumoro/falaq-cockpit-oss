// Shared helpers for tests that spawn server.js. Not a *.test.js file, so node --test skips it.
const net = require('net');

// An OS-assigned free port. Fixed ports collide when node --test runs files concurrently: two
// files on one port means one test silently talks to the OTHER file's server (and its env).
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// Poll until the server WE spawned answers. Requires the X-Cockpit-Pid header to match proc.pid,
// so a stray server holding the port (EADDRINUSE race) fails the test instead of receiving its
// requests — that is how a test once reached the real tmux socket and launched a real claude.
async function waitForServer(base, proc, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (proc && proc.exitCode !== null) throw new Error(`server process exited (code ${proc.exitCode}) before ready at ${base}`);
    let res = null;
    try { res = await fetch(`${base}/api/token`); } catch (e) { /* not listening yet */ }
    if (res && res.ok) {
      const pid = res.headers.get('x-cockpit-pid');
      if (!proc || pid === String(proc.pid)) return;
      throw new Error(`${base} is served by pid ${pid}, not the spawned server ${proc.pid}`);
    }
    if (Date.now() > deadline) throw new Error(`server did not start within ${timeoutMs}ms at ${base}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

// Wait for the writer to exit before removing its temporary state. Async audit
// operations can otherwise create files during recursive cleanup (ENOTEMPTY).
// A server that ignores SIGTERM (its event loop stuck) is killed after 5 s, so a failing test's
// cleanup can never hang the whole suite.
async function stopServer(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise(resolve => proc.once('exit', resolve));
  proc.kill();
  let timer;
  const stuck = await Promise.race([exited.then(() => false), new Promise(resolve => { timer = setTimeout(resolve, 5000, true); })]);
  clearTimeout(timer);
  if (stuck) { proc.kill('SIGKILL'); await exited; }
}

module.exports = { freePort, waitForServer, stopServer };
