'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { classifyReadOnly, tokenize } = require('../readonly-classifier');
const { createProjection } = require('../mcp-projection');
const { boundPending } = require('./fixtures/bound-pending');
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-workspace-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const workspace = path.join(root, 'project'); fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'README.md'), 'safe');
  fs.writeFileSync(path.join(root, 'README.md'), 'outside');
  return { root, workspace };
}
async function pending(cwd, workspace, command, executionCwd, chatExtras = {}) {
  const actorId = 'workspace-test';
  const chat = {name:'ck-h-test',cwd,createdBy:{scope:'hermes',id:actorId},...chatExtras};
  const tool = {id:'workspace-tool',name:'Bash',input:{command},command,executionCwd,evidenceSource:'hook'};
  const session = {sessionId:'workspace-session',needsYou:{at:42}};
  // Exercise classifier policy only after #16's owned, stable binding contract.
  const {native,captured} = boundPending(tool,session);
  const projection = createProjection({getPolicy:()=>({workspaces:{cockpit:{host:'mini',path:workspace}},readMaxChars:8000}), adapters:{
    pendingFor:()=>captured,pendingForRoute:()=>native,pendingTool:()=>tool,readTurns:()=>[],
  }});
  return projection.pending({chat,session,state:'needs_you',id:'mini:ck-h-test'},actorId);
}
test('home launch never grants autonomy, even with an absolute workspace operand', async t => {
  const {workspace} = setup(t);
  for (const operand of ['.codex/auth.json','.docker/config.json','.git-credentials','.kube/config','.pgpass','.slack-webhook','.git/config','Library/Application Support/Chrome/Cookies','Library/Application Support/Google/Chrome/Default/Cookies','Library/Application Support/Google/Chrome/Default/Cookies']) {
    const result = await pending(os.homedir(), workspace, 'cat "'+operand+'"', os.homedir());
    assert.deepEqual(result.autonomous,{eligible:false,reason:'chat not in an allowlisted workspace'});
  }
  assert.equal((await pending(os.homedir(),workspace,'cat '+path.join(workspace,'README.md'),os.homedir())).autonomous.eligible,false);
});
test('credential extras are denied within an authorized workspace', t => {
  const {workspace} = setup(t);
  for (const operand of ['.codex/auth.json','.docker/config.json','.git-credentials','.kube/config','.pgpass','.slack-webhook','.git/config','Library/Application Support/Chrome/Cookies','Library/Application Support/Google/Chrome/Default/Cookies','Library/Application Support/Google/Chrome/Default/Cookies']) {
    const file = path.join(workspace,operand); fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,'secret');
    for (const tool of [{name:'Read',input:{file_path:file}},{name:'Bash',input:{command:'cat "'+operand+'"'}}]) {
      assert.equal(classifyReadOnly(tool,{envScrubbed:true,workspaceRoot:workspace,cwd:workspace}).readonly,false,operand);
    }
  }
});
test('execution directory is separate from launch authority and all operands must exist', async t => {
  const {root,workspace} = setup(t);
  assert.equal((await pending(workspace,workspace,'cat README.md',workspace)).autonomous.eligible,true);
  assert.equal((await pending(workspace,workspace,'cat README.md',root)).autonomous.eligible,false);
  assert.equal((await pending(workspace,workspace,'cat README.md')).autonomous.reason,'execution directory unavailable');
  assert.equal((await pending(workspace,workspace,'cat '+path.join(workspace,'README.md'))).autonomous.eligible,true);
  assert.equal((await pending(workspace,workspace,'cat missing.md',workspace)).autonomous.eligible,false);
  const sub = path.join(workspace,'sub'); fs.mkdirSync(sub);
  assert.equal((await pending(sub,workspace,'cat '+path.join(workspace,'README.md'),sub)).autonomous.eligible,true);
  fs.symlinkSync(root,path.join(workspace,'escape'));
  assert.equal((await pending(workspace,workspace,'cat escape/README.md',workspace)).autonomous.eligible,false);
});
test('recursive and long ls check the tree for secrets and symlink targets', t => {
  const {root,workspace} = setup(t);
  const check = command => classifyReadOnly({name:'Bash',input:{command}},{envScrubbed:true,workspaceRoot:workspace,cwd:workspace});
  assert.equal(check('ls -Rl .').readonly,true);
  fs.mkdirSync(path.join(workspace,'nested'));fs.writeFileSync(path.join(workspace,'nested','.pgpass'),'secret');
  assert.equal(check('ls -R .').readonly,false);assert.equal(check('ls -l .').readonly,false);
  fs.rmSync(path.join(workspace,'nested'),{recursive:true});fs.symlinkSync(root,path.join(workspace,'outside'));
  assert.equal(check('ls -R .').readonly,false);assert.equal(check('ls -l .').readonly,false);
});
test('cockpit-created nondev and dispatch roots require registry ownership markers', async t => {
  const {root,workspace} = setup(t);
  for (const profile of ['nondev','dispatch']) {
    const env = profile === 'nondev' ? 'CK_NONDEV_ROOT' : 'CK_DISPATCH_ROOT';
    const old = process.env[env];process.env[env] = root;
    t.after(()=>{if(old===undefined)delete process.env[env];else process.env[env]=old;});
    const cwd = path.join(root,profile==='nondev'?'ws-owned':'wt-owned');fs.mkdirSync(cwd);fs.writeFileSync(path.join(cwd,'README.md'),'safe');
    const field = profile==='nondev'?'nondevProfileFile':'dispatchProfileFile';
    const markers = {profile,[field]:path.join(root,'profiles',path.basename(cwd)+'.json'),...(profile==='dispatch'?{worktree:cwd}:{})};
    assert.equal((await pending(cwd,workspace,'cat README.md',cwd,markers)).autonomous.eligible,true);
    assert.equal((await pending(cwd,workspace,'cat README.md',cwd,{profile})).autonomous.eligible,false);
  }
});

test('misconfigured home or filesystem-root workspace never grants home authority', async () => {
  for (const workspace of [os.homedir(), path.parse(os.homedir()).root]) {
    const result = await pending(os.homedir(),workspace,'pwd',os.homedir());
    assert.deepEqual(result.autonomous,{eligible:false,reason:'chat not in an allowlisted workspace'});
  }
});

test('search pattern options anywhere never hide path operands or pattern files', async t => {
  const {root,workspace} = setup(t);
  const safe = path.join(workspace,'README.md');
  const credential = path.join(workspace,'.git-credentials'); fs.writeFileSync(credential,'private');
  const check = command => classifyReadOnly({name:'Bash',input:{command}},{envScrubbed:true,workspaceRoot:workspace,cwd:workspace});
  for (const command of ['grep']) {
    const flags = ['-e .', '-n -e .'];
    if (command === 'grep') flags.push('-r -e .','-rn -e .');
    for (const flag of flags) {
      assert.equal(check(`${command} ${safe} ${flag}`).readonly,true,`${command} ${flag}`);
      for (const bad of [credential,path.join(root,'README.md')]) {
        for (const line of [`${command} ${bad} ${flag}`,`${command} ${flag} ${bad}`,`${command} ${flag} -- ${bad}`]) {
          assert.equal(check(line).readonly,false,line);
          const projected = await pending(workspace,workspace,line);
          assert.equal(projected.commandExact,true,line);
          assert.equal(projected.autonomous.eligible,false,line);
        }
        for (const flag of [`-f ${bad}`,`-f${bad}`,`--file ${bad}`,`--file=${bad}`,`-nf${bad}`]) {
          assert.equal(check(`${command} ${safe} ${flag}`).readonly,false,flag);
        }
      }
    }
    assert.equal(classifyReadOnly({name:'Bash',input:{command:`${command} -f ${safe}`}},{envScrubbed:true,workspaceRoot:workspace}).readonly,false);
    for (const suffix of ['-e','-f','--regexp','--file','--unknown','-nz','-f -','--file=']) assert.equal(check(`${command} ${safe} ${suffix}`).readonly,false,suffix);
    assert.equal(check(`${command} -- . ${safe}`).readonly,true);
    assert.equal(check(`${command} -- ${safe} -e .`).readonly,false);
  }
  for (const line of ['grep ~/.codex/auth.json -e .','rg /Users/x/.git-credentials -e token']) assert.equal(check(line).readonly,false);
});

test('credential basenames and ancestor directories are denied case-insensitively', t => {
  const {workspace} = setup(t);
  const names = ['mySECRETdata','SERVICE-account-prod','cert.P12','cert.PFX','key.PPK','cert.PEM','cert.KEY','ID_ed25519','.NPMRC','.DEV.VARS','prod.TFSTATE.backup','.TERRAFORM/state','KUBECONFIG','.PYPIRC','.S3CFG','.BOTO','.HTPASSWD','AUTH.JSON','.GIT/modules/sub/CONFIG'];
  for (const name of names) {
    const file = path.join(workspace,name); fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,'private');
    assert.equal(classifyReadOnly({name:'Read',input:{file_path:file}},{envScrubbed:true,workspaceRoot:workspace}).reason,'credential path denied',name);
  }
});

test('deny rules check both a symlink name and its canonical target', t => {
  const {workspace} = setup(t);
  const safe = path.join(workspace,'README.md');
  const namedSecret = path.join(workspace,'auth.json'); fs.symlinkSync(safe,namedSecret);
  const targetSecret = path.join(workspace,'private.pem'); fs.writeFileSync(targetSecret,'private');
  const alias = path.join(workspace,'alias'); fs.symlinkSync(targetSecret,alias);
  const custom = path.join(workspace,'custom'); fs.symlinkSync(safe,custom);
  for (const file of [namedSecret,alias,custom]) {
    for (const operand of [file,path.basename(file)]) {
      assert.equal(classifyReadOnly({name:'Read',input:{file_path:operand}},{envScrubbed:true,workspaceRoot:workspace,cwd:workspace,denyRules:['Read(custom)']}).reason,'credential path denied',operand);
    }
  }
});


test('attached pattern and pattern-file values are outside the flag contract', t => {
  const {workspace} = setup(t);
  // Fixed z-free operand: random temp suffixes can trip the grep fallback guard.
  const outside = '/tmp/ck-readonly-flags/README.md';
  // Make the literal =/absolute/path exist inside cwd: the old parser accepted it.
  const disguised = path.join(workspace,'=' + outside);
  fs.mkdirSync(path.dirname(disguised),{recursive:true}); fs.writeFileSync(disguised,'safe');
  const check = command => classifyReadOnly({name:'Bash',input:{command}},{envScrubbed:true,workspaceRoot:workspace,cwd:workspace});
  for (const command of ['grep']) {
    for (const flag of ['-f=',`-f=${outside}`,`-nf=${outside}`,'-nf=/x']) {
      const result = check(`${command} ${flag} README.md`);
      assert.equal(result.readonly,false,flag);
      assert.equal(result.reason,'flag not allowed',flag);
    }
    for (const flag of ['-e=','-e=pattern','-ne=pattern']) {
      const result = check(`${command} ${flag} README.md`);
      assert.equal(result.readonly,false,flag);
      assert.equal(result.reason,'flag not allowed',flag);
    }
  }
});

test('tokenizer refuses zsh caret and word-leading equals expansion', () => {
  for (const command of ['cat ^README.md','cat README^md','grep "^safe" README.md','cat =pwd',"cat '=pwd'",'cat ""=pwd','cat\t=pwd']) {
    assert.equal(tokenize(command),null,command);
  }
  assert.deepEqual(tokenize('grep -e=pattern README.md'),['grep','-e=pattern','README.md']);
  assert.deepEqual(tokenize('cat name=value'),['cat','name=value']);
});

test('search execution flags and unsupported grep aliases remain refused', t => {
  const {workspace} = setup(t);
  const check = command => classifyReadOnly({name:'Bash',input:{command}},{envScrubbed:true,workspaceRoot:workspace,cwd:workspace});
  for (const flag of ['--pre cat','--pre=cat','--pre-glob README.md','--pre-glob=README.md','-z','--search-zip','--files','--type-add custom:README.md','--type-add=custom:README.md']) {
    assert.equal(check(`rg ${flag} safe README.md`).reason,'rg requires operator approval',flag);
  }
  for (const command of ['egrep','fgrep','zgrep']) assert.equal(check(`${command} safe README.md`).reason,'command not allowed',command);
  for (const command of ['grep']) {
    assert.equal(check(`${command} -e safe -e other README.md`).readonly,true);
    assert.equal(check(`${command} README.md -e safe -e other ../README.md`).readonly,false);
  }
});

test('all id_ basenames including private-key backups are denied', t => {
  const {workspace} = setup(t);
  for (const name of ['id_backup','ID_BACKUP','id_mapping.json','id_rsa','id_rsa.pub','ID_ED25519.backup','id_ecdsa_sk','id_dsa.old','project-secret.json']) {
    const file = path.join(workspace,name); fs.writeFileSync(file,'fixture');
    for (const tool of [{name:'Read',input:{file_path:file}},{name:'Bash',input:{command:`cat ${file}`}}]) {
      assert.equal(classifyReadOnly(tool,{envScrubbed:true,workspaceRoot:workspace,cwd:workspace}).readonly,false,name);
    }
  }
});

test('every command follows its exact flag allowlist', t => {
  const {workspace} = setup(t);
  const check = command => classifyReadOnly({name:'Bash',input:{command}},{envScrubbed:true,workspaceRoot:workspace,cwd:workspace});
  const allowed = {ls:'1aAlhtrSFdR',cat:'n',wc:'lwcm',grep:'nivclLrRwxEFhHsI'};
  for (const [command, flags] of Object.entries(allowed)) {
    const operand = ['grep'].includes(command) ? 'safe README.md' : 'README.md';
    for (const flag of flags) assert.equal(check(`${command} -${flag} ${operand}`).readonly,true,`${command} -${flag}`);
    assert.equal(check(`${command} -${flags} ${operand}`).readonly,true,`${command} combined`);
    assert.equal(check(`${command} --help ${operand}`).readonly,false);
  }
  for (const command of ['grep']) {
    for (const flag of ['-A','-B','-C','-m']) assert.equal(check(`${command} ${flag} 2 safe README.md`).readonly,true,`${command} ${flag}`);
    assert.equal(check(`${command} -e safe README.md`).readonly,true);
    for (const flag of ['-f README.md','-fREADME.md','--file README.md','--file=README.md','--regexp safe','--regexp=safe','-efoo','-ne safe','-A2','-nA 2','--include README.md','--exclude README.md','-z','-Z']) {
      assert.equal(check(`${command} ${flag} safe README.md`).readonly,false,`${command} ${flag}`);
    }
  }
  assert.equal(check('rg --hidden safe README.md').readonly,false);
  for (const flag of ['--hidden','-S']) assert.equal(check(`grep ${flag} safe README.md`).readonly,false);
  for (const flag of ['-L','-r','-R','-E','-x','-h','-H','-I','-g README.md']) assert.equal(check(`rg ${flag} safe README.md`).readonly,false);
  for (const command of ['head','tail']) {
    for (const flag of ['-n 2','-c 2','-2']) assert.equal(check(`${command} ${flag} README.md`).readonly,true);
    for (const flag of ['-f','-F','-n2','-c2','--lines=2']) assert.equal(check(`${command} ${flag} README.md`).readonly,false);
  }
  for (const operand of ['-L','-P','--','README.md']) assert.equal(check(`pwd ${operand}`).readonly,false);
});

test('rg always requires the operator; grep does not use the launch marker as proof', async t => {
  const { workspace } = setup(t);
  for (const envScrubbed of [undefined, false, 'true', 1, true]) {
    const result = await pending(workspace, workspace, 'rg safe README.md', workspace, { envScrubbed });
    assert.deepEqual(result.autonomous, { eligible: false, reason: 'rg requires operator approval' });
    assert.equal((await pending(workspace, workspace, 'grep safe README.md', workspace, { envScrubbed })).autonomous.eligible, true);
  }
});
test('workspace shell env guard covers both settings files and refreshes each approval', async t => {
  const { workspace } = setup(t);
  fs.mkdirSync(path.join(workspace, '.claude'));
  for (const name of ['settings.json', 'settings.local.json']) {
    const file = path.join(workspace, '.claude', name);
    for (const key of ['BASH_ENV', 'ENV', 'RIPGREP_CONFIG_PATH', 'GREP_OPTIONS', 'CLAUDE_CODE_SHELL_PREFIX', 'CLAUDE_CODE_SHELL', 'ZDOTDIR', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'SHELL', 'PATH', 'UGREP_OPTIONS', 'CUSTOM_OPTIONS']) {
      fs.writeFileSync(file, JSON.stringify({ env: { [key]: '' } }));
      for (const command of ['cat README.md', 'grep safe README.md']) {
        assert.deepEqual((await pending(workspace, workspace, command, workspace)).autonomous,
          { eligible: false, reason: 'workspace settings modify the shell environment' });
      }
      assert.equal(classifyReadOnly({ name: 'Read', input: { file_path: 'README.md' } }, { workspaceRoot: workspace, cwd: workspace }).readonly, false);
    }
    fs.writeFileSync(file, JSON.stringify({ env: { LANG: 'en_US.UTF-8' } }));
    assert.equal((await pending(workspace, workspace, 'cat README.md', workspace)).autonomous.eligible, true);
    fs.writeFileSync(file, '{');
    assert.equal((await pending(workspace, workspace, 'cat README.md', workspace)).autonomous.eligible, false);
    fs.unlinkSync(file);
  }
});
test('embedded grep fallback triggers never qualify, even as literal patterns', t => {
  const { workspace } = setup(t);
  // Pinned to Claude's shell wrapper case arms, which inspect ALL arguments.
  const flags = ['--filter=cat', '--pager=cat', '--view', '--format-open=x', '--config=x',
    '---anything', '-@x', '--save-config', '-Z', '-z', '-nZ', '-nz', '--null', '--null-data'];
  for (const flag of flags) for (const args of [flag + ' safe', '-e ' + flag, '-- ' + flag]) {
    const result = classifyReadOnly({ name: 'Bash', input: { command: 'grep ' + args + ' README.md' } }, { workspaceRoot: workspace, cwd: workspace });
    assert.equal(result.readonly, false, args);
  }
});
