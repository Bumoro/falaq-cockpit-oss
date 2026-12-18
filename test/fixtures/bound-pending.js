'use strict';
const { parsePrompt } = require('../../prompt-reader');
function boundPending(tool, session = { sessionId: 'bound-session', needsYou: { at: 42 } }) {
  const native = parsePrompt(`────────────────\n Bash command\n ${tool.command}\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n`);
  Object.assign(native, { provider: 'claude', toolUse: tool, evidenceStable: true,
    approvalScope: [session.sessionId, session.needsYou.at] });
  const captured = { kind: 'permission', title: '', dialog: 'Bash command\n' + tool.command,
    options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }],
    evidenceStable: true, bindingContext: { session } };
  return { native, captured };
}
module.exports = { boundPending };
