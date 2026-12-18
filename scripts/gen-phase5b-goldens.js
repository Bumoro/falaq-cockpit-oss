#!/usr/bin/env node
'use strict';
// Deliberately archives the approved base, never today's modified source.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { captureShapes, TIME_KEYS } = require('../test/_phase5b-shape-fixture');
const BASE = 'ac2bd7f10bf5c519c94d1b1aed0c536e9ad3c44c';
const repo = path.join(__dirname, '..');
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-shape-base-'));
  try {
    const sha = execFileSync('git', ['rev-parse', BASE + '^{commit}'], { cwd: repo, encoding: 'utf8' }).trim();
    const archive = execFileSync('git', ['archive', sha], { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
    execFileSync('tar', ['-x', '-C', dir], { input: archive });
    const responses = await captureShapes(path.join(dir, 'src'));
    const output = path.join(repo, 'test', 'goldens', 'phase5b-shapes.json');
    if (fs.existsSync(output)) {
      const previous = JSON.parse(fs.readFileSync(output, 'utf8'));
      if (JSON.stringify(previous.responses) !== JSON.stringify(responses)) {
        throw new Error('Rule 7 response bytes changed at the new base; refusing to update goldens');
      }
    }
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify({ baseSha: sha, normalizedTimestampKeys: [...TIME_KEYS], responses }, null, 2) + '\n');
    console.log('Generated base shape goldens from ' + sha);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
