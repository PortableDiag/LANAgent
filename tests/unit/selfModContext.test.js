// Codebase context for self-mod prompts (src/services/selfModContext.js).
// The generator used to see only its target file; these pin that it now gets the
// real API of what it imports, who imports it, and — for models — what writes the
// collection, including the explicit "nothing writes this" answer.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractApiSurface,
  topLevelKeys,
  relativeImports,
  buildCodeContext
} from '../../src/services/selfModContext.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'selfModContext.tmp');
fs.rmSync(root, { recursive: true, force: true });
after(() => fs.rmSync(root, { recursive: true, force: true }));

function write(rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

test('API surface lists exports, class methods, statics and schema fields', () => {
  const src = `
import mongoose from 'mongoose';
export function helper(a, b = 2) {}
export const LIMIT = 5;
export default class Service {
  async fetchThing(id) { return id; }
  static make() {}
  constructor() {}
}
const S = new mongoose.Schema({
  wallet: { type: String, index: true },
  'amount': Number,
  meta: { nested: { deep: 1 } }
}, { timestamps: true });
S.statics.byWallet = async function(wallet, opts) {};
S.methods.touch = function() {};
`;
  const out = extractApiSurface(src);
  assert.match(out, /export function helper\(a, b = 2\)/);
  assert.match(out, /export const LIMIT/);
  assert.match(out, /export default class Service/);
  assert.match(out, /async fetchThing\(id\)/);
  assert.match(out, /static make\(\)/);
  assert.doesNotMatch(out, /constructor/);
  assert.match(out, /static byWallet\(wallet, opts\)/);
  assert.match(out, /method touch\(\)/);
  assert.match(out, /schema fields: wallet, amount, meta/);
});

test('topLevelKeys ignores nested keys, strings and comments', () => {
  const src = `{ a: 1, // b: 2\n c: { d: 1 }, e: "x: y", /* f: 1 */ g: [1, { h: 2 }] }`;
  assert.deepEqual(topLevelKeys(src, 0), ['a', 'c', 'e', 'g']);
  assert.deepEqual(topLevelKeys('{ a: 1', 0), [], 'unbalanced input yields nothing, not a guess');
});

test('relativeImports finds static and dynamic relative specifiers only', () => {
  const src = `import x from '../utils/logger.js';\nimport { y } from 'axios';\nconst m = await import('./other.js');`;
  assert.deepEqual(relativeImports(src).sort(), ['../utils/logger.js', './other.js']);
});

test('buildCodeContext: imported API, importers, and model writers', async () => {
  write('src/utils/math.js', 'export function add(a, b) { return a + b; }\n');
  write('src/models/Widget.js', `import mongoose from 'mongoose';
import { add } from '../utils/math.js';
import { gone } from '../utils/missing.js';
const S = new mongoose.Schema({ name: String, size: Number });
export default mongoose.model('Widget', S);
`);
  write('src/services/widgets.js', `import Widget from '../models/Widget.js';
export async function make() { await Widget.create({ name: 'a', size: 3 }); }
`);
  const content = fs.readFileSync(path.join(root, 'src/models/Widget.js'), 'utf8');
  const ctx = await buildCodeContext({ repoRoot: root, targetFile: 'src/models/Widget.js', content });
  assert.match(ctx, /src\/utils\/math\.js:\nexport function add\(a, b\)/);
  assert.match(ctx, /missing\.js: FILE DOES NOT EXIST/);
  assert.match(ctx, /FILES THAT IMPORT THIS ONE[\s\S]*src\/services\/widgets\.js/);
  assert.match(ctx, /WHERE Widget DOCUMENTS ARE WRITTEN[\s\S]*Widget\.create\(\{ name: 'a', size: 3 \}\)/);
});

test('buildCodeContext says so explicitly when nothing writes a model', async () => {
  write('src/models/Orphan.js', `import mongoose from 'mongoose';
export default mongoose.model('Orphan', new mongoose.Schema({ x: Number }));
`);
  const content = fs.readFileSync(path.join(root, 'src/models/Orphan.js'), 'utf8');
  const ctx = await buildCodeContext({ repoRoot: root, targetFile: 'src/models/Orphan.js', content });
  assert.match(ctx, /NOTHING in src\/ writes Orphan documents/);
});

test('buildCodeContext is bounded and never throws on bad input', async () => {
  assert.equal(await buildCodeContext({ repoRoot: root, targetFile: null, content: 'x' }), '');
  const ctx = await buildCodeContext({
    repoRoot: root, targetFile: 'src/models/Widget.js',
    content: fs.readFileSync(path.join(root, 'src/models/Widget.js'), 'utf8'), maxChars: 120
  });
  assert.ok(ctx.length <= 120 + 20);
  assert.match(ctx, /truncated/);
});

test('indirect imports are listed by depth, bounded, and placed after importers', async () => {
  write('src/chain/entry.js', `import { direct } from './direct.js';\nexport function run() { return direct(); }\n`);
  write('src/chain/direct.js', `import { indirect } from './nested/indirect.js';\nexport function direct() { return indirect(); }\n`);
  write('src/chain/nested/indirect.js', `import { deep } from './deep.js';\nexport function indirect() { return deep(); }\n`);
  write('src/chain/nested/deep.js', `export function deep(value) { return value; }\n`);
  write('src/chain/user.js', `import { run } from './entry.js';\n`);
  const content = fs.readFileSync(path.join(root, 'src/chain/entry.js'), 'utf8');

  const ctx = await buildCodeContext({ repoRoot: root, targetFile: 'src/chain/entry.js', content, maxDepth: 3 });
  assert.match(ctx, /src\/chain\/direct\.js:\nexport function direct\(\)/);
  assert.match(ctx, /\[depth 2\] src\/chain\/nested\/indirect\.js:\nexport function indirect\(\)/);
  assert.match(ctx, /\[depth 3\] src\/chain\/nested\/deep\.js:\nexport function deep\(value\)/);
  assert.match(ctx, /FILES THAT IMPORT THIS ONE[\s\S]*src\/chain\/user\.js/);
  assert.ok(ctx.indexOf('FILES THAT IMPORT THIS ONE') < ctx.indexOf('MODULES REACHED THROUGH'),
    'indirect section comes last, so truncation removes it first');

  const shallow = await buildCodeContext({ repoRoot: root, targetFile: 'src/chain/entry.js', content, maxDepth: 1 });
  assert.doesNotMatch(shallow, /MODULES REACHED THROUGH/);
  const capped = await buildCodeContext({ repoRoot: root, targetFile: 'src/chain/entry.js', content, maxDepth: 3, maxIndirect: 1 });
  assert.doesNotMatch(capped, /deep\.js/);
});

test('buildCodeContext lists the target file own API first when asked (partial edits)', async () => {
  write('src/utils/helper.js', 'export const helper = () => {};\n');
  write('src/services/myService.js', `import { helper } from '../utils/helper.js';
export function doWork(x) { return helper(x); }
export const VERSION = 2;
export default class Worker {
  start() {}
}
`);
  const content = fs.readFileSync(path.join(root, 'src/services/myService.js'), 'utf8');
  const plain = await buildCodeContext({ repoRoot: root, targetFile: 'src/services/myService.js', content });
  assert.doesNotMatch(plain, /CURRENT FILE API/, 'off unless the prompt shows only excerpts');
  const ctx = await buildCodeContext({ repoRoot: root, targetFile: 'src/services/myService.js', content, includeOwnSurface: true });
  assert.match(ctx, /^CODEBASE CONTEXT[\s\S]*CURRENT FILE API — what this file already exports and defines/);
  const ownIdx = ctx.indexOf('CURRENT FILE API');
  const importsIdx = ctx.indexOf('MODULES THIS FILE IMPORTS');
  assert.ok(ownIdx !== -1);
  assert.ok(importsIdx !== -1, 'expected MODULES THIS FILE IMPORTS section');
  assert.ok(ownIdx < importsIdx, 'CURRENT FILE API should come before MODULES THIS FILE IMPORTS');
  assert.match(ctx, /export function doWork\(x\)/);
  assert.match(ctx, /export const VERSION/);
  assert.match(ctx, /export default class Worker/);
  assert.match(ctx, /start\(\)/);
});
