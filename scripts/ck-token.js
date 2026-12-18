#!/usr/bin/env node
// Local administration only; plaintext credentials are emitted once, on mint/rotate.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { TokenStore, AuditLog, isCanonicalLabel } = require('../src/security.js');
const stateDir = process.env.COCKPIT_DIR || path.join(os.homedir(), '.claude', 'agent-dashboard');
const tokens = new TokenStore(stateDir);
const audit = new AuditLog(stateDir);
const [command, ...args] = process.argv.slice(2);
async function main() {
try {
  if (command === 'rotate-ui' && !args.length) {
    const file = path.join(stateDir, '.token');
    const temporary = file + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, crypto.randomBytes(24).toString('hex'), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally { try { fs.unlinkSync(temporary); } catch (_) {} }
    await audit.append({ scope: 'local', actorId: 'cli', method: 'CLI', path: '/tokens/rotate-ui', status: 200 });
    process.stdout.write('UI token rotated. Local pages refresh it on their next request.\n');
  } else if (command === 'mint' || command === 'rotate') {
    // Fix-up 5: rotate a peer credential without changing its stable principal.
    const options = {};
    if (args.length !== 4) throw new Error(`${command} requires --scope ${command === 'rotate' ? 'peer' : 'hermes|peer|approver|status'} --label X`);
    for (let i = 0; i < args.length; i += 2) {
      if (!['--scope', '--label'].includes(args[i]) || options[args[i]] !== undefined) throw new Error(`invalid ${command} options`);
      options[args[i]] = args[i + 1];
    }
    if (command === 'rotate' && options['--scope'] !== 'peer') throw new Error('rotate requires --scope peer --label X');
    const entry = command === 'rotate'
      ? tokens.rotate(options['--scope'], options['--label'], minted => fs.writeSync(process.stdout.fd, minted.token + '\n'))
      : tokens.mint(options['--scope'], options['--label']);
    if (command === 'rotate') process.stderr.write(`Revoked ${entry.revokedCount} token(s).\n`);
    await audit.append({ scope: 'local', actorId: 'cli', method: 'CLI', path: `/tokens/${command}`, status: 201 });
    if (command === 'mint') process.stdout.write(entry.token + '\n');
    process.stderr.write(`Token ${entry.id} (${entry.scope}) created. Save it now; it cannot be shown again.\n`);
  } else if (command === 'list' && !args.length) {
    process.stdout.write(JSON.stringify(tokens.list().map(entry => isCanonicalLabel(entry.label) ? entry : { ...entry, nonCanonicalLabel: true }), null, 2) + '\n');
  } else if (command === 'revoke' && args.length === 1) {
    const entry = tokens.revoke(args[0]);
    await audit.append({ scope: 'local', actorId: 'cli', method: 'CLI', path: '/tokens/revoke', status: 200 });
    process.stdout.write(`Revoked ${entry.id}\n`);
  } else throw new Error('usage: ck-token.js mint --scope hermes|peer|approver|status --label X | rotate --scope peer --label X | list | revoke <id> | rotate-ui');
} catch (e) { process.stderr.write(e.message + '\n'); process.exitCode = 1; }

}
main();
