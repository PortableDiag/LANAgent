import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { variantKind, unpack } from '../../src/services/store/assetLibrary.js';
import BotsAndBorgsPlugin from '../../src/api/plugins/botsandborgs.js';
import { PluginSettings } from '../../src/models/PluginSettings.js';

test('enemy sounds keep their sounds/ folder for AvatarX, in a pack and alone, and 597 files are fine (2119 #901)', async () => {
  PluginSettings.getCached = async () => null; PluginSettings.setCached = async () => {};
  const p = new BotsAndBorgsPlugin({ interfaces: new Map(), agentModel: { activeVRMModel: 'm' } }); p.logger = { info() {}, warn() {}, error() {}, debug() {} };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npcsnd-')); p.libraryDir = () => root;
  const { default: JSZip } = await import('jszip');
  const fill = (z, at, id, n) => {
    z.file(`${at}npc.json`, JSON.stringify({ format: 'bnb-npc/1', id })); z.file(`${at}npc.glb`, id);
    for (let i = 0; i < n; i++) z.file(`${at}sounds/s${i}.ogg`, `${id} ${i}`);
    z.file(`${at}sounds/CREDITS.txt`, 'credits');
  };
  const pack = new JSZip(); pack.file('pack.json', JSON.stringify({ id: 'um', npcs: ['um-a', 'um-b'] })); fill(pack, 'um-a/', 'um-a', 300); fill(pack, 'um-b/', 'um-b', 290);
  const one = new JSZip(); fill(one, '', 'bear', 2);
  const items = [];
  for (const [v, z] of [['npcpack-um', pack], ['npc-bear', one]]) {
    const list = await unpack(await z.generateAsync({ type: 'nodebuffer' }), { type: 'application/zip', kind: 'npc' });
    fs.mkdirSync(path.join(root, v)); for (const f of list) fs.writeFileSync(path.join(root, v, f.name), f.buffer);
    items.push({ variant: v, title: v, files: list.map(f => ({ name: f.name, kind: f.kind })) });
  }
  p.libraryItems = async () => items;
  const by = Object.fromEntries((await p.ownedNpcs()).map(n => [n.spec.id, n.files]));
  assert.deepEqual(by.bear.map(f => f.name).sort(), ['npc.glb', 'sounds/CREDITS.txt', 'sounds/s0.ogg', 'sounds/s1.ogg']);
  assert.equal(by['um-a'].length, 302); assert.equal(by['um-b'].length, 292);
  assert.equal(fs.readFileSync(by['um-b'].find(f => f.name === 'sounds/s7.ogg').path, 'utf8'), 'um-b 7', 'each enemy keeps its own sounds');
  fs.rmSync(root, { recursive: true, force: true });
});

test('an enemy pack (bnb-npc-pack/1) gives each enemy its own spec and model, beside a single enemy', async () => {
  PluginSettings.getCached = async () => null; PluginSettings.setCached = async () => {};
  const p = new BotsAndBorgsPlugin({ interfaces: new Map(), agentModel: { activeVRMModel: 'm' } }); p.logger = { info() {}, warn() {}, error() {}, debug() {} };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npcpack-')); p.libraryDir = () => root;
  const { default: JSZip } = await import('jszip');
  assert.equal(variantKind('npcpack-ultimate-monsters', 'npcs'), 'npc');
  assert.equal(variantKind('npcpack-ultimate-monsters'), 'npc');
  const pack = new JSZip();
  pack.file('pack.json', JSON.stringify({ format: 'bnb-npc-pack/1', id: 'ultimate-monsters', npcs: ['um-big-orc', 'um-blob-cat', 'um-flying-dragon'] }));
  for (const id of ['um-big-orc', 'um-blob-cat', 'um-flying-dragon']) {
    pack.file(`${id}/npc.json`, JSON.stringify({ format: 'bnb-npc/1', id, title: id, ...(id.includes('flying') ? { flies: true } : {}) }));
    pack.file(`${id}/npc.glb`, `model of ${id}`);
  }
  pack.file('um-blob-cat/bite.ogg', 'a sound');
  const packFiles = await unpack(await pack.generateAsync({ type: 'nodebuffer' }), { type: 'application/zip', kind: 'npc' });
  assert.ok(packFiles.some(f => f.name === 'um-big-orc npc.json' && f.kind === 'npc-spec'));
  const single = new JSZip(); single.file('npc.json', JSON.stringify({ format: 'bnb-npc/1', id: 'zombie', title: 'Zombie' })); single.file('npc.glb', 'zombie model');
  const singleFiles = await unpack(await single.generateAsync({ type: 'nodebuffer' }), { type: 'application/zip', kind: 'npc' });
  assert.deepEqual(singleFiles.map(f => f.name).sort(), ['npc.glb', 'npc.json']);
  const put = (v, list) => { fs.mkdirSync(path.join(root, v)); for (const f of list) fs.writeFileSync(path.join(root, v, f.name), f.buffer); return { variant: v, title: v, files: list.map(f => ({ name: f.name, kind: f.kind })) }; };
  const items = [put('npcpack-ultimate-monsters', packFiles), put('npc-zombie', singleFiles)]; p.libraryItems = async () => items;
  const npcs = await p.ownedNpcs();
  assert.deepEqual(npcs.map(n => n.spec.id).sort(), ['um-big-orc', 'um-blob-cat', 'um-flying-dragon', 'zombie']);
  const cat = npcs.find(n => n.spec.id === 'um-blob-cat');
  assert.deepEqual(cat.files.map(f => f.name).sort(), ['bite.ogg', 'npc.glb']);
  assert.equal(fs.readFileSync(cat.files.find(f => f.name === 'npc.glb').path, 'utf8'), 'model of um-blob-cat');
  assert.equal(npcs.find(n => n.spec.id === 'um-flying-dragon').spec.flies, true);
  assert.deepEqual(npcs.find(n => n.spec.id === 'zombie').files.map(f => f.name), ['npc.glb']);
  assert.equal(cat.pack.id, 'ultimate-monsters'); assert.equal(npcs.find(n => n.spec.id === 'zombie').pack, undefined);

  // AvatarX 0.4.200: the pack goes whole in one POST, the single on its own; nothing again unchanged; a 400 falls back.
  const { pushNpcsToAvatarX } = await import('../../src/services/avatar/avatarx.js');
  const keyFile = path.join(root, 'k'); fs.writeFileSync(keyFile, 'k');
  let held = []; let refuse = false; const sent = [];
  const fetchFn = async (u, o) => {
    if (o.method === 'GET') return { ok: true, status: 200, json: async () => ({ npcs: held }) };
    const z = await JSZip.loadAsync(o.body); const names = Object.keys(z.files).filter(n => !z.files[n].dir).sort(); sent.push(names);
    if (refuse && names.includes('pack.json')) return { ok: false, status: 400, text: async () => 'no packs', json: async () => ({ error: 'no packs' }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const opts = { url: 'https://ax', keyFile, fetchFn };
  const first = await pushNpcsToAvatarX(npcs, opts);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], ['pack.json', 'um-big-orc/npc.glb', 'um-big-orc/npc.json', 'um-blob-cat/bite.ogg', 'um-blob-cat/npc.glb', 'um-blob-cat/npc.json', 'um-flying-dragon/npc.glb', 'um-flying-dragon/npc.json']);
  assert.deepEqual(sent[1], ['npc.glb', 'npc.json']);
  assert.deepEqual(Object.keys(first).sort(), ['pack:ultimate-monsters', 'um-big-orc', 'um-blob-cat', 'um-flying-dragon', 'zombie']);
  held = Object.keys(first).filter(k => !k.startsWith('pack:')).map(id => ({ id, ...(id.startsWith('um-') ? { pack: 'ultimate-monsters' } : {}) })); await pushNpcsToAvatarX(npcs, { ...opts, sent: first }); assert.equal(sent.length, 2, 'not again');
  // Held but untagged (they went loose before): the whole POST again; tagged ones are left alone.
  // AvatarX 0.4.202 lists the tag as { id, title }.
  sent.length = 0; held = Object.keys(first).filter(k => !k.startsWith('pack:')).map(id => ({ id, ...(id.startsWith('um-') ? { pack: { id: 'ultimate-monsters', title: 'Ultimate Monsters' } } : {}) }));
  await pushNpcsToAvatarX(npcs, { ...opts, sent: { ...first, 'pack:ultimate-monsters': undefined } }); assert.equal(sent.length, 0, 'tagged: nothing again');
  held = []; refuse = true; sent.length = 0;
  const fell = await pushNpcsToAvatarX(npcs, opts);
  assert.equal(sent.length, 5, 'the pack refused, then 3 enemies and the single one by one');
  assert.deepEqual(Object.keys(fell).filter(k => !k.startsWith('pack:')).sort(), ['um-big-orc', 'um-blob-cat', 'um-flying-dragon', 'zombie']);
  assert.match(fell['pack:ultimate-monsters'], /^loose:\d{4}-/);
  // Loose and refused today: nothing again today.
  held = Object.keys(first).filter(k => !k.startsWith('pack:')).map(id => ({ id })); sent.length = 0;
  const same = await pushNpcsToAvatarX(npcs, { ...opts, sent: fell }); assert.equal(sent.length, 0, 'not again today');
  // A new day: one whole POST, and when it is refused the loose enemies are not sent again one by one.
  sent.length = 0;
  const later = await pushNpcsToAvatarX(npcs, { ...opts, sent: { ...same, 'pack:ultimate-monsters': 'loose:2000-01-01' } });
  assert.equal(sent.length, 1, 'only the whole pack'); assert.ok(sent[0].includes('pack.json'));
  assert.match(later['pack:ultimate-monsters'], /^loose:\d{4}-/);
  // The page fixed: the whole POST goes in and the marker is gone.
  refuse = false; sent.length = 0;
  const fixed = await pushNpcsToAvatarX(npcs, { ...opts, sent: { ...same, 'pack:ultimate-monsters': 'loose:2000-01-01' } });
  assert.equal(sent.length, 1); assert.equal(fixed['pack:ultimate-monsters'], 'whole');
  // Taken whole, and the page lists no pack tag: not sent again.
  sent.length = 0; await pushNpcsToAvatarX(npcs, { ...opts, sent: fixed }); assert.equal(sent.length, 0, 'whole: not again');
});
