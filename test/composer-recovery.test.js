const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname,'..','chat.html'),'utf8');
const send = html.slice(html.indexOf('async function send(){'),html.indexOf('function readFileBase64('));
const errorText = html.match(/function errorText\([\s\S]*?\n}/)[0];
for (const [status,reason,readable] of [
  [409,'busy','That chat is still working.'],
  [409,'approval pending','That chat is waiting on a question. Answer it first.'],
  [409,'draft present',"There's unsent text in that chat's input box on this device. Clear it there, then send again."],
  [500,'server failed','server failed'],
  [504,'peer outcome unknown; refresh before retrying','Not sure it was delivered. Refresh before retrying.'],
]) {
  test(`composer restores exact draft and removes optimistic bubble on ${status} ${reason}`, async () => {
    const draft = '  My unsent\nmessage  ';
    const input = {value:draft}, button = {};
    let bubble = false, error = '', posted;
    const messages = {insertAdjacentHTML(){bubble=true},querySelector(){return {remove(){bubble=false}}}};
    const ctx = vm.createContext({sending:false,uploading:false,NAME:'ck-test',window:{},lastJSON:'',
      document:{getElementById:id=>({input,messages,sendButton:button})[id]},autoGrow(){},esc:s=>s,
      setComposerError:s=>{error=s},tick(){},api:s=>s,H:()=>({}),
      fetch:async (url,opts)=>{posted=JSON.parse(opts.body);return {ok:false,status,json:async()=>({error:reason})}}});
    vm.runInContext(errorText+'\n'+send,ctx); await ctx.send();
    assert.equal(input.value,draft); assert.equal(input.disabled,false); assert.equal(button.disabled,false);
    assert.equal(bubble,false); assert.equal(error,readable); assert.equal(posted.queue,true);
  });
}
test('mobile Open chat uses the same recovering composer', () => {
  const mobile = fs.readFileSync(path.join(__dirname,'..','mobile.html'),'utf8');
  assert.match(mobile,/href="\/chat\?name=/);
  assert.match(html,/JSON.stringify\(\{text,queue:true\}\)/);
});
