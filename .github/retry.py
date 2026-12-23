import tempfile,os,subprocess as sp,json,time
from pathlib import Path
repo=Path.cwd()
mirror=repo/"src"
def output(*args,cwd=repo):
 return sp.check_output(args,cwd=cwd,text=True).strip()
def git(*args,cwd=repo):
 return output('git',*args,cwd=cwd)
with tempfile.TemporaryDirectory(prefix='ck updater ') as temp:
 root=Path(temp)
 remote,client,state=root/'origin',root/'checkout',root/'mirror'
 state.mkdir()
 remote.mkdir()
 def upstream(*args): return git(*args,cwd=remote)
 def commit(v):
  (remote/'version').write_text(v)
  upstream('add','.')
  upstream('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm',v)
 upstream('init','-q','-b','master')
 (remote/'.gitignore').write_text((repo/'.gitignore').read_text())
 d=remote/'deploy.sh'
 d.write_text('#!/bin/sh\nset -eu\ntest ! -f "$CK_MIRROR_DIR/break" || exit 23\ncat version > "$CK_MIRROR_DIR/installed"\n')
 d.chmod(0o755)
 commit('v1')
 git('clone','-q',str(remote),str(client),cwd=root)
 (state/'.repo-root').write_text(str(client))
 (state/'config.json').write_text('{"update":{"auto":true,"check":true}}')
 (client/'src').mkdir()
 (client/'src/models-cache.json').write_text('{}')
 commit('v2')
 (client/'version').write_text('real edit')
 def check():
  code='const {Updater}=require(process.argv[1]); new Updater({stateDir:process.argv[2]}).check().then(s=>console.log(JSON.stringify(s)))'
  return json.loads(output('node','-e',code,mirror/'updater.js',state,cwd=root))
 def receipt(code,version):
  result=state/'update-deploy-result.json'
  for i in range(200):
   if result.exists():
    result_data=json.loads(result.read_text())
    if result_data.get('updateStartedAt')==version and result_data.get('exitCode')==code:return
   time.sleep(.1)
  raise RuntimeError('no deploy result')
 s=check()
 assert s.get('blocked')=='dirty-tree' and (client/'version').read_text()=='real edit' and not (state/'installed').exists(),s
 git('restore','version',cwd=client)
 (state/'break').touch()
 first=check()
 assert first.get('status')=='started',first
 receipt(23,first['updateStartedAt'])
 assert git('rev-parse','HEAD',cwd=client)==upstream('rev-parse','HEAD')
 remote.rename(root/'offline')
 offline=check()
 assert offline.get('error') and offline.get('status')=='failed',offline
 (root/'offline').rename(remote)
 (state/'break').unlink()
 (client/'edit').touch()
 assert check().get('dirty') and not (state/'installed').exists()
 (client/'edit').unlink()
 s=check()
 assert s.get('status')=='started' and not s.get('error'),s
 receipt(0,s['updateStartedAt'])
 assert (state/'installed').read_text()=='v2'
 s=check()
 assert s['current']==s['latest']==upstream('rev-parse','HEAD') and s['behind']==0 and not s['dirty'] and s['lastUpdate']['status']=='ok',s
 print('PASS protected real edits, ignored model cache, fetched, fast-forwarded, handled exit 23 + offline remote, retried after dirty edit removed, reconciled success')
