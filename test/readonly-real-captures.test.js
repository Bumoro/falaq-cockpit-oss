'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs');
const path=require('path');
const os=require('os');
const {classifyReadOnly,affirmativeOption,persistentOption}=require('../readonly-classifier');
const {parsePrompt}=require('../prompt-reader');
const captures=require('./fixtures/dialogs/captures.json');
for(const capture of captures){
  test('real capture autonomous classification: '+capture.file,t=>{
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'ck-capture-'));
    t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
    fs.writeFileSync(path.join(cwd,'README.md'),'fixture');
    // Relocate the disposable captured workspace while keeping outside paths outside.
    const input={...capture.input};
    if(capture.profile && capture.cwd && input.command) input.command=input.command.replaceAll(capture.cwd,cwd);
    if(capture.profile && input.file_path) input.file_path=path.join(cwd,path.basename(input.file_path));
    const result=classifyReadOnly({name:capture.name,input},{cwd,envScrubbed:true,workspaceRoot:cwd});
    assert.equal(result.readonly,!!capture.profile,result.reason);
    if(capture.readonlyRejection)assert.equal(result.reason,capture.readonlyRejection);
    else if(!capture.profile)assert.match(result.reason,/command not allowed|path outside workspace|path unavailable/);
    const pending=parsePrompt(fs.readFileSync(path.join(__dirname,'fixtures/dialogs',capture.file),'utf8'),{strict:true});
    assert.equal(pending.kind,'permission');assert.equal(affirmativeOption(pending.options[0].label),true);
    if(pending.options.length===3){
      assert.equal(persistentOption(pending.options[1].label),true);
      assert.equal(affirmativeOption(pending.options[1].label),false);
    }
  });
}
