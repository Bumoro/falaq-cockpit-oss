// Device secrets only leave the server in HttpOnly cookies. Persist hashes, never secrets/codes.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function isLoopbackHost(req) {
  // Host alone never authorizes a request; the server also checks the receiving listener.
  return /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(req.headers.host || '');
}

function createPairing({ stateDir, allowedHosts = [], pairHost, now = Date.now, ttlMs = 600000 }) {
  const file = path.join(stateDir, 'paired-devices.json');
  const codes = new Map();
  const seen = new Map();
  const cachedDevice = Symbol('pairedDevice');

  function read() {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    const devices = JSON.parse(raw);
    if (!Array.isArray(devices)) throw new Error('invalid paired device store');
    return devices;
  }
  function write(devices) {
    const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(devices, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } finally { try { fs.unlinkSync(temp); } catch (_) {} }
  }
  function publicDevice({ hash, ...device }) { return device; }
  return {
    start(label) {
      const time = now();
      for (const [code, value] of codes) if (value.expiresAt <= time) codes.delete(code);
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
      let code;
      do { code = Array.from(crypto.randomBytes(8), byte => alphabet[byte & 31]).join(''); } while (codes.has(code));
      const expiresAt = time + ttlMs;
      codes.set(code, { expiresAt, label: typeof label === 'string' ? label.trim().slice(0, 100) : '' });
      const host = pairHost || allowedHosts.find(host => !isLoopbackHost({ headers: { host } }));
      return { code, url: host ? `https://${host}/pair?code=${code}` : null, expiresAt };
    },
    valid(code) {
      const pending = codes.get(code);
      return !!pending && pending.expiresAt > now();
    },
    consume(code) {
      const pending = codes.get(code);
      codes.delete(code);
      if (!pending || pending.expiresAt <= now()) return null;
      const secret = crypto.randomBytes(32).toString('hex');
      const time = now();
      const device = { id: crypto.randomUUID(), label: pending.label || 'Paired device',
        hash: crypto.createHash('sha256').update(secret).digest('hex'),
        createdAt: time, lastSeenAt: time, revokedAt: null };
      const devices = read();
      devices.push(device);
      write(devices);
      seen.set(device.id, time);
      return { secret, device: publicDevice(device) };
    },
    device(req) {
      if (Object.hasOwn(req, cachedDevice)) return req[cachedDevice];
      req[cachedDevice] = null;
      const cookies = String(req.headers.cookie || '').split(';').map(v => v.trim()).filter(v => v.startsWith('ck_device='));
      if (cookies.length !== 1) return null;
      const secret = cookies[0].slice('ck_device='.length);
      if (!/^[a-f0-9]{64}$/.test(secret)) return null;
      const hash = crypto.createHash('sha256').update(secret).digest();
      let devices;
      try { devices = read(); } catch (_) { return null; }
      const device = devices.find(d => d.revokedAt === null && /^[a-f0-9]{64}$/.test(d.hash) && crypto.timingSafeEqual(Buffer.from(d.hash, 'hex'), hash));
      if (!device) return null;
      const time = now();
      if (time - (seen.get(device.id) ?? device.lastSeenAt) >= 60000) {
        device.lastSeenAt = time;
        write(devices);
        seen.set(device.id, time);
      }
      req[cachedDevice] = publicDevice(device);
      return req[cachedDevice];
    },
    list() { return read().map(publicDevice); },
    revoke(id) {
      const devices = read();
      const device = devices.find(d => d.id === id);
      if (!device) return false;
      if (device.revokedAt === null) { device.revokedAt = now(); write(devices); }
      return true;
    },
  };
}

module.exports = { createPairing, isLoopbackHost };
