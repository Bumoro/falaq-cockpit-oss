// Replays the recorded Claude multi-question dialog (test/fixtures/ask-multi, run "ask"): each key of
// the recorded protocol moves to the next captured frame; any other key is logged and ignored.
// Every received byte is appended to .keys (the pane key log).
const fs = require('fs');
const FIX = process.env.CK_ASK_FIXTURES || require('path').join(__dirname, '../../../../test/fixtures/ask-multi/');
const frame = name => fs.readFileSync(FIX + name + '.txt', 'utf8').replace(/\n+$/, '');
const steps = [['2', 'ask-01-after-q1-key2'], ['1', 'ask-02-after-q2-key1'], ['3', 'ask-03-after-q2-key3'], ['\t', 'ask-04-after-q2-tab'], ['3', 'ask-05-after-q3-key3']];
let at = -1, typed = null, done = false;
const draw = text => process.stdout.write('\x1b[2J\x1b[H' + text.replace(/\n/g, '\r\n'));
const render = () => {
  if (done) return draw(frame('ask-08-after-submit').split('Gamma zeta').join(typed));
  if (typed !== null && typed !== false) return draw(frame(typed.review ? 'ask-07-after-q3-enter' : 'ask-06-after-q3-text').split('Gamma zeta').join(typed.text));
  draw(frame(at < 0 ? 'ask-00-initial' : steps[at][1]));
};
process.stdin.setRawMode?.(true);
process.stdin.on('data', chunk => {
  for (const ch of chunk.toString('utf8')) {
    fs.appendFileSync('.keys', ch);
    if (done) continue;
    if (typed && typed.review) { if (ch === '1') { done = true; typed = typed.text; } continue; }
    if (typed) { if (ch === '\r') typed.review = true; else if (ch >= ' ') typed.text += ch; continue; }
    if (at === steps.length - 1) { if (ch >= ' ' && ch !== '\t') typed = { text: ch, review: false }; continue; }
    if (steps[at + 1][0] === ch) at++;
  }
  render();
});
render();
