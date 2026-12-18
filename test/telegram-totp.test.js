const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { encodeBase32, decodeBase32, totp, verifyTotp, verifyReauth, readPrivateFile } = require("../telegram-totp");
const secret = encodeBase32(Buffer.from("12345678901234567890"));
test("RFC 6238 SHA-1 published vectors", () => {
  for (const [seconds, expected] of [[59,"94287082"],[1111111109,"07081804"],[1111111111,"14050471"],[1234567890,"89005924"],[2000000000,"69279037"],[20000000000,"65353130"]]) assert.equal(totp(secret, {time:seconds*1000,digits:8}), expected);
  assert.equal(decodeBase32(secret).toString(), "12345678901234567890");
});
test("six digit verification permits ±1 step and rejects replay and malformed codes", () => {
  const now=1234567890000;
  for (const delta of [-30000,0,30000]) assert.equal(verifyTotp(secret,totp(secret,{time:now+delta}),{now}).ok,true);
  assert.equal(verifyTotp(secret,totp(secret,{time:now+60000}),{now}).ok,false);
  assert.equal(verifyTotp(secret,totp(secret,{time:now}),{now,lastUsedStep:Math.floor(now/30000)}).reason,"reused");
  assert.equal(verifyTotp(secret,"12345",{now}).ok,false);
});
test("five failures lock out for fifteen minutes; success persists step and verification time", () => {
  const state={}, now=1234567890000;
  for(let i=0;i<5;i++) verifyReauth(state,secret,"wrong",{now});
  assert.equal(state.lockedUntil,now+900000);
  assert.equal(verifyReauth(state,secret,totp(secret,{time:now}),{now}).reason,"locked");
  const later=now+900000;
  assert.equal(verifyReauth(state,secret,totp(secret,{time:later}),{now:later}).ok,true);
  assert.equal(state.lastVerifiedAt,later); assert.equal(state.failedAttempts,0);
  assert.equal(verifyReauth(state,secret,totp(secret,{time:later}),{now:later}).reason,"reused");
});
test("private credential reader rejects permissive files, symlinks, directories",t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ck-totp-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,"secret");fs.writeFileSync(file,secret,{mode:0o600});assert.equal(readPrivateFile(file),secret);
 fs.symlinkSync(file,path.join(dir,"link"));assert.throws(()=>readPrivateFile(path.join(dir,"link")),/PRIVATE_FILE_INVALID/);
 fs.chmodSync(file,0o644);assert.throws(()=>readPrivateFile(file),/PRIVATE_FILE_INVALID/);assert.throws(()=>readPrivateFile(dir),/PRIVATE_FILE_INVALID/);
});
