// Shared replay contract. Sender deadlines are immutable per key; the target
// retains completed records for the entire sender window plus skew margin.
const assert = require('node:assert/strict');
const HOUR = 60 * 60 * 1000;
const SENDER_WINDOW = 23 * HOUR;
const TARGET_RETENTION = 48 * HOUR;
const CLOCK_SKEW_MARGIN = 25 * HOUR;
assert(TARGET_RETENTION > SENDER_WINDOW && TARGET_RETENTION >= SENDER_WINDOW + CLOCK_SKEW_MARGIN,
  'peer retention must cover the sender replay window and clock-skew margin');
module.exports = { SENDER_WINDOW, TARGET_RETENTION, CLOCK_SKEW_MARGIN };
