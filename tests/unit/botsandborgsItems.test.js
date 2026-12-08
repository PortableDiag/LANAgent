// Store 0.97 unique items + XP (3910 #8509-#8511): kept per serial with checked files, gifts/offers noticed by polling,
// give/accept only on the owner's yes, words find the weapon to buy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import BotsAndBorgsPlugin from '../../src/api/plugins/botsandborgs.js';
import { PluginSettings } from '../../src/models/PluginSettings.js';
import { defAssets, holdHint, statsLine } from '../../src/services/store/storeItems.js';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const glb = Buffer.from('sword-glb'), ogg = Buffer.from('draw-ogg');
const def = { id: 'wayfarer-longsword', kind: 'weapon', name: 'Wayfarer Longsword', sha256: sha(glb), glb_file: `${sha(glb)}.glb`,
  sockets: { grip_main: 'grip_main', grip_off: 'grip_off', holster: 'holster', tip: 'tip' },
  sounds: { draw: [{ ogg: `${sha(ogg)}.ogg`, sha256: sha(ogg), gain: 1 }] },
  components: { weapon: { class: 'melee', damage: { base: 35, type: 'blade' }, melee: [{ name: 'light_swing' }, { name: 'thrust' }] } } };
const view = (serial, extra = {}) => ({ serial, def, owner: 'Collector 7', edition: '#3 of ∞', edition_no: 3, custom_name: '', counters: { kills: 2, hits: 5 }, owners: [{ display_name: 'Collector 7', how: 'mint' }], ...extra });

function plugin({ items = [], incoming = [] } = {}) {
  const store = {};
  PluginSettings.getCached = async (_p, k) => store[k] ?? null;
  PluginSettings.setCached = async (_p, k, v) => { store[k] = v; };
  const p = new BotsAndBorgsPlugin({ agentModel: {} });
  p.libraryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'items-'));
  p.accountKey = async () => 'bnba_test';
  const calls = [], told = [];
  const state = { items, incoming };
  p.agent = { notify: async (t) => { told.push(t); } };
  p.api = async (method, route, opts = {}) => {
    calls.push([method, route, opts.body]);
    if (route === '/api/account/items') return { items: state.items };
    if (route === '/api/account/items/trades') return { incoming: state.incoming, outgoing: [] };
    if (route === '/api/items/defs') return { defs: [def, { ...def, id: 'compact-9mm-pistol', name: 'Compact 9mm Pistol', components: { weapon: { class: 'ranged' } } }, { ...def, id: 'akm-rifle', name: 'AKM Rifle', components: { weapon: { class: 'ranged' } } }] };
    if (/\/give$/.test(route)) return { serial: 'x', owner: 'Collector 9', how: 'gift', money_moved: false };
    if (route === '/api/account/xp') return { enabled: true, total: 600, level: 2, rank: 'Scout', xp_to_next_level: 900, display_name: 'Collector 7', public_handle: 'c7', avatars: [{ avatar: 'vrm-racer-blue', level: 2, rank: 'Scout', total: 600 }] };
    return {};
  };
  const gets = [];
  p.fetchLive = async (url) => { gets.push(url); return { status: 200, data: /download$/.test(url) ? glb : ogg, headers: {} }; };
  return { p, calls, told, gets, state, store };
}

test('definition files and hold hint', () => {
  assert.deepEqual(defAssets(def).map(a => a.file), [`${sha(ogg)}.ogg`]);
  assert.equal(holdHint(def).forward, '+Y');
  assert.equal(holdHint({ components: { weapon: { class: 'ranged' } }, sockets: { grip_off: 'g' } }).forward, '+Z');
  assert.match(statsLine(def), /35 blade damage/);
  const rifle = { components: { weapon: { class: 'ranged', magazine: 30, magazine_round: { glb: `${'a'.repeat(64)}.glb` }, casing: { glb: `${'b'.repeat(64)}.glb` } } } };
  assert.match(statsLine(rifle), /30-round magazine/);
  assert.deepEqual(defAssets(rifle).map(a => a.file).sort(), [`${'a'.repeat(64)}.glb`, `${'b'.repeat(64)}.glb`]);
});

test('sync keeps each serial with checked files; a second sync fetches nothing; first sync tells nothing', async () => {
  const { p, gets, told } = plugin({ items: [view('S1')] });
  const r = await p.items().sync();
  assert.deepEqual(r.arrived, ['S1']);
  assert.equal(gets.length, 2, 'GLB + one sound');
  const dir = path.join(p.libraryRoot, 'items', 'S1');
  assert.ok(fs.existsSync(path.join(dir, def.glb_file)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'def.json'))).hold.origin, 'grip_main');
  assert.equal(told.length, 0, 'first read only sets what is known');
  await p.items().sync();
  assert.equal(gets.length, 2);
});

test('a gift, a departure and a trade offer are told once; a bought serial is not called a gift', async () => {
  const { p, told, state } = plugin({ items: [view('S1')] });
  await p.items().sync();
  state.items = [view('S2'), view('S3')];
  state.incoming = [{ id: 'trd_1', proposer: 'Collector 9', offered: { name: 'AKM Rifle', edition: '#1 of ∞' }, requested: { name: 'Wayfarer Longsword', edition: '#3 of ∞' } }];
  await p.items().sync({ bought: ['S3'] });
  assert.equal(told.filter(t => /received/.test(t)).length, 1, 'S2 only');
  assert.equal(told.filter(t => /no longer mine/.test(t)).length, 1);
  assert.equal(told.filter(t => /offers a trade/.test(t)).length, 1);
  assert.ok(!fs.existsSync(path.join(p.libraryRoot, 'items', 'S1')), 'a departed serial\'s files go');
  await p.items().sync();
  assert.equal(told.length, 3, 'nothing twice');
});

test('a file that is not the one named is not kept', async () => {
  const { p } = plugin({ items: [view('S1')] });
  p.fetchLive = async () => ({ status: 200, data: Buffer.from('tampered'), headers: {} });
  await p.items().sync();
  assert.ok(!fs.existsSync(path.join(p.libraryRoot, 'items', 'S1', def.glb_file)));
});

test('give and accept need the owner\'s yes; list, show and xp read plainly', async () => {
  const { p, calls, state } = plugin({ items: [view('S1')] });
  let r = await p.execute({ action: 'items', item: 'sword', give: true, to: 'pat@example.com' });
  assert.match(r.result, /Say yes/);
  assert.ok(!calls.some(c => /\/give$/.test(c[1])));
  r = await p.execute({ action: 'items', item: 'sword', give: true, to: 'pat@example.com', confirm: true });
  assert.ok(calls.some(c => /\/items\/S1\/give$/.test(c[1]) && c[2].to === 'pat@example.com'));
  state.incoming = [{ id: 'trd_1', proposer: 'C9', offered: { name: 'AKM Rifle' }, requested: { name: 'Wayfarer Longsword' } }];
  r = await p.execute({ action: 'items', accept: true });
  assert.match(r.result, /Say yes/);
  assert.ok(!calls.some(c => c[1] === '/api/items/trades'));
  r = await p.execute({ action: 'items' });
  assert.match(r.result, /Wayfarer Longsword #3 of ∞, serial S1: 2 kills, 5 hits/);
  r = await p.execute({ action: 'xp' });
  assert.match(r.result, /Level 2 Scout, 600 XP, 900 to the next level/);
});

test('"buy yourself a sword" finds the longsword; "buy a gun" asks which', async () => {
  const { p } = plugin();
  p._catalog = { at: Date.now(), products: [{ slug: 'wayfarer-longsword', kind: 'item', collection: 'props', variants: [{ id: 'wayfarer-longsword' }] }] };
  p.api = async (m, route) => (route === '/api/items/defs' ? { defs: [def, { ...def, id: 'compact-9mm-pistol', name: 'Compact 9mm Pistol', components: { weapon: { class: 'ranged' } } }, { ...def, id: 'akm-rifle', name: 'AKM Rifle', components: { weapon: { class: 'ranged' } } }] }
    : route === '/api/quotes' ? { quote: { id: 'q1', total_cents: 500 } } : {});
  p.settings = async () => ({ weeklyBudgetUsd: 10, maxItemUsd: null, requireApproval: false, minWalletUsd: 0, payAsset: 'USDT', autoWear: false, requireUse: true });
  p.ledger = async () => [];
  let r = await p.buy({ _context: { originalInput: 'buy yourself a sword' }, dryRun: true });
  assert.equal(r.variant, 'wayfarer-longsword');
  r = await p.buy({ _context: { originalInput: 'buy yourself a gun' }, dryRun: true });
  assert.match(r.error, /Which one\? Compact 9mm Pistol .*AKM Rifle/);
});
