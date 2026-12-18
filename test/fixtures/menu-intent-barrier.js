// Loaded only by the concurrent menu-key fixture. Both requests must reach
// their intent append before either audit wait can complete.
const { AuditLog } = require('../../security');
const append = AuditLog.prototype.append;
const waiting = [];

AuditLog.prototype.append = function (event) {
  if (event.kind !== 'menu-key-intent') return append.call(this, event);
  return new Promise((resolve, reject) => {
    const entry = { log: this, event, resolve, reject };
    entry.timeout = setTimeout(() => {
      waiting.splice(waiting.indexOf(entry), 1);
      reject(new Error('second menu-key intent did not reach the audit barrier'));
    }, 5000);
    waiting.push(entry);
    if (waiting.length !== 2) return;
    for (const intent of waiting.splice(0)) {
      clearTimeout(intent.timeout);
      append.call(intent.log, intent.event).then(intent.resolve, intent.reject);
    }
  });
};
