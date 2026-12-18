'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createTelegramApprovals} = require('../telegram-approvals');
const {composeApproval} = require('../telegram-composition');
function fixture(t, compose = composeApproval) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ck-tg-trunc-'));
 const botTokenFile=path.join(dir,'token'),totpSecretFile=path.join(dir,'secret');
 fs.writeFileSync(botTokenFile,'123:fake_token',{mode:0o600});fs.writeFileSync(totpSecretFile,'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',{mode:0o600});
 let pending={status:'pending'};const calls=[];
 const bot=createTelegramApprovals({hostId:'mini',stateDir:dir,config:{enabled:true,botTokenFile,totpSecretFile,userId:7,chatId:7},getPending:async()=>pending,
  compose:(ref,record)=>compose(ref,record,{pairHost:'https://cockpit.example'}),act:async()=>assert.fail('no action expected'),fetch:async(url,opts)=>{calls.push({method:url.split('/').pop(),body:JSON.parse(opts.body)});return {ok:true,json:async()=>({ok:true,result:{message_id:calls.length}})};}});
 t.after(async()=>{await bot.stop();fs.rmSync(dir,{recursive:true,force:true});});return {bot,calls,setPending:value=>pending=value};
}
test('oversized approval composition cannot regain Approve buttons in transport',async t=>{
 const f=fixture(t,()=>({text:'x'.repeat(5000),url:'https://cockpit.example',options:[{key:'approve',label:'Approve'}]}));
 await f.bot.sendPending({host:'mini',kind:'approval',approvalId:'a'});
 const body=f.calls[0].body;assert.ok(body.text.length<=4096);assert.match(body.text,/truncated — open Cockpit to review/);
 assert.deepEqual(body.reply_markup.inline_keyboard,[[{text:'Open in Cockpit',url:'https://cockpit.example'}]]);assert.deepEqual(f.bot.state.tokens,{});
});
test('oversized command sends URL-only card and no callback token',async t=>{
 const f=fixture(t);f.setPending({provider:'claude',pending:{promptId:'p',commandExact:'x'.repeat(5000),options:[{key:'1',label:'Yes'}]}});
 await f.bot.sendPending({host:'mini',kind:'chat',chat:'ck-demo',promptId:'p'});
 assert.equal(f.calls.length,1);const body=f.calls[0].body;assert.match(body.text,/truncated — open Cockpit to review/);
 assert.equal(body.reply_markup.inline_keyboard.length,1);assert.ok(body.reply_markup.inline_keyboard[0][0].url);assert.deepEqual(f.bot.state.tokens,{});
});
test('Codex needs_you events never produce option buttons',async t=>{
 const f=fixture(t);const ref={host:'mini',kind:'chat',chat:'ck-codex',promptId:'p'};
 f.setPending({provider:'codex',pending:{promptId:'p',options:[{key:'1',label:'Yes'}]}});
 await f.bot.handleEvent({type:'chat.needs_you',ref});
 f.setPending({pending:{promptId:'p',options:[{key:'1',label:'Yes'}]}});
 await f.bot.handleEvent({type:'chat.needs_you',ref,data:{provider:'codex'}});
 assert.deepEqual(f.calls,[]);assert.deepEqual(f.bot.state.tokens,{});
});
