//   node seed-chat-files.js RUN CHAT_NAME [EXTRA_FILES]
// EXTRA_FILES (default 0) adds that many more written files, for the event-loop probe.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const [run, chat, extraArg] = process.argv.slice(2);
if (!/^\/private\/tmp\/ckv\.[^/]+$/.test(run || '') || !/^ck-[a-z0-9-]{1,40}$/.test(chat || '')) {
  console.error('usage: seed-chat-files.js /private/tmp/ckv.XXXX ck-name [extra]'); process.exit(2);
}
const home = path.join(run, 'home'), work = path.join(home, 'work'), audits = path.join(home, 'Falaq', 'Audits', 'x');
const projects = path.join(home, '.claude', 'projects', 'seed');
for (const dir of [path.join(work, 'src'), audits, projects]) fs.mkdirSync(dir, { recursive: true });

function png() {
  const crc = buf => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const w = 120, h = 80, rows = [];
  for (let y = 0; y < h; y++) { rows.push(0); for (let x = 0; x < w; x++) rows.push(x * 2, y * 3, 200); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.from(rows))), chunk('IEND', Buffer.alloc(0))]);
}
function pdf() {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const stream = 'BT /F1 24 Tf 40 100 Td (Seeded PDF report) Tj ET';
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n'; const offsets = [];
  objs.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  return out + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

const files = {
  report: path.join(work, 'report.md'), code: path.join(work, 'src', 'a.js'),
  pdf: path.join(audits, 'REPORT.pdf'), html: path.join(audits, 'index.html'), image: path.join(audits, 'chart.png'),
  outside: path.join('/private/tmp', path.basename(run) + '-outside.md'),
};
fs.writeFileSync(files.report, '# Seeded report\n\nA **markdown** report with a table and code.\n\n| Metric | Value |\n|---|---|\n| Files | 4 |\n| Blocked | 4 |\n\n```js\nconsole.log("hi");\n```\n');
fs.writeFileSync(files.code, 'function add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n');
fs.writeFileSync(files.pdf, pdf());
fs.writeFileSync(files.html, '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://example.com/leak"><title>t</title></head><body><h1>Seeded HTML page</h1><p id="out">scripts did not run</p><p><a id="ext" href="https://example.com/clicked-link">external link</a></p>' +
  '<script>window.__ran = 1; document.getElementById("out").textContent = "SCRIPT RAN cookie=" + document.cookie; alert(1);</script>' +
  '<img src="x" onerror="document.body.append(\'ONERROR RAN\'); alert(2)"><img src="https://example.com/beacon.png" alt="remote beacon (must not load)">');
fs.writeFileSync(files.image, png());
fs.writeFileSync(files.outside, 'OUTSIDE THE ROOTS');
const blocked = ['.env', 'id_ed25519', 'tokens.json'].map(name => path.join(work, name));
for (const file of blocked) fs.writeFileSync(file, 'SEEDED-SECRET');
const disguised = path.join(work, 'disguised.pdf');
try { fs.unlinkSync(disguised); } catch (_) {}
fs.symlinkSync(files.html, disguised);
const link = path.join(work, 'link');
try { fs.unlinkSync(link); } catch (_) {}
fs.symlinkSync('/etc/hosts', link);

let n = 0;
const ts = () => new Date(Date.parse('2026-12-04T09:00:00Z') + (n++) * 60000).toISOString();
const rows = [{ type: 'user', uuid: 'u0', timestamp: ts(), message: { role: 'user', content: 'Write the audit report and the page.' } }];
const tool = (name, id, file) => {
  rows.push({ type: 'assistant', uuid: 'a-' + id, timestamp: ts(), message: { role: 'assistant', content: [{ type: 'text', text: name === 'Write' ? 'Writing ' + path.basename(file) + '.' : 'Updating ' + path.basename(file) + '.' }, { type: 'tool_use', id, name, input: { file_path: file } }] } });
  rows.push({ type: 'user', uuid: 'r-' + id, timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
};
tool('Write', 'toolu_report', files.report);
tool('Edit', 'toolu_code', files.code);
tool('Write', 'toolu_outside', files.outside);
tool('Write', 'toolu_disguised', disguised);
blocked.concat(link).forEach((file, i) => tool('Write', 'toolu_blocked' + i, file));
// Half written, half mentioned: each transcript source lists at most 100 files.
const extra = Number(extraArg) || 0, bulk = [];
for (let i = 0; i < extra; i++) {
  const file = path.join(work, 'bulk', `f-${i}.txt`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'bulk ' + i);
  if (i < extra / 2) tool('Write', 'toolu_bulk' + i, file); else bulk.push(file);
}
if (bulk.length) rows.push({ type: 'assistant', uuid: 'a-bulk', timestamp: ts(), message: { role: 'assistant', content: [{ type: 'text', text: 'Also generated: ' + bulk.join(' ') }] } });
rows.push({ type: 'assistant', uuid: 'a-final', timestamp: ts(), message: { role: 'assistant', content: [{ type: 'text', text:
  `Done. The PDF is at \`~/Falaq/Audits/x/REPORT.pdf\`, the page is [index.html](~/Falaq/Audits/x/index.html) and the chart is ${files.image}. ` +
  'Also see /etc/hosts, `~/Falaq/Audits/x/missing.md` and (wrong case) `~/falaq/audits/x/chart.png`.' }] } });
const transcript = path.join(projects, chat + '.jsonl');
fs.writeFileSync(transcript, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(run, 'state', 'sessions', 'seed-' + chat + '.json'), JSON.stringify({
  sessionId: 'seed-' + chat, chatName: chat, cwd: work, transcriptPath: transcript, state: 'idle', lastActivityAt: Date.now(),
}));
console.log(JSON.stringify({ transcript, work, files, blocked: blocked.concat(link) }, null, 2));
