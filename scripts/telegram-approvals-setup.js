#!/usr/bin/env node
// Run interactively. --init-totp deliberately emits the enrollment secret once.
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const https = require("https");
const { spawnSync } = require("child_process");
const { encodeBase32, readPrivateFile } = require("../src/telegram-totp");
function api(token, method, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: "api.telegram.org", port: 443, method: "POST", path: `/bot${token}/${method}`, headers: { "content-type": "application/json" }, timeout: 30000 }, res => {
      let data = "";
      res.on("data", chunk => { data += chunk; if (data.length > 65536) req.destroy(new Error("TELEGRAM_CHECK_FAILED")); });
      res.on("end", () => { try { const response = JSON.parse(data); if (res.statusCode !== 200 || !response.ok) throw new Error(); resolve(response.result); } catch (_) { reject(new Error("TELEGRAM_CHECK_FAILED")); } });
    });
    req.on("timeout", () => req.destroy(new Error("TELEGRAM_CHECK_FAILED")));
    req.on("error", () => reject(new Error("TELEGRAM_CHECK_FAILED")));
    req.end(JSON.stringify(body));
  });
}
async function main(args = process.argv.slice(2), dependencies = {}) {
  const out = dependencies.stdout || process.stdout;
  const err = dependencies.stderr || process.stderr;
  try {
    if (args.some(x => !["--init-totp", "--rotate", "--check"].includes(x)) || new Set(args).size !== args.length || args.includes("--check") === args.includes("--init-totp") || (args.includes("--rotate") && !args.includes("--init-totp"))) throw new Error("TELEGRAM_SETUP_USAGE");
    const dir = dependencies.stateDir || process.env.COCKPIT_DIR || path.join(os.homedir(), ".claude", "agent-dashboard");
    let config;
    try { config = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")); } catch (_) { throw new Error("TELEGRAM_CONFIG_INVALID"); }
    if (config.hostId !== "mini") throw new Error("TELEGRAM_MINI_ONLY");
    const settings = config.telegramApprovals && { ...config.telegramApprovals };
    if (!settings || typeof settings.totpSecretFile !== "string" || !settings.totpSecretFile) throw new Error("TELEGRAM_CONFIG_INVALID");
    settings.totpSecretFile = path.resolve(dir, settings.totpSecretFile);
    if (typeof settings.botTokenFile === "string" && settings.botTokenFile) settings.botTokenFile = path.resolve(dir, settings.botTokenFile);
    if (args.includes("--init-totp")) {
      const file = settings.totpSecretFile;
      try { fs.lstatSync(file); if (!args.includes("--rotate")) throw new Error("TELEGRAM_SECRET_EXISTS"); readPrivateFile(file); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      const secret = encodeBase32(crypto.randomBytes(20));
      const uri = `otpauth://totp/Falaq%20Cockpit:operator?secret=${secret}&issuer=Falaq%20Cockpit`;
      // Feed through stdin, never process arguments or a temporary plaintext file.
      const qr = (dependencies.qr || spawnSync)("qrencode", ["-t", "UTF8", "-o", "-"], { input: uri, encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 });
      if (qr.status !== 0 || !qr.stdout) throw new Error("TELEGRAM_QRENCODE_REQUIRED");
      const temporary = file + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
      try {
        fs.writeFileSync(temporary, secret + "\n", { mode: 0o600, flag: "wx" });
        if (args.includes("--rotate")) fs.renameSync(temporary, file);
        else { fs.linkSync(temporary, file); fs.unlinkSync(temporary); }
      } finally { try { fs.unlinkSync(temporary); } catch (_) {} }
      out.write(uri + "\n" + qr.stdout);
    } else {
      const { validateConfig } = require("../src/telegram-approvals");
      const validated = validateConfig(settings, { hostId: config.hostId });
      const request = dependencies.api || api;
      await request(validated.botToken, "getMe", {});
      await request(validated.botToken, "sendMessage", { chat_id: settings.chatId, text: "Cockpit approvals test — no approval action.", reply_markup: { inline_keyboard: [[{ text: "Test button (no approval effect)", callback_data: crypto.randomBytes(16).toString("base64url") }]] } });
      out.write("TELEGRAM_CHECK_OK\n");
    }
    return 0;
  } catch (error) {
    const code = /^TELEGRAM_[A-Z_]+$/.test(error.message) ? error.message : "TELEGRAM_SETUP_FAILED";
    err.write(code + "\n"); return 1;
  }
}
if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { main };
