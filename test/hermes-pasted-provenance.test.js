'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { promptHash } = require('../hermes-ledger');
const { projectPeer } = require('../mcp-projection');
const wrap = (text, id = '3078') => '\n\n<pasted_content id="' + id + '">\n' + text + '\n</pasted_content id="' + id + '">\n';
const request = 'Exact original task: ' + 'x'.repeat(980);
async function project(text, hashes = [promptHash(request)]) {
  const adapters = {
    listChats: () => [{ name: 'ck-h-pasted', alive: true }],
    buildSessions: () => [{ chatName: 'ck-h-pasted', state: 'idle' }],
    readTurns: () => [{ role: 'user', text }],
    pendingFor: () => null,
  };
  return projectPeer('ck-h-pasted', new URLSearchParams('view=read&hide=1&owned=1&sent=' + hashes.join(',')), adapters);
}
test('Claude full pasted-content envelope matches the initial Hermes prompt on peer reads', async () => {
  for (const id of ['3078', '49e9']) {
    const result = await project(wrap(request, id));
    assert.match(result.turns, /Exact original task:/);
    assert.doesNotMatch(result.turns, /the operator's prompt/);
    assert.equal(promptHash(wrap(request, id), { transcript: true }), promptHash(request));
  }
  // Persisted request hashes and literal wrapper prompts retain their existing meaning.
  assert.notEqual(promptHash(wrap(request)), promptHash(request));
  assert.match((await project(wrap(request), [promptHash(wrap(request))])).turns, /Exact original task:/);
});
test('pasted-content normalization preserves payload newlines and requires exact complete envelope', async () => {
  const multiline = '\nfirst\nsecond\n';
  assert.equal(promptHash(wrap(multiline), { transcript: true }), promptHash(multiline));
  const malformed = [
    wrap(request).replace('</pasted_content id="3078">', '</pasted_content id="3079">'),
    'prefix' + wrap(request), wrap(request) + 'suffix',
    ...['not-hex', '49E9', '49g9', '49e', '49e99'].map(id => wrap(request, id)),
    wrap(request).replace('<pasted_content id="3078">', '<pasted_content id="3078" extra="yes">'),
    wrap(request) + wrap('different task'), wrap(wrap(request)),
    wrap(request).replace(/\n$/, ''),
  ];
  for (const text of malformed) {
    assert.notEqual(promptHash(text, { transcript: true }), promptHash(request));
    const result = await project(text);
    assert.match(result.turns, /the operator's prompt/);
    assert.doesNotMatch(result.turns, /Exact original task:/);
  }
});
test('pasted-content parsing stays bounded for large malformed envelopes', () => {
  assert.equal(promptHash(wrap('x'.repeat(1024 * 1024)), { transcript: true }), null);
  const text = wrap('x'.repeat(500000)).replace('</pasted_content id="3078">', '</pasted_content id="3079">');
  assert.equal(promptHash(text, { transcript: true }), promptHash(text));
});
