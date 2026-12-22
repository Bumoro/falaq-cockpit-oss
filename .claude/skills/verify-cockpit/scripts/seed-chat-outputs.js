'use strict';
// Usage: node seed-chat-outputs.js <RUN dir>
// Creates a `cat` chat in the isolated instance and binds it to a transcript whose outputs come from
// Bash, ffmpeg, an artifact publish and a reply (features/chat-files.md, "outputs"). Writes $RUN/outputs.json.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const run = process.argv[2];
if (!/^\/private\/tmp\/ckv\.[^/]+$/.test(run || '')) { console.error('usage: seed-chat-outputs.js /private/tmp/ckv.XXXX'); process.exit(2); }
const env = Object.fromEntries(fs.readFileSync(path.join(run, 'run.env'), 'utf8').trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)));
const home = path.join(run, 'home'), work = path.join(home, 'work'), desktop = path.join(home, 'Desktop');
const projects = path.join(home, '.claude', 'projects', 'outputs');
for (const dir of [work, desktop, projects]) fs.mkdirSync(dir, { recursive: true });

function pdf(text) {
  const stream = `BT /F1 24 Tf 40 100 Td (${text}) Tj ET`;
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let out = '%PDF-1.4\n'; const offsets = [];
  objs.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  return out + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

(async () => {
  const token = await (await fetch(env.URL + '/api/token')).text();
  const created = await fetch(env.URL + '/api/chats', { method: 'POST', headers: { 'x-cockpit-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Outputs chat', prompt: '', cwd: work, provider: 'claude', model: 'sonnet', effort: 'medium' }) });
  const chat = (await created.json()).name;
  if (!chat) throw new Error('chat create failed: ' + created.status);

  const files = { pdf: path.join(desktop, 'x.pdf'), video: path.join(work, 'out.mp4'), report: path.join(work, 'report.md'), settings: path.join(home, '.claude', 'settings.json') };
  fs.writeFileSync(files.pdf, pdf('Made by a Bash script'));
  fs.writeFileSync(files.report, '# Report\n\nWritten by the Write tool.\n');
  fs.writeFileSync(files.settings, '{"secret":true}');
  // A real H.264 file over the 10 MB preview cap, so the player has to seek with Range requests.
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30,noise=alls=40:allf=t', '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-b:v', '6M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', files.video]);

  const start = Date.now() - 10 * 60000;
  let n = 0;
  const ts = () => new Date(start + (n++) * 1000).toISOString();
  const rows = [{ type: 'user', uuid: 'u0', timestamp: ts(), message: { role: 'user', content: 'Make the PDF, the video and publish the page.' } }];
  const call = (id, name, input, result, isError = false) => {
    rows.push({ type: 'assistant', uuid: 'a-' + id, timestamp: ts(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    rows.push({ type: 'user', uuid: 'r-' + id, timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: isError }] } });
  };
  call('toolu_write', 'Write', { file_path: files.report }, 'ok');
  call('toolu_pdf', 'Bash', { command: 'python3 build.py content.html ~/Desktop/x.pdf' }, 'wrote 1 page');
  call('toolu_ffmpeg', 'Bash', { command: 'ffmpeg -y -f lavfi -i testsrc out.mp4' }, 'done');
  call('toolu_ls', 'Bash', { command: 'ls /etc' }, 'hosts\npasswd');
  call('toolu_publish', 'mcp__claude-artifacts__publish_files', { files: [{ as: 'index.html', path: path.join(work, 'missing.html') }] },
    [{ type: 'text', text: JSON.stringify({ title: 'Launch page', url: 'https://claude.ai/artifact/0f2c6c3e-seeded', version: 'v1' }) }]);
  call('toolu_evil', 'mcp__claude-artifacts__publish_version', { content: '<!doctype html>' }, JSON.stringify({ title: 'Look-alike', url: 'https://claude.ai.evil.example/artifact/x' }));
  rows.push({ type: 'assistant', uuid: 'a-final', timestamp: ts(), message: { role: 'assistant', content: [{ type: 'text', text:
    'Done: the PDF is on your Desktop, the video is out.mp4 and the page is published. I also read `~/.claude/settings.json`.' }] } });
  const sid = crypto.randomUUID(), transcript = path.join(projects, sid + '.jsonl');
  fs.writeFileSync(transcript, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(run, 'state', 'sessions', sid + '.json'), JSON.stringify({ sessionId: sid, chatName: chat, provider: 'claude', cwd: fs.realpathSync(work),
    transcriptPath: transcript, state: 'idle', startedAt: start, lastActivityAt: Date.now() }));
  const out = { chat, transcript, files, videoBytes: fs.statSync(files.video).size };
  fs.writeFileSync(path.join(run, 'outputs.json'), JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out));
})().catch(e => { console.error(e.message); process.exit(1); });
