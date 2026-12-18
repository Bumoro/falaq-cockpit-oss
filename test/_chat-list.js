'use strict';
// The shared chat-list module (src/chat-list.js), loaded the way a page's <script src> loads it.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.CK_REPO_ROOT || path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src', 'chat-list.js'), 'utf8');
module.exports = context => { vm.runInContext(source, context); return context; };
