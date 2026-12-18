'use strict';
const fs = require('node:fs');

// Runtime E2E controls are deliberately inert outside explicit test mode.
function eventTestOptions(env = process.env, log = console.error) {
  const clockFile = env.CK_TEST_CLOCK_FILE;
  const debounce = env.CK_TEST_PEER_DEBOUNCE_MS;
  if (env.CK_TEST_MODE !== '1') {
    if (clockFile !== undefined || debounce !== undefined) log('EVENTS_TEST_ENV_IGNORED: CK_TEST_MODE=1 required');
    return {};
  }
  const options = {};
  if (clockFile) options.now = () => {
    try {
      const value = fs.readFileSync(clockFile, 'utf8').trim();
      const ms = Number(value);
      if (/^-?\d+$/.test(value) && Number.isSafeInteger(ms) && Math.abs(ms) <= 8640000000000000) return ms;
    } catch (_) { /* A missing/partially written test clock uses wall time. */ }
    return Date.now();
  };
  if (debounce !== undefined && /^\d+$/.test(debounce)) {
    const ms = Number(debounce);
    if (Number.isSafeInteger(ms)) options.peerDebounceMs = Math.min(600000, Math.max(1000, ms));
  }
  return options;
}

module.exports = { eventTestOptions };
