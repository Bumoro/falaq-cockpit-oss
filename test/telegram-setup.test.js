const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("fs"),os=require("os"),path=require("path");
const {main}=require(path.join(process.env.CK_REPO_ROOT,"scripts/telegram-approvals-setup"));
function fixture(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ck-tg-setup-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const file=path.join(dir,"totp");fs.writeFileSync(path.join(dir,"config.json"),JSON.stringify({hostId:"mini",telegramApprovals:{totpSecretFile:file}}));let out="",err="";return {dir,file,dependencies:{stateDir:dir,stdout:{write:s=>out+=s},stderr:{write:s=>err+=s},qr:()=>({status:0,stdout:"██ QR ██\n"})},get out(){return out},get err(){return err}};}
test("setup enrollment emits URI and QR once, creates 0600 secret, refuses overwrite except rotation",async t=>{
 const f=fixture(t);assert.equal(await main(["--init-totp"],f.dependencies),0);
 assert.match(f.out,/^otpauth:\/\/totp\/Falaq%20Cockpit:operator\?secret=[A-Z2-7]{32}&issuer=Falaq%20Cockpit\n██ QR ██\n$/);
 assert.equal(fs.statSync(f.file).mode&0o777,0o600);const old=fs.readFileSync(f.file,"utf8");
 assert.equal(await main(["--init-totp"],f.dependencies),1);assert.equal(fs.readFileSync(f.file,"utf8"),old);
 assert.equal(await main(["--init-totp","--rotate"],f.dependencies),0);assert.notEqual(fs.readFileSync(f.file,"utf8"),old);
 assert.ok(!f.err.includes(old.trim()));
});
test("missing QR encoder cannot leave an unscannable secret; errors reveal no exception content",async t=>{
 const f=fixture(t);f.dependencies.qr=()=>({status:1,stderr:"sensitive"});assert.equal(await main(["--init-totp"],f.dependencies),1);assert.equal(fs.existsSync(f.file),false);assert.equal(f.err,"TELEGRAM_QRENCODE_REQUIRED\n");assert.equal(f.out,"");
});
test("setup rejects unknown arguments without side effects",async t=>{const f=fixture(t);assert.equal(await main(["--init-totp","--check"],f.dependencies),1);assert.equal(fs.existsSync(f.file),false);assert.equal(f.err,"TELEGRAM_SETUP_USAGE\n");});
test("setup check validates credentials and only invokes getMe plus inert test message without secret output",async t=>{
 const f=fixture(t), token="12345678:AA_fake_setup_test_only";
 const tokenFile=path.join(f.dir,"bot.token");fs.writeFileSync(tokenFile,token,{mode:0o600});
 fs.writeFileSync(f.file,"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",{mode:0o600});
 fs.writeFileSync(path.join(f.dir,"config.json"),JSON.stringify({hostId:"mini",telegramApprovals:{enabled:true,userId:42,chatId:42,botTokenFile:tokenFile,totpSecretFile:f.file}}));
 const calls=[];f.dependencies.api=async(token,method,body)=>{calls.push({token,method,body});return {ok:true}};
 assert.equal(await main(["--check"],f.dependencies),0);assert.deepEqual(calls.map(x=>x.method),["getMe","sendMessage"]);
 assert.match(calls[1].body.reply_markup.inline_keyboard[0][0].callback_data,/^[A-Za-z0-9_-]{22}$/);assert.equal(f.out,"TELEGRAM_CHECK_OK\n");assert.equal(f.err,"");assert.ok(!f.out.includes(token));
 f.dependencies.api=async()=>{throw new Error(token)};assert.equal(await main(["--check"],f.dependencies),1);assert.ok(!f.err.includes(token));assert.equal(f.err,"TELEGRAM_SETUP_FAILED\n");
});

test("relative credential files resolve under state directory for enrollment and check", async t => {
 const f=fixture(t);
 fs.writeFileSync(path.join(f.dir,"config.json"),JSON.stringify({hostId:"mini",telegramApprovals:{enabled:true,userId:42,chatId:42,botTokenFile:"bot.token",totpSecretFile:"totp"}}));
 assert.equal(await main(["--init-totp"],f.dependencies),0);
 fs.writeFileSync(path.join(f.dir,"bot.token"),"123456:FAKE_TEST_ONLY",{mode:0o600});
 const calls=[];f.dependencies.api=async(token,method)=>{calls.push(method);return {}};
 assert.equal(await main(["--check"],f.dependencies),0);
 assert.deepEqual(calls,["getMe","sendMessage"]);
});
