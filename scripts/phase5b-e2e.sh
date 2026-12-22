#!/bin/bash
# Disposable real-runtime fixtures for the separate post-review computer-use dispatch.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
usage() {
  cat <<'USAGE'
Usage: bash scripts/phase5b-e2e.sh [--hold]
  No arguments: start two disposable servers, check readiness, then tear down.
  --hold: keep servers running for E2E; Ctrl-C tears down both private tmux servers.
  CK_TEST_CLOCK_FILE=/absolute/path: optional integer-ms clock file, reread per call.
  CK_TEST_PEER_DEBOUNCE_MS=1000: fixture default (allowed range 1000..600000).
  Logs/state are retained; provision Claude login only in printed disposable config dirs.
USAGE
}
case "${1:-}" in
  '') hold=0 ;;
  --hold) hold=1 ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
fixture="$(mktemp -d /tmp/ck5b-e2e.XXXXXX)"
pids=()
workspace=""
cleanup() {
  # Bash 3.2 treats an empty array as unset under nounset.
  for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null || true; done
  for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" 2>/dev/null || true; done
  for host in laptop mini; do
    TMUX_TMPDIR="$fixture/$host/tmux" tmux kill-server 2>/dev/null || true
  done
  if [ -n "$workspace" ]; then rm -rf -- "$workspace"; fi
  echo "Fixtures and evidence retained at $fixture"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
# Keep the dev workspace beneath the real home (chats.js requires this),
# outside the checkout so fixture files never become repository changes.
mkdir -p "$HOME/.cache"
workspace="$(mktemp -d "$HOME/.cache/ck5b-e2e.XXXXXX")"
mkdir -p "$fixture/runtime" "$workspace/laptop" "$workspace/mini"
printf '%s\n' "$workspace" > "$fixture/workspace-path"
cp -R "$repo/src/." "$fixture/runtime/"
unset TMUX TMUX_PANE CK_LAUNCHD
export CK_TEST_MODE=1
export CK_TEST_CLOCK_FILE="${CK_TEST_CLOCK_FILE:-}"
export CK_TEST_PEER_DEBOUNCE_MS="${CK_TEST_PEER_DEBOUNCE_MS:-1000}"
# Disposable Serve transport: preserve the logical HTTPS origin in peer config
# and approval URLs, but connect only to B's real remote loopback listener.
# This does not verify production TLS/DNS and never contacts a public hostname.
cat > "$fixture/loopback-transport.cjs" <<'NODE'
const http = require('node:http');
const fetchActual = globalThis.fetch;
globalThis.fetch = (input, options = {}) => {
  const url = new URL(input);
  if (url.origin !== 'https://laptop.test.ts.net') return fetchActual(input, options);
  const headers = new Headers(options.headers);
  headers.set('Host', 'laptop.test.ts.net');
  const target = new URL(url.pathname + url.search, 'http://127.0.0.1:' + process.env.CK_FIXTURE_LAPTOP_REMOTE_PORT);
  // Node fetch does not preserve a custom Host on all supported versions.
  return new Promise((resolve,reject) => {
    const request = http.request(target, {method:options.method || 'GET',headers:Object.fromEntries(headers),signal:options.signal}, response => {
      const chunks = [];
      response.on('data',chunk=>chunks.push(chunk));
      response.on('error',reject);
      response.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:response.statusCode,headers:response.headers})));
    });
    request.on('error',reject);
    request.end(options.body);
  });
};
NODE
laptop_remote=""
laptop_port=""
for host in laptop mini; do
  state="$fixture/$host"
  mkdir -p "$state/sessions" "$state/claude-config/projects" "$state/codex" "$state/antigravity" "$state/tmux"
  cp "$repo/src/nondev-profile.json" "$state/nondev-profile.json"
  printf '%s\n' "$repo" > "$state/.repo-root"
  export TMUX_TMPDIR="$state/tmux"
  export CK_NONDEV_ROOT="$state/nondev" CK_DISPATCH_ROOT="$state/dispatch" CK_CODEX_LAUNCH_ROOT="$state/codex-launch"
  node - "$fixture/runtime" "$state" "$host" "$repo/hermes-policy.json.template" "$workspace/$host" <<'NODE'
const fs = require('fs'), path = require('path');
const [runtime, state, host, policyFile, workspace] = process.argv.slice(2);
const { TokenStore } = require(path.join(runtime, 'security'));
fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({hostId:host, alwaysOn:true, pairHost:host+'.test.ts.net', allowedHosts:[host+'.test.ts.net'], ...(host==='laptop'?{peerPolicy:{workspaces:{fixture:workspace}},hermesEvents:{mode:'peer-source'}}:{})}));
const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
policy.notify = {quietHours:null};
policy.approvals.operatorReply = 'single_use';
policy.workspaces['laptop:fixture'] = {host:'laptop',alias:'fixture'};
for (const entry of Object.values(policy.workspaces)) if (entry.host === 'mini') entry.path = workspace;
fs.writeFileSync(path.join(state,'hermes-policy.json'), JSON.stringify(policy), {mode:0o600});
if (host === 'mini') {
  fs.copyFileSync(path.join(state,'..','laptop','peer.token'), path.join(state,'laptop.token'));
  fs.chmodSync(path.join(state,'laptop.token'),0o600);
  const file=path.join(state,'config.json'), config=JSON.parse(fs.readFileSync(file));
  config.peers=[{alias:'laptop',url:'https://laptop.test.ts.net',tokenFile:'laptop.token'}];
  fs.writeFileSync(file,JSON.stringify(config));
}
const tokens = new TokenStore(state);
for (const scope of ['peer','hermes']) fs.writeFileSync(path.join(state, scope+'.token'), tokens.mint(scope,'e2e-fixture').token, {mode:0o600});
NODE
  port="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
  remote="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
  export CK_FIXTURE_LAPTOP_REMOTE_PORT="$laptop_remote"
  CLAUDE_CONFIG_DIR="$state/claude-config" COCKPIT_DIR="$state" CK_PROJECTS_DIR="$state/claude-config/projects" CK_CODEX_DIR="$state/codex" CK_ANTIGRAVITY_DIR="$state/antigravity" CK_OLLAMA_URL="http://127.0.0.1:1" CK_CCUSAGE_CMD=/usr/bin/false CK_LOCAL_LLM_BIN=/usr/bin/false AGENT_DASHBOARD_PORT="$port" CK_REMOTE_PORT="$remote" CK_MODELS_DISABLE_REFRESH=1 node --require "$fixture/loopback-transport.cjs" "$fixture/runtime/server.js" > "$state/server.log" 2>&1 &
  pid=$!; pids+=("$pid")
  printf '%s\n' "$pid" > "$state/server.pid"
  node - "$state" "$port" "$pid" <<'NODE'
const fs = require('fs'), path = require('path');
const [state, port, pid] = process.argv.slice(2), base = 'http://127.0.0.1:'+port;
(async()=>{
  let lastError = 'no response';
  for(let i=0;i<200;i++) {
    try {
      const response=await fetch(base+'/api/token');
      if(response.ok && response.headers.get('x-cockpit-pid')===pid) {
        fs.writeFileSync(path.join(state,'ui.token'),await response.text(),{mode:0o600});
        const events=await fetch(base+'/api/events-hermes',{headers:{Authorization:'Bearer '+fs.readFileSync(path.join(state,'peer.token'),'utf8')}});
        if(events.status!==200) throw Error('events route '+events.status);
        console.log('PASS '+path.basename(state)+' source route: '+events.status);
        return;
      }
      lastError = 'token route '+response.status+'; expected pid '+pid+', received '+response.headers.get('x-cockpit-pid');
    } catch (error) { lastError = error.stack || String(error); if (error.cause) lastError += '\nCause: '+String(error.cause); }
    await new Promise(r=>setTimeout(r,100));
  }
  throw Error('fixture server not ready; last fetch error: '+lastError);
})().catch(e=>{console.error(e.message);process.exitCode=1});
NODE
  if [ "$host" = laptop ]; then laptop_port="$port"; laptop_remote="$remote"; fi
  node - "$state" "$port" "$remote" "$workspace/$host" <<'NODE'
const fs = require('fs'), path = require('path');
const [state, port, remotePort, workspace] = process.argv.slice(2);
fs.writeFileSync(path.join(state,'fixture.json'), JSON.stringify({port:Number(port),remotePort:Number(remotePort),workspace,pid:Number(fs.readFileSync(path.join(state,'server.pid'),'utf8')),clockFile:process.env.CK_TEST_CLOCK_FILE || null,peerDebounceMs:process.env.CK_TEST_PEER_DEBOUNCE_MS},null,2));
NODE
  echo "$host browser: http://127.0.0.1:$port/m ; remote test port: $remote ; state: $state"
done
# Real A -> B remote request and MCP read: no chat/provider is launched.
node - "$fixture" <<'NODE'
const fs = require('fs'), path = require('path'), assert = require('assert/strict');
const root = process.argv[2];
const host = name => ({ ...JSON.parse(fs.readFileSync(path.join(root,name,'fixture.json'))), token:fs.readFileSync(path.join(root,name,'ui.token'),'utf8') });
(async () => {
  const a = host('mini'), base = 'http://127.0.0.1:' + a.port;
  const created = await fetch(base + '/api/peers/laptop/chats', {method:'POST',headers:{'x-cockpit-token':a.token,'Content-Type':'application/json'},body:JSON.stringify({cwd:'fixture',profile:'dev',model:'haiku',prompt:'Fixture origin verification; do not approve.'})});
  assert.equal(created.status,202,await created.clone().text());
  const {pendingApproval:id} = await created.json();
  assert.ok(id);
  const expected = 'https://laptop.test.ts.net/m#approval-' + id;
  const bearer = fs.readFileSync(path.join(root,'mini','hermes.token'),'utf8');
  for (let i = 0; i < 40; i++) {
    const response = await fetch(base + '/mcp',{method:'POST',headers:{Authorization:'Bearer '+bearer,'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'cockpit_events',arguments:{limit:50}}})});
    const result = await response.json();
    const events = JSON.parse(result.result.content[0].text).events;
    const event = events.find(e => e.type === 'approval.pending' && e.data.id === id);
    if (event) {
      assert.equal(event.data.url,expected);
      fs.writeFileSync(path.join(root,'peer-origin-check.json'),JSON.stringify({id,url:event.data.url},null,2));
      console.log('PASS A -> B remote approval event retains matching MCP URL');
      return;
    }
    await new Promise(r=>setTimeout(r,500));
  }
  throw Error('Peer approval event did not reach A MCP');
})().catch(error=>{console.error(error);process.exitCode=1});
NODE
echo "Clock file: ${CK_TEST_CLOCK_FILE:-unset (wall clock)} ; peer debounce: $CK_TEST_PEER_DEBOUNCE_MS ms"
if [ "$hold" = 0 ]; then
  echo 'PASS disposable fixture readiness; tearing down (use --hold for E2E).'
  exit 0
fi
cat <<'STEPS'
Evidence checklist (see handoff §7):
1. Capture browser screenshots of pending approval hash, after a 3s refresh, and after decision.
2. Provision disposable Claude authentication/settings in the printed fixture claude-config directories. Use real haiku chats on these TEST instances; record finished/needs-you promptId and no-repeat evidence.
3. Verify scope isolation on both listeners and no event path sends TUI keys.
4. Fixture peer link and MCP policy are configured, including laptop:fixture and single-use operator replies. Create laptop chats through A's MCP to establish ownership. Verify lease/ACK, peer merge, restart, gap, and privacy; laptop approvals remain read-only.
5. Verify offline/queue debounce, urgent fairness, and signed push receiver.
Do not run live Telegram, relock, deployment, or production token commands.
STEPS
while :; do sleep 30; done
