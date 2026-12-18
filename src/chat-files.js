'use strict';
// Served to paired phones: every path passes checkPath, the one access rule for list and read.
// Every target-file touch is async: a sync read of an evicted iCloud (dataless) file blocks the event loop while it downloads.
const fs = require('fs');
const path = require('path');
const os = require('os');
const transcript = require('./transcript.js');

const fsp = fs.promises;
const LIST_CAP = 200;
const PREVIEW_MAX = 10 * 1024 * 1024;
const SF_DATALESS = 0x40000000;

function defaultExtraRoots(home = os.homedir()) {
  return ['Falaq/Audits', 'Falaq/Codex Handoffs', 'Documents/Obsidian Vault', 'Downloads'].map(p => path.join(home, p));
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
async function resolveRoots(cwd, extra) {
  const real = p => (p ? fsp.realpath(p).catch(() => null) : null);
  const [home, project, ...rest] = await Promise.all([real(os.homedir()), real(cwd), ...extra.map(real)]);
  const broad = project && (project === path.parse(project).root || project === home || (home && home.startsWith(project + path.sep)));
  return [...new Set([broad ? null : project, ...rest].filter(Boolean))];
}

const SECRET_DIRS = new Set(['.ssh', '.gnupg', '.secrets', '.git', '.aws', '.config', '.docker', '.kube', '.azure', '.claude']);
const SECRET_NAME = /^(\.env.*|.*\.(pem|key|p12|pfx)|id_rsa.*|id_ed25519.*|\.netrc|\.npmrc|\.pypirc)$|\.keychain|secret|token|credential|password/i;
function isSecretPath(p) {
  const parts = path.resolve(p).split(path.sep);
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
async function checkPath(p, roots) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return { reason: 'missing' };
  if (isSecretPath(p)) return { reason: 'secret' };
  let real;
  try { real = await fsp.realpath(p); } catch (_) { return { reason: 'missing' }; }
  if (isSecretPath(real)) return { reason: 'secret' };
  if (!within(real, roots)) return { reason: 'outside' };
  let st;
  try { st = await fsp.stat(real); } catch (_) { return { reason: 'missing' }; }
  if (!st.isFile()) return { reason: 'missing' };
  if (isDataless(st)) return { real, st, reason: 'offline' };
  return { real, st };
}

const IMAGE_TYPES = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp']]);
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
// Two entries for one file (a mention of a written file, or a case variant of one path) become one:
// the newest time, every event newest first, and a written kind over a mention.
function merge(prior, entry) {
  return { ...prior, kind: prior.kind === 'mentioned' ? entry.kind : prior.kind, lastTs: [prior, entry].sort(newer)[0].lastTs, events: [...prior.events, ...entry.events].sort(newer) };
}

// -> { list: newest LIST_CAP entries, total: every distinct recorded path }
function candidates(transcriptPath, cwd) {
  const { touched, mentioned } = transcript.chatFileScan(transcriptPath, { cwd });
  const byPath = new Map();
  for (const entry of [...touched, ...mentioned]) byPath.set(entry.path, byPath.has(entry.path) ? merge(byPath.get(entry.path), entry) : entry);
  const all = [...byPath.values()].sort(newer);
  return { list: all.slice(0, LIST_CAP), total: all.length };
}

// A written file outside the roots is still listed (as unavailable); a secret or an unreachable mention is not.
const isListable = (entry, check) => check.reason !== 'secret' && !(entry.kind === 'mentioned' && check.reason && check.reason !== 'offline');
// -> { files, total }; total counts recorded paths before the LIST_CAP cut.
async function listChatFiles(transcriptPath, cwd, extra) {
  const roots = await resolveRoots(cwd, extra);
  const { list, total } = candidates(transcriptPath, cwd);
  const checked = await Promise.all(list.map(async entry => ({ entry, check: await checkPath(entry.path, roots) })));
  const byReal = new Map();
  for (const { entry, check } of checked) {
    if (!isListable(entry, check)) continue;
    // Case variants of one path on a case-insensitive volume share a realpath; symlink aliases keep their own row.
    const key = (check.real || entry.path) + '\0' + entry.path.toLowerCase();
    const prior = byReal.get(key);
    byReal.set(key, prior ? { entry: { ...merge(prior.entry, entry), path: prior.entry.path }, check: prior.check } : { entry, check });
  }
  const files = [...byReal.values()].map(({ entry, check }) => {
    const ok = !check.reason;
    return {
      path: entry.path, name: path.basename(entry.path), kind: entry.kind, ts: entry.lastTs, events: entry.events,
      type: servedType(entry.path, check.real), exists: ok, ...(check.reason ? { reason: check.reason } : {}),
      size: check.st ? check.st.size : 0, mtime: check.st ? check.st.mtimeMs : null,
    };
  });
  return { files: files.sort(newer), total };
}

// Download is capped too: a phone should not pull 100 MB through Tailscale by accident.
const TOO_LARGE = { status: 413, error: 'Too large to preview; open it on the Mac' };

// Only a recorded or mentioned path is readable; the opened inode is re-checked against the checked one (TOCTOU).
async function readChatFile(transcriptPath, cwd, extra, requested, download) {
  if (!candidates(transcriptPath, cwd).list.some(entry => entry.path === requested)) return { status: 404, error: 'file not found' };
  const check = await checkPath(requested, await resolveRoots(cwd, extra));
  if (check.reason === 'offline') return { status: 409, error: 'Not downloaded on this Mac' };
  if (check.reason) return { status: 404, error: 'file not found' };
  if (check.st.size > PREVIEW_MAX) return TOO_LARGE;
  let handle;
  try {
    handle = await fsp.open(check.real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = await handle.stat();
    if (st.ino !== check.st.ino || st.dev !== check.st.dev || !st.isFile()) return { status: 404, error: 'file not found' };
    if (isDataless(st)) return { status: 409, error: 'Not downloaded on this Mac' };
    if (st.size > PREVIEW_MAX) return TOO_LARGE;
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
    return { status: 200, data: Buffer.concat(chunks, length), headers: responseHeaders(servedType(requested, check.real), check.real, download) };
  } catch (_) {
    return { status: 404, error: 'file not found' };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

module.exports = {
  LIST_CAP, extraRoots, resolveRoots, isSecretPath, isDataless, checkPath,
  previewType, servedType, responseHeaders, listChatFiles, readChatFile,
};
