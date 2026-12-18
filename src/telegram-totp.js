// RFC 6238 authenticator helpers. Times accepted by this module are epoch milliseconds.
const crypto = require("crypto");
const fs = require("fs");
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function readPrivateFile(file, { maxBytes = 16384 } = {}) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || (process.getuid && stat.uid !== process.getuid()) || stat.size > maxBytes) throw new Error();
    const text = fs.readFileSync(fd, "utf8").trim();
    if (!text) throw new Error();
    return text;
  } catch (cause) { const error = new Error("TELEGRAM_PRIVATE_FILE_INVALID"); if (cause.code === "ENOENT") error.code = "ENOENT"; throw error; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function encodeBase32(bytes) {
  let bits = 0, value = 0, result = "";
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { bits -= 5; result += ALPHABET[(value >>> bits) & 31]; }
  }
  if (bits) result += ALPHABET[(value << (5 - bits)) & 31];
  return result;
}
function decodeBase32(secret) {
  if (typeof secret !== "string" || !/^[A-Z2-7]+={0,6}$/i.test(secret)) throw new Error("TELEGRAM_TOTP_SECRET_INVALID");
  const input = secret.toUpperCase().replace(/=+$/, "");
  let bits = 0, value = 0; const bytes = [];
  for (const char of input) {
    value = (value << 5) | ALPHABET.indexOf(char); bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 255); }
  }
  if (bytes.length < 20 || (bits && (value & ((1 << bits) - 1)))) throw new Error("TELEGRAM_TOTP_SECRET_INVALID");
  return Buffer.from(bytes);
}
function hotp(secret, step, digits = 6) {
  const key = Buffer.isBuffer(secret) ? secret : decodeBase32(secret);
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(step));
  const hash = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = hash[hash.length - 1] & 15;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % (10 ** digits)).padStart(digits, "0");
}
function totp(secret, { time = Date.now(), stepSeconds = 30, digits = 6 } = {}) {
  return hotp(secret, Math.floor(time / (stepSeconds * 1000)), digits);
}
function verifyTotp(secret, code, { now = Date.now(), lastUsedStep = -1 } = {}) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return { ok: false, reason: "invalid" };
  const current = Math.floor(now / 30000); let match = -1;
  for (const step of [current - 1, current, current + 1]) {
    if (step < 0) continue;
    if (crypto.timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(code))) match = step;
  }
  if (match < 0) return { ok: false, reason: "invalid" };
  if (match <= (lastUsedStep ?? -1)) return { ok: false, reason: "reused" };
  return { ok: true, step: match };
}
function verifyReauth(state, secret, code, { now = Date.now() } = {}) {
  if (Number(state.lockedUntil || 0) > now) return { ok: false, reason: "locked" };
  if (state.lockedUntil) { state.lockedUntil = 0; state.failedAttempts = 0; }
  const result = verifyTotp(secret, code, { now, lastUsedStep: state.lastUsedStep });
  if (result.ok) {
    state.lastVerifiedAt = now; state.lastUsedStep = result.step;
    state.failedAttempts = 0; state.lockedUntil = 0;
  } else {
    state.failedAttempts = Number(state.failedAttempts || 0) + 1;
    if (state.failedAttempts >= 5) { state.lockedUntil = now + 15 * 60 * 1000; result.reason = "locked"; }
  }
  return result;
}
module.exports = { readPrivateFile, encodeBase32, decodeBase32, totp, verifyTotp, verifyReauth };
