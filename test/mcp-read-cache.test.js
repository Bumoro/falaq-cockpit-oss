'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTools } = require('../mcp-tools');
const { createProjection, projectPeer } = require('../mcp-projection');
const policy = { workspaces: {}, caps: {}, readMaxChars: 8000 };
const decode = result => JSON.parse(result.content[0].text);
function fixture() {
  const counts = { turns: 0, pending: 0, native: 0, tool: 0 };
  const contexts = [];
  const adapters = {
    listChats: () => [{ name: 'ck-a', alive: true }],
    buildSessions: () => [{ chatName: 'ck-a', state: 'needs_you' }],
    readTurns: (chat, session, context) => { counts.turns++; contexts.push(context); return []; },
    pendingTool: (chat, session, context) => { counts.tool++; contexts.push(context); return null; },
    pendingFor: () => { counts.pending++; return { kind: 'permission', dialog: '', options: [] }; },
    pendingForRoute: () => { counts.native++; return { kind: 'permission', title: 'Allow?', options: [] }; },
  };
  return { adapters, counts, contexts };
}
test('projection shares transcript and pending work per snapshot, preserving before/after captures', async () => {
  const f = fixture();
  const p = createProjection({ getPolicy: () => policy, adapters: f.adapters });
  const row = await p.find('ck-a');
  await Promise.all([p.status(row, 'h'), p.pending(row, 'h'), p.read(row, 'h')]);
  assert.deepEqual(f.counts, { turns: 1, pending: 2, native: 2, tool: 1 });
  assert.notEqual(f.contexts[0], f.contexts[1]);
  assert.ok(f.contexts.some(value => value?.kind === 'permission'), 'pendingTool receives the captured prompt, not the transcript read cache');
  await p.status(await p.find('ck-a'), 'h');
  assert.equal(f.counts.turns, 2);
  assert.notEqual(f.contexts[0], f.contexts[2]);
});
test('separate MCP calls always refresh transcript and approval evidence', async () => {
  const f = fixture(); const tools = createTools({ policy, adapters: f.adapters });
  for (let i = 0; i < 2; i++) await tools.call('cockpit_status', { chat: 'ck-a' });
  assert.deepEqual(f.counts, { turns: 2, pending: 4, native: 4, tool: 2 });
});
test('peer state projection does no transcript reads or permission captures', async () => {
  const f = fixture();
  assert.deepEqual(await projectPeer('ck-a', new URLSearchParams('view=state'), f.adapters), { state: 'needs_you' });
  assert.deepEqual(f.counts, { turns: 0, pending: 0, native: 0, tool: 0 });
});
test('remote wait polls state and verifies a pending dialog only at completion', async () => {
  let time = 0; const views = [];
  const tools = createTools({ policy, adapters: {}, now: () => time, maxWaitMs: 1500,
    sleep: async ms => { time += ms; }, gateway: {
      status: () => ({ status: 'online' }),
      forward: async (host, method, url) => {
        const view = new URL(url, 'http://local').searchParams.get('view'); views.push(view);
        return { status: 200, body: { state: 'needs_you', pending: { kind: 'unparsed', options: [], autonomous: { eligible: false } } } };
      },
    } });
  const value = decode(await tools.call('cockpit_wait', { chat: 'laptop:ck-a', until: ['idle'] }));
  assert.equal(value.done, false); assert.equal(value.state, 'needs_you');
  assert.deepEqual(views, ['state', 'state', 'state', 'state', 'status']);
});
test('server transcript adapters share one discovery scan and parse, while final approvals bypass both caches', () => {
  const { createTranscriptReads } = require('../mcp-read-cache');
  let scans = 0, parses = 0;
  let pending = { name: 'Read', command: '/workspace/README' };
  const turns = [{ role: 'assistant', text: 'hello' }];
  const opts = [];
  const adapters = createTranscriptReads({
    knownTranscriptPaths: () => { scans++; return new Set(['/transcript']); },
    readTranscript: (file, options) => { parses++; opts.push(options); return { pending, turns }; },
    mediatedTurns: () => [],
  });
  const chat = {}, session = { transcriptPath: '/transcript' }, context = {};
  assert.equal(adapters.readTurns(chat, session, context), turns);
  assert.equal(adapters.pendingTool(chat, session, context), pending);
  assert.equal(scans, 1); assert.equal(parses, 1);
  pending = { name: 'Bash', command: 'rm important' };
  assert.equal(adapters.pendingTool(chat, session, { ...context, fresh: true }), pending);
  assert.equal(scans, 2); assert.equal(parses, 2); assert.equal(opts[1].fresh, true);
  adapters.readTurns(chat, session, {});
  assert.equal(scans, 3); assert.equal(parses, 3);
  assert.deepEqual(adapters.readTurns(chat, { transcriptPath: '/untracked' }, {}), []);
  assert.equal(scans, 4); assert.equal(parses, 3);
});

test('Codex content requires matching internal session and rollout correlation; approvals stay unbound',()=>{
 const {createTranscriptReads}=require('../mcp-read-cache');let reads=0;
 const turns=[{role:'claude',blocks:[{type:'text',text:'correlated answer'}]}];
 const adapters=createTranscriptReads({correlatedCodexRollout:()=>'/internal/rollout-selected.jsonl',readCodexRollout:()=>{reads++;return {turns};}}),chat={provider:'codex',name:'ck-codex',transcriptPath:'/caller/rollout-secret.jsonl'};
 for(const session of [undefined,{}, {rolloutPath:'/caller/rollout-secret.jsonl'}])assert.deepEqual(adapters.readTurns(chat,session),[]);
 assert.equal(reads,0);const session={rolloutPath:'/internal/rollout-selected.jsonl'},context={};assert.deepEqual(adapters.readTurns(chat,session,context),turns);assert.deepEqual(adapters.readTurns(chat,session,context),turns);assert.equal(reads,1);
 assert.equal(adapters.pendingTool(chat,session,context),null);
});
