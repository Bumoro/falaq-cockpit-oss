#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isDeepStrictEqual } = require('util');

function fail(message) {
  console.error(`install-hooks: ${message}`);
  process.exit(1);
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.deploy-tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// Replace only changed JSON values, preserving every unrelated hook's original bytes.
function patchJson(text, before, after) {
  let cursor = 0;
  const edits = [];
  function ws() { while (/\s/.test(text[cursor] || '') && cursor < text.length) cursor++; }
  function token() {
    ws(); const start = cursor;
    if (text[cursor] === '"') {
      cursor++;
      while (cursor < text.length) {
        if (text[cursor++] === '\\') cursor++;
        else if (text[cursor - 1] === '"') break;
      }
    } else while (cursor < text.length && !/[\s,}\]]/.test(text[cursor])) cursor++;
    return JSON.parse(text.slice(start, cursor));
  }
  function visit(oldValue, newValue) {
    ws(); const start = cursor;
    const opener = text[cursor];
    if (opener === '{' || opener === '[') {
      cursor++; ws();
      const array = opener === '['; let index = 0;
      const keys = [];
      const sameKind = newValue !== null && typeof newValue === 'object' && Array.isArray(newValue) === array;
      while (text[cursor] !== (array ? ']' : '}')) {
        const key = array ? index++ : token(); keys.push(String(key));
        if (!array) { ws(); cursor++; }
        visit(oldValue[key], sameKind ? newValue[key] : oldValue[key]); ws();
        if (text[cursor] === ',') { cursor++; ws(); } else break;
      }
      const close = cursor++;
      if (sameKind) {
        const additions = Object.keys(newValue).filter(key => !keys.includes(key));
        if (additions.length) edits.push({ start: close, end: close, value: (keys.length ? ',' : '') + additions.map(key =>
          (array ? '' : JSON.stringify(key) + ':') + JSON.stringify(newValue[key])).join(',') });
      } else edits.push({ start, end: cursor, value: JSON.stringify(newValue) });
    } else {
      token();
      if (!isDeepStrictEqual(oldValue, newValue)) edits.push({ start, end: cursor, value: JSON.stringify(newValue) });
    }
  }
  visit(before, after);
  for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.value + text.slice(edit.end);
  return text;
}

function commandOf(entry) {
  const hook = Array.isArray(entry.hooks) && entry.hooks.find(item => item && item.type === 'command');
  return hook && typeof hook.command === 'string' ? hook.command : '';
}

function markerFor(entry) {
  return path.join(mirror, commandOf(entry).includes('/start.js') ? 'start.js' : 'session-hook.js');
}

// Match the executable + script tokens, not arbitrary marker text in an unrelated command.
function cockpitHooks(entries, marker) {
  return (Array.isArray(entries) ? entries : []).flatMap(entry =>
    (Array.isArray(entry.hooks) ? entry.hooks : []).filter(hook => {
      if (!hook || hook.type !== 'command' || typeof hook.command !== 'string') return false;
      const tokens = hook.command.match(/"[^"\n]*"|'[^'\n]*'|[^\s]+/g) || [];
      return tokens.length === 2 && path.basename(unquote(tokens[0])) === 'node' && unquote(tokens[1]) === marker;
    }));
}
function unquote(token) {
  return /^["']/.test(token) ? token.slice(1, -1) : token;
}
function nodePath(command) {
  return unquote(command.match(/^\s*("[^"\n]*"|'[^'\n]*'|[^\s]+)/)[1]);
}
function executable(file) {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); }
  catch (_) { return false; }
}

const args = process.argv.slice(2);
let mode = null;
let settingsArg = null;
for (let i = 0; i < args.length; i++) {
  if (['--print', '--merge', '--check'].includes(args[i])) {
    if (mode) fail('choose exactly one of --print, --merge, or --check');
    mode = args[i];
  } else if (args[i] === '--settings' && args[i + 1]) {
    settingsArg = args[++i];
  } else {
    fail(`unknown or incomplete argument: ${args[i]}`);
  }
}
if (!mode) fail('choose one of --print, --merge, or --check');

const mirror = path.resolve(process.env.CK_MIRROR_DIR || path.join(os.homedir(), '.claude', 'agent-dashboard'));
// Do not dereference the public Node symlink into a versioned Homebrew Cellar path.
const node = process.env.CK_NODE_PATH || (process.env.PATH || '').split(path.delimiter)
  .map(dir => path.join(dir, 'node'))
  .find(file => path.isAbsolute(file) && !file.includes('/Cellar/') && executable(file));
if (!node || !path.isAbsolute(node) || node.includes('/Cellar/') || !executable(node)) {
  fail('Node must be a stable, existing absolute executable path; set CK_NODE_PATH (never /Cellar/)');
}
const templateFile = path.join(__dirname, 'hooks.template.json');
let resolved;
try {
  resolved = JSON.parse(fs.readFileSync(templateFile, 'utf8')
    .replaceAll('__MIRROR__', () => JSON.stringify(mirror).slice(1, -1))
    .replaceAll('__NODE__', () => JSON.stringify(node).slice(1, -1)));
} catch (err) {
  fail(`could not read hook template: ${err.message}`);
}

if (mode === '--print') {
  const text = JSON.stringify(resolved, null, 2) + '\n';
  atomicWrite(path.join(mirror, 'generated-hooks.json'), text);
  process.stdout.write(text);
  process.exit(0);
}

const settingsFile = path.resolve(settingsArg || process.env.CK_SETTINGS_FILE || path.join(os.homedir(), '.claude', 'settings.json'));
let settings = {};
let original = null;
try {
  original = fs.readFileSync(settingsFile, 'utf8');
  settings = JSON.parse(original);
} catch (err) {
  if (err.code !== 'ENOENT') fail(`refusing to modify unparsable settings ${settingsFile}: ${err.message}`);
}

if (mode === '--check') {
  for (const [event, entries] of Object.entries(resolved.hooks)) {
    for (const entry of entries) {
      const hooks = cockpitHooks(settings.hooks && settings.hooks[event], markerFor(entry));
      if (!hooks.length) fail(`missing Cockpit hook for ${event}: ${markerFor(entry)}`);
      for (const hook of hooks) {
        const installed = nodePath(hook.command);
        if (installed !== node || installed.includes('/Cellar/') || !executable(installed)) {
          fail(`stale or nonexistent Node path for ${event}: ${installed}; expected ${node}`);
        }
      }
    }
  }
  process.exit(0);
}

const before = JSON.parse(JSON.stringify(settings));
if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) settings.hooks = {};
for (const [event, entries] of Object.entries(resolved.hooks)) {
  if (!Array.isArray(settings.hooks[event])) settings.hooks[event] = [];
  for (const entry of entries) {
    const hooks = cockpitHooks(settings.hooks[event], markerFor(entry));
    if (!hooks.length) settings.hooks[event].push(entry);
    for (const hook of hooks) {
      if (nodePath(hook.command) !== node) {
        hook.command = hook.command.replace(/^(\s*)("[^"\n]*"|'[^'\n]*'|[^\s]+)/,
          (_, space) => `${space}"${node}"`);
        console.log(`install-hooks: rewrote Node path for ${event}: ${markerFor(entry)} -> ${node}`);
      }
    }
  }
}
const output = original === null ? JSON.stringify(settings, null, 2) + '\n' : patchJson(original, before, settings);
if (output !== original) {
  if (original !== null) fs.copyFileSync(settingsFile, `${settingsFile}.bak-cockpit-${Date.now()}`);
  atomicWrite(settingsFile, output);
}
