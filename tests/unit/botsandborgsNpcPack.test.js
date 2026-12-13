import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { variantKind, unpack } from '../../src/services/store/assetLibrary.js';
import BotsAndBorgsPlugin from '../../src/api/plugins/botsandborgs.js';
import { PluginSettings } from '../../src/models/PluginSettings.js';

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
});
