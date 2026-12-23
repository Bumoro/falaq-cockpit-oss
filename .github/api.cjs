const fs=require('fs'), assert=require('assert/strict')
const env=Object.fromEntries(fs.readFileSync('run.env','utf8').trim().split('\n').map(s=>s.split('=')))
;(async()=>{
 const base=env.URL
 assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(base)&&![3847,3848].includes(+env.PORT))
 const token=(await (await fetch(base+'/api/token')).text()).trim()
 async function req(url,data){
  const r=await fetch(base+'/api/'+url,{method:data?'POST':'GET',headers:{'x-cockpit-token':token,'content-type':'application/json'},body:data?JSON.stringify(data):undefined})
  const j=await r.json()
  console.log(data?'POST':'GET',url,r.status,r.ok?'':JSON.stringify(j))
  assert(r.ok)
  return j
 }

 const first=['First line\nSecond line','Review this example. '.repeat(76),'Reply SUNRISE']
 const follow=[{text:'This sentence wraps across a terminal line. '.repeat(11)+'SUNSET'}, {text:'fix\tbug'}, {text:'one\ntwo',mode:'paste'},{text:'x'.repeat(1596),mode:'paste'}]
 for(const prompt of first){
 const created=await req('chats',{provider:'codex',profile:'dev',effort:'medium',model:'gpt-6-astra',prompt,title:'Verify Codex'})
 async function idle(n){
  for(let i=0;i<18;i++){
   await new Promise(r=>setTimeout(r,1600))
   const s=(await req('sessions')).find(s=>s.chatName===created.name)
   if(s&&s.state==='idle'&&s.chatAlive&&s.promptCount===n){
    console.log('idle, live, count',n, 'last answer verified:', s.lastAssistant.startsWith('Verified fixture'))
    assert(s.lastAssistant.startsWith('Verified fixture'));return
   }
   if(i===16) console.log('last state', s?.state, s?.chatAlive, s?.promptCount, JSON.parse(fs.readFileSync('state/chats.json')).at(-1).promptUndeliveredReason)
  }
  throw Error('No idle session')
 }
 await idle(1)

 if (prompt === first[2]) {
  for (let i=0;i<follow.length;i++) {
   await req('chats/'+created.name+'/input',follow[i])
   await idle(i+2)
  }
 }
 }
})().catch(e=>{console.error(e);process.exitCode=1})
