'use strict';
// Served to paired phones: every path passes checkPath, the one access rule for list and read.
// Every target-file touch is async: a sync read of an evicted iCloud (dataless) file blocks the event loop while it downloads.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const transcript = require('./transcript.js');

const fsp = fs.promises;
const LIST_CAP = 200;
const PREVIEW_MAX = 10 * 1024 * 1024;
// A video is streamed in byte ranges, never buffered, so it may be far larger than a preview.
const VIDEO_MAX = 1024 * 1024 * 1024;
const SF_DATALESS = 0x40000000;

function defaultExtraRoots(home = os.homedir()) {
  return ['Falaq/Audits', 'Falaq/Codex Handoffs', 'Documents/Obsidian Vault', 'Downloads', 'Desktop', 'Movies'].map(p => path.join(home, p));
}

function extraRoots(config) {
  const configured = config && config.files && config.files.extraRoots;
  if (!Array.isArray(configured)) return defaultExtraRoots();
  return configured.filter(p => typeof p === 'string').map(p => p.trim()).filter(Boolean)
    .map(p => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p))
    .filter(p => path.isAbsolute(p));
}

// A chat started in HOME (the default), at / or in any ancestor of HOME gets no project root:
// otherwise every non-secret file under HOME would be readable from a paired phone.
const realOrNull = p => (p ? fsp.realpath(p).catch(() => null) : null);
async function resolveRoots(cwd, extra) {
  const [home, project, ...rest] = await Promise.all([realOrNull(os.homedir()), realOrNull(cwd), ...extra.map(realOrNull)]);
  const broad = project && (project === path.parse(project).root || project === home || (home && home.startsWith(project + path.sep)));
  return [...new Set([broad ? null : project, ...rest].filter(Boolean))];
}

const SECRET_DIRS = new Set(['.ssh', '.gnupg', '.secrets', '.git', '.aws', '.config', '.docker', '.kube', '.azure', '.claude']);
const SECRET_NAME = /^(\.env.*|.*\.(pem|key|p12|pfx)|id_rsa.*|id_ed25519.*|\.netrc|\.npmrc|\.pypirc)$|\.keychain|secret|token|credential|password/i;
// saveUpload stores `<ts>-[<hex8>-]<name>`; the name the user chose is judged too, so `1700-.env` stays secret.
const UPLOAD_PREFIX = /^\d+-(?:[0-9a-f]{8}-)?/;
// Uploads live under .claude (a secret dir), so a file directly in this chat's uploads folder (`own`) is judged by name.
function isSecretPath(p, own) {
  const resolved = path.resolve(p);
  if (own && path.dirname(resolved) === own) {
    const base = path.basename(resolved);
    return SECRET_NAME.test(base) || SECRET_NAME.test(base.replace(UPLOAD_PREFIX, ''));
  }
  const parts = resolved.split(path.sep);
  const base = parts.pop();
  return parts.some(part => SECRET_DIRS.has(part.toLowerCase())) || SECRET_NAME.test(base);
}

// Node does not surface st_flags today; an evicted file is size > 0 with no allocated blocks.
function isDataless(st) {
  return ((st.flags || 0) & SF_DATALESS) !== 0 || (st.size > 0 && st.blocks === 0);
}

const within = (real, roots) => roots.some(root => real.startsWith(root + path.sep));

// The access rule for both the list and the read. A secret is checked on the recorded path AND its
// realpath, so neither a secret-named symlink nor a symlink to a secret gets through.
async function checkPath(p, roots, own) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return { reason: 'missing' };
  let real;
  try { real = await fsp.realpath(p); } catch (_) { return { reason: isSecretPath(p) ? 'secret' : 'missing' }; }
  // The uploads exemption holds only when the realpath sits directly in this chat's own folder.
  const mine = own && path.dirname(real) === own ? own : '';
  if (isSecretPath(p, mine) || isSecretPath(real, mine)) return { reason: 'secret' };
  if (!within(real, roots)) return { reason: 'outside' };
  let st;
  try { st = await fsp.stat(real); } catch (_) { return { reason: 'missing' }; }
  if (!st.isFile()) return { reason: 'missing' };
  if (isDataless(st)) return { real, st, reason: 'offline' };
  return { real, st };
}

const IMAGE_TYPES = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp']]);
const VIDEO_TYPES = new Map([['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'], ['.mov', 'video/quicktime'], ['.webm', 'video/webm']]);
const TEXT_EXTS = new Set([
  '.txt', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json', '.jsonl',
  '.css', '.scss', '.less', '.xml', '.yaml', '.yml', '.toml', '.ini', '.cfg',
  '.sh', '.bash', '.zsh', '.fish', '.py', '.rb', '.php', '.java', '.c', '.h', '.cc', '.cpp',
  '.hpp', '.cs', '.go', '.rs', '.swift', '.kt', '.kts', '.sql', '.graphql', '.gql', '.vue',
  '.svelte', '.csv', '.tsv', '.log',
]);
const TEXT_NAMES = new Set(['.gitignore', 'dockerfile', 'makefile']);
function previewType(file) {
  const ext = path.extname(file).toLowerCase();
  if (IMAGE_TYPES.has(ext)) return 'image';
  if (VIDEO_TYPES.has(ext)) return 'video';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (TEXT_EXTS.has(ext) || TEXT_NAMES.has(path.basename(file).toLowerCase())) return 'text';
  return 'download';
}

// A symlink whose name and target disagree (report.pdf -> evil.html) is download-only: the client
// mounts PDFs and images unsandboxed, so the served type must never differ from the listed one.
function servedType(recorded, real) {
  const type = previewType(recorded);
  return !real || previewType(real) === type ? type : 'download';
}

// A served HTML page gets an opaque origin and no scripts even if opened directly in a tab.
// files-view.js builds its srcdoc CSP meta from the same directives minus `sandbox`.
const HTML_CSP = "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:";
function responseHeaders(type, file, download) {
  const contentType = type === 'image' ? IMAGE_TYPES.get(path.extname(file).toLowerCase())
    : type === 'video' ? VIDEO_TYPES.get(path.extname(file).toLowerCase())
    : type === 'pdf' ? 'application/pdf'
      : type === 'html' ? 'text/html; charset=utf-8'
        : type === 'download' ? 'application/octet-stream' : 'text/plain; charset=utf-8';
  const headers = { 'Content-Type': contentType, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
  if (type === 'html') headers['Content-Security-Policy'] = HTML_CSP;
  if (type === 'download' || download) {
    headers['Content-Disposition'] = 'attachment; filename="' + (path.basename(file).replace(/[^\x20-\x7e]|["\\]/g, '_') || 'download') + '"';
  }
  return headers;
}

const newer = (a, b) => (Date.parse(b.ts || b.lastTs) || 0) - (Date.parse(a.ts || a.lastTs) || 0);
const WRITTEN = new Set(['created', 'edited']);
const RANK = { created: 3, edited: 3, command: 2, uploaded: 1, mentioned: 0 };
// Two entries for one file (a mention of a written file, or a case variant of one path) become one.
function merge(prior, entry) {
  return { ...prior, kind: RANK[entry.kind] > RANK[prior.kind] ? entry.kind : prior.kind, lastTs: [prior, entry].sort(newer)[0].lastTs, events: [...prior.events, ...entry.events].sort(newer) };
}

// The uploads folder is a root only if it is a real folder (not a symlink) at exactly <uploads>/<chat>.
async function uploadsRoot(dir) {
  if (!dir) return '';
  const st = await fsp.lstat(dir).catch(() => null);
  if (!st || !st.isDirectory()) return '';
  const [real, base] = await Promise.all([realOrNull(dir), realOrNull(path.dirname(dir))]);
  return real && base && real === path.join(base, path.basename(dir)) ? real : '';
}
async function uploadEntries(own) {
  if (!own) return { entries: [], count: 0 };
  // saveUpload names start with a millisecond time, so the newest PROBE_CAP names are looked at, in small batches.
  const stamp = name => Number((/^\d+/.exec(name) || ['0'])[0]);
  const all = await fsp.readdir(own).catch(() => []);
  const names = all.sort((a, b) => stamp(b) - stamp(a)).slice(0, PROBE_CAP);
  const entries = [];
  for (let i = 0; i < names.length; i += 50) {
    const batch = await Promise.all(names.slice(i, i + 50).map(async name => {
      const file = path.join(own, name);
      const st = await fsp.lstat(file).catch(() => null);
      if (!st || !st.isFile()) return null;
      const ts = new Date(st.mtimeMs).toISOString();
      return { path: file, lastTs: ts, kind: 'uploaded', events: [{ kind: 'uploaded', ref: '', ts }] };
    }));
    entries.push(...batch.filter(Boolean));
  }
  return { entries, count: all.length };
}

// A command only names a path (`cat README.md`): its events count only if the file changed during this chat.
// No parseable chat start means no command event counts.
function settle(entry, check, startMs) {
  const fresh = !!check.st && Number.isFinite(startMs) && check.st.mtimeMs >= startMs;
  const events = fresh ? entry.events : entry.events.filter(e => e.kind !== 'command');
  if (!events.length) return null;
  const kind = events.some(e => e.kind === 'created') ? 'created' : events.reduce((k, e) => (RANK[e.kind] > RANK[k] ? e.kind : k), events[events.length - 1].kind);
  return { ...entry, kind, events, lastTs: events[0].ts };
}
// A written file outside the roots is still listed (as unavailable); a secret or an unreachable candidate of any other kind is not.
const isListable = (entry, check) => check.reason !== 'secret' && (WRITTEN.has(entry.kind) || !check.reason || check.reason === 'offline');

const linkRow = link => ({
  path: link.path, name: link.title || 'Claude artifact', kind: 'artifact', ts: link.lastTs, events: link.events,
  type: 'link', exists: true, size: 0, mtime: null,
});
const fileRow = ({ entry, check }) => ({
  path: entry.path, name: entry.kind === 'uploaded' ? path.basename(entry.path).replace(UPLOAD_PREFIX, '') || path.basename(entry.path) : path.basename(entry.path), kind: entry.kind, ts: entry.lastTs, events: entry.events,
  type: servedType(entry.path, check.real), exists: !check.reason, ...(check.reason ? { reason: check.reason } : {}),
  size: check.st ? check.st.size : 0, mtime: check.st ? check.st.mtimeMs : null,
});

// Membership is reused for a few seconds while the transcript and uploads folder are unchanged, so a video's
// Range requests don't each re-probe every candidate; the requested file itself is always checked afresh.
const MEMBERSHIP_MS = 5000, PROBE_CAP = 4 * LIST_CAP;
const membership = new Map();
async function visibleFiles(transcriptPath, cwd, extra, uploadsDir, now = Date.now()) {
  const own = await uploadsRoot(uploadsDir);
  const [tst, ust] = await Promise.all([fsp.stat(transcriptPath).catch(() => null), own ? fsp.stat(own).catch(() => null) : null]);
  const key = JSON.stringify([transcriptPath, cwd, extra, own, tst && [tst.size, tst.mtimeMs], ust && ust.mtimeMs]);
  const hit = membership.get(key);
  if (hit && hit.exp > now) return hit.value;
  for (const [k, v] of membership) if (v.exp <= now) membership.delete(k);
  const value = await sweep(transcriptPath, cwd, extra, own);
  membership.set(key, { exp: now + MEMBERSHIP_MS, value });
  return value;
}
// The one rule for the list, the read and the ticket: the newest LIST_CAP files and artifact links together.
// total counts every recorded path and link, so a cut list can say how many there were.
async function sweep(transcriptPath, cwd, extra, own) {
  const roots = [...await resolveRoots(cwd, extra), own].filter(Boolean);
  const { touched, mentioned, commands, links, startTs } = transcript.chatFileScan(transcriptPath, { cwd });
  const startMs = Date.parse(startTs);
  const byPath = new Map();
  const uploads = await uploadEntries(own);
  for (const entry of [...touched, ...commands, ...mentioned, ...uploads.entries]) byPath.set(entry.path, byPath.has(entry.path) ? merge(byPath.get(entry.path), entry) : entry);
  const all = [...byPath.values()].sort(newer);
  const byReal = new Map();
  // Every candidate within PROBE_CAP is settled before the newest-LIST_CAP cut: settle can move a row's time.
  for (let i = 0; i < Math.min(all.length, PROBE_CAP); i += LIST_CAP) {
    const batch = all.slice(i, Math.min(i + LIST_CAP, PROBE_CAP));
    const checked = await Promise.all(batch.map(async raw => ({ raw, check: await checkPath(raw.path, roots, own) })));
    for (const { raw, check } of checked) {
      const entry = settle(raw, check, startMs);
      if (!entry || !isListable(entry, check)) continue;
      // Case variants of one path on a case-insensitive volume share a realpath; symlink aliases keep their own row.
      const key = (check.real || entry.path) + '\0' + entry.path.toLowerCase();
      const prior = byReal.get(key);
      if (prior) byReal.set(key, { entry: { ...merge(prior.entry, entry), path: prior.entry.path }, check: prior.check, alias: [...prior.alias, entry.path] });
      else byReal.set(key, { entry, check, alias: [entry.path] });
    }
  }
  const shown = [...[...byReal.values()].map(row => ({ row, ts: row.entry.lastTs })), ...links.map(link => ({ link, ts: link.lastTs }))].sort(newer).slice(0, LIST_CAP);
  return {
    rows: shown.filter(x => x.row).map(x => x.row), files: shown.map(x => (x.row ? fileRow(x.row) : linkRow(x.link))),
    // Uploads past the probe window are counted, not probed.
    total: all.length + links.length + uploads.count - uploads.entries.length, roots, own,
  };
}

// -> { files, total }
async function listChatFiles(transcriptPath, cwd, extra, uploadsDir) {
  const { files, total } = await visibleFiles(transcriptPath, cwd, extra, uploadsDir);
  return { files, total };
}

// Download is capped too: a phone should not pull 100 MB through Tailscale by accident.
const TOO_LARGE = { status: 413, error: 'Too large to preview; open it on the Mac' };
const NOT_FOUND = { status: 404, error: 'file not found' };

// Only a listed path is readable; the opened inode is re-checked against the checked one (TOCTOU).
async function readChatFile(transcriptPath, cwd, extra, requested, download, opts = {}) {
  const { rows, roots, own } = await visibleFiles(transcriptPath, cwd, extra, opts.uploadsDir);
  if (!rows.some(r => r.alias.includes(requested))) return NOT_FOUND;
  const check = await checkPath(requested, roots, own);
  if (check.reason === 'offline') return { status: 409, error: 'Not downloaded on this Mac' };
  if (check.reason) return NOT_FOUND;
  const type = servedType(requested, check.real), max = type === 'video' ? VIDEO_MAX : PREVIEW_MAX;
  if (check.st.size > max) return TOO_LARGE;
  let handle, streaming = false;
  try {
    handle = await fsp.open(check.real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = await handle.stat();
    if (st.ino !== check.st.ino || st.dev !== check.st.dev || !st.isFile()) return NOT_FOUND;
    if (isDataless(st)) return { status: 409, error: 'Not downloaded on this Mac' };
    if (st.size > max) return TOO_LARGE;
    const headers = responseHeaders(type, check.real, download);
    if (type === 'video' && st.size) {
      streaming = true;
      return streamVideo(handle, st.size, opts.range, headers);
    }
    // Read to EOF in chunks, stopping past PREVIEW_MAX: a file that grew since the stat is either
    // served whole or refused, never cut short.
    const chunks = [];
    let length = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(1024 * 1024, PREVIEW_MAX + 1 - length));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, length);
      if (!bytesRead) break;
      chunks.push(chunk.subarray(0, bytesRead));
      length += bytesRead;
      if (length > PREVIEW_MAX) return TOO_LARGE;
    }
    return { status: 200, data: Buffer.concat(chunks, length), headers };
  } catch (_) {
    return NOT_FOUND;
  } finally {
    if (handle && !streaming) await handle.close().catch(() => {});
  }
}

// The stream owns the handle. Bounded by the size at open: a file that grows mid-stream is served as it was.
function streamVideo(handle, size, rangeHeader, headers) {
  const range = parseRange(rangeHeader, size);
  if (range === 'unsatisfiable') {
    handle.close().catch(() => {});
    return { status: 416, error: 'range not satisfiable', headers: { 'Content-Range': `bytes */${size}` } };
  }
  const { start, end } = range || { start: 0, end: size - 1 };
  const out = { ...headers, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1) };
  if (range) out['Content-Range'] = `bytes ${start}-${end}/${size}`;
  return { status: range ? 206 : 200, stream: handle.createReadStream({ start, end, autoClose: true }), headers: out };
}

// Multi-range, malformed or reversed headers fall back to the whole file.
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (!m[1] && !m[2]) || (m[1] && m[2] && Number(m[1]) > Number(m[2]))) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || (!m[1] && !Number(m[2]))) return 'unsatisfiable';
  return { start, end };
}

// <video> can't send the token header, so it gets a short-lived ticket for one file of one chat.
const TICKET_MS = 10 * 60 * 1000, TICKET_CAP = 200;
const tickets = new Map();
function pruneTickets(now) {
  for (const [id, t] of tickets) if (t.exp <= now || tickets.size >= TICKET_CAP) tickets.delete(id);
}
// -> a ticket for a file this chat lists, or '' for any other path.
async function mintTicket(chat, transcriptPath, cwd, extra, file, uploadsDir, now = Date.now()) {
  const { rows } = await visibleFiles(transcriptPath, cwd, extra, uploadsDir);
  const row = rows.find(r => r.alias.includes(file));
  const max = row && servedType(file, row.check.real) === 'video' ? VIDEO_MAX : PREVIEW_MAX;
  if (!row || row.check.reason || row.check.st.size > max) return '';
  pruneTickets(now);
  const id = crypto.randomBytes(24).toString('base64url');
  tickets.set(id, { chat, transcriptPath, file, exp: now + TICKET_MS });
  return id;
}
// params: the request's query (`t`, `path`, `file`); valid only for the chat, transcript and file it was minted for.
function ticketValid(chat, params, now = Date.now()) {
  const t = tickets.get(params.get('t') || '');
  return !!t && t.exp > now && t.chat === chat && t.transcriptPath === params.get('path') && t.file === params.get('file');
}

module.exports = {
  LIST_CAP, extraRoots, resolveRoots, isSecretPath, isDataless, checkPath,
  previewType, servedType, responseHeaders, listChatFiles, readChatFile, parseRange, mintTicket, ticketValid,
};
