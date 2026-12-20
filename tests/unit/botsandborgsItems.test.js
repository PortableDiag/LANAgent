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
import { defAssets, holdHint, statsLine, weaponSounds } from '../../src/services/store/storeItems.js';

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

// AvatarX 0.4.121 (2119 #794): items go up as props with an item part, held per AvatarX's own item_hold().
import { itemHold, itemAttach, itemRequest, itemWords, itemPropName, statsCard, statsCardRows, hasRecord, fightReport } from '../../src/services/store/storeItems.js';

test('blade and gun holds match AvatarX\'s reference (hermes-wallet item_hold)', () => {
  const h = itemHold('melee');
  assert.deepEqual(h.standard.rotation, [98.594, 3.187, 45.798]);
  assert.deepEqual(h.broad.rotation, [96.83, 13.694, 52.595]);
  assert.deepEqual(itemHold('ranged').standard.rotation, [112.654, -86.715, 14.038]);
  const gun = itemAttach({ serial: 'G1', edition: '#1 of ∞', def: { id: 'akm-rifle', name: 'AKM Rifle', kind: 'weapon', components: { weapon: { class: 'ranged' } }, sounds: { fire: [{ ogg: 'a.ogg', sha256: 'x', gain: 0.8 }] } } });
  assert.deepEqual(Object.keys(gun.clips).sort(), ['blaster-aim', 'blaster-aim-broad', 'blaster-fire', 'blaster-fire-broad', 'blaster-hold-loop', 'blaster-hold-loop-broad']);
  assert.deepEqual(gun.clips['blaster-fire'].fire_at, [0.3]);
  assert.equal(gun.keep_on.slot, 'hand_right');
  assert.deepEqual(gun.item.sounds, { fire: [{ ogg: 'a.ogg', gain: 0.8 }] });
  assert.deepEqual(itemAttach({ def }).clips, {}, 'a blade has no blaster clips');
  assert.equal(itemPropName({ serial: 'S9', def }, [{ def }, { def }]), 'wayfarer-longsword-s9');
  const long = itemPropName({ serial: 'itm_349ac1f4dc8c38052c3f5737642696f414f89ce87034c8cc', def: { id: 'akm-rifle' } }, [{ def: { id: 'akm-rifle' } }, { def: { id: 'akm-rifle' } }]);
  assert.equal(long, 'akm-rifle-itm_349ac1f4dc8c38052c3f5737642696f414f89ce87034c8', 'AvatarX\'s 60-character name');
});

test('a turret carries item.turret and its gun to AvatarX (store 0.119, AvatarX 0.4.303)', () => {
  const turret = { deploy: { kind: 'floor' }, control: { manned: { grip_main: 'grip_main', grip_off: 'grip_off' } }, aim: { yaw_limits_deg: [-90, 90] } };
  const weapon = { class: 'ranged', fire: { rate_rpm: 500 } };
  const at = itemAttach({ serial: 'T1', def: { id: 'turret-m2-browning', kind: 'turret', version: 2, sockets: { grip_main: {} }, components: { turret, weapon } } });
  assert.deepEqual(at.item.turret, turret);
  assert.deepEqual(at.item.weapon, weapon);
  assert.equal(at.item.version, 2);
  const gun = itemAttach({ serial: 'G2', def: { id: 'akm-rifle', kind: 'weapon', components: { weapon: { class: 'ranged' }, turret } } });
  assert.equal(gun.item.turret, undefined, 'only a turret-kind item sends it');
});

test('hold, put away and fire by words', () => {
  const items = [
    { prop: 'wayfarer-longsword', cls: 'melee', words: itemWords({ def }) },
    { prop: 'compact-9mm-pistol', cls: 'ranged', words: itemWords({ def: { id: 'compact-9mm-pistol', name: 'Compact 9mm Pistol', components: { weapon: { class: 'ranged' } } } }) },
    { prop: 'akm-rifle', cls: 'ranged', words: itemWords({ def: { id: 'akm-rifle', name: 'AKM Rifle', components: { weapon: { class: 'ranged' } } } }) }];
  assert.deepEqual(itemRequest('hold the sword', items), { prop: 'wayfarer-longsword' });
  assert.deepEqual(itemRequest('draw your pistol', items), { prop: 'compact-9mm-pistol' });
  assert.deepEqual(itemRequest('get the AK-47 out', items), { prop: 'akm-rifle' });
  assert.deepEqual(itemRequest('sheathe your sword', items, ['wayfarer-longsword']), { prop: 'wayfarer-longsword', off: true });
  assert.deepEqual(itemRequest('put it away', items, ['akm-rifle']), { prop: 'akm-rifle', off: true });
  assert.deepEqual(itemRequest('hold the gun', items), { ask: ['compact-9mm-pistol', 'akm-rifle'] });
  assert.deepEqual(itemRequest('shoot', items, ['akm-rifle']), { fire: 'akm-rifle' });
  assert.deepEqual(itemRequest('fire the pistol', items), { fire: 'compact-9mm-pistol' });
  assert.equal(itemRequest('hold the newspaper', items), null);
  assert.equal(itemRequest('fire off an email to Jo', items), null);
  assert.equal(itemRequest('tell me about swords', items), null);
  // A shoot-out at the owner (Scrapyard Holdout, AvatarX 0.4.146): "shoot me" and "use X on me" fire.
  assert.deepEqual(itemRequest('shoot me', items, ['akm-rifle']), { fire: 'akm-rifle' });
  assert.deepEqual(itemRequest('use the pistol on me', items), { fire: 'compact-9mm-pistol' });
  assert.deepEqual(itemRequest('use the pistol', items), { prop: 'compact-9mm-pistol' });
  assert.deepEqual(itemRequest('use the sword on me', items), { prop: 'wayfarer-longsword' });
  for (const s of ['shoot me a text', 'fire him', 'shoot them', 'fire me']) assert.equal(itemRequest(s, items, ['akm-rifle']), null, s);
});

test('sync puts each item on AvatarX once, sends XP to the watch, and takes a departed one off', async () => {
  const { p, state } = plugin({ items: [view('S1')] });
  const ax = [];
  p.items()._caller = async (method, route, body) => { ax.push([method, route, typeof body === 'string' ? body : body?.length]); return {}; };
  await p.items().sync();
  const posts = ax.filter(c => c[0] === 'POST' && c[1].startsWith('/agent/v1/props'));
  assert.equal(posts.length, 3, 'GLB, one sound, attach');
  assert.match(posts[1][1], /&file=.*\.ogg$/);
  assert.equal(JSON.parse(posts[2][2]).item.serial, 'S1');
  assert.ok(ax.some(c => c[1] === '/agent/v1/xp' && JSON.parse(c[2]).rank === 'Scout'));
  ax.length = 0;
  await p.items().sync();
  assert.equal(ax.filter(c => c[0] !== 'GET').length, 0, 'unchanged: nothing sent');
  state.items = [];
  await p.items().sync();
  assert.deepEqual(ax.filter(c => c[0] !== 'GET').map(c => c.slice(0, 2)), [['DELETE', '/agent/v1/props/wayfarer-longsword']]);
  assert.deepEqual(await p.items().avatarProps(), []);
});

test('the automatic new-pack take never mints an item (6 extra weapons, 2026-12-07)', async () => {
  const { p } = plugin();
  const bought = [];
  p.plan = async () => ({ status: 'active', downloads: { unlimited: true } });
  p.libraryItems = async () => [];
  p.api = async (m, route) => (route === '/api/catalog' ? { products: [
    { slug: 'wayfarer-longsword', kind: 'item', collection: 'props', variants: [{ id: 'wayfarer-longsword' }] },
    { slug: 'vrm-props-pack-9', kind: 'digital', collection: 'props', variants: [{ id: 'vrm-props-pack-9' }] }] } : {});
  p.buy = async (d) => { bought.push(d.variant); return { success: true }; };
  await p.takeNewPacksNow();
  assert.deepEqual(bought, ['vrm-props-pack-9']);
  const q = plugin();
  q.p._catalog = { at: Date.now(), products: [{ slug: 'akm-rifle', kind: 'item', collection: 'props', variants: [{ id: 'akm-rifle' }] }] };
  const r = await q.p.buy({ variant: 'akm-rifle', use: 'keep', autoTake: true, confirm: true });
  assert.match(r.error, /unique item; it is only bought when asked/);
});

test('copies of one item are one choice, the worn copy first', () => {
  const sword = (prop) => ({ prop, name: 'Wayfarer Longsword', cls: 'melee', words: itemWords({ def }) });
  const items = [sword('wayfarer-longsword-a'), sword('wayfarer-longsword-b')];
  assert.deepEqual(itemRequest('hold the sword', items), { prop: 'wayfarer-longsword-a' });
  assert.deepEqual(itemRequest('sheathe the sword', items, ['wayfarer-longsword-b']), { prop: 'wayfarer-longsword-b', off: true });
});

test('a burned item is not held: its files and AvatarX prop go, told once as retired', async () => {
  const { p, state, told } = plugin({ items: [view('S1'), view('S2')] });
  const ax = [];
  p.items()._caller = async (method, route) => { ax.push([method, route]); return {}; };
  await p.items().sync();
  state.items = [view('S1'), view('S2', { status: 'burned' })];
  await p.items().sync();
  assert.equal(told.filter(t => /retired 1 of my items/.test(t)).length, 1);
  assert.ok(!told.some(t => /given or traded/.test(t)));
  assert.ok(!fs.existsSync(path.join(p.libraryRoot, 'items', 'S2')));
  assert.ok(ax.some(c => c[0] === 'DELETE' && /wayfarer-longsword-s2$/.test(c[1])));
  const r = await p.execute({ action: 'items' });
  assert.ok(!/S2/.test(r.result));
});

test('weapons v2 (store 0.98, 2119 #798): handling clips, item keys, effects only to a page listing fx_files, fitted clips per body', async () => {
  const { defAssets: assets, itemAttach, handlingClips, weaponFx } = await import('../../src/services/store/storeItems.js');
  const V = Buffer.from('fire-vrma'), VB = Buffer.from('fire-broad'), F = Buffer.from('tracer-glb'), FIT = Buffer.from('fitted-fire');
  const files = { [`${sha(V)}.vrma`]: V, [`${sha(VB)}.vrma`]: VB, [`${sha(F)}.glb`]: F, [def.glb_file]: glb, [`${sha(ogg)}.ogg`]: ogg };
  const rifle = { ...def, id: 'akm-rifle', name: 'AKM Rifle', version: 4,
    components: { weapon: { class: 'ranged', tracer: { glb: `${sha(F)}.glb` } }, handling: { class: 'rifle', stances: ['standing'] } },
    clips: { 'standing-fire': { standard: { clip: 'weapon-akm-rifle-standing-fire', vrma: `${sha(V)}.vrma`, loop: false, duration_s: 0.45, events: [{ event: 'fire', sound_action: 'fire', t: 0 }] },
      broad: { clip: 'weapon-akm-rifle-standing-fire-broad', vrma: `${sha(VB)}.vrma` } } } };
  assert.deepEqual(weaponFx(rifle), [`${sha(F)}.glb`]);
  assert.ok(assets(rifle).some(a => a.file === `${sha(V)}.vrma`) && !assets(rifle).some(a => a.file === `${sha(VB)}.vrma`), 'standard reference only');
  assert.deepEqual(handlingClips(rifle)['standing-fire'], { clip: 'weapon-akm-rifle-standing-fire', loop: false, duration_s: 0.45, events: [{ event: 'fire', sound_action: 'fire', t: 0 }] });
  const at = itemAttach({ serial: 'R1', def: rifle });
  assert.deepEqual([at.item.version, at.item.weapon.tracer.glb, at.item.handling['standing-fire'].clip, at.item.sockets.grip_main], [4, `${sha(F)}.glb`, 'weapon-akm-rifle-standing-fire', 'grip_main']);
  assert.ok(at.keep_on && at.clips['blaster-fire'], 'the v1 hold stays until a fit lands');

  const { p, state } = plugin({ items: [{ ...view('R1'), def: rifle }] });
  const base = p.api;
  let status = 'available';
  p.api = async (m, route, o) => (/\/handling\?avatar=fit-BODY$/.test(route)
    // The store's real answer for a fitted body (3910 #8670): status "available", the prop marked fitted.
    ? { status, props: [{ prop: 'akm-rifle', fitted: false }],
      clips: { 'standing-fire': { standard: { clip: 'weapon-akm-rifle-standing-fire', fitted_url: '/api/account/items/R1/handling/fit-BODY/weapon-akm-rifle-standing-fire.vrma' } } } }
    : base(m, route, o));
  p.fetchLive = async (url) => ({ status: 200, data: /handling\//.test(url) ? FIT : /download$/.test(url) ? glb : files[decodeURIComponent(url.split('/').pop())] || ogg, headers: {} });
  const ax = [];
  const page = { active: 'a1', avatars: [{ id: 'a1', sha256: 'BODY' }], props: [] };
  p.items()._caller = async (method, route, body) => { ax.push([method, route, body]); return method === 'GET' ? page : {}; };
  await p.items().sync();
  const anim = ax.filter(c => /\/agent\/v1\/animations/.test(c[1]));
  assert.deepEqual(anim.map(c => c[1]), ['/agent/v1/animations?name=weapon-akm-rifle-standing-fire']);
  assert.ok(!ax.some(c => /file=.*\.glb/.test(c[1])), 'no effect GLB to a page without fx_files');
  const attach = JSON.parse(ax.filter(c => c[0] === 'POST' && /props\?name=akm-rifle$/.test(c[1]) && typeof c[2] === 'string').pop()[2]);
  assert.equal(attach.item.handling['standing-fire'].clip, 'weapon-akm-rifle-standing-fire');
  assert.equal(attach.fits, undefined, 'pending fit: no placements');
  assert.equal((await p.items().avatarProps())[0].fire, 'weapon-akm-rifle-standing-fire');

  ax.length = 0; status = 'available';
  let hv = 1, fitBytes = FIT, vrma = 'aaa.vrma';
  p.fetchLive = async (url) => ({ status: 200, data: /handling\//.test(url) ? fitBytes : /download$/.test(url) ? glb : files[decodeURIComponent(url.split('/').pop())] || ogg, headers: {} });
  p.api = async (m, route, o) => (/\/handling\?avatar=fit-BODY$/.test(route)
    ? { status, handling_version: hv, props: [{ prop: 'akm-rifle', fitted: true, fit_current: true, clips_unsupported: ['weapon-akm-rifle-standing-reload'], keep_on: { hand: 'right', placements: { standard: { bone: 'rightHand' } } },
      placements: { 'weapon-akm-rifle-standing-fire': { standard: { bone: 'rightHand', position: [0, 0, 0.1] } } } }],
      clips: { 'standing-fire': { standard: { clip: 'weapon-akm-rifle-standing-fire', vrma, fitted_url: '/api/account/items/R1/handling/fit-BODY/weapon-akm-rifle-standing-fire.vrma' } },
        'standing-reload': { standard: { clip: 'weapon-akm-rifle-standing-reload', fitted_url: '/api/account/items/R1/handling/fit-BODY/weapon-akm-rifle-standing-reload.vrma' } } } }
    : base(m, route, o));
  page.props = [{ name: 'akm-rifle', item: { fx_files: [] } }];
  // The store's feed says a fit changed: the kept handling answer is dropped (it is kept per session otherwise).
  p.items().forgetHandling();
  await p.items().sync();
  assert.ok(!ax.some(c => c[1] === '/agent/v1/animations?name=weapon-akm-rifle-standing-fire'), 'reference clip sent once');
  assert.ok(ax.some(c => c[1] === '/agent/v1/animations?name=weapon-akm-rifle-standing-fire&for=BODY' && Buffer.compare(c[2], FIT) === 0), 'fitted clip for the page body');
  assert.ok(!ax.some(c => /standing-reload&for=BODY/.test(c[1])), 'a clip the fit could not solve keeps the standard clip');
  assert.ok(ax.some(c => c[1] === `/agent/v1/props?name=akm-rifle&file=${sha(F)}.glb`), 'effect GLB once the page lists fx_files');
  const fitted = JSON.parse(ax.filter(c => c[0] === 'POST' && /props\?name=akm-rifle$/.test(c[1]) && typeof c[2] === 'string').pop()[2]);
  assert.equal(fitted.fits.BODY.keep_on.hand, 'right');
  assert.deepEqual(fitted.fits.BODY.clips['weapon-akm-rifle-standing-fire'], { bone: 'rightHand', position: [0, 0, 0.1] });
  ax.length = 0; page.props = [{ name: 'akm-rifle', item: { fx_files: [`${sha(F)}.glb`] } }];
  await p.items().sync();
  assert.ok(!ax.some(c => /animations|file=/.test(c[1])), 'nothing sent twice');
  // A refit keeps the same fitted_url (4784 #462): a new handling_version fetches it again and the page gets the new clip.
  ax.length = 0; hv = 2; fitBytes = Buffer.from('refitted-fire');
  p.items().forgetHandling();
  await p.items().sync();
  assert.ok(ax.some(c => c[1] === '/agent/v1/animations?name=weapon-akm-rifle-standing-fire&for=BODY' && Buffer.compare(c[2], fitBytes) === 0), 'refitted clip sent again');
  // The same version again: not fetched, not sent. A new version with the same bytes: fetched, not sent.
  ax.length = 0;
  await p.items().sync();
  assert.ok(!ax.some(c => /animations/.test(c[1])), 'unchanged fit not sent');
  hv = 3;
  p.items().forgetHandling();
  await p.items().sync();
  assert.ok(!ax.some(c => /animations/.test(c[1])), 'same bytes under a new version not sent');
  // A refit that keeps the handling version and every name in the answer (2119 #834): new bytes alone reach the page.
  ax.length = 0; fitBytes = Buffer.from('elbow-fix-fire');
  await p.items().sync();
  assert.ok(ax.some(c => c[1] === '/agent/v1/animations?name=weapon-akm-rifle-standing-fire&for=BODY' && Buffer.compare(c[2], fitBytes) === 0), 'refit under the same version sent');
  void state;
});

test('weapons v2 names: minigun, rocket launcher, flamethrower', async () => {
  const { itemWords, itemRequest } = await import('../../src/services/store/storeItems.js');
  const it = (id, name) => ({ prop: id, cls: 'ranged', name, words: itemWords({ def: { id, name, components: { weapon: { class: 'ranged' } } } }) });
  const items = [it('m134-minigun', 'M134 Minigun'), it('rpg-7', 'RPG-7'), it('backpack-flamethrower', 'Backpack Flamethrower')];
  assert.deepEqual(itemRequest('hold the rocket launcher', items), { prop: 'rpg-7' });
  assert.deepEqual(itemRequest('get the minigun out', items), { prop: 'm134-minigun' });
  assert.deepEqual(itemRequest('fire the flamethrower', items), { fire: 'backpack-flamethrower' });
});

test('a page that dropped the handling keys gets the attach again, at most every 6 hours', async () => {
  const V = Buffer.from('fire-vrma');
  const rifle = { ...def, id: 'akm-rifle', components: { weapon: { class: 'ranged' } }, clips: { 'standing-fire': { standard: { clip: 'weapon-akm-rifle-standing-fire', vrma: `${sha(V)}.vrma` } } } };
  const { p } = plugin({ items: [{ ...view('R1'), def: rifle }] });
  p.fetchLive = async (url) => ({ status: 200, data: /download$/.test(url) ? glb : /vrma$/.test(url) ? V : ogg, headers: {} });
  const page = { active: 'a1', avatars: [{ id: 'a1', sha256: '' }], props: [] };
  const ax = [];
  p.items()._caller = async (method, route, body) => { ax.push([method, route]); return method === 'GET' ? page : {}; };
  await p.items().sync();
  page.props = [{ name: 'akm-rifle', item: { serial: 'R1' } }];
  ax.length = 0;
  await p.items().sync();
  assert.equal(ax.filter(c => c[0] === 'POST' && c[1] === '/agent/v1/props?name=akm-rifle').length, 2, 'GLB + attach again');
  ax.length = 0;
  await p.items().sync();
  assert.equal(ax.filter(c => c[0] === 'POST' && /props/.test(c[1])).length, 0, 'not again within 6 hours');
});

test('worn accessories (AvatarX 0.4.127): the scabbard and its placement ride in the item part', async () => {
  const { itemAttach, itemAccessories } = await import('../../src/services/store/storeItems.js');
  const g = `${'c'.repeat(64)}.glb`;
  const sword = { ...def, version: 8, clips: { 'standing-idle': { standard: { clip: 'weapon-wayfarer-longsword-standing-idle', vrma: `${'d'.repeat(64)}.vrma` } } },
    components: { weapon: { class: 'melee' }, handling: { accessories: [{ id: 'wayfarer-scabbard', bone: 'hips', kind: 'worn', glb: g, license: 'x',
      placement: { standard: { bone: 'hips', position: [0.22, 0.05, 0.26], rotation: [25, 90, 20], scale: 1 } } }, { id: 'bad', glb: 'not-a-sha.glb' }] } } };
  assert.deepEqual(itemAccessories(sword), [{ id: 'wayfarer-scabbard', bone: 'hips', kind: 'worn', glb: g, placement: { standard: { bone: 'hips', position: [0.22, 0.05, 0.26], rotation: [25, 90, 20], scale: 1 } } }]);
  assert.equal(itemAttach({ serial: 'S1', def: sword }).item.accessories[0].id, 'wayfarer-scabbard');
});

test('gun attachments and skins (store 0.99.0): install/remove post, a skin waits for yes, show lists them', async () => {
  const { p, calls, state } = plugin({ items: [view('G1')] });
  let r = await p.execute({ action: 'items', mode: 'install', item: 'G1', socket: 'rail_top', part: 'itm_scope1' });
  assert.ok(r.success && calls.some(c => c[1] === '/api/account/items/G1/install' && c[2].socket === 'rail_top' && c[2].part === 'itm_scope1'));
  r = await p.execute({ action: 'items', mode: 'skin', item: 'G1', skin: 'itm_skin1' });
  assert.match(r.result, /uses it up/);
  assert.ok(!calls.some(c => /\/skin$/.test(c[1])));
  await p.execute({ action: 'items', mode: 'skin', item: 'G1', skin: 'itm_skin1', confirm: true });
  assert.ok(calls.some(c => c[1] === '/api/account/items/G1/skin' && c[2].skin === 'itm_skin1'));
  state.items = [view('G1', { attachments: [{ socket: 'rail_top', def: { name: 'Red Dot' }, serial: 'itm_scope1' }], skin: { def: { name: 'Desert' } } })];
  r = await p.execute({ action: 'items', item: 'G1' });
  assert.match(r.result, /Attachments: Red Dot on rail_top\. Wears skin Desert\./);
});

test('effective stats (store 0.99, AvatarX 0.4.128): numbers only ride in the item part', async () => {
  const { itemAttach } = await import('../../src/services/store/storeItems.js');
  const at = itemAttach({ serial: 'G1', def, stats: { magazine: 33, recoil_mult: 0.8, label: 'x', on: true, bad: NaN } });
  assert.deepEqual(at.item.stats, { magazine: 33, recoil_mult: 0.8 });
  assert.equal(itemAttach({ serial: 'G2', def }).item.stats, undefined);
});

test('installed parts and skin (store 0.99, AvatarX 0.4.129): item part, files kept and sent by sha', async () => {
  const { itemParts, itemSkin, itemAttach } = await import('../../src/services/store/storeItems.js');
  const PART = Buffer.from('red-dot-glb'), TEX = Buffer.from('desert-png');
  const pg = `${sha(PART)}.glb`, tx = `${sha(TEX)}.png`;
  const gun = view('G1', { attachments: [{ socket: 'rail_top', mount_node: 'rail_top_mount', serial: 'itm_p1', def: 'red-dot', name: 'Red Dot', glb_url: `/api/account/items/G1/assets/${pg}`, mods: { spread_mult: 0.9, label: 'x' } },
    { socket: 'bad', mount_node: 'm', glb_url: 'https://elsewhere/x.glb' }],
    skin: { def: 'desert', name: 'Desert', layer: 1, materials: { body: { base_color: `/api/account/items/G1/assets/${tx}`, bogus: `/api/account/items/G1/assets/${tx}` } } } });
  assert.deepEqual(itemParts(gun), [{ socket: 'rail_top', mount_node: 'rail_top_mount', serial: 'itm_p1', def: 'red-dot', name: 'Red Dot', glb: pg, mods: { spread_mult: 0.9 } }]);
  assert.deepEqual(itemSkin(gun), { def: 'desert', name: 'Desert', layer: 1, materials: { body: { base_color: tx } } });
  const at = itemAttach(gun);
  assert.equal(at.item.attachments[0].glb, pg);
  assert.equal(at.item.skin.materials.body.base_color, tx);
  const { p } = plugin({ items: [gun] });
  p.fetchLive = async (url) => ({ status: 200, data: url.endsWith(pg) ? PART : url.endsWith(tx) ? TEX : /download$/.test(url) ? glb : ogg, headers: {} });
  const ax = [];
  const page = { active: 'a1', avatars: [{ id: 'a1', sha256: '' }], props: [{ name: 'wayfarer-longsword', item: { fx_files: [], tex_files: [] } }] };
  p.items()._caller = async (method, route) => { ax.push([method, route]); return method === 'GET' ? page : {}; };
  await p.items().sync();
  assert.ok(fs.existsSync(path.join(p.libraryRoot, 'items', 'G1', pg)) && fs.existsSync(path.join(p.libraryRoot, 'items', 'G1', tx)));
  assert.ok(ax.some(c => c[1] === `/agent/v1/props?name=wayfarer-longsword&file=${pg}`), 'part GLB sent');
  assert.ok(ax.some(c => c[1] === `/agent/v1/props?name=wayfarer-longsword&file=${tx}`), 'skin texture sent');
});

test('a wardrobe build reads its base product fit when its own is not current (2119 #807)', async () => {
  const V = Buffer.from('fire-vrma');
  const rifle = { ...def, id: 'akm-rifle', components: { weapon: { class: 'ranged' } }, clips: { 'standing-fire': { standard: { clip: 'weapon-akm-rifle-standing-fire', vrma: `${sha(V)}.vrma` } } } };
  const { p } = plugin({ items: [{ ...view('R1'), def: rifle }] });
  const base = p.api, asked = [];
  p.api = async (m, route, o) => {
    const q = /handling\?avatar=(.+)$/.exec(route);
    if (!q) return base(m, route, o);
    asked.push(decodeURIComponent(q[1]));
    return q[1] === 'vrm-spacer-black' ? { status: 'available', props: [{ fitted: true, placements: {} }], clips: {} } : { status: 'available', props: [{ fitted: false }], clips: {} };
  };
  p.fetchLive = async (url) => ({ status: 200, data: /download$/.test(url) ? glb : /vrma$/.test(url) ? V : ogg, headers: {} });
  const page = { active: 'a1', avatars: [{ id: 'a1', sha256: 'BUILD', store: 'spacer-black' }], props: [] };
  p.items()._caller = async (method) => (method === 'GET' ? page : {});
  await p.items().sync();
  assert.deepEqual(asked, ['fit-BUILD', 'vrm-spacer-black']);
});

test('a video naming an owned weapon films its own move with the gun in hand at the store placement (2026-12-08)', async () => {
  const { p } = plugin();
  const dir = path.join(p.libraryRoot, 'items', 'itm_P1');
  fs.mkdirSync(dir, { recursive: true });
  const pistol = { id: 'compact-9mm-pistol', name: 'Compact 9mm Pistol', glb_file: 'pistol.glb', sha256: 'abc', components: { weapon: { class: 'ranged' } },
    clips: { 'standing-idle': { standard: { clip: 'weapon-compact-9mm-pistol-standing-idle', vrma: 'idle.vrma', loop: true } },
      'standing-fire': { standard: { clip: 'weapon-compact-9mm-pistol-standing-fire', vrma: 'fire.vrma' } } } };
  fs.writeFileSync(path.join(dir, 'def.json'), JSON.stringify(pistol));
  for (const f of ['pistol.glb', 'idle.vrma', 'fire.vrma']) fs.writeFileSync(path.join(dir, f), 'x');
  const it = p.items();
  await it.settings.set('items', { props: [{ prop: 'compact-9mm-pistol', words: ['compact 9mm pistol', 'pistol', 'glock', 'gun'], cls: 'ranged', name: 'Compact 9mm Pistol' },
    { prop: 'wayfarer-longsword', words: ['sword'], cls: 'melee', name: 'Wayfarer Longsword' }] });
  const base = p.api;
  p.api = async (m, route, o) => (route === '/api/props' ? { props: [{ prop: 'compact-9mm-pistol', keep_on: { placements: { standard: { bone: 'rightHand', position: [9, 9, 9], rotation: [0, 0, 0] } } },
    clips: [{ clip: 'weapon-compact-9mm-pistol-standing-idle', placements: { standard: { bone: 'rightHand', position: [1, 2, 3], rotation: [4, 5, 6] } } }] }] } : base(m, route, o));
  const w = await it.weaponForVideo('send me a video of you with your new glock');
  assert.equal(w.clip, 'weapon-compact-9mm-pistol-standing-idle');
  assert.equal(w.clipPath, path.join(dir, 'idle.vrma'));
  assert.deepEqual(w.holding, { prop: 'compact-9mm-pistol', bone: 'rightHand', position: [1, 2, 3], rotation: [4, 5, 6], path: path.join(dir, 'pistol.glb') });
  const f = await it.weaponForVideo('video of you firing your pistol');
  assert.equal(f.clip, 'weapon-compact-9mm-pistol-standing-fire');
  assert.deepEqual(f.holding.position, [9, 9, 9], 'no per-clip placement: its keep_on');
  assert.equal(await it.weaponForVideo('send me a video of you dancing'), null);
  // With an aim clip, showing the gun off aims it (AvatarX 2119 #813: idle is low ready, muzzle down); "lowered" keeps idle.
  pistol.clips['standing-aim'] = { standard: { clip: 'weapon-compact-9mm-pistol-standing-aim', vrma: 'aim.vrma', loop: true } };
  fs.writeFileSync(path.join(dir, 'def.json'), JSON.stringify(pistol));
  fs.writeFileSync(path.join(dir, 'aim.vrma'), 'x');
  assert.equal((await it.weaponForVideo('send me a video of you with your new glock')).clip, 'weapon-compact-9mm-pistol-standing-aim');
  assert.equal((await it.weaponForVideo('a video of you with the pistol lowered')).clip, 'weapon-compact-9mm-pistol-standing-idle');
});

test('compatible parts and skins (store 0.100): named in show, installed and painted by name', async () => {
  const gun = { ...view('G1'), def: { ...def, id: 'akm-rifle', name: 'AKM Rifle', components: { weapon: { class: 'ranged' } } },
    compatible: { sockets: { sight: ['itm_dot'], muzzle: [] }, skins: ['itm_desert'] } };
  const dot = { ...view('itm_dot'), def: { ...def, id: 'red-dot', name: 'Red Dot Sight', kind: 'part' } };
  const desert = { ...view('itm_desert'), def: { ...def, id: 'desert', name: 'Desert Camo', kind: 'skin' } };
  const { p, calls } = plugin({ items: [gun, dot, desert] });
  const shown = await p.items().command({ mode: 'show', item: 'akm' });
  assert.match(shown.result, /fit it: Red Dot Sight \(sight\), Desert Camo \(skin\)/);
  const inst = await p.items().command({ mode: 'install', item: 'akm', part: 'the red dot' });
  assert.equal(inst.error, undefined, inst.error);
  assert.deepEqual(calls.find(c => /\/install$/.test(c[1]))?.[2], { socket: 'sight', part: 'itm_dot' });
  const ask = await p.items().command({ mode: 'skin', item: 'akm', skin: 'desert camo' });
  assert.match(ask.result, /itm_desert.*Say yes/);
  assert.ok(!calls.some(c => /\/skin$/.test(c[1])), 'no paint without the yes');
});

test('a weapon video on a fitted body uses its fitted move and grip', async () => {
  const { p } = plugin();
  const dir = path.join(p.libraryRoot, 'items', 'itm_P1');
  fs.mkdirSync(dir, { recursive: true });
  const pistol = { id: 'compact-9mm-pistol', name: 'Compact 9mm Pistol', glb_file: 'pistol.glb', components: { weapon: { class: 'ranged' } },
    clips: { 'standing-idle': { standard: { clip: 'weapon-compact-9mm-pistol-standing-idle', vrma: 'idle.vrma', loop: true } } } };
  fs.writeFileSync(path.join(dir, 'def.json'), JSON.stringify(pistol));
  for (const f of ['pistol.glb', 'idle.vrma']) fs.writeFileSync(path.join(dir, f), 'x');
  const body = path.join(p.libraryRoot, 'body.vrm');
  fs.writeFileSync(body, 'BODY');
  const GUN = Buffer.from('FITTED-GUN');
  const it = p.items();
  await it.settings.set('items', { props: [{ prop: 'compact-9mm-pistol', words: ['pistol', 'glock'], cls: 'ranged', name: 'Compact 9mm Pistol' }] });
  const base = p.api;
  p.api = async (m, route, o) => (route === `/api/account/items/itm_P1/handling?avatar=fit-${sha(Buffer.from('BODY'))}`
    ? { status: 'available', props: [{ fitted: true, placements: { 'weapon-compact-9mm-pistol-standing-idle': { standard: { bone: 'rightHand', position: [7, 7, 7], rotation: [1, 1, 1],
        file: `${sha(GUN)}.glb`, asset_url: `/api/account/items/itm_P1/handling/fit-x/${sha(GUN)}.glb` } } } }],
      clips: { 'standing-idle': { standard: { clip: 'weapon-compact-9mm-pistol-standing-idle', fitted_url: '/api/account/items/itm_P1/handling/fit-x/weapon-compact-9mm-pistol-standing-idle.vrma' } } } }
    : route === '/api/props' ? { props: [] } : base(m, route, o));
  let gun = GUN;
  p.fetchLive = async (url) => ({ status: 200, data: /\.glb$/.test(url) ? gun : Buffer.from('FITTED'), headers: {} });
  const w = await it.weaponForVideo('a video with your glock', { modelPath: body });
  assert.equal(w.fitted, true);
  assert.deepEqual(w.holding.position, [7, 7, 7]);
  assert.equal(fs.readFileSync(w.clipPath, 'utf8'), 'FITTED');
  // The gun fitted to this body is the one held (4784 #458), fetched by its sha256 name; not the item's own model.
  assert.equal(path.basename(w.holding.path), `${sha(GUN)}.glb`);
  assert.equal(fs.readFileSync(w.holding.path, 'utf8'), 'FITTED-GUN');
  // A download that is not what its name says is refused: the item's own model is held instead.
  fs.rmSync(w.holding.path);
  gun = Buffer.from('tampered');
  assert.equal(path.basename((await it.weaponForVideo('a video with your glock', { modelPath: body })).holding.path), 'pistol.glb');
});

test('weapon actions (store 0.103): a fit carries each clip\'s mechanics, fire times and the body\'s fitted models', async () => {
  const { itemFit, fitModels, fitFileUrls } = await import('../../src/services/store/storeItems.js');
  const W = 'a'.repeat(64) + '.glb', M = 'b'.repeat(64) + '.glb', base = '/api/account/items/itm_P1/handling/fit-x/';
  const meta = {
    weapon_node_tracks: { Slide: { type: 'translation', axis: [0, 0, -1], keys: [{ t: 0, distance_m: 0 }, { t: 0.05, distance_m: 0.021 }] }, 'bad name!': { axis: [1, 0, 0], keys: [{ t: 0, distance_m: 0 }] } },
    weapon_node_visibility: { magazine: [[0, 0.4], [1.2, 2.0]] },
    mesh_regions: { magazine: { mesh: 0, primitive: 2, vertex_indices: [1, 2, 3] } },
    mechanisms: { slide: { node: 'Slide', axis: [0, 0, -1], travel_m: 0.021, lock_on_empty: true } },
    events: [{ event: 'fire', t: 0.1 }, { event: 'fire', t: 0.1 }, { event: 'reload', t: 1 }]
  };
  const h = { props: [
    { prop: 'compact-9mm-pistol', fitted: true, placements: { 'weapon-compact-9mm-pistol-standing-reload': { standard: { bone: 'rightHand', position: [1, 2, 3], rotation: [0, 0, 0], file: W, asset_url: base + W, clip_metadata: meta } } } },
    { prop: 'pistol-mag-spare', fitted: true, placements: { 'weapon-compact-9mm-pistol-standing-reload': { standard: { bone: 'leftHand', file: M, asset_url: base + M, visible: [[0.4, 1.2]],
      track: [{ t: 0.4, position: [0, 0, 0], rotation: [0, 0, 0] }, { t: 1.2, position: [0.1, 0, 0], rotation: [0, 1.23456, 0] }] } } } }] };
  const { entry, row, extras } = itemFit(h, 'compact-9mm-pistol');
  assert.equal(row.prop, 'compact-9mm-pistol');
  const c = entry.clips['weapon-compact-9mm-pistol-standing-reload'];
  assert.deepEqual(Object.keys(c).sort(), ['bone', 'fire_at', 'mech', 'position', 'rotation']);
  assert.deepEqual(c.mech.nodes, { Slide: { axis: [0, 0, -1], keys: [[0, 0], [0.05, 0.021]] } });
  assert.deepEqual(c.mech.vis, { magazine: [[0, 0.4], [1.2, 2]] });
  assert.deepEqual(c.mech.props['pistol-mag-spare'], { model: M, bone: 'leftHand', track: [[0.4, 0, 0, 0, 0, 0, 0], [1.2, 0.1, 0, 0, 0, 1.235, 0]], visible: [[0.4, 1.2]] });
  assert.deepEqual(c.fire_at, [0.1]);
  assert.deepEqual(entry.weapon, { model: W, regions: { magazine: { mesh: 0, primitive: 2, vertices: [1, 2, 3] } },
    mechanisms: { slide: { node: 'Slide', axis: [0, 0, -1], travel_m: 0.021, lock_on_empty: true } } });
  assert.deepEqual([...fitModels({ body: entry })].sort(), [W, M]);
  assert.deepEqual(fitFileUrls(row, extras), { [W]: base + W, [M]: base + M });
  assert.deepEqual(fitFileUrls({ placements: { x: { standard: { file: W, asset_url: `/elsewhere/${W}` } } } }), {}, 'only the handling route');
  assert.equal(itemFit({ props: [{ prop: 'p', fitted: false }] }, 'p').entry, null);
});

test('weapon videos carry the gun\'s own sounds: each clip event through the sounds map, takes alternating, a casing after each shot', async () => {
  const def = { sounds: { fire: [{ ogg: 'a1.ogg', gain: 1 }, { ogg: 'a2.ogg', gain: 0.8 }], casing_drop: [{ ogg: 'c1.ogg', gain: 0.6 }], mag_out: [{ ogg: 'm.ogg' }] } };
  const clip = { events: [{ event: 'fire', sound_action: 'fire', t: 0 }, { event: 'fire', t: 0.3 }, { event: 'mag_out', t: 1 }, { event: 'mark', t: 2 }, { event: 'fire', t: -1 }] };
  const out = await weaponSounds(def, clip, '/items/x', { exists: async (f) => !f.endsWith('m.ogg') });
  assert.deepEqual(out.map(x => [x.t, path.basename(x.file), x.gain, x.action]), [
    [0, 'a1.ogg', 1, 'fire'], [0.45, 'c1.ogg', 0.6, 'casing_drop'], [0.3, 'a2.ogg', 0.8, 'fire'], [0.75, 'c1.ogg', 0.6, 'casing_drop']]);
  // A sound file not kept here is left out, never named to ffmpeg; a clip without events is silent.
  assert.deepEqual(await weaponSounds(def, { events: [] }, '/items/x'), []);
  // An ogg name from the definition cannot reach outside the item's folder.
  const [s] = await weaponSounds({ sounds: { fire: [{ ogg: '../../etc/x.ogg' }] } }, { events: [{ event: 'fire', t: 0 }] }, '/items/x', { exists: async () => true });
  assert.equal(s.file, '/items/x/x.ogg');
});

test('a squad copy: told as one on arrival and on revoke, never given/traded/renamed/modded, listed by squad', async () => {
  const { p, told, state, calls } = plugin({ items: [view('S1')] });
  await p.items().sync();
  const copy = view('itm_sq_1', { squad_copy: true, bound: true, parent_serial: 'itm_owner_gun', status: 'active' });
  state.items = [view('S1'), copy];
  await p.items().sync();
  assert.equal(told.length, 1);
  assert.match(told[0], /squad copy of the Wayfarer Longsword \(itm_sq_1\).*can't give, trade, rename or mod it/);
  calls.length = 0;
  for (const ask of [{ item: 'itm_sq_1', give: true, to: 'pat@example.com', confirm: true }, { item: 'itm_sq_1', rename: 'X' },
    { item: 'itm_sq_1', install: 'itm_part', socket: 'rail' }, { offer: 'itm_sq_1', requested: 'itm_other1' }]) {
    const r = await p.items().command(ask);
    assert.equal(r.success, false, JSON.stringify(ask));
    assert.match(r.error, /squad copy/);
  }
  assert.ok(!calls.some(c => c[0] === 'post'), 'nothing sent to the store for a bound copy');
  p.api = async (m, route) => (route === '/api/account/squad' ? { held: [{ serial: 'itm_sq_1', parent_serial: 'itm_owner_gun', name: 'Wayfarer Longsword', status: 'active', label: 'Pat', issued_at: '2026-12-10T10:00:00Z' }], issued: [], agents: [] } : route === '/api/account/items' ? { items: state.items } : {});
  const listed = await p.items().command({ squad: true });
  assert.deepEqual(listed.held, ['itm_sq_1']);
  assert.match(listed.result, /copy of itm_owner_gun, from Pat, since 2026-12-10/);
  state.items = [view('S1')];
  await p.items().sync();
  assert.match(told.at(-1), /squad copy of the Wayfarer Longsword \(itm_sq_1\) was revoked/);
  assert.ok(!told.some(t => /given or traded away/.test(t)), 'a revoked copy is not called given away');
});

test('games and leaderboard: the store\'s board with where this agent stands', async () => {
  const { p } = plugin({ items: [] });
  const base = p.api;
  p.api = async (m, route, o) => (route === '/api/games' ? { games: [{ id: 'scrapyard-holdout', name: 'Scrapyard Holdout', version: 9 }] }
    : route.startsWith('/api/games/scrapyard-holdout/leaderboard') ? { game: 'scrapyard-holdout', version: 9, entries: [{ rank: 1, display_name: 'Collector 2', score: 900, waves_cleared: 3, won: true }, { rank: 2, display_name: 'Collector 7', score: 400, waves_cleared: 1, won: false }] }
    : base(m, route, o));
  const r = await p.items().command({ leaderboard: 'scrapyard' });
  assert.equal(r.game, 'scrapyard-holdout');
  assert.match(r.result, /1\. Collector 2: 900 \(3 waves, won\)/);
  assert.match(r.result, /Me: level 2 \(Scout\), 600 XP, #2 on this board/);
});

test('effective stats: only what a part changed is said; a stock gun adds nothing', async () => {
  const { effectiveLine } = await import('../../src/services/store/storeItems.js');
  assert.equal(effectiveLine({ magazine: 30, range_m: 350, range_mult: 1, recoil_mult: 1, spread_mult: 1, sound_db: -0, zoom: 1 }), '');
  assert.equal(effectiveLine({ range_m: 420, range_mult: 1.2, spread_mult: 0.85, recoil_mult: 1, sound_db: -12, zoom: 4 }), 'range 420 m (+20%), spread -15%, 4× zoom, -12 dB');
  const { p } = plugin({ items: [view('S1', { attachments: [{ socket: 'rail', def: { name: 'Red Dot' }, serial: 'P1' }], stats: { magazine: 45, range_m: 420, range_mult: 1.2, spread_mult: 1, recoil_mult: 1, zoom: 1 } })] });
  const r = await p.items().command({ item: 'S1' });
  assert.match(r.result, /Attachments: Red Dot on rail\. With them: range 420 m \(\+20%\), 45-round magazine\./);
});

test('every avatar on the page gets its fitted grips, not only the worn one; a body the store cannot fit is named', async () => {
  const V = Buffer.from('fire-vrma');
  const rifle = { ...def, id: 'akm-rifle', components: { weapon: { class: 'ranged' } }, clips: { 'standing-fire': { standard: { clip: 'weapon-akm-rifle-standing-fire', vrma: `${sha(V)}.vrma` } } } };
  const { p } = plugin({ items: [{ ...view('R1'), def: rifle }] });
  const base = p.api;
  const fitted = (b) => ({ status: 'available', handling_version: 1, props: [{ prop: 'akm-rifle', fitted: true, fit_current: true, keep_on: { hand: 'right', placements: { standard: { bone: 'rightHand' } } },
    placements: { 'weapon-akm-rifle-standing-fire': { standard: { bone: 'rightHand', position: [0, 0, 0.1] } } } }],
    clips: { 'standing-fire': { standard: { clip: 'weapon-akm-rifle-standing-fire', fitted_url: `/api/account/items/R1/handling/fit-${b}/weapon-akm-rifle-standing-fire.vrma` } } } });
  p.api = async (m, route, o) => {
    const b = /\/handling\?avatar=fit-([A-Z0-9]+)$/.exec(route)?.[1];
    if (b === 'WORN' || b === 'OTHER') return fitted(b);
    if (b === 'CUSTOM') return { status: 'pending', props: [] };
    return base(m, route, o);
  };
  p.fetchLive = async (url) => ({ status: 200, data: /handling\//.test(url) ? Buffer.from(url) : /download$/.test(url) ? glb : /vrma$/.test(url) ? V : ogg, headers: {} });
  const page = { active: 'a1', avatars: [{ id: 'a1', name: 'Worn', sha256: 'WORN' }, { id: 'a2', name: 'Other', sha256: 'OTHER' }, { id: 'a3', name: 'Same file', sha256: 'WORN' }, { id: 'a4', name: 'Custom', sha256: 'CUSTOM' }], props: [] };
  const ax = [], logs = [];
  p.logger = { ...p.logger, info: (t) => logs.push(t), warn() {}, debug() {} };
  p.items()._caller = async (method, route, body) => { ax.push([method, route, body]); return method === 'GET' ? page : {}; };
  await p.items().sync();
  const sentFor = ax.filter(c => /animations\?name=weapon-akm-rifle-standing-fire&for=/.test(c[1])).map(c => c[1].split('for=')[1]);
  assert.deepEqual(sentFor.sort(), ['OTHER', 'WORN'], 'each fitted body once; a second name for the same file is not fetched twice');
  const attach = JSON.parse(ax.filter(c => c[0] === 'POST' && /props\?name=akm-rifle$/.test(c[1]) && typeof c[2] === 'string').pop()[2]);
  assert.deepEqual(Object.keys(attach.fits).sort(), ['OTHER', 'WORN']);
  assert.ok(logs.some(t => /fitted on 2 of 3 page avatars; no fit for Custom/.test(t)), logs.join('\n'));
});

test('a stats card splits kills by who was killed and lists the specs', () => {
  const card = statsCard({ edition: '#1 of ∞', def: { id: 'akm-rifle', name: 'AKM Rifle', components: { weapon: { class: 'ranged', caliber: '7.62', magazine: 30 } } },
    counters: { kills: 7, hits: 15, assists: 0, deaths: 1, longest_distance_m: 38.886, streak_max: 4, kills_per_target_type: { npc: 7 }, kills_per_game: { 'scrapyard-holdout': 7 } } });
  assert.match(card, /^AKM Rifle #1 of ∞\n/);
  assert.match(card, /Kills: 7 \(7 bots\)/);
  assert.match(card, /Hits 15 · Assists 0 · Deaths 1/);
  assert.match(card, /Longest kill 38.9 m · Best streak 4/);
  assert.match(card, /Kills by game: scrapyard holdout 7/);
  assert.match(card, /Specs: ranged/);
  assert.match(statsCard({ def: { name: 'Pistol' }, counters: {} }), /Kills: 0\n.*Longest kill none/s);
});

test('stats card rows: record, the three kill kinds, then specs; no record is no record', () => {
  const v = { quality: 'standard', stats: { magazine: 30, range_m: 350, zoom: 1, recoil: { pitch_deg: 0.4, yaw_deg: 0.1 } }, def: { components: { weapon: { class: 'ranged' } } },
    counters: { kills: 7, hits: 15, kills_per_target_type: { npc: 7 }, kills_per_game: { 'scrapyard-holdout': 7 }, longest_distance_m: 38.886 } };
  const rows = statsCardRows(v);
  assert.deepEqual(rows.slice(0, 5), [{ label: 'Record' }, { label: 'Kills', value: '7' }, { label: 'Bots', value: '7' }, { label: 'Agents', value: '0' }, { label: 'Players', value: '0' }]);
  assert.ok(rows.some(r => r.label === 'Longest kill' && r.value === '38.9 m'));
  assert.ok(rows.some(r => r.label === 'scrapyard holdout' && r.value === '7'));
  assert.deepEqual(rows.slice(-6), [{ label: 'Specs' }, { label: 'Magazine', value: '30' }, { label: 'Range', value: '350 m' }, { label: 'Zoom', value: '1x' }, { label: 'Recoil', value: '0.4° / 0.1°' }, { label: 'Quality', value: 'standard' }]);
  assert.equal(hasRecord(v), true);
  assert.equal(hasRecord({ counters: { kills: 0, hits: 0 } }), false);
});

test('fightReport: the fight log in a few words (AvatarX 0.4.182)', () => {
  const f = { tally: { agent: { shots: 13, hits: 6, kills: 1 }, owner: { shots: 0, hits: 0, kills: 0 } },
    live: [{ id: 'zombie', title: 'Zombie', hp: 0.8 }], health: 100, attack: null,
    events: [{ seq: 8, kind: 'kill', by: 'agent', npc: 'zombie', headshot: false }] };
  assert.equal(fightReport(f), 'Me: 1 kill, 6 of 13 on target. You: 0 kills. Still up: a Zombie.');
  assert.equal(fightReport({ tally: null, live: [], events: [] }), 'No fight yet since the page loaded.');
  const won = { tally: { agent: { shots: 4, hits: 2, kills: 2 }, owner: { shots: 10, hits: 5, kills: 3 } }, live: [], health: 40, attack: { wave: 2 },
    events: [{ kind: 'kill', by: 'agent', headshot: true }] };
  assert.equal(fightReport(won), "Me: 2 kills, 1 headshot, 2 of 4 on target. You: 3 kills, 5 of 10 on target. All clear. You're at 40 health. Attack mode, wave 2.");
});
