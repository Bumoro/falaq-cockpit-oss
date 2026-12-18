const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPeers, loadPeerConfig, checkPeerBody, FORWARD_ROUTES, SYSTEM_READ_ROUTES, RESERVED_ALIASES } = require(process.env.CK_REPO_ROOT ? '../peers' : '../src/peers');
const ui = { scope: 'ui' }, hermes = { scope: 'hermes', id: 'h1' }, token = 'a'.repeat(64);
function setup(t, options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peers-'));
  fs.writeFileSync(path.join(stateDir, 'peer.token'), token, { mode: 0o600 });
  let clock = 1000, handler;
  const calls = [], events = [];
  const config = { hostId: 'mini', peers: [{ alias: 'laptop', url: 'http://127.0.0.1:12345', tokenFile: 'peer.token' }] };
  handler = (url) => ({ body: url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p1' } : [] });
  const peers = createPeers({ stateDir, config, now: () => clock, fetchImpl: async (url, opts) => {
    if (opts.method === 'GET') assert.equal(opts.body, undefined, 'GET must not carry a request body');
    calls.push({ url, opts }); const r = await handler(url, opts);
    return new Response(JSON.stringify(r.body), { status: r.status || 200, headers: r.headers || { 'X-Cockpit-Peer-Api': '1' } });
  }, ...options });
  peers.on('status', e => events.push(e));
  t.after(() => { peers.stop(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  return { peers, config, stateDir, calls, events, time: n => { clock = n; }, handler: fn => { handler = fn; }, async online() { peers.start(); peers.touch(); await peers.poll(); } };
}
test('frozen API and exact public/system route tables', t => {
  const { peers } = setup(t);
  assert.deepEqual(FORWARD_ROUTES, [['GET','/api/sessions'],['GET','/api/chats'],['GET','/api/chats/:name/screen'],['GET','/api/chats/:name/cursor'],['GET','/api/chats/:name/messages'],['GET','/api/chats/:name/transcript'],['GET','/api/chats/:name/mcp'],['POST','/api/chats'],['POST','/api/chats/:name/input'],['POST','/api/chats/:name/approve'],['POST','/api/chats/:name/menu-key'],['POST','/api/chats/:name/wrap'],['POST','/api/chats/:name/resume'],['DELETE','/api/chats/:name'],['GET','/api/approvals/:id'],['DELETE','/api/approvals/:id']]);
  assert.deepEqual(SYSTEM_READ_ROUTES, [['GET','/api/events-hermes']]);
  for (const name of ['list','fleet','touch','on']) assert.equal(typeof peers[name], 'function');
  for (const fn of [peers.forward, peers.request, peers.queue.cancel, peers.queue.release]) assert.equal(fn.length, 2);
});
test('menu-key requires a human origin before transport and attests UI independently of the body', async t => {
  const s = setup(t); await s.online();
  const route = '/api/chats/ck-a/menu-key', body = { key: '1', menuHash: 'a'.repeat(16), requestedBy: { scope: 'ui' } };
  const before = s.calls.length;
  for (const requestedBy of [hermes, { scope: 'mcp', id: 'm1' }, { scope: 'approver', id: 'a1' }, { scope: 'telegram', id: 't1' }, { scope: 'peer', id: 'p1' }, undefined]) {
    const result = await s.peers.forward('laptop', { method: 'POST', route, body, requestedBy });
    assert.equal(result.status, 403);
    assert.equal(result.body.error, 'human UI required');
  }
  assert.equal(s.calls.length, before, 'automation never reaches fetch, even with a forged UI body');
  assert.equal(s.peers.queue.list({ requestedBy: ui }).length, 0);
  for (const requestedBy of [ui, { scope: 'ui', id: 'paired-phone' }]) {
    const supplied = { ...body, requestedBy: { scope: 'hermes', id: 'forged' } };
    assert.equal((await s.peers.forward('laptop', { method: 'POST', route, body: supplied, requestedBy })).status, 200);
    assert.deepEqual(JSON.parse(s.calls.at(-1).opts.body), { key: '1', menuHash: 'a'.repeat(16), requestedBy: { scope: 'ui' } });
    assert.equal(supplied.requestedBy.scope, 'hermes', 'caller object is not modified');
  }
});
test('menu-key is never queued on an offline peer, transport failure or capacity refusal', async t => {
  for (const failure of ['offline', 'transport', 'capacity']) {
    const s = setup(t);
    if (failure !== 'offline') await s.online();
    s.handler(() => {
      if (failure === 'capacity') return { status: 429, body: { error: 'capacity full' } };
      throw new Error('offline');
    });
    const result = await s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/menu-key',
      body: { key: '1', menuHash: 'a'.repeat(16) }, requestedBy: ui });
    assert.equal(result.status, failure === 'capacity' ? 429 : 503);
    assert.equal(result.body.queued, undefined);
    assert.equal(s.peers.queue.list({ requestedBy: ui }).length, 0);
  }
});
test('config validates peers independently and never exposes credentials', t => {
  const s = setup(t), entry = s.config.peers[0];
  for (const bad of [{ alias:'bad/name' }, { alias:'mini' }, ...[...RESERVED_ALIASES].map(alias => ({alias})), {url:'http://example.com'}, {url:'https://example.com/path'}, {url:'https://u:p@example.com'}, {tokenFile:'../peer.token'}, {tokenFile:'/tmp/peer.token'}, {tokenFile:'missing'}]) {
    const rows = loadPeerConfig({hostId:'mini',peers:[{...entry,...bad},entry]}, s.stateDir);
    assert.equal(rows[0].status, 'disabled'); if (bad.alias !== undefined) assert.equal(rows[1].status,'offline');
    assert.ok(!JSON.stringify(rows).includes(token));
  }
  assert.equal(loadPeerConfig({ ...s.config, peers:[entry,entry] },s.stateDir)[1].lastError,'duplicate peer alias');
  assert.ok(loadPeerConfig({peers:[entry]},s.stateDir).every(x => x.lastError === 'hostId must be set when peers are configured'));
  fs.chmodSync(path.join(s.stateDir,'peer.token'),0o644);
  assert.equal(loadPeerConfig(s.config,s.stateDir)[0].status,'disabled');
});
test('body byte and character boundaries are checked before enqueue', () => {
  for (const [route, body, over] of [['/api/chats',{prompt:'é'.repeat(2048)},{prompt:'a'.repeat(4097)}],['/api/chats/ck-a/input',{mode:'paste',text:'x'.repeat(32768)},{mode:'paste',text:'x'.repeat(32769)}],['/api/chats/ck-a/input',{text:'x'.repeat(4000)},{text:'x'.repeat(4001)}],['/api/chats/ck-a/wrap',{x:'x'.repeat(99992)},{x:'x'.repeat(99993)}]]) {
    assert.equal(checkPeerBody(route,body),null); assert.equal(checkPeerBody(route,over).status,413);
  }
  for (const body of [{mode:'unknown',text:'draft bypass'}, {mode:null,text:'draft bypass'}, {text:123}, {text:{}}]) assert.equal(checkPeerBody('/api/chats/ck-a/input',body).status,400);
  for (const body of [{queue:true},{forceAppend:true}]) assert.equal(checkPeerBody('/api/chats/ck-a/input',body).status,400);
});
test('polling starts after bind, sleeps without demand, caches raw pending and closed chats', async t => {
  const pending = {kind:'permission',promptId:'p'}, local = {name:'ck-local',closed:true};
  const s = setup(t,{buildLocal:()=>({sessions:[{name:'local'}],chats:[local]})});
  await s.peers.poll(); assert.equal(s.calls.length,0); s.peers.start(); await s.peers.poll(); assert.equal(s.calls.length,0);
  s.handler(url => ({body:url.pathname === '/api/whoami' ? {scope:'peer',id:'p1'} : url.pathname === '/api/sessions' ? [{name:'ck-a',pending},{name:'ck-b'}] : [{name:'ck-a',closed:true}]}));
  s.peers.touch(); await s.peers.poll(); assert.equal(s.calls.length,3);
  const f = s.peers.fleet(); assert.equal(f.chats.length,0); assert.deepEqual(f.sessions[1].pending,pending); assert.ok(!('pending' in f.sessions[2])); assert.equal(s.peers.fleet({closed:true}).chats.length,2); assert.ok(!('host' in local));
  s.time(602000); await s.peers.poll(); assert.equal(s.calls.length,3); assert.equal(s.peers.fleet().hosts[1].stale,true);
  await s.peers.poll(); assert.equal(s.calls.length,5); assert.equal(s.events[0].status,'online');
});
test('classification gives auth precedence and enforces minute retries; three failures back off', async t => {
  for (const [response,status] of [[{status:401,body:{},headers:{}},'auth_error'],[{status:403,body:{},headers:{}},'auth_error'],[{status:403,body:{}},'auth_error'],[{body:{},headers:{}},'version_mismatch'],[{body:{scope:'ui'}},'auth_error']]) {
    const s=setup(t); s.handler(()=>response); await s.online(); assert.equal(s.peers.list()[0].status,status);
    assert.equal((await s.peers.forward('laptop',{method:'POST',route:'/api/chats',body:{prompt:'x'},requestedBy:ui})).status,502);
    if(status==='auth_error') {s.time(60999); await s.peers.poll(); assert.equal(s.calls.length,1);s.time(61000);await s.peers.poll();assert.equal(s.calls.length,2);}
  }
  const s=setup(t);s.handler(()=>{throw new Error(token);}); await s.online();
  s.time(6000);await s.peers.poll();s.time(11000);await s.peers.poll();s.time(70999);await s.peers.poll();assert.equal(s.calls.length,3);
  s.time(71000);await s.peers.poll();assert.equal(s.calls.length,4);assert.ok(!JSON.stringify(s.peers.list()).includes(token));
});
test('forward walls, query filtering, body checks, offline queue and system-only reads', async t => {
  const s=setup(t);await s.online();const before=s.calls.length;
  await assert.rejects(s.peers.forward('laptop',{route:'/api/sessions'}),TypeError);
  await assert.rejects(s.peers.forward('laptop',{route:'/api/sessions',requestedBy:{scope:'peer',id:'p'}}),TypeError);
  for(const action of ['screen','cursor','transcript','messages']) assert.equal((await s.peers.forward('laptop',{route:`/api/chats/ck-a/${action}`,requestedBy:hermes})).status,403);
  assert.equal((await s.peers.forward('laptop',{route:'/api/events-hermes',requestedBy:ui})).status,403);
  assert.equal((await s.peers.request('laptop',{route:'/api/events-hermes',requestedBy:hermes})).status,403);
  assert.equal(s.calls.length,before);
  await s.peers.request('laptop',{route:'/api/events-hermes',query:{since:0,limit:100,epoch:'abc-123'}});
  assert.equal((await s.peers.request('laptop',{route:'/api/events-hermes',query:{limit:101}})).status,400);
  await s.peers.forward('laptop',{method:'POST',route:'/api/chats/ck-a/input',body:{text:'x'},query:{x:'SECRET'},requestedBy:ui});
  assert.equal(s.calls.at(-1).url.search,'');assert.ok(s.calls.at(-1).opts.headers['Idempotency-Key']);assert.equal(s.calls.at(-1).opts.redirect,'error');
  s.handler(()=>{throw new Error('transport');});
  const queued=await s.peers.forward('laptop',{method:'POST',route:'/api/chats/ck-a/input',body:{text:'x'},requestedBy:ui,idempotencyKey:'stable'});assert.equal(queued.status,202);
  assert.equal((await s.peers.forward('laptop',{method:'POST',route:'/api/chats/ck-a/approve',body:{choice:'1',promptId:'p'},requestedBy:ui})).status,503);
  assert.equal((await s.peers.forward('laptop',{method:'POST',route:'/api/chats',body:{prompt:'x'.repeat(4097)},requestedBy:ui})).status,413);
  assert.equal(s.peers.queue.list({requestedBy:ui}).length,1);
});
test('token rotation and reflected credential protection', async t => {
  const s=setup(t);await s.online();const rotated='b'.repeat(64);
  fs.writeFileSync(path.join(s.stateDir,'replacement'),rotated,{mode:0o600});fs.renameSync(path.join(s.stateDir,'replacement'),path.join(s.stateDir,'peer.token'));
  s.handler(()=>({body:{error:rotated},headers:{'X-Cockpit-Peer-Api':'1','Retry-After':rotated}}));
  const result=await s.peers.forward('laptop',{route:'/api/sessions',requestedBy:ui});
  assert.equal(s.calls.at(-1).opts.headers.Authorization,`Bearer ${rotated}`);assert.equal(result.status,502);assert.ok(!JSON.stringify(result).includes(rotated));
});
test('forward timeout queues only create/input and marks uncertain mutations', async t => {
  for(const [method,route,expected] of [['POST','/api/chats',202],['POST','/api/chats/ck-a/input',202],['POST','/api/chats/ck-a/approve',504],['POST','/api/chats/ck-a/menu-key',504],['POST','/api/chats/ck-a/wrap',504],['POST','/api/chats/ck-a/resume',504],['DELETE','/api/chats/ck-a',504],['GET','/api/sessions',504]]) {
    const s=setup(t,{timeouts:{mutation:5,read:5}});await s.online();
    s.handler((url,opts)=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>{},20);opts.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(new Error('timeout'));},{once:true});}));
    const result=await s.peers.forward('laptop',{method,route,body:method==='POST'?{text:'x',prompt:'x'}:undefined,requestedBy:ui,idempotencyKey:'retry-key'});
    assert.equal(result.status,expected);if(expected===504)assert.match(result.body.error,method==='GET'?/timeout/:/outcome unknown/);
  }
});
test('plain input keeps its limits and newline collapse while using draft-safe paste remotely', async t => {
  const s=setup(t);await s.online();
  await s.peers.forward('laptop',{method:'POST',route:'/api/chats/ck-a/input',body:{text:'first\n\r\nsecond'},requestedBy:ui});
  assert.deepEqual(JSON.parse(s.calls.at(-1).opts.body),{text:'first second',mode:'paste'});
  const count=s.calls.length;
  assert.equal((await s.peers.forward('laptop',{method:'POST',route:'/api/chats/ck-a/input',body:{text:'x'.repeat(4001)},requestedBy:ui})).status,413);
  assert.equal(s.calls.length,count);
});
test('invalid diagnostic aliases cannot shadow valid configured aliases', t => {
  const s=setup(t), entry=s.config.peers[0];
  const rows=loadPeerConfig({hostId:'mini',peers:[{...entry,alias:'invalid alias'}, {...entry,alias:'invalid-1'}]},s.stateDir);
  assert.equal(rows[0].status,'disabled');assert.equal(rows[1].status,'offline');assert.notEqual(rows[0].alias,rows[1].alias);
});
test('policy 403 is terminal for queued input without poisoning peer health', async t => {
  const s=setup(t); s.handler(()=>{throw new Error('offline');}); await s.online();
  const queued=await s.peers.forward('laptop',{method:'POST',route:'/api/chats/ck-a/input',body:{text:'first'},requestedBy:ui});
  s.handler(url=>url.pathname.endsWith('/input')?{status:403,body:{error:'forbidden for peer'}}:{body:url.pathname==='/api/whoami'?{scope:'peer',id:'p1'}:[]});
  s.time(6000);await s.peers.poll();
  assert.equal(s.peers.queue.list({requestedBy:ui}).find(x=>x.id===queued.body.queued).status,'failed');
  assert.equal(s.peers.list()[0].status,'online');
  assert.equal((await s.peers.forward('laptop',{route:'/api/chats',requestedBy:ui})).status,200);
});
test('online input waits behind a queued head in busy backoff, including held lanes', async t => {
  const s=setup(t), delivered=[];s.handler(()=>{throw new Error('offline');});await s.online();
  const input=text=>({method:'POST',route:'/api/chats/ck-a/input',body:{text},requestedBy:ui});
  const first=await s.peers.forward('laptop',input('first'));assert.equal(first.status,202);
  let busy=true;
  s.handler((url,opts)=>{
    if(url.pathname.endsWith('/input')) {if(busy)return {status:409,body:{error:'busy'}};delivered.push(JSON.parse(opts.body).text);return {body:{ok:true}};}
    return {body:url.pathname==='/api/whoami'?{scope:'peer',id:'p1'}:[]};
  });
  s.time(6000);await s.peers.poll();busy=false;
  const second = await s.peers.forward('laptop',input('second')); assert.equal(second.status,202); assert.equal(second.body.reason,'queued behind earlier input');assert.deepEqual(delivered,[]);
  s.time(11000);await s.peers.poll();assert.deepEqual(delivered,['first','second']);
  s.handler(()=>({status:409,body:{error:'draft'}}));
  s.peers.queue.enqueue({alias:'laptop',...input('failed'),idempotencyKey:'failed'});
  s.peers.queue.enqueue({alias:'laptop',...input('held'),idempotencyKey:'held'});
  await s.peers.queue.drain('laptop');
  const third = await s.peers.forward('laptop',input('third')); assert.equal(third.status,202); assert.equal(third.body.reason,'queued behind earlier input');
  assert.equal(s.peers.queue.list({requestedBy:ui}).at(-1).status,'held');
});
test('rotated credentials re-probe identity before listing or forwarding', async t => {
  const s=setup(t);await s.online();const rotated='b'.repeat(64);
  s.handler((url,opts)=>({body:url.pathname==='/api/whoami'?{scope:'peer',id:opts.headers.Authorization===`Bearer ${rotated}`?'p2':'p1'}:[]}));
  fs.writeFileSync(path.join(s.stateDir,'peer.token'),rotated,{mode:0o600});
  s.time(6000);await s.peers.poll();assert.equal(s.peers.list()[0].selfId,'p2');
  assert.equal(s.calls.filter(x=>x.url.pathname==='/api/whoami').length,2);
  fs.writeFileSync(path.join(s.stateDir,'peer.token'),token,{mode:0o600});
  await s.peers.forward('laptop',{route:'/api/chats',requestedBy:ui});assert.equal(s.peers.list()[0].selfId,'p1');
});
test('temporarily absent credentials recover on a later poll', async t => {
  const s=setup(t);await s.online();const file=path.join(s.stateDir,'peer.token');fs.unlinkSync(file);
  s.time(6000);await s.peers.poll();assert.equal(s.peers.list()[0].status,'disabled');
  fs.writeFileSync(file,token,{mode:0o600});s.time(11000);await s.peers.poll();assert.equal(s.peers.list()[0].status,'online');
});
test('stale offline status probes synchronously before refusing or queueing', async t => {
  for(const method of ['GET','POST']) {
    const s=setup(t);s.handler(()=>{throw new Error('offline');});await s.online();
    s.time(602000);s.handler(url=>({body:url.pathname==='/api/whoami'?{scope:'peer',id:'p1'}:[]}));
    const before=s.calls.length;
    assert.equal((await s.peers.forward('laptop',{method,route:'/api/chats',body:{prompt:'hello'},requestedBy:ui})).status,200);
    assert.equal(s.calls[before].url.pathname,'/api/whoami');assert.equal(s.calls.length,before+2);assert.equal(s.peers.queue.pendingCount('laptop'),0);
  }
});
test('forward keys validate before queueing and isolate requester identities at target', async t => {
  const s=setup(t);await s.online();const opts={method:'POST',route:'/api/chats',body:{prompt:'hello'},requestedBy:ui};
  const before=s.calls.length;
  for(const key of ['', '   ', 'a'.repeat(201), 1]) assert.equal((await s.peers.forward('laptop',{...opts,idempotencyKey:key})).status,400);
  assert.equal(s.calls.length,before);
  const keys=[];
  for(const requestedBy of [ui,hermes,{scope:'hermes',id:'h2'},ui]) {
    await s.peers.forward('laptop',{...opts,requestedBy,idempotencyKey:'a'.repeat(200)});keys.push(s.calls.at(-1).opts.headers['Idempotency-Key']);
  }
  assert.equal(new Set(keys).size,3);assert.equal(keys[0],keys[3]);assert.ok(keys.every(k=>k.length<=200));
  s.handler(()=>{throw new Error('offline');});await s.peers.forward('laptop',opts);
  const count=s.peers.queue.pendingCount('laptop');
  assert.equal((await s.peers.forward('laptop',{...opts,idempotencyKey:' '})).status,400);assert.equal(s.peers.queue.pendingCount('laptop'),count);
});
test('uppercase approval IDs are rejected locally', async t => {
  const s=setup(t);await s.online();const count=s.calls.length;
  assert.equal((await s.peers.forward('laptop',{route:'/api/approvals/ABCDEF12-1234-1234-1234-123456789ABC',requestedBy:ui})).status,403);
  assert.equal(s.calls.length,count);
});
test('initially missing token recovers once the file is installed', async t => {
  const s=setup(t), file=path.join(s.stateDir,'peer.token');fs.unlinkSync(file);
  const peers=createPeers({stateDir:s.stateDir,config:s.config,logger:{warn(){}},fetchImpl:async url=>new Response(JSON.stringify(url.pathname==='/api/whoami'?{scope:'peer',id:'installed'}:[]),{headers:{'X-Cockpit-Peer-Api':'1'}})});
  t.after(()=>peers.stop());peers.start();assert.equal(peers.list()[0].status,'disabled');
  fs.writeFileSync(file,token,{mode:0o600});await peers.poll();assert.equal(peers.list()[0].status,'online');assert.equal(peers.list()[0].selfId,'installed');
});
test('a second rotation during whoami keeps the forwarded bearer and identity aligned', async t => {
  const s=setup(t);await s.online();const file=path.join(s.stateDir,'peer.token'), second='b'.repeat(64),third='c'.repeat(64);
  fs.writeFileSync(file,second,{mode:0o600});
  s.handler(async(url,opts)=>{
    const credential=opts.headers.Authorization;
    if(url.pathname==='/api/whoami') {
      if(credential===`Bearer ${second}`) {await Promise.resolve();fs.writeFileSync(file,third,{mode:0o600});return {body:{scope:'peer',id:'p2'}};}
      assert.equal(credential,`Bearer ${third}`);return {body:{scope:'peer',id:'p3'}};
    }
    assert.equal(credential,`Bearer ${third}`);assert.equal(s.peers.list()[0].selfId,'p3');return {body:[]};
  });
  assert.equal((await s.peers.forward('laptop',{route:'/api/chats',requestedBy:ui})).status,200);
  assert.equal(s.peers.list()[0].selfId,'p3');
});
test('missing identity and continuously rotating credentials fail within bounded probes', async t => {
  const missing=setup(t);missing.handler(()=>({body:{scope:'peer'}}));await missing.online();
  assert.equal(missing.peers.list()[0].status,'version_mismatch');assert.equal(missing.calls.length,1);
  const rotatedMissing=setup(t);await rotatedMissing.online();
  fs.writeFileSync(path.join(rotatedMissing.stateDir,'peer.token'),'b'.repeat(64),{mode:0o600});
  rotatedMissing.handler(()=>({body:{scope:'peer'}}));
  const malformed=await rotatedMissing.peers.forward('laptop',{method:'POST',route:'/api/chats',body:{prompt:'never send'},requestedBy:ui});
  assert.equal(malformed.status,502);assert.equal(rotatedMissing.calls.at(-1).url.pathname,'/api/whoami');
  const s=setup(t);await s.online();const file=path.join(s.stateDir,'peer.token');let probes=0;
  fs.writeFileSync(file,'b'.repeat(64),{mode:0o600});
  s.handler(url=>{
    assert.equal(url.pathname,'/api/whoami');probes++;
    fs.writeFileSync(file,(probes%2?'c':'b').repeat(64),{mode:0o600});
    return {body:{scope:'peer',id:`rotating-${probes}`}};
  });
  assert.equal((await s.peers.forward('laptop',{route:'/api/chats',requestedBy:ui})).status,502);assert.equal(probes,3);
});
test('overlapping probes across rotation cannot restore stale identity or health', async t => {
  for (const outcome of ['identity', 'auth', 'transport']) {
    const s = setup(t); await s.online();
    const file = path.join(s.stateDir, 'peer.token');
    let release, entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    s.handler(async (url, opts) => {
      if (url.pathname !== '/api/whoami') return { body: [] };
      if (opts.headers.Authorization === `Bearer ${'b'.repeat(64)}`) {
        entered(); await new Promise(resolve => { release = resolve; });
        if (outcome === 'transport') throw new Error('old transport failed');
        return outcome === 'auth' ? { status: 401, body: {} } : { body: { scope: 'peer', id: 'p2' } };
      }
      return { body: { scope: 'peer', id: 'p3' } };
    });
    fs.writeFileSync(file, 'b'.repeat(64)); s.time(6000);
    const oldPoll = s.peers.poll(); await waiting;
    fs.writeFileSync(file, 'c'.repeat(64));
    assert.equal((await s.peers.forward('laptop', { route: '/api/chats', requestedBy: ui })).status, 200);
    assert.equal(s.peers.list()[0].selfId, 'p3');
    release(); await oldPoll;
    assert.equal(s.peers.list()[0].selfId, 'p3'); assert.equal(s.peers.list()[0].status, 'online');
    s.time(11000); await s.peers.poll();
    assert.equal(s.peers.list()[0].selfId, 'p3'); assert.equal(s.peers.list()[0].status, 'online');
  }
});
test('read recovers a repaired token and policy refusals refresh lastSeenAt', async t => {
  const s = setup(t); await s.online(); const file = path.join(s.stateDir, 'peer.token');
  fs.chmodSync(file, 0o644);
  assert.equal((await s.peers.request('laptop', { route: '/api/chats' })).status, 502);
  fs.chmodSync(file, 0o600);
  assert.equal((await s.peers.request('laptop', { route: '/api/chats' })).status, 200);
  s.time(9000); s.handler(() => ({ status: 403, body: { error: 'policy refusal' } }));
  assert.equal((await s.peers.request('laptop', { route: '/api/chats' })).status, 403);
  assert.equal(s.peers.list()[0].lastSeenAt, new Date(9000).toISOString());
  assert.equal(s.peers.list()[0].status, 'online');
});
test('failed queue tail repair reports queue unavailable while polling remains online', async t => {
  const s = setup(t), file = path.join(s.stateDir, 'queue.jsonl');
  fs.writeFileSync(file, JSON.stringify({ op: 'enqueue', item: { id: 'one', alias: 'laptop', kind: 'input', method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'hello' }, idempotencyKey: 'one', requestedBy: ui, createdAt: 0, status: 'pending' } }) + '\n{"broken":');
  const peers = createPeers({ stateDir: s.stateDir, config: s.config, fetchImpl: async url => new Response(JSON.stringify(url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p1' } : []), { headers: { 'X-Cockpit-Peer-Api': '1' } }) });
  t.after(() => peers.stop());
  const injection = t.mock.method(fs, 'ftruncateSync', () => { throw new Error('disk unavailable'); });
  assert.doesNotThrow(() => peers.start()); injection.mock.restore();
  // start() already polls because the restored journal contains pending work.
  await new Promise(setImmediate);
  peers.touch(); await peers.poll();
  assert.equal(peers.list()[0].status, 'online'); assert.equal(peers.list()[0].lastError, 'queue unavailable');
  const result = await peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'later' }, requestedBy: ui });
  assert.equal(result.status, 503); assert.equal(result.body.error, 'queue unavailable');
});

test('in-flight route outcomes survive rotation without replay or stale health updates', async t => {
  for (const [method, route] of FORWARD_ROUTES.filter(([method]) => method !== 'GET').concat([['GET', '/api/sessions']])) {
    const s = setup(t); await s.online(); let executed = 0, release, entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    s.handler(async () => { executed++; entered(); await new Promise(resolve => { release = resolve; }); return { body: { ok: true } }; });
    const pending = s.peers.forward('laptop', { method, route: route.replace(':name', 'ck-a').replace(':id', '00000000-0000-4000-8000-000000000001'), body: { text: 'once' }, requestedBy: ui });
    await waiting;
    fs.writeFileSync(path.join(s.stateDir, 'peer.token'), 'b'.repeat(64));
    const lastSeenAt = s.peers.list()[0].lastSeenAt; s.time(2000);
    release(); const result = await pending;
    assert.equal(result.status, 200); assert.deepEqual(result.body, { ok: true });
    assert.equal(s.peers.list()[0].lastSeenAt, lastSeenAt);
    assert.equal(s.peers.list()[0].selfId, undefined);
    await s.peers.queue.drain('laptop');
    assert.equal(s.peers.queue.pendingCount('laptop'), 0); assert.equal(executed, 1);
  }
});

test('transport failures across rotation retain queue and uncertain-outcome handling', async t => {
  for (const route of ['/api/chats/ck-a/input', '/api/chats/ck-a/approve']) {
    const s = setup(t, { timeouts: { mutation: 20 } }); await s.online();
    s.handler((url, opts) => new Promise((resolve, reject) => {
      fs.writeFileSync(path.join(s.stateDir, 'peer.token'), 'b'.repeat(64));
      const keepAlive = setTimeout(() => {}, 100);
      opts.signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(new Error('transport timeout')); }, { once: true });
    }));
    const result = await s.peers.forward('laptop', { method: 'POST', route, body: { text: 'once' }, requestedBy: ui });
    assert.equal(result.status, route.endsWith('/input') ? 202 : 504);
    if (result.status === 504) assert.equal(result.body.error, 'peer outcome unknown; refresh before retrying');
    else assert.equal(s.peers.queue.pendingCount('laptop'), 1);
    assert.equal(s.peers.list()[0].status, 'online');
    assert.equal(s.peers.list()[0].selfId, undefined);
  }
});

test('rotation still rejects reflection of the bearer actually used', async t => {
  const s = setup(t); await s.online();
  s.handler(() => {
    fs.writeFileSync(path.join(s.stateDir, 'peer.token'), 'b'.repeat(64));
    return { body: { error: token } };
  });
  const result = await s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'once' }, requestedBy: ui });
  assert.equal(result.status, 502); assert.equal(result.body.error, 'invalid peer response');
  assert.ok(!JSON.stringify(result).includes(token));
});

test('peer diagnostics retain auth and version errors alongside queue errors', async t => {
  for (const [status, headers, expected] of [[401, {}, 'peer authentication failed'], [200, {}, 'peer API version mismatch']]) {
    const s = setup(t); await s.online();
    const injection = t.mock.method(fs, 'openSync', () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
    assert.throws(() => s.peers.queue.enqueue({ alias: 'laptop', method: 'POST', route: '/api/chats', body: {}, requestedBy: ui }), /queue unavailable/);
    injection.mock.restore();
    s.handler(() => ({ status, headers, body: {} }));
    await s.peers.request('laptop', { route: '/api/chats' });
    for (const row of [s.peers.list()[0], s.peers.fleet().hosts[1]]) {
      assert.equal(row.lastError, expected); assert.equal(row.queueError, 'queue unavailable');
    }
  }
});

test('old listing poll transport errors preserve new credential health and approvals', async t => {
  for (const route of ['/api/sessions', '/api/chats']) {
    const s = setup(t); await s.online();
    let entered, release, approved = 0;
    const waiting = new Promise(resolve => { entered = resolve; });
    s.handler(async (url, opts) => {
      if (url.pathname === route && opts.headers.Authorization === `Bearer ${token}`) {
        entered(); await new Promise(resolve => { release = resolve; });
        throw new Error('old poll failed');
      }
      if (url.pathname.endsWith('/approve')) approved++;
      return { body: url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p2' } : [] };
    });
    s.time(6000); const oldPoll = s.peers.poll(); await waiting;
    fs.writeFileSync(path.join(s.stateDir, 'peer.token'), 'b'.repeat(64));
    assert.equal((await s.peers.forward('laptop', { route: '/api/chats', requestedBy: ui })).status, 200);
    assert.equal(s.peers.list()[0].selfId, 'p2');
    release(); await oldPoll;
    assert.equal(s.peers.list()[0].status, 'online');
    assert.equal((await s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/approve', body: {}, requestedBy: ui })).status, 200);
    assert.equal(approved, 1);
  }
});

test('queue drain retries stale auth refusals with the stored key while direct forwards preserve results', async t => {
  for (const [status, headers, retry] of [[401, {}, true], [403, {}, true], [403, { 'X-Cockpit-Peer-Api': '1' }, false]]) {
    for (const queued of [true, false]) {
      const s = setup(t);
      s.handler(url => ({ body: url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p1', label: 'mini' } : [] }));
      await s.online();
      const sent = [], rotated = 'b'.repeat(64);
      s.handler((url, opts) => {
        if (url.pathname === '/api/whoami') return { body: { scope: 'peer', id: 'p2', label: 'mini' } };
        sent.push(opts.headers);
        if (sent.length === 1) {
          fs.writeFileSync(path.join(s.stateDir, 'peer.token'), rotated);
          return { status, headers, body: { error: 'refused' } };
        }
        return { body: { ok: true } };
      });
      const item = { alias: 'laptop', method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'once' }, idempotencyKey: 'stored-key', requestedBy: ui };
      if (!queued) {
        assert.equal((await s.peers.forward('laptop', item)).status, status);
        assert.equal(s.peers.queue.pendingCount('laptop'), 0);
      } else {
        s.peers.queue.enqueue(item);
        await s.peers.queue.drain('laptop');
        assert.equal(s.peers.queue.list({ requestedBy: ui })[0].status, retry ? 'pending' : 'failed');
        if (retry) {
          s.time(6000); await s.peers.queue.drain('laptop');
          const row = s.peers.queue.list({ requestedBy: ui })[0];
          assert.equal(row.status, 'delivered'); assert.equal(row.attempts, 2);
          assert.equal(sent[1].Authorization, `Bearer ${rotated}`);
          assert.equal(sent[0]['Idempotency-Key'], 'stored-key');
          assert.equal(sent[1]['Idempotency-Key'], 'stored-key');
        }
      }
      assert.equal(sent.length, queued && retry ? 2 : 1);
      assert.equal(s.peers.list()[0].status, 'online');
    }
  }
});

test('transport errors use the same safe error after credential rotation', async t => {
  const s = setup(t); await s.online();
  s.handler(() => {
    fs.writeFileSync(path.join(s.stateDir, 'peer.token'), 'b'.repeat(64));
    throw new Error(`upstream rejected ${token}`);
  });
  await assert.rejects(s.peers.request('laptop', { route: '/api/chats' }), error => {
    assert.equal(error.message, 'peer unreachable');
    assert.equal(error.timeout, false);
    return true;
  });
  assert.equal(s.peers.list()[0].status, 'online');
  assert.equal(s.peers.list()[0].selfId, undefined);
});

test('fleet ownership keeps a stable principal across rotation and preserves legacy creator ids', async t => {
  const s = setup(t);
  let credentialId = 'p1';
  const chats = [
    { name: 'ck-stable', createdBy: { scope: 'peer', id: 'p1', principal: 'peer:mini' } },
    { name: 'ck-legacy', createdBy: { scope: 'peer', id: 'p1' } },
    { name: 'ck-foreign', createdBy: { scope: 'peer', id: 'other', principal: 'peer:other' } },
  ];
  s.handler(url => ({ body: url.pathname === '/api/whoami' ? { scope: 'peer', id: credentialId, label: 'mini' } : url.pathname === '/api/chats' ? chats : [] }));
  await s.online();
  assert.equal(s.peers.list()[0].selfId, 'peer:mini');
  assert.deepEqual(s.peers.fleet().chats[1].createdBy, { scope: 'peer', id: 'p1', principal: 'peer:mini' });
  assert.equal(chats[1].createdBy.principal, undefined);
  credentialId = 'p2';
  fs.writeFileSync(path.join(s.stateDir, 'peer.token'), 'b'.repeat(64));
  s.time(6000); await s.peers.poll();
  const fleet = s.peers.fleet();
  assert.equal(fleet.hosts[1].selfId, 'peer:mini');
  assert.deepEqual(fleet.chats[0].createdBy, chats[0].createdBy);
  assert.equal(fleet.chats[1].createdBy.principal, undefined, 'old legacy token id cannot confer ownership after rotation');
  assert.equal(fleet.chats[2].createdBy.principal, 'peer:other');
  assert.equal(Object.hasOwn(fleet.hosts[1], 'credentialId'), false);
});

test('Hermes cannot cancel mini UI approvals through the shared peer principal', async t => {
  const s = setup(t); await s.online();
  const route = '/api/approvals/00000000-0000-4000-8000-000000000001';
  const before = s.calls.length;
  const denied = await s.peers.forward('laptop', { method: 'DELETE', route, requestedBy: hermes });
  assert.equal(denied.status, 403); assert.equal(denied.body.error, 'not available to hermes');
  assert.equal(s.calls.length, before);
  assert.equal((await s.peers.forward('laptop', { method: 'DELETE', route, requestedBy: ui })).status, 200);
  assert.equal(s.calls.at(-1).opts.method, 'DELETE');
  assert.equal((await s.peers.forward('laptop', { route, requestedBy: hermes })).status, 200);
});

test('lost response replay deadline starts before the first attempt, inside target retention', async t => {
  const { IdempotencyStore } = require(process.env.CK_REPO_ROOT ? '../peer-target' : '../src/peer-target');
  const { REPLAY_WINDOW } = require(process.env.CK_REPO_ROOT ? '../peer-queue' : '../src/peer-queue');
  for (const reconnectAt of [REPLAY_WINDOW - 1, REPLAY_WINDOW + 1]) {
    let clock = 0, executions = 0, attempts = 0;
    const s = setup(t, { now: () => clock }); await s.online();
    const target = new IdempotencyStore(s.stateDir, { now: () => clock });
    s.handler(async (url, opts) => {
      if (!url.pathname.endsWith('/input')) return { body: url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p1' } : [] };
      attempts++;
      const reservation = await target.begin('peer:source', opts.headers['Idempotency-Key'], 'POST', url.pathname, JSON.parse(opts.body));
      if (reservation.replay) return reservation.replay;
      executions++;
      target.finish(reservation.id, { status: 200, body: { ok: true } });
      clock = 25000; // Target executed at t=0; first response is lost until timeout.
      throw new Error('response lost');
    });
    const result = await s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'exactly once' }, requestedBy: ui, idempotencyKey: 'lost-once' });
    assert.equal(result.status, 202); assert.equal(executions, 1);
    const item = fs.readFileSync(path.join(s.stateDir, 'queue.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find(row => row.op === 'enqueue').item;
    assert.equal(item.createdAt, 25000); assert.equal(item.firstAttemptAt, 0); assert.equal(item.replayDeadline, REPLAY_WINDOW);
    clock = reconnectAt; s.peers.touch(); await s.peers.poll();
    const row = s.peers.queue.list({ requestedBy: ui })[0];
    assert.equal(executions, 1, 'a retry never executes the target side effect twice');
    assert.equal(attempts, reconnectAt < REPLAY_WINDOW ? 2 : 1);
    assert.equal(row.status, reconnectAt < REPLAY_WINDOW ? 'delivered' : 'failed');
    if (reconnectAt > REPLAY_WINDOW) assert.equal(row.lastError, 'outcome unknown');
  }
});

test('identity probe crossing the fixed deadline cannot dispatch a replay', async t => {
  const { REPLAY_WINDOW } = require(process.env.CK_REPO_ROOT ? '../peer-queue' : '../src/peer-queue');
  let clock = 0, mutations = 0;
  const s = setup(t, { now: () => clock }); await s.online();
  s.handler((url, options) => {
    if (options.method === 'POST') mutations++;
    return { body: url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p1' } : {} };
  });
  const options = { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'once' }, requestedBy: ui, idempotencyKey: 'deadline-probe' };
  assert.equal((await s.peers.forward('laptop', options)).status, 200);
  clock = REPLAY_WINDOW - 1;
  fs.writeFileSync(path.join(s.stateDir, 'peer.token'), 'b'.repeat(64), { mode: 0o600 });
  s.handler((url, options) => {
    if (url.pathname === '/api/whoami') { clock = REPLAY_WINDOW; return { body: { scope: 'peer', id: 'p2' } }; }
    if (options.method === 'POST') mutations++;
    return { body: {} };
  });
  const refused = await s.peers.forward('laptop', options);
  assert.equal(refused.status, 409); assert.equal(refused.body.error, 'outcome unknown');
  assert.equal(mutations, 1);
});


test('relabeling a sender fails queued and direct same-key replays closed across restart', async t => {
  const s = setup(t);
  let label = 'original', mutations = 0;
  s.handler((url, opts) => {
    if (url.pathname === '/api/whoami') return { body: { scope: 'peer', id: 'p1', label } };
    if (opts.method === 'POST') { mutations++; throw new Error('lost response'); }
    return { body: [] };
  });
  await s.online();
  const input = { method: 'POST', route: '/api/chats', body: { title: 'once' }, idempotencyKey: 'fixed', requestedBy: ui };
  assert.equal((await s.peers.forward('laptop', input)).status, 202);
  s.peers.stop();
  label = 'relabeled';
  fs.writeFileSync(path.join(s.stateDir, 'peer.token'), 'b'.repeat(64));
  const restarted = createPeers({ stateDir: s.stateDir, config: s.config, now: () => 7000, fetchImpl: async (url, opts) => {
    if (opts.method === 'POST') mutations++;
    return new Response(JSON.stringify(url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p2', label } : []), { headers: { 'X-Cockpit-Peer-Api': '1' } });
  } });
  t.after(() => restarted.stop());
  restarted.start();
  for (let i = 0; i < 20 && restarted.queue.list({ requestedBy: ui })[0].status !== 'failed'; i++) await new Promise(resolve => setImmediate(resolve));
  const row = restarted.queue.list({ requestedBy: ui })[0];
  assert.equal(row.status, 'failed'); assert.equal(row.lastError, 'outcome unknown');
  assert.equal((await restarted.forward('laptop', input)).body.error, 'outcome unknown');
  assert.equal(mutations, 1);
});


test('cached mutation key returns sticky 503 without forwarding after maintenance lock failure', async t => {
  const s = setup(t); await s.online();
  const request = { method: 'POST', route: '/api/chats', body: { prompt: 'hello' }, requestedBy: ui, idempotencyKey: 'cached-key' };
  assert.equal((await s.peers.forward('laptop', request)).status, 200);
  for (let i = 0; i < 254; i++) s.peers.queue.firstAttempt('laptop', `maintenance-${i}`);
  const file = path.join(s.stateDir, 'queue.jsonl'), open = fs.openSync;
  const injection = t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name === file + '.lock') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return open(name, ...args);
  });
  assert.throws(() => s.peers.queue.firstAttempt('laptop', 'unaccepted'), { code: 'QUEUE_UNAVAILABLE' });
  injection.mock.restore();
  const calls = s.calls.length;
  const result = await s.peers.forward('laptop', request);
  assert.equal(result.status, 503);
  assert.equal(result.body.error, 'queue unavailable');
  assert.equal(s.calls.length, calls, 'cached key must not reach transport after the lock is repaired');
});


test('projection reads permit only bounded query values and retain existing unknown-key filtering', async t => {
  const s = setup(t); await s.online();
  const route = '/api/chats/ck-a/mcp';
  const hash = '0123456789abcdef';
  const accepted = {
    view: ['status', 'read', 'state'], last: [1, 10, '1', '10'],
    chatCreatedAt: [1, '1234', Number.MAX_SAFE_INTEGER],
    owned: [0, 1, '0', '1'], hide: [0, 1, '0', '1'], questions: [0, 1, '0', '1'],
    sent: ['', hash, Array(50).fill(hash).join(',')],
  };
  const rejected = {
    view: ['', 'screen', 'READ', null], last: [0, 11, -1, 1.5, '1e0', '', null],
    chatCreatedAt: [0, -1, '1e3', '', null, 1.5, Number.MAX_SAFE_INTEGER + 1],
    owned: ['', 2, -1, true, null], hide: ['', 2, -1, false, null], questions: ['', 2, -1, true, null],
    sent: ['a'.repeat(15), 'a'.repeat(17), hash.toUpperCase(), hash + ',', ',' + hash, Array(51).fill(hash).join(','), null],
  };
  for (const method of ['forward', 'request']) {
    assert.equal((await s.peers[method]('laptop', { route, requestedBy: hermes })).status, 200);
    for (const [key, values] of Object.entries(accepted)) for (const value of values) {
      const result = await s.peers[method]('laptop', { route, requestedBy: hermes, query: { [key]: value } });
      assert.equal(result.status, 200, `${method} ${key}=${value}`);
      assert.equal(s.calls.at(-1).url.searchParams.get(key), String(value));
    }
    for (const [key, values] of Object.entries(rejected)) for (const value of values) {
      const count = s.calls.length;
      const result = await s.peers[method]('laptop', { route, requestedBy: hermes, query: { view: 'read', [key]: value } });
      assert.equal(result.status, 400, `${method} ${key}=${value}`);
      assert.equal(result.body.error, 'invalid peer query');
      assert.equal(s.calls.length, count, 'invalid value refuses the whole request before transport');
    }
    const result = await s.peers[method]('laptop', { route, requestedBy: hermes, query: { view: 'read', path: '/private', unknown: 'discarded' } });
    assert.equal(result.status, 200);
    assert.equal(s.calls.at(-1).url.search, '?view=read', 'unknown keys are dropped like existing sender routes');
    for (const raw of ['screen', 'cursor', 'transcript', 'messages']) {
      const count = s.calls.length;
      assert.equal((await s.peers[method]('laptop', { route: `/api/chats/ck-a/${raw}`, requestedBy: hermes })).status, 403);
      assert.equal(s.calls.length, count, 'Hermes cannot reach raw transport');
    }
  }
});

test('busy input queues only with explicit human consent and delivers after idle', async t => {
  const s = setup(t); await s.online();
  let busy = true; const delivered = [], attempts = [];
  s.handler((url, opts) => {
    if (url.pathname.endsWith('/input')) {
      const body = JSON.parse(opts.body); attempts.push(body);
      if (busy) return { status: 409, body: { error: 'busy', state: 'running' } };
      delivered.push(body.text); return { body: { ok: true } };
    }
    return { body: url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p1' } : [] };
  });
  const request = { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'later', mode: 'paste' }, requestedBy: ui };
  assert.equal((await s.peers.forward('laptop', request)).status, 409);
  const result = await s.peers.forward('laptop', { ...request, body: { ...request.body, queueOnBusy: true } });
  assert.equal(result.status, 202); assert.ok(result.body.queued);
  assert.equal(result.body.reason, 'target busy');
  await s.peers.queue.drain('laptop');
  assert.equal(s.peers.queue.list({ requestedBy: ui }).find(x => x.id === result.body.queued).status, 'pending');
  busy = false; s.time(11000); await s.peers.queue.drain('laptop');
  await s.peers.queue.drain('laptop');
  assert.deepEqual(delivered, ['later']);
  assert.equal(s.peers.queue.list({ requestedBy: ui }).find(x => x.id === result.body.queued).status, 'delivered');
  for (const body of attempts) { assert.equal(body.mode, 'paste'); assert.equal('queueOnBusy' in body, false); }
});

test('busy consent never queues unsafe conflict bodies or non-human actors', async t => {
  for (const [label, response, requestedBy, extra] of [
    ['Hermes/MCP', { error: 'busy', state: 'running' }, hermes, {}],
    ['draft', { error: 'draft present' }, ui, {}],
    ['approval', { error: 'approval pending' }, ui, {}],
    ['pasted', { error: 'busy', state: 'running', detail: 'left in input box' }, ui, {}],
    ['empty detail', { error: 'busy', state: 'running', detail: '' }, ui, {}],
    ['null detail', { error: 'busy', state: 'running', detail: null }, ui, {}],
    ['legacy busy boolean', { busy: true }, ui, {}],
    ['noQueue', { error: 'busy', state: 'running' }, ui, { noQueue: true }],
  ]) await t.test(label, async t => {
    const s = setup(t); await s.online();
    s.handler(() => ({ status: 409, body: response }));
    const result = await s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'later', mode: 'paste', queueOnBusy: true }, requestedBy, ...extra });
    assert.equal(result.status, 409); assert.deepEqual(result.body, response);
    assert.equal(s.peers.queue.list({ requestedBy: ui }).length, 0);
  });
  const s = setup(t); await s.online();
  await assert.rejects(s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'later', queueOnBusy: true }, requestedBy: { scope: 'mcp' } }), /requestedBy is required/);
});
test('a forwarded tap carries an absolute deadline in the target clock, learned from its Date headers', async t => {
  const clock = 1700000000000;
  for (const offset of [30000, -30000]) {
    const s = setup(t); s.time(clock);
    let frozenFor = 0, sendDate = false;
    // The target answers with its own clock and enforces the deadline it was given, after any freeze.
    s.handler((url, opts) => {
      const targetNow = clock + offset + frozenFor;
      const headers = { 'X-Cockpit-Peer-Api': '1', ...(sendDate ? { date: new Date(targetNow).toUTCString() } : {}) };
      const target = new Headers(opts.headers).get('x-ck-deadline-target');
      if (target !== null && targetNow > Number(target)) return { status: 409, body: { error: 'request expired' }, headers };
      return { body: url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p1' } : url.pathname === '/api/sessions' || url.pathname === '/api/chats' ? [] : { ok: true }, headers };
    });
    const tap = deadline => s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/approve', body: { choice: '1', promptId: 'p' }, deadline, requestedBy: ui });
    await s.online();
    const unknown = await tap(clock + 10000);
    assert.equal(unknown.status, 409); assert.equal(unknown.body.error, 'peer clock unknown, try again');
    sendDate = true; await s.peers.forward('laptop', { method: 'GET', route: '/api/sessions', requestedBy: ui });
    const live = await tap(clock + 10000);
    assert.equal(live.status, 200, `live tap, target ${offset} ms off`);
    const sent = new Headers(s.calls.at(-1).opts.headers);
    assert.ok(Math.abs(Number(sent.get('x-ck-deadline-target')) - (clock + 10000 + offset)) <= 1000, 'deadline converted to the target clock');
    assert.equal(sent.get('x-ck-ttl'), null);
    const before = s.calls.length;
    const late = await tap(clock - 1);
    assert.equal(late.status, 409); assert.equal(late.body.error, 'request expired');
    assert.equal(s.calls.length, before, 'an expired tap is not sent');
    frozenFor = 20000;
    assert.equal((await tap(clock + 10000)).status, 409, 'a target frozen past the deadline refuses the tap');
    frozenFor = 0;
    await s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'now' }, deadline: clock + 10000, requestedBy: ui });
    assert.notEqual(new Headers(s.calls.at(-1).opts.headers).get('x-ck-deadline-target'), null, 'a plain send keeps the 10 s deadline');
    await s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'later', queueOnBusy: true }, deadline: clock + 10000, requestedBy: ui });
    assert.equal(new Headers(s.calls.at(-1).opts.headers).get('x-ck-deadline-target'), null, 'an explicit Queue it consents to later delivery');
  }
});

test('a deadline-bound send is never queued implicitly: offline peer and a busy input lane refuse it', async t => {
  const s = setup(t); s.time(1700000000000);
  const send = (extra = {}) => s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'hi', ...extra }, requestedBy: ui, ...('deadline' in extra ? {} : { deadline: 1700000010000 }) });
  s.handler(() => { throw new Error('offline'); });
  s.peers.start(); s.peers.touch(); await s.peers.poll();
  const offline = await send();
  assert.equal(offline.status, 503);
  assert.equal(s.peers.queue.list({ requestedBy: ui }).length, 0, 'not queued');
  await s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/input', body: { text: 'later', queueOnBusy: true }, deadline: 1700000010000, requestedBy: ui });
  assert.equal(s.peers.queue.list({ requestedBy: ui }).length, 1, 'explicit Queue it still queues');
  const lane = await send();
  assert.equal(lane.status, 409); assert.equal(lane.body.error, 'busy');
  assert.equal(s.peers.queue.list({ requestedBy: ui }).length, 1, 'only the explicit one is queued');
});

test('after a peer drops and wakes with a stepped clock, the recovery tap uses the fresh offset', async t => {
  const s = setup(t); let clock = 1700000000000; s.time(clock);
  let targetOffset = 0, down = false;
  s.handler((url, opts) => {
    if (down) throw new Error('offline');
    const targetNow = clock + targetOffset, headers = { 'X-Cockpit-Peer-Api': '1', date: new Date(targetNow).toUTCString() };
    const target = new Headers(opts.headers).get('x-ck-deadline-target');
    if (target !== null && targetNow > Number(target)) return { status: 409, body: { error: 'request expired' }, headers };
    return { body: url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p1' } : url.pathname === '/api/sessions' || url.pathname === '/api/chats' ? [] : { ok: true }, headers };
  });
  await s.online();
  await s.peers.forward('laptop', { method: 'GET', route: '/api/sessions', requestedBy: ui });
  down = true; clock += 6000; s.time(clock); await s.peers.poll();
  assert.equal(s.peers.list()[0].status, 'offline');
  down = false; targetOffset = 60000; clock += 6000; s.time(clock);
  const tap = await s.peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/approve', body: { choice: '1', promptId: 'p' }, deadline: clock + 10000, requestedBy: ui });
  assert.equal(tap.status, 200, 'the wake-up probe supplied the new offset');
  const sent = Number(new Headers(s.calls.at(-1).opts.headers).get('x-ck-deadline-target'));
  assert.ok(Math.abs(sent - (clock + 10000 + 60000)) <= 1000);
});

test('a peer page is an https or loopback http origin, or nothing', t => {
  const urls = ['https://laptop.example.ts.net', 'https://laptop.example.ts.net/', 'http://127.0.0.1:4100', 'javascript:alert(1)', 'http://laptop.example.ts.net', 'https://u:p@laptop.example.ts.net', 'https://laptop.example.ts.net/m', 'https://laptop.example.ts.net/?q=1'];
  const pages = urls.map(url => {
    const peers = createPeers({ stateDir: os.tmpdir(), config: { hostId: 'mini', peers: [{ alias: 'laptop', url, tokenFile: 'none' }] } });
    assert.ok(!JSON.stringify([peers.list(), peers.fleet()]).includes('example.ts.net'));
    return peers.pageUrl('laptop');
  });
  assert.deepEqual(pages, ['https://laptop.example.ts.net', 'https://laptop.example.ts.net', 'http://127.0.0.1:4100', null, null, null, null, null]);
  assert.equal(createPeers({ stateDir: os.tmpdir(), config: {} }).pageUrl('laptop'), null);
});
