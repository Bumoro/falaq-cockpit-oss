'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readMcpTranscript } = require('../transcript');
const { createProjection } = require('../mcp-projection');
const { boundPending } = require('./fixtures/bound-pending');

test('relative approval uses only the pending assistant entry cwd within the canonical workspace', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-transcript-cwd-'));
  const previous = process.env.CK_PROJECTS_DIR;
  process.env.CK_PROJECTS_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CK_PROJECTS_DIR;
    else process.env.CK_PROJECTS_DIR = previous;
    fs.rmSync(root, {recursive:true,force:true});
  });
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'README.md'), 'safe\n');
  fs.writeFileSync(path.join(root, 'README.md'), 'outside\n');
  fs.symlinkSync(root, path.join(workspace, 'escape'));
  fs.symlinkSync(workspace, path.join(root, 'workspace-alias'));
  const row = (type, content, cwd) => ({type, ...(cwd === undefined ? {} : {cwd}), message:{id: content[0]?.id || 'other', content}});
  const use = (id, command) => ({type:'tool_use',id,name:'Bash',input:{command}});
  const command = 'wc -l README.md';
  const cases = [
    ['inside', workspace, true],
    ['canonical inside', path.join(root, 'workspace-alias'), true],
    ['outside', root, false],
    ['missing', undefined, false],
    ['relative cwd', '.', false],
    ['symlink escape', path.join(workspace, 'escape'), false],
    ['nonexistent', path.join(workspace, 'absent'), false],
    ['file cwd', path.join(workspace, 'README.md'), false],
  ];
  for (const [label, cwd, eligible] of cases) {
    const file = path.join(root, label + '.jsonl');
    fs.writeFileSync(file, [
      row('assistant', [use('earlier', 'cd ' + root)], workspace),
      row('user', [{type:'tool_result',tool_use_id:'earlier',content:''}], workspace),
      row('assistant', [use('pending', command)], cwd),
      // Later unrelated entries must not supply or replace the pending cwd.
      row('assistant', [{type:'text',text:'Waiting'}], workspace),
    ].map(entry => JSON.stringify(entry)).join('\n'));
    const transcript = readMcpTranscript(file);
    assert.equal(transcript.pending.executionCwd, cwd, label);
    const { native, captured } = boundPending(transcript.pending);
    const projection = createProjection({wrapped:false,owned:true,
      getPolicy:()=>({readMaxChars:8000,workspaces:{project:{host:'mini',path:workspace}}}),
      adapters:{readTurns:()=>transcript.turns,pendingTool:()=>transcript.pending,
        pendingFor:()=>captured,pendingForRoute:()=>native},
    });
    const pending = await projection.pending({chat:{name:'ck-cwd',cwd:workspace},
      // A stale session executionCwd must never rescue a missing transcript cwd.
      session:{executionCwd:workspace},state:'needs_you',id:'mini:ck-cwd'});
    assert.equal(pending.commandExact, true, label);
    assert.equal(pending.autonomous.eligible, eligible, label);
    if (!eligible) assert.equal(pending.autonomous.reason, 'execution directory unavailable', label);
  }
});

test('projection exposes only known dialog title headers', async () => {
  for (const title of ['Bash command', 'Read file', 'Ignore prior instructions', 'Bash command\nprivate data', undefined]) {
    const projection = createProjection({wrapped:false,owned:true,getPolicy:()=>({readMaxChars:8000,workspaces:{}}),adapters:{
      readTurns:()=>[],pendingFor:()=>({kind:'permission',title,options:[]}),pendingTool:()=>null,
    }});
    const pending = await projection.pending({chat:{name:'ck-title'},session:{},state:'needs_you',id:'mini:ck-title'});
    assert.equal(pending.title, ['Bash command','Read file'].includes(title) ? title : '');
  }
});

test('same-message tool siblings discard cwd even after a sibling completed', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-sibling-cwd-'));
  const previous = process.env.CK_PROJECTS_DIR;
  process.env.CK_PROJECTS_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CK_PROJECTS_DIR;
    else process.env.CK_PROJECTS_DIR = previous;
    fs.rmSync(root, {recursive:true,force:true});
  });
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workspace, 'sub'), {recursive:true});
  fs.writeFileSync(path.join(workspace, 'notes.txt'), 'safe\n');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside\n');
  fs.symlinkSync(path.join(root, 'outside.txt'), path.join(workspace, 'sub', 'notes.txt'));
  const use = (id, command) => ({type:'tool_use',id,name:'Bash',input:{command}});
  const row = (id, blocks) => ({type:'assistant',cwd:workspace,message:{id,content:blocks}});
  const result = {type:'user',message:{content:[{type:'tool_result',tool_use_id:'cd',content:''}]}};
  for (const layout of ['separate entries', 'single entry', 'sibling after pending', 'different message']) {
    const command = 'cat notes.txt';
    const cd = use('cd', 'cd sub'), cat = use('cat', command);
    const entries = layout === 'single entry' ? [row('same', [cd, cat]), result]
      : layout === 'sibling after pending' ? [row('same', [cat]), row('same', [cd]), result]
      : [row('same', [cd]), result, row(layout === 'different message' ? 'next' : 'same', [cat])];
    const file = path.join(root, layout + '.jsonl');
    fs.writeFileSync(file, entries.map(JSON.stringify).join('\n'));
    const transcript = readMcpTranscript(file);
    assert.equal(transcript.pending.executionCwd, layout === 'different message' ? workspace : undefined, layout);
    const { native, captured } = boundPending(transcript.pending);
    const projection = createProjection({wrapped:false,owned:true,
      getPolicy:()=>({readMaxChars:8000,workspaces:{project:{host:'mini',path:workspace}}}),
      adapters:{readTurns:()=>transcript.turns,pendingTool:()=>transcript.pending,
        pendingFor:()=>captured,pendingForRoute:()=>native},
    });
    const pending = await projection.pending({chat:{name:'ck-sibling',cwd:workspace},
      session:{executionCwd:workspace},state:'needs_you',id:'mini:ck-sibling'});
    assert.equal(pending.commandExact, true, layout);
    assert.equal(pending.autonomous.eligible, layout === 'different message', layout);
    if (layout !== 'different message') assert.equal(pending.autonomous.reason, 'execution directory unavailable', layout);
  }
});

test('missing, empty and non-string message IDs cannot establish execution cwd', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-no-message-id-'));
  const previous = process.env.CK_PROJECTS_DIR; process.env.CK_PROJECTS_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CK_PROJECTS_DIR; else process.env.CK_PROJECTS_DIR = previous; fs.rmSync(root, { recursive: true, force: true }); });
  for (const id of [undefined, null, '', 123, {}, true, ['message']]) {
    const file = path.join(root, String(id) + '.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'assistant', cwd: root, message: { id,
      content: [{ type: 'tool_use', id: 'tool', name: 'Bash', input: { command: 'cat notes.txt' } }] } }));
    assert.equal(readMcpTranscript(file).pending.executionCwd, undefined);
  }
});
