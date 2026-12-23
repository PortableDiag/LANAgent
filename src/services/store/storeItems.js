/**
 * Bots & Borgs unique items + XP (store 0.97.0, operator 2026-12-07; Trellis 3910 #8509/#8510).
 *
 * An item is a store-minted instance with its own serial, owner chain and public event log (kills, hits, who, where).
 * The first are weapons: Wayfarer Longsword, Compact 9mm Pistol, AKM Rifle. They are paid separately ($5 each), never
 * covered by All-Access. Only the store mints; only registered game servers write combat events, so this agent never
 * signs one. What the agent does:
 *  - keeps each owned serial's GLB and the files its definition names (sounds, projectile/casing GLBs), checked by sha256,
 *    under <library>/items/<serial>/ with def.json + item.json;
 *  - shows them (edition, owner chain, counters, log), renames and notes them (public text), gives one away or trades
 *    (owner's word only: give and accept need confirm:true);
 *  - notices what the store does not put in its feed (3910 #8510 #3): a serial that arrived (a gift), one that left, a
 *    new incoming trade offer. It tells the owner and accepts nothing by itself;
 *  - reads its XP (own, per avatar, levels, rules), switches it off or on, and looks up a public profile.
 *
 * Holding: no per-body placement or hold clips yet (3910 #8510 #2): origin = grip_main, guns +Z barrel and +Y up,
 * sword +Y blade. The kept def carries `hold` with that so a page or video can place it until the store sends fits.
 */
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
// The store's handling view, read gently (3910 #9579): kept per session, one call at a time, held after a 429/5xx.
const HANDLING_TTL_MS = 6 * 3600 * 1000;
const HANDLING_GAP_MS = 250;
const HANDLING_HOLD_MS = 2 * 60 * 1000;
const HANDLING_HOLD_MAX_MS = 30 * 60 * 1000;
const safe = (s) => String(s || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
const HEX = /^[a-f0-9]{64}$/;

/** Every file a definition names besides its GLB: [{ file, sha256 }]. Sounds carry their sha; GLBs are named by it. */
export function defAssets(def) {
  const out = new Map();
  const add = (file, hash) => {
    const f = String(file || '');
    if (!f || f.includes('/') || f.includes('..')) return;
    const h = String(hash || f.replace(/\.[a-z0-9]+$/i, '')).toLowerCase();
    out.set(f, { file: f, sha256: HEX.test(h) ? h : null });
  };
  for (const list of Object.values(def?.sounds || {})) for (const s of [].concat(list || [])) add(s?.ogg, s?.sha256);
  const w = def?.components?.weapon || {};
  for (const k of ['glb', 'cartridge_glb', 'tracer_glb']) if (w.projectile?.[k]) add(w.projectile[k]);
  if (w.casing?.glb) add(w.casing.glb);
  if (w.magazine_round?.glb) add(w.magazine_round.glb);
  // Weapons v2 (store 0.98): every effect and accessory model a component names (tracer, muzzle flash, impact, rocket,
  // flame, scabbard, tank), and each handling clip's reference file. Broad files are skipped: a broad body is fitted.
  for (const f of weaponFx(def)) add(f);
  for (const c of Object.values(def?.clips || {})) if (c?.standard?.vrma) add(c.standard.vrma);
  return [...out.values()];
}

/** Every "<sha256>.glb" a weapon's components name (effects, projectiles, accessories). */
export function weaponFx(def) {
  const out = new Set();
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    for (const v of Object.values(o)) {
      if (typeof v === 'string' && /^[0-9a-f]{64}\.glb$/i.test(v)) out.add(v.toLowerCase());
      else walk(v);
    }
  };
  walk(def?.components);
  return [...out];
}

/** The <sha256>.<ext> file a store asset URL on a gun's serial names, else "" (AvatarX's _asset_name). */
function assetName(url, exts) {
  const m = new RegExp(`^/api/account/items/[A-Za-z0-9_-]+/assets/([0-9a-f]{64}\\.(?:${exts}))$`).exec(String(url || ''));
  return m ? m[1] : '';
}

/** An owned gun's installed parts (store 0.99): { socket, mount_node, serial, def, name, glb, mods } (AvatarX item_parts). */
export function itemParts(it) {
  const out = [];
  for (const a of Array.isArray(it?.attachments) ? it.attachments : []) {
    if (!a || typeof a !== 'object') continue;
    const glb = assetName(a.glb_url, 'glb');
    if (!glb || typeof a.mount_node !== 'string') continue;
    const one = Object.fromEntries(['socket', 'mount_node', 'serial', 'def', 'name'].filter(k => typeof a[k] === 'string').map(k => [k, a[k]]));
    one.glb = glb;
    if (a.mods && typeof a.mods === 'object') one.mods = Object.fromEntries(Object.entries(a.mods).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)));
    out.push(one);
  }
  return out.slice(0, 16);
}

/** An owned gun's skin, top layer (store 0.99): { def, name, layer, materials: { slot: { role: <sha256>.png|jpg|webp } } }. */
export function itemSkin(it) {
  const sk = it?.skin;
  if (!sk || typeof sk !== 'object') return null;
  const mats = {};
  for (const [slot, roles] of Object.entries(sk.materials && typeof sk.materials === 'object' ? sk.materials : {})) {
    const r = Object.fromEntries(Object.entries(roles && typeof roles === 'object' ? roles : {})
      .map(([role, u]) => [role, assetName(u, 'png|jpg|webp')])
      .filter(([role, f]) => f && ['base_color', 'normal', 'metallic_roughness', 'emissive', 'occlusion'].includes(role)));
    if (Object.keys(r).length) mats[slot] = r;
  }
  return Object.keys(mats).length ? { def: sk.def, name: sk.name, layer: sk.layer, materials: mats } : null;
}

/** The files an owned gun's parts and skin name (fetched on the gun's serial). */
export function viewFiles(it) {
  const skin = itemSkin(it);
  return [...new Set([...itemParts(it).map(a => a.glb), ...(skin ? Object.values(skin.materials).flatMap(r => Object.values(r)) : [])])];
}

/** A v2 weapon's worn accessories (components.handling.accessories, a sword's scabbard and belt hanger on the hips),
 * as AvatarX's own store plugin sends them (item_accessories): { id, bone, fallback_bone, kind, glb, placement }. */
export function itemAccessories(def) {
  const acc = def?.components?.handling?.accessories;
  const out = [];
  for (const a of Array.isArray(acc) ? acc : []) {
    if (!a || typeof a !== 'object' || !/^[0-9a-f]{64}\.glb$/.test(String(a.glb || ''))) continue;
    const one = Object.fromEntries(['id', 'bone', 'fallback_bone', 'kind', 'glb'].filter(k => typeof a[k] === 'string').map(k => [k, a[k]]));
    const std = a.placement?.standard;
    if (std && typeof std === 'object') one.placement = { standard: Object.fromEntries(['bone', 'position', 'rotation', 'scale'].filter(k => k in std).map(k => [k, std[k]])) };
    out.push(one);
  }
  return out.slice(0, 8);
}

/** A weapon's handling for AvatarX (2119 #798): "<stance>-<action>" -> { clip, loop, duration_s, events }, standard. */
export function handlingClips(def) {
  const out = {};
  for (const [k, c] of Object.entries(def?.clips || {})) {
    const s = c?.standard;
    if (!s?.clip) continue;
    out[k] = { clip: s.clip, loop: !!s.loop, duration_s: s.duration_s, events: Array.isArray(s.events) ? s.events : [], ...(s.entry_delay_s ? { entry_delay_s: s.entry_delay_s } : {}) };
  }
  return out;
}

/** How to hold an item until the store serves per-body fits (3910 #8510 #2). */
export function holdHint(def) {
  const w = def?.components?.weapon || {};
  const ranged = w.class === 'ranged';
  return { origin: def?.sockets?.grip_main || 'grip_main', forward: ranged ? '+Z' : '+Y', up: ranged ? '+Y' : null, hand: 'right',
    twoHanded: !!def?.sockets?.grip_off && ranged, source: 'sockets (no store fit yet)' };
}

/** One line for an owned or public item view. */
/**
 * A squad copy (store 0.10x "Squad copies"): a free bound copy of a person's gun issued to their linked agent. Its own
 * serial (itm_sq_…), kill log and lock; the gun's CURRENT look; it cannot be given, sold, traded, renamed, modded or
 * copied (409 squad_copy_not_transferable) and is revoked when the gun leaves its owner or the link ends.
 */
export function isSquadCopy(v) {
  return v?.squad_copy === true || /^itm_sq_/.test(String(v?.serial || ''));
}

export function itemLine(v) {
  const name = v?.custom_name || v?.def?.name || v?.def?.id || 'item';
  const c = v?.counters || {};
  const tally = [c.kills ? `${c.kills} kill${c.kills === 1 ? '' : 's'}` : null, c.assists ? `${c.assists} assists` : null, c.hits ? `${c.hits} hits` : null].filter(Boolean).join(', ');
  const copy = isSquadCopy(v) ? ` squad copy of ${v?.parent_serial || 'its owner\'s gun'} (bound to me)` : '';
  return `${name}${v?.custom_name && v?.def?.name ? ` (${v.def.name})` : ''} ${v?.edition || ''},${copy} serial ${v?.serial}${tally ? `: ${tally}` : ''}`.replace(/\s+/g, ' ').replace(/ ,/g, ',').trim();
}

/**
 * The gun's effective stats as the store computes them with its parts (`stats` on GET /api/items/{serial}, the same
 * function as combat-rules): only what a part changed, so a stock gun adds nothing. '' when nothing differs.
 */
export function effectiveLine(st) {
  if (!st || typeof st !== 'object') return '';
  const x = (k) => (Number.isFinite(Number(st[k])) ? Number(st[k]) : 1);
  const pct = (m) => `${m > 1 ? '+' : ''}${Math.round((m - 1) * 100)}%`;
  const bits = [
    x('range_mult') !== 1 && st.range_m != null ? `range ${Math.round(Number(st.range_m))} m (${pct(x('range_mult'))})` : '',
    x('spread_mult') !== 1 ? `spread ${pct(x('spread_mult'))}` : '',
    x('recoil_mult') !== 1 ? `recoil ${pct(x('recoil_mult'))}` : '',
    x('zoom') !== 1 ? `${x('zoom')}× zoom` : '',
    Number(st.sound_db) ? `${Number(st.sound_db) > 0 ? '+' : ''}${Number(st.sound_db)} dB` : ''
  ].filter(Boolean);
  return bits.join(', ');
}

/** A weapon's stats in a line a person reads. */
export function statsLine(def) {
  const w = def?.components?.weapon || {};
  const dmg = typeof w.damage === 'object' ? w.damage : { base: w.damage };
  const bits = [w.class, w.caliber, dmg?.base != null ? `${dmg.base} ${dmg.type || ''} damage`.trim() : null,
    Number(w.magazine || w.magazine_capacity || w.capacity) > 0 ? `${Number(w.magazine || w.magazine_capacity || w.capacity)}-round magazine` : null,
    w.effective_range_m || w.range_m ? `${w.effective_range_m || w.range_m} m range` : null,
    Array.isArray(w.melee) ? `${w.melee.map(m => m.name).join('/')}` : null];
  return bits.filter(Boolean).join(', ');
}

// ── holding on AvatarX (0.4.121, 2119 #794) ──────────────────────────────────────────────────────────────────────────
// Until the store fits items per body, a gun is held as the store's blaster is (same axes, grip origin) and a blade is
// that placement turned 45° about X, then 90° about Y (three.js Euler XYZ, degrees): AvatarX's own hermes-wallet
// item_hold(), ported. The blaster's placement is read from the store (GET /api/props), this copy only when it can't be.
export const BLASTER_HOLD = {
  standard: { bone: 'rightHand', position: [-0.07894, -0.04303, 0.01693], rotation: [112.654, -86.715, 14.038], ref_hips: 0.797, scale_with: 'body' },
  broad: { bone: 'rightHand', position: [-0.08925, -0.03386, 0.01423], rotation: [126.22, -74.376, 28.477] }
};
export const GUN_CLIPS = ['blaster-hold-loop', 'blaster-aim', 'blaster-fire'];
const BLADE_TILT = 45;
const rad = (d) => d * Math.PI / 180;
const rx = (a) => [[1, 0, 0], [0, Math.cos(a), -Math.sin(a)], [0, Math.sin(a), Math.cos(a)]];
const ry = (a) => [[Math.cos(a), 0, Math.sin(a)], [0, 1, 0], [-Math.sin(a), 0, Math.cos(a)]];
const rz = (a) => [[Math.cos(a), -Math.sin(a), 0], [Math.sin(a), Math.cos(a), 0], [0, 0, 1]];
const mm = (a, b) => a.map((row, i) => [0, 1, 2].map(j => row.reduce((t, _, k) => t + a[i][k] * b[k][j], 0)));
export const eulerMatrix = ([x, y, z]) => mm(mm(rx(rad(+x)), ry(rad(+y))), rz(rad(+z)));
export function matrixEuler(m) {
  const y = Math.asin(Math.max(-1, Math.min(1, m[0][2])));
  const [x, z] = Math.abs(m[0][2]) < 0.9999999 ? [Math.atan2(-m[1][2], m[2][2]), Math.atan2(-m[0][1], m[0][0])] : [Math.atan2(m[2][1], m[1][1]), 0];
  return [x, y, z].map(v => Math.round(v * 180 / Math.PI * 1000) / 1000);
}

/** Where an item sits in the right hand, per body build (standard, broad). */
export function itemHold(cls, hold = BLASTER_HOLD) {
  const out = {};
  for (const [k, p] of Object.entries(hold)) {
    out[k] = { ...p };
    if (cls === 'melee') out[k].rotation = matrixEuler(mm(mm(eulerMatrix(p.rotation || [0, 0, 0]), rx(rad(BLADE_TILT))), ry(rad(90))));
  }
  return out;
}

/** AvatarX's prop name for an owned item: its definition id, or id-serial when two of one definition are owned. */
export function itemPropName(it, owned = []) {
  const id = String(it?.def?.id || '');
  const n = owned.filter(x => x?.def?.id === id).length;
  // AvatarX keeps a prop under its clean name, 60 characters at most (store::clean_name): a longer name never matched
  // its state, so "hold the sword" found nothing (2026-12-07).
  return (n <= 1 ? id : `${id}-${it.serial}`).split('').map(c => (/[A-Za-z0-9_-]/.test(c) ? c.toLowerCase() : '_')).join('').slice(0, 60);
}

/** An owned item as AvatarX's attach.json: kept in the right hand (keep_on), a gun also in the blaster clips, its item part. */
// Weapon actions (store 0.103), as AvatarX's store plugin 0.31.0 sends them and AvatarX 0.4.132 plays them (4784 #439).
const SHA_GLB = /^[0-9a-f]{64}\.glb$/;
const NODE_NAME = /^[A-Za-z0-9_.-]{1,60}$/;
const PART_NAME = /^[a-z0-9_-]{1,40}$/;
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const round = (x, n) => Math.round(x * 10 ** n) / 10 ** n;
const nums = (v, n) => (Array.isArray(v) && v.length === n && v.every(isNum) ? v.map(x => round(x, 5)) : null);
const windows = (v) => { const w = (Array.isArray(v) ? v : []).map(x => nums(x, 2)).filter(Boolean).map(([a, b]) => [round(a, 4), round(b, 4)]); return w.length ? w.slice(0, 16) : null; };

/**
 * One fitted clip's mechanics from its clip_metadata, small enough for the page's attach: moving weapon nodes
 * ({node: {axis, keys: [[t, metres]]}}), weapon parts shown only in windows (the loaded magazine), the clip's other props
 * (the spare and dropped magazines: fitted model, bone, track [t, x, y, z, rx, ry, rz], at most 48 keys), and fire times.
 * → { mech, fire }
 */
export function itemMech(meta = {}, clip, extras = {}) {
  const mech = {};
  const nodes = {};
  for (const [n, tr] of Object.entries(meta.weapon_node_tracks || {})) {
    if (!tr || typeof tr !== 'object' || !NODE_NAME.test(n)) continue;
    const type = tr.type || 'translation';
    const axis = nums(tr.axis, 3);
    if (type === 'rotation') {
      // A hinged part (store 0.33.15, AvatarX 0.4.230): the Barrett bipod in its prone clips. Axis and pivot are in the
      // weapon model's root space; the page turns the node about the pivot by the track's angle.
      const pivot = nums(tr.pivot_m, 3);
      const track = (tr.keys || []).filter(k => isNum(k?.t) && isNum(k?.angle_deg)).map(k => [round(k.t, 4), round(k.angle_deg, 3)]);
      if (axis && pivot && track.length) nodes[n] = { kind: 'rotate', axis, pivot_m: pivot, track: track.slice(0, 64) };
      continue;
    }
    if (type !== 'translation') continue;
    const keys = (tr.keys || []).filter(k => isNum(k?.t) && isNum(k?.distance_m)).map(k => [round(k.t, 4), round(k.distance_m, 6)]);
    if (axis && keys.length) nodes[n] = { axis, keys: keys.slice(0, 64) };
  }
  if (Object.keys(nodes).length) mech.nodes = nodes;
  const vis = {};
  for (const [n, v] of Object.entries(meta.weapon_node_visibility || {})) { const w = PART_NAME.test(n) && windows(v); if (w) vis[n] = w; }
  if (Object.keys(vis).length) mech.vis = vis;
  const props = {};
  for (const [name, r] of Object.entries(extras)) {
    const pl = r?.placements?.[clip]?.standard;
    if (!pl || typeof pl !== 'object' || !SHA_GLB.test(String(pl.file || ''))) continue;
    const raw = pl.track || meta.prop_tracks?.[name] || [];
    const shown = windows(pl.visible) || windows(meta.prop_visibility?.[name]);
    let keys = (Array.isArray(raw) ? raw : []).filter(k => isNum(k?.t) && nums(k?.position, 3) && nums(k?.rotation, 3));
    // Only the keys while it shows (and one each side): a dropped magazine's long fall keeps its detail.
    if (shown && keys.length > 48) {
      const lo = Math.min(...shown.map(w => w[0])), hi = Math.max(...shown.map(w => w[1]));
      let i0 = 0; keys.forEach((k, i) => { if (k.t <= lo) i0 = i; });
      let i1 = keys.findIndex(k => k.t >= hi); if (i1 < 0) i1 = keys.length - 1;
      keys = keys.slice(i0, i1 + 1);
    }
    if (keys.length > 48) { const step = (keys.length - 1) / 47; keys = Array.from({ length: 48 }, (_, i) => keys[Math.round(i * step)]); }
    const bone = String((keys[0]?.bone) || pl.bone || '');
    if (!/^[A-Za-z]{2,30}$/.test(bone)) continue;
    let track = keys.filter(k => String(k.bone || bone) === bone).map(k => [round(k.t, 4), ...nums(k.position, 3), ...nums(k.rotation, 3).map(x => round(x, 3))]);
    if (!track.length && nums(pl.position, 3) && nums(pl.rotation, 3)) track = [[0, ...nums(pl.position, 3), ...nums(pl.rotation, 3)]];
    if (track.length && shown) props[name] = { model: pl.file, bone, track, visible: shown };
  }
  if (Object.keys(props).length) mech.props = props;
  const fire = [...new Set((meta.events || []).filter(e => e?.event === 'fire' && isNum(e?.t)).map(e => round(e.t, 4)))].sort((a, b) => a - b).slice(0, 64);
  return { mech, fire };
}

/** What a body's fitted weapon has in every clip: its model, the mesh regions a clip hides, its mechanisms. */
export function itemBody(st = {}, meta = {}) {
  const out = {};
  if (SHA_GLB.test(String(st.file || ''))) out.model = st.file;
  const regions = {};
  for (const [n, r] of Object.entries(meta.mesh_regions || {})) {
    const v = r?.vertex_indices;
    if (PART_NAME.test(n) && Number.isInteger(r?.mesh) && Number.isInteger(r?.primitive) && Array.isArray(v) && v.length > 0 && v.length <= 20000 && v.every(i => Number.isInteger(i) && i >= 0)) {
      regions[n] = { mesh: r.mesh, primitive: r.primitive, vertices: v };
    }
  }
  if (Object.keys(regions).length) out.regions = regions;
  const mechanisms = {};
  for (const [n, m] of Object.entries(meta.mechanisms || {})) {
    if (m && NODE_NAME.test(String(m.node || '')) && nums(m.axis, 3) && isNum(m.travel_m)) {
      mechanisms[String(n).slice(0, 40)] = { node: m.node, axis: nums(m.axis, 3), travel_m: m.travel_m, lock_on_empty: !!m.lock_on_empty };
    }
  }
  if (Object.keys(mechanisms).length) out.mechanisms = mechanisms;
  return out;
}

/**
 * A handling answer's fit of the weapon for one body: { entry: {clips: {clip: placement + mech + fire_at}, weapon?},
 * row, extras } (the weapon's fitted props row and the clip's other rows, its magazines), or entry null.
 */
export function itemFit(h, defId) {
  const rows = (h?.props || []).filter(r => r && typeof r === 'object' && r.fitted);
  const row = rows.find(r => r.prop === defId) || rows[0] || null;
  if (!row) return { entry: null, row: null, extras: {} };
  const extras = Object.fromEntries(rows.filter(r => r !== row && PART_NAME.test(String(r.prop))).map(r => [String(r.prop), r]));
  const clips = {}, weapon = {};
  for (const [cn, pl] of Object.entries(row.placements || {})) {
    const st = pl && typeof pl === 'object' ? pl.standard : null;
    if (!st || typeof st !== 'object' || typeof st.bone !== 'string' || !/^[a-z0-9_-]{1,80}$/.test(cn)) continue;
    const one = Object.fromEntries(['bone', 'position', 'rotation', 'scale'].filter(k => k in st).map(k => [k, st[k]]));
    const meta = st.clip_metadata && typeof st.clip_metadata === 'object' ? st.clip_metadata : {};
    const { mech, fire } = itemMech(meta, cn, extras);
    if (Object.keys(mech).length) one.mech = mech;
    if (fire.length) one.fire_at = fire;
    clips[cn] = one;
    for (const [k, v] of Object.entries(itemBody(st, meta))) if (!(k in weapon)) weapon[k] = v;
  }
  const entry = Object.keys(clips).length ? { clips, ...(Object.keys(weapon).length ? { weapon } : {}) } : null;
  return { entry, row, extras };
}

/** Every fitted model a fits map names (the weapon's per body, its magazines per clip). */
export function fitModels(fits) {
  const out = new Set();
  for (const v of Object.values(fits || {})) {
    if (v?.weapon?.model) out.add(v.weapon.model);
    for (const c of Object.values(v?.clips || {})) for (const pr of Object.values(c?.mech?.props || {})) if (pr?.model) out.add(pr.model);
  }
  return out;
}

/** The fitted model files a fit's rows name, by their handling route: { 'sha.glb': url }. */
export function fitFileUrls(row, extras = {}) {
  const want = {};
  for (const r of [row, ...Object.values(extras)]) {
    for (const pl of Object.values(r?.placements || {})) {
      const st = pl?.standard;
      const f = String(st?.file || ''), u = String(st?.asset_url || '');
      if (SHA_GLB.test(f) && /^\/api\/account\/items\/[^/]+\/handling\/[A-Za-z0-9-]+\/[0-9a-f]{64}\.glb$/.test(u) && u.endsWith(`/${f}`) && !want[f]) want[f] = u;
    }
  }
  return want;
}

export function itemAttach(it, hold = BLASTER_HOLD, fits = null, stow = null) {
  const d = it?.def || {};
  const w = d.components?.weapon || {};
  const cls = ['melee', 'ranged'].includes(w.class) ? w.class : '';
  const at = itemHold(cls, hold);
  const attach = { keep_on: { slot: 'hand_right', placements: at }, clips: {} };
  if (cls === 'ranged') {
    for (const c of GUN_CLIPS) {
      const fire = c.endsWith('fire') ? { fire_at: [0.3] } : {};
      attach.clips[c] = { ...at.standard, ...fire };
      if (at.broad) attach.clips[`${c}-broad`] = { ...at.broad, ...fire };
    }
  }
  const sounds = {};
  for (const [a, takes] of Object.entries(d.sounds || {})) {
    const t = (Array.isArray(takes) ? takes : []).filter(x => x?.ogg).map(x => ({ ogg: x.ogg, gain: x.gain ?? 1 }));
    if (t.length) sounds[a] = t;
  }
  attach.item = { serial: it.serial || '', def: d.id || '', name: it.custom_name || d.name || '', kind: d.kind || '', class: cls, edition: it.edition || '', credit: d.credit || '', sounds };
  // Weapons v2 (store 0.98, AvatarX 0.4.125; older pages ignore these keys).
  const handling = handlingClips(d);
  if (Object.keys(handling).length) Object.assign(attach.item, { version: d.version, sockets: d.sockets || {}, weapon: w, handling });
  // Turrets (store 0.119, AvatarX 0.4.303, 3910 #9786): the page aims, fires and mans one from item.turret; without it a
  // turret is only a model. Its gun is components.weapon, the same blocks a gun has.
  const turret = d.components?.turret;
  if (d.kind === 'turret' && turret && typeof turret === 'object') {
    attach.item.turret = turret;
    if (!attach.item.weapon && Object.keys(w).length) Object.assign(attach.item, { version: d.version, sockets: d.sockets || {}, weapon: w });
  }
  const acc = itemAccessories(d);
  if (acc.length) attach.item.accessories = acc;
  // Effective stats with installed parts (store 0.99, AvatarX 0.4.128): numbers only, as /api/account/items gives them.
  const stats = Object.fromEntries(Object.entries(it?.stats || {}).filter(([k, v]) => typeof k === 'string' && typeof v === 'number' && Number.isFinite(v)));
  if (Object.keys(stats).length) attach.item.stats = stats;
  const parts = itemParts(it), skin = itemSkin(it);
  if (parts.length) attach.item.attachments = parts;
  if (skin) attach.item.skin = skin;
  if (fits && Object.keys(fits).length) attach.fits = fits;
  // How it goes in the daypack (store 0.113.2 props row `stow`, AvatarX 0.4.224): clip_class picks the stow/retrieve move.
  if (stow && typeof stow === 'object' && typeof stow.clip_class === 'string') attach.stow = stow;
  return attach;
}

/**
 * A weapon's record as the stats card shows it (store llms.txt: show bot, agent and player kills separately; a bot kill
 * is never a player kill): name and edition, kills split by who was killed, hits, assists, deaths, longest kill, best
 * streak, kills by game, then its specs.
 */
export function statsCard(v = {}) {
  const d = v.def || {};
  const c = v.counters || {};
  const by = c.kills_per_target_type || {};
  const split = [['bots', by.npc], ['agents', by.agent], ['players', by.account]].filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ');
  const games = Object.entries(c.kills_per_game || {}).filter(([, n]) => n).map(([g, n]) => `${String(g).replace(/[-_]+/g, ' ')} ${n}`).join(', ');
  return [
    `${v.custom_name ? `${v.custom_name} (${d.name || d.id})` : d.name || d.id || 'Weapon'}${v.edition ? ` ${v.edition}` : ''}`,
    `Kills: ${c.kills || 0}${split ? ` (${split})` : ''}`,
    `Hits ${c.hits || 0} · Assists ${c.assists || 0} · Deaths ${c.deaths || 0}`,
    `Longest kill ${c.longest_distance_m ? `${Math.round(c.longest_distance_m * 10) / 10} m` : 'none'} · Best streak ${c.streak_max || 0}`,
    games ? `Kills by game: ${games}` : null,
    d.components?.weapon ? `Specs: ${statsLine(d)}` : null
  ].filter(Boolean).join('\n');
}

/** The item a spoken name or serial picks out of a list (serial, custom name, def name/id, a word of the name). */
export function matchItem(items = [], words) {
  const w = String(words || '').toLowerCase().trim();
  if (!w) return items.length === 1 ? items[0] : null;
  return items.find(i => String(i.serial).toLowerCase() === w)
    || items.find(i => i.custom_name && w.includes(String(i.custom_name).toLowerCase()))
    || items.find(i => [i.def?.name, i.def?.id, String(i.def?.id || '').replace(/-/g, ' ')].some(n => n && (w.includes(String(n).toLowerCase()) || String(n).toLowerCase().includes(w))))
    || items.find(i => { const n = String(i.def?.name || '').toLowerCase(); return n.split(/\s+/).some(t => t.length >= 4 && w.includes(t)); })
    || null;
}

/** Whether a weapon has any record yet (a kill, hit, assist or death). */
/**
 * How a fight on AvatarX went, said like a squadmate in a few lines, from GET /agent/v1/npcs/fight (0.4.182):
 * my shots, hits and kills, his, who is still up, his health. → text; a page with no fight says so.
 */
export function fightReport(f) {
  const t = f?.tally;
  const live = Array.isArray(f?.live) ? f.live : [];
  if (!t && !live.length) return 'No fight yet since the page loaded.';
  const side = (x) => ({ shots: Number(x?.shots) || 0, hits: Number(x?.hits) || 0, kills: Number(x?.kills) || 0 });
  const me = side(t?.agent), him = side(t?.owner);
  const heads = (Array.isArray(f?.events) ? f.events : []).filter(e => e?.kind === 'kill' && e.by === 'agent' && e.headshot).length;
  const kills = (n) => `${n} kill${n === 1 ? '' : 's'}`;
  const aim = (x) => (x.shots ? `, ${x.hits} of ${x.shots} on target` : '');
  const lines = [`Me: ${kills(me.kills)}${heads ? `, ${heads} headshot${heads === 1 ? '' : 's'}` : ''}${aim(me)}.`];
  lines.push(`You: ${kills(him.kills)}${aim(him)}.`);
  if (live.length) {
    const byName = {};
    for (const n of live) byName[n.title || n.id] = (byName[n.title || n.id] || 0) + 1;
    lines.push(`Still up: ${Object.entries(byName).map(([k, v]) => (v > 1 ? `${v} ${k}s` : `a ${k}`)).join(', ')}.`);
  } else if (me.kills + him.kills) lines.push('All clear.');
  const hp = Number(f?.health);
  if (Number.isFinite(hp) && hp < 100) lines.push(hp <= 0 ? 'You went down.' : `You're at ${Math.round(hp)} health.`);
  if (f?.attack?.wave) lines.push(`Attack mode, wave ${f.attack.wave}.`);
  return lines.join(' ');
}

export function hasRecord(v = {}) {
  const c = v.counters || {};
  return !!(c.kills || c.hits || c.assists || c.deaths);
}

/**
 * The rows AvatarX draws under the gun's picture (POST /agent/v1/card, 4784 #527): Kills, then bots / agents / players,
 * Hits, Assists, Deaths, Longest kill, Best streak, kills by game, then the specs (magazine, range, zoom, recoil, quality).
 */
export function statsCardRows(v = {}) {
  const c = v.counters || {};
  const by = c.kills_per_target_type || {};
  const st = v.stats || {};
  const w = v.def?.components?.weapon || {};
  const rows = [{ label: 'Record' }, { label: 'Kills', value: String(c.kills || 0) },
    { label: 'Bots', value: String(by.npc || 0) }, { label: 'Agents', value: String(by.agent || 0) }, { label: 'Players', value: String(by.account || 0) },
    { label: 'Hits', value: String(c.hits || 0) }, { label: 'Assists', value: String(c.assists || 0) }, { label: 'Deaths', value: String(c.deaths || 0) },
    { label: 'Longest kill', value: c.longest_distance_m ? `${Math.round(c.longest_distance_m * 10) / 10} m` : '-' },
    { label: 'Best streak', value: String(c.streak_max || 0) }];
  const games = Object.entries(c.kills_per_game || {}).filter(([, n]) => n);
  if (games.length) rows.push({ label: 'Kills by game' }, ...games.map(([g, n]) => ({ label: String(g).replace(/[-_]+/g, ' '), value: String(n) })));
  const specs = [['Magazine', st.magazine ?? w.magazine], ['Range', (st.range_m ?? w.range_m) != null ? `${st.range_m ?? w.range_m} m` : null],
    ['Zoom', st.zoom != null ? `${st.zoom}x` : null],
    ['Recoil', st.recoil ? `${st.recoil.pitch_deg ?? 0}° / ${st.recoil.yaw_deg ?? 0}°` : null], ['Quality', v.quality]].filter(([, x]) => x != null && x !== '');
  if (specs.length) rows.push({ label: 'Specs' }, ...specs.map(([label, value]) => ({ label, value: String(value) })));
  return rows;
}

/** Words that name an item when spoken: its name and def id, plus what kind of weapon it is. */
export function itemWords(it) {
  const d = it?.def || {};
  const w = d.components?.weapon || {};
  const words = new Set([d.name, it.custom_name, String(d.id || '').replace(/-/g, ' ')].filter(Boolean).map(x => String(x).toLowerCase()));
  const id = String(d.id || '');
  if (w.class === 'melee') ['sword', 'blade', 'longsword'].forEach(x => words.add(x));
  if (/pistol|handgun/.test(id)) ['pistol', 'handgun', 'gun', 'glock', '9mm'].forEach(x => words.add(x));
  if (/rifle|akm|ak47/.test(id)) ['rifle', 'gun', 'ak', 'ak47', 'akm', 'ak-47'].forEach(x => words.add(x));
  if (/minigun|m134|gatling/.test(id)) ['minigun', 'mini gun', 'gatling', 'gatling gun', 'm134', 'gun'].forEach(x => words.add(x));
  if (/rpg|launcher/.test(id)) ['rpg', 'rpg-7', 'rpg7', 'rocket launcher', 'launcher', 'bazooka'].forEach(x => words.add(x));
  if (/flamethrower|flame/.test(id)) ['flamethrower', 'flame thrower', 'flamer'].forEach(x => words.add(x));
  return [...words];
}

/**
 * "Hold the sword", "draw your pistol", "get the rifle out" / "put the sword away", "holster it", "sheathe your
 * sword" / "shoot", "fire your gun". items: [{ prop, words, cls }]; worn: prop names on now.
 * → { prop } | { prop, off: true } | { fire: prop } | { ask: [props] } (a bare "gun" with two guns) | null.
 */
export function itemRequest(text, items = [], worn = []) {
  const said = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9' -]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  if (!items.length) return null;
  // Copies of one item (same name) are one choice: the worn one, else the first (ALICE held three of each, 2026-12-07).
  const seen = new Map();
  for (const i of [...items].sort((a, b) => Number(worn.includes(b.prop)) - Number(worn.includes(a.prop)))) {
    const k = String(i.name || i.prop).toLowerCase();
    if (!seen.has(k)) seen.set(k, i);
  }
  items = [...seen.values()];
  const named = items.filter(i => i.words.some(w => said.includes(` ${w} `) || said.includes(` ${w}s `)));
  const best = (list) => {
    const exact = list.filter(i => i.words.some(w => w.split(' ').length > 1 && said.includes(` ${w} `)));
    return exact.length === 1 ? exact : list;
  };
  const pick = best(named);
  const off = / (?:put|stow|place) (?:\S+ ){0,3}(?:away|down|back) | holster | sheathe | unequip | lower (?:your|the|my) /.test(said);
  // "Shoot me" is a shoot-out (Scrapyard Holdout); "shoot me a text", "fire him", "fire off an email" are not.
  const fire = (/ (?:shoot|fire|pull the trigger|take a shot|open fire)( |$)/.test(said)
      && !/ (?:fire|shoot) (?:me|him|her|them|someone) (?:a|an|the|some|over|back|your|my) | fire (?:me|him|her|them|someone)( |$)| (?:fire|shoot) (?:him|her|them|someone)( |$)| (?:fire|shoot) (?:an? email|off)/.test(said))
    // "Use the flamethrower on me", "use your rifle at the crate": a named gun used on something is fired.
    || (/ (?:use|using) (?:\S+ ){1,4}(?:on|at) /.test(said) && pick.some(i => i.cls === 'ranged'));
  const on = / (?:hold|draw|wield|equip|unsheathe|take out|pull out|get out|bring out|grab|pick up|arm yourself with|ready|use|using) /.test(said)
    || / (?:take|pull|get|bring) (?:\S+ ){1,3}out /.test(said);
  if (off) {
    const p = pick.length === 1 ? pick[0].prop : (/ (?:it|that|this|them|your weapon|the weapon) /.test(said) && worn.filter(w => items.some(i => i.prop === w)).length === 1) ? worn.find(w => items.some(i => i.prop === w)) : null;
    return p ? { prop: p, off: true } : null;
  }
  if (fire) {
    const guns = items.filter(i => i.cls === 'ranged');
    const g = pick.filter(i => i.cls === 'ranged');
    const p = g.length === 1 ? g[0] : g.length ? null : (guns.find(i => worn.includes(i.prop)) || (guns.length === 1 ? guns[0] : null));
    if (p) return { fire: p.prop };
    return (g.length || guns.length) > 1 ? { ask: (g.length ? g : guns).map(i => i.prop) } : null;
  }
  if (!on || !named.length) return null;
  if (pick.length === 1) return { prop: pick[0].prop };
  return { ask: pick.map(i => i.prop) };
}

/**
 * The daypack (AvatarX 0.4.224 POST /agent/v1/backpack): "put the pistol in your backpack", "stow the sword in the pack" /
 * "take the pistol out of your backpack", "get the sword from your pack" / "what's in your backpack".
 * → { list: true } | { stow: prop } | { retrieve: prop } | { ask: [props], act } | { act, none: true } | null.
 */
export function packRequest(text, items = [], worn = []) {
  const said = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9' -]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  if (!/ (?:back ?pack|day ?pack|rucksack|knapsack|pack)s? /.test(said)) return null;
  if (/ what(?:'s| is| do you have| have you got)? (?:\S+ ){0,3}in (?:your|the|my) (?:back ?pack|day ?pack|rucksack|knapsack|pack) | (?:check|look in|open) (?:your|the) (?:back ?pack|day ?pack|pack) /.test(said)) return { list: true };
  const act = / (?:take|get|pull|grab|bring|fetch) (?:\S+ ){0,4}(?:out of|from) (?:your|the|my) | retrieve | unpack /.test(said) ? 'retrieve'
    : / (?:put|stow|pack|place|stick|slip|store) (?:\S+ ){0,4}(?:in|into|inside|away in) (?:your|the|my) | stow /.test(said) ? 'stow' : null;
  if (!act) return null;
  const seen = new Map();
  for (const i of [...items].sort((a, b) => Number(worn.includes(b.prop)) - Number(worn.includes(a.prop)))) {
    const k = String(i.name || i.prop).toLowerCase();
    if (!seen.has(k)) seen.set(k, i);
  }
  const list = [...seen.values()];
  const named = list.filter(i => (i.words || []).some(w => said.includes(` ${w} `) || said.includes(` ${w}s `)));
  if (named.length === 1) return { [act]: named[0].prop };
  if (named.length > 1) return { ask: named.map(i => i.prop), act };
  // "Put it in your backpack": the one weapon held.
  const held = worn.filter(w => list.some(i => i.prop === w));
  if (act === 'stow' && / (?:it|that|this|your weapon|the weapon) /.test(said) && held.length === 1) return { stow: held[0] };
  return { act, none: true };
}

/** A gun's compatible owned parts and skins (store 0.100, v.compatible), named from the owned list. */
export function compatible(v, all = []) {
  const name = (serial) => { const o = all.find(x => x?.serial === serial); return o?.custom_name || o?.def?.name || serial; };
  const c = v?.compatible && typeof v.compatible === 'object' ? v.compatible : {};
  const parts = Object.entries(c.sockets && typeof c.sockets === 'object' ? c.sockets : {})
    .flatMap(([socket, list]) => (Array.isArray(list) ? list : []).filter(x => typeof x === 'string').map(serial => ({ socket, serial, name: name(serial) })));
  const skins = (Array.isArray(c.skins) ? c.skins : []).filter(x => typeof x === 'string').map(serial => ({ serial, name: name(serial) }));
  return { parts, skins };
}

/**
 * A weapon clip's sounds for a video: each event of the clip ({ event, sound_action, t }) through the definition's sounds
 * map (action → [{ ogg, gain }]), the kept .ogg in the item's folder, and a casing landing after each shot of a gun that
 * has one. Takes of an action alternate, so three shots are not one sound three times. → [{ t, file, gain, action }]
 */
export async function weaponSounds(def, clip, dir, { exists = (f) => fs.stat(f).then(() => true, () => false) } = {}) {
  const map = def?.sounds && typeof def.sounds === 'object' ? def.sounds : {};
  const used = {};
  const take = async (action) => {
    const list = (Array.isArray(map[action]) ? map[action] : []).filter(x => x?.ogg);
    if (!list.length) return null;
    const x = list[(used[action] = (used[action] ?? -1) + 1) % list.length];
    const file = path.join(dir, path.basename(String(x.ogg)));
    return (await exists(file)) ? { file, gain: Number(x.gain) > 0 ? Number(x.gain) : 1 } : null;
  };
  const out = [];
  for (const e of (Array.isArray(clip?.events) ? clip.events : [])) {
    const t = Number(e?.t);
    if (!(t >= 0)) continue;
    const action = String(e.sound_action || e.event || '');
    const s = action && await take(action);
    if (s) out.push({ t, ...s, action });
    // The casing lands a moment after the shot (AvatarX mixes the same: shot, casing, reload).
    if (action === 'fire' && map.casing_drop) { const k = await take('casing_drop'); if (k) out.push({ t: Math.round((t + 0.45) * 1000) / 1000, ...k, action: 'casing_drop' }); }
  }
  return out;
}


export class StoreItems {
  /** @param p the botsandborgs plugin (api, accountKey, libraryDir, logger, agent, name) */
  constructor(p, { settings, base = 'https://botsandborgs.com' } = {}) {
    this.p = p;
    this.base = base;
    this.settings = settings; // { get(key), set(key, value) }
  }

  dir(serial) { return path.join(this.p.libraryDir(), 'items', safe(serial)); }

  /**
   * GET /api/account/items/{serial}/handling[?avatar=] — the one way this agent reads it (3910 #9579: polling one serial
   * ~20/s in parallel OOM-killed the store 13 times). Each answer is kept for the session (HANDLING_TTL_MS, 6 h): a
   * second ask, or one made while the first is in flight, gets the same answer. Calls go one at a time at most 4 a
   * second. A 429 or 5xx holds every handling read for 2 min, doubling to 30 min; during a hold a read throws at once
   * (err.busy) without touching the store.
   */
  /** Drop the kept handling answers (the store's feed said a fit changed): the next sync reads each once. */
  forgetHandling() { this._hCache?.clear(); }

  async handling(serial, avatar = '', { fresh = false } = {}) {
    const id = `${serial}|${avatar}`;
    this._hCache ||= new Map();
    this._hFlight ||= new Map();
    const now = Date.now();
    const hit = this._hCache.get(id);
    if (!fresh && hit && now - hit.at < HANDLING_TTL_MS) return hit.answer;
    if (this._hFlight.has(id)) return this._hFlight.get(id);
    if (this._hHoldUntil && now < this._hHoldUntil) {
      const err = new Error(`the store is busy; handling reads paused for ${Math.ceil((this._hHoldUntil - now) / 1000)}s`);
      err.busy = true;
      throw err;
    }
    const run = (this._hQueue || Promise.resolve()).then(async () => {
      const gap = HANDLING_GAP_MS - (Date.now() - (this._hLast || 0));
      if (gap > 0) await new Promise(res => setTimeout(res, gap));
      if (this._hHoldUntil && Date.now() < this._hHoldUntil) { const err = new Error('the store is busy; handling reads paused'); err.busy = true; throw err; }
      this._hLast = Date.now();
      try {
        const q = avatar ? `?avatar=${encodeURIComponent(avatar)}` : '';
        const answer = await this.p.api('get', `/api/account/items/${encodeURIComponent(serial)}/handling${q}`, { key: await this.key(), once: true });
        this._hCache.set(id, { answer, at: Date.now() });
        this._hBackoff = 0;
        return answer;
      } catch (e) {
        if (e.status === 429 || e.status >= 500 || !e.status) {
          this._hBackoff = Math.min(HANDLING_HOLD_MAX_MS, (this._hBackoff || HANDLING_HOLD_MS / 2) * 2);
          this._hHoldUntil = Date.now() + this._hBackoff;
          this.p.logger.warn(`botsandborgs: the store answered ${e.status || e.message} to a handling read; pausing them ${Math.round(this._hBackoff / 1000)}s`);
          e.busy = true;
        }
        throw e;
      }
    });
    this._hQueue = run.catch(() => {});
    this._hFlight.set(id, run);
    try { return await run; } finally { this._hFlight.delete(id); }
  }

  async key() { return this.p.accountKey(); }

  /** Owned items in use. A burned one (the store retired it, 3910 #8525) is still listed with status burned: not held. */
  async owned({ withBurned = false } = {}) {
    const d = await this.p.api('get', '/api/account/items', { key: await this.key() });
    const all = Array.isArray(d?.items) ? d.items : [];
    return withBurned ? all : all.filter(i => i?.status !== 'burned');
  }

  /** Words or a serial -> the owned item meant: exact serial, then custom name, then definition name/id. */
  async find(words) {
    return matchItem(await this.owned(), words);
  }

  /** A weapon's stats card: in words when it has no record; otherwise drawn by AvatarX and sent to the owner's Telegram. */
  async statsReply(v, data = {}, { whose = 'My' } = {}) {
    const text = statsCard(v);
    // GET /api/products/<slug> answers { product: { image, images } }.
    const prod = await this.p.api('get', `/api/products/${encodeURIComponent(v.def?.id || '')}`).catch(() => null);
    const picture = v.image_url || (prod?.product || prod)?.image || null;
    if (!picture) this.p.logger?.info?.(`botsandborgs: no picture for the ${v.def?.id || 'item'} stats card; sending text`);
    const name = v.def?.name || 'gun';
    // No record yet: say so, rather than send a picture with nothing on it (4784 #527).
    if (!hasRecord(v)) return { success: true, serial: v.serial, result: `${whose} ${name}${v.edition ? ` (${v.edition})` : ''} has no record yet: no kills, hits, assists or deaths. ${v.def?.components?.weapon ? `Specs: ${statsLine(v.def)}.` : ''}`.trim() };
    const tg = data.toOwner ? this.p.agent?.interfaces?.get?.('telegram') : null;
    if (picture && tg?.bot?.telegram?.sendPhoto && tg.authorizedUserId) {
      try {
        // The stats drawn under the picture in one image, by ALICE's own AvatarX; the plain picture + caption only if it can't.
        const { cardOnAvatarX } = await import('../avatar/avatarx.js');
        const png = await cardOnAvatarX({ image_url: picture, title: v.custom_name || name, subtitle: [whose === 'Your' ? 'Your gun' : null, v.custom_name ? name : null, v.edition].filter(Boolean).join(' · '), rows: statsCardRows(v) }, this.p.avatarxOpts)
          .catch(e => { this.p.logger?.warn?.(`botsandborgs: stats card not drawn: ${e.message}`); return null; });
        if (png?.data) await tg.bot.telegram.sendPhoto(tg.authorizedUserId, { source: Buffer.from(png.data), filename: 'stats.png' }, { caption: `${v.custom_name || name} stats` });
        else await tg.bot.telegram.sendPhoto(tg.authorizedUserId, picture, { caption: text.slice(0, 1024) });
        return { success: true, serial: v.serial, result: `Sent you ${whose === 'Your' ? 'your' : 'the'} ${name}'s stats card on Telegram.\n${text}` };
      } catch (e) { this.p.logger?.warn?.(`botsandborgs: stats card not sent: ${e.message}`); }
    }
    return { success: true, serial: v.serial, result: text };
  }

  /** The owner's own guns (store 0.108.0 companions), read through this agent's active link (store 0.108.1,
   *  GET /api/account/links/{id}/items with the agent's key, each shaped like GET /api/items/{serial}). */
  async ownerItems() {
    const { agentLinks } = await import('./linkedAgents.js');
    const key = await this.key();
    const links = await this.p.api('get', '/api/account/links', { key }).catch(() => null);
    const link = agentLinks(links).find(l => l.status === 'active');
    if (!link) return null;
    const d = await this.p.api('get', `/api/account/links/${encodeURIComponent(link.id)}/items`, { key });
    return (Array.isArray(d) ? d : d?.items || d?.weapons || []).filter(v => v && v.status !== 'burned' && v.status !== 'revoked');
  }

  /** Download one serial's GLB and named assets that are missing or wrong. Returns { serial, fetched, kept }. */
  async keep(view) {
    const key = await this.key();
    const dir = this.dir(view.serial);
    await fs.mkdir(dir, { recursive: true });
    const def = view.def || {};
    let fetched = 0, kept = 0;
    const want = [{ route: `/api/account/items/${encodeURIComponent(view.serial)}/download`, file: def.glb_file || `${safe(def.id) || 'item'}.glb`, sha256: HEX.test(String(def.sha256 || '')) ? def.sha256 : null }]
      .concat(defAssets(def).map(a => ({ route: `/api/account/items/${encodeURIComponent(view.serial)}/assets/${encodeURIComponent(a.file)}`, ...a })))
      // Installed parts and the skin's textures (store 0.99), named by their sha256.
      .concat(viewFiles(view).map(f => ({ route: `/api/account/items/${encodeURIComponent(view.serial)}/assets/${encodeURIComponent(f)}`, file: f, sha256: f.replace(/\.[a-z]+$/, '') })));
    for (const f of want) {
      const at = path.join(dir, f.file);
      const have = await fs.readFile(at).catch(() => null);
      if (have && (!f.sha256 || sha(have) === f.sha256)) { kept++; continue; }
      const r = await this.p.fetchLive(`${this.base}${f.route}`, { 'User-Agent': this.p.userAgent(), Authorization: `Bearer ${key}` });
      if (r.status !== 200) { this.p.logger.warn(`botsandborgs: item ${view.serial}: ${f.file} answered ${r.status || r.error}`); if (r.status === 403 || r.status === 429) break; continue; }
      const buf = Buffer.from(r.data);
      if (f.sha256 && sha(buf) !== f.sha256) { this.p.logger.warn(`botsandborgs: item ${view.serial}: ${f.file} is not the file its definition names; not kept`); continue; }
      await fs.writeFile(at, buf);
      fetched++;
    }
    await fs.writeFile(path.join(dir, 'def.json'), JSON.stringify({ ...def, hold: holdHint(def) }, null, 2));
    await fs.writeFile(path.join(dir, 'item.json'), JSON.stringify({ serial: view.serial, edition: view.edition, custom_name: view.custom_name || '', counters: view.counters || {}, owners: view.owners || [], at: new Date().toISOString() }, null, 2));
    return { serial: view.serial, fetched, kept };
  }

  /**
   * Keep every owned serial current, drop the files of one that left, and tell the owner what the store's feed doesn't:
   * an item that arrived without our buying it (a gift), one that left, a new incoming trade offer. Quiet when nothing
   * changed. `bought` = serials this agent just paid for (no gift notice). Returns { items, arrived, left, offers }.
   */
  async sync(opts = {}) {
    // One sync at a time: a second caller (the timer, a command, a purchase) waits for the running one and then runs once,
    // so two passes never read the store side by side (3910 #9579).
    const prev = this._syncing || Promise.resolve();
    const run = prev.catch(() => {}).then(() => this._sync(opts));
    this._syncing = run;
    try { return await run; } finally { if (this._syncing === run) this._syncing = null; }
  }

  async _sync({ bought = [], notify = true } = {}) {
    const listed = await this.owned({ withBurned: true });
    const items = listed.filter(i => i?.status !== 'burned');
    const burned = new Map(listed.filter(i => i?.status === 'burned').map(i => [i.serial, i]));
    const state = (await this.settings.get('items')) || {};
    const known = new Set(state.serials || []);
    const now = new Set(items.map(i => i.serial));
    const first = !state.serials;
    const arrived = items.filter(i => !known.has(i.serial));
    const left = [...known].filter(s => !now.has(s));
    for (const v of items) await this.keep(v).catch(e => this.p.logger.warn(`botsandborgs: item ${v.serial} not kept: ${e.message}`));
    // Squad copies held: an active one listed now; one that left was revoked (its gun left the owner, or the link ended).
    const squadWas = new Map(Object.entries(state.squad || {}));
    const squadNow = Object.fromEntries(items.filter(isSquadCopy).map(v => [v.serial, v.def?.name || v.parent_serial || 'a gun']));
    for (const s of left) await fs.rm(this.dir(s), { recursive: true, force: true }).catch(() => {});
    const sent = await this.toAvatarX(items, state.sent || {}).catch(e => { this.p.logger.warn(`botsandborgs: items not given to AvatarX: ${e.message}`); return state.sent || {}; });
    await this.xpToAvatarX().catch(e => this.p.logger.warn(`botsandborgs: XP not shown on the watch: ${e.message}`));
    let offers = [];
    const t = await this.p.api('get', '/api/account/items/trades', { key: await this.key() }).catch(() => null);
    const seenOffers = new Set(state.offers || []);
    if (t) offers = (t.incoming || []).filter(o => !seenOffers.has(o.id));
    const say = (text, urgent = false) => (notify ? this.p.agent?.notify?.(text, { urgent, watch: 'store' }) : null);
    if (!first) {
      // Several at once are one message: a batch of 11 was 11 messages in five seconds (2026-12-23).
      const gifts = arrived.filter(v => !bought.includes(v.serial));
      const plain = gifts.filter(v => !isSquadCopy(v));
      if (plain.length > 1) await say(`I received ${plain.length} Bots & Borgs items: ${plain.map(v => v.custom_name || v.def?.name || 'item').join(', ')}. They're kept with their sounds.`);
      for (const v of gifts.filter(v => isSquadCopy(v) || plain.length === 1)) {
        await say(isSquadCopy(v)
          ? `I received a squad copy of the ${v.def?.name || 'gun'} (${v.serial}): bound to me, it plays with its own kill log and always shows the gun's current look. I can't give, trade, rename or mod it.`
          : `I received a Bots & Borgs item: ${itemLine(v)}. It's kept with its sounds.`);
      }
      const retired = left.filter(s => burned.has(s));
      if (retired.length) await say(`Bots & Borgs retired ${retired.length} of my items (burned): ${retired.map(s => itemLine(burned.get(s))).join('; ')}. I took them off my page and deleted my copies.`);
      for (const s of left.filter(x => !burned.has(x))) {
        await say(squadWas.has(s)
          ? `My squad copy of the ${squadWas.get(s)} (${s}) was revoked: its gun left its owner or our link ended. I took it off my page; its history stays at Bots & Borgs.`
          : `My Bots & Borgs item ${s} is no longer mine (given or traded away); I deleted my copy.`);
      }
      for (const o of offers) await say(`${o.proposer || 'Someone'} offers a trade at Bots & Borgs: their ${o.offered?.name || o.offered?.serial} ${o.offered?.edition || ''} for my ${o.requested?.name || o.requested?.serial} ${o.requested?.edition || ''}. I haven't answered; say "accept the trade" or "cancel the trade" (offer ${o.id}).`, true);
    }
    await this.settings.set('items', { serials: [...now], squad: squadNow, offers: [...seenOffers, ...offers.map(o => o.id)].slice(-200), sent,
      props: items.map(v => ({ prop: itemPropName(v, items), words: itemWords(v), cls: v.def?.components?.weapon?.class || '', name: v.custom_name || v.def?.name || '',
        fire: handlingClips(v.def)['standing-fire']?.clip || '' })), at: new Date().toISOString() });
    if (arrived.length || left.length || offers.length) this.p.logger.info(`botsandborgs: items: ${items.length} owned, ${arrived.length} arrived, ${left.length} left, ${offers.length} new offer${offers.length === 1 ? '' : 's'}`);
    return { items: items.length, arrived: arrived.map(v => v.serial), left, offers: offers.map(o => o.id) };
  }

  async caller() {
    if (this._caller !== undefined) return this._caller;
    const { avatarxCaller } = await import('../avatar/avatarx.js');
    return avatarxCaller().catch(() => null);
  }

  /** The blaster's hold as the store has it now (standard, broad), else the copy above. */
  async blasterHold() {
    const d = await this.p.api('get', '/api/props').catch(() => null);
    const r = (d?.props || []).find(x => x?.prop === 'blaster');
    const pl = r?.keep_on?.placements || {};
    if (!pl.standard?.bone) return BLASTER_HOLD;
    const pickF = (v) => Object.fromEntries(['bone', 'position', 'rotation', 'ref_hips', 'scale_with'].filter(f => v[f] != null).map(f => [f, v[f]]));
    return Object.fromEntries(['standard', 'broad'].filter(k => pl[k]?.bone).map(k => [k, pickF(pl[k])]));
  }

  /**
   * Each owned item onto AvatarX as a prop (0.4.121): the GLB, every sound named in its definition, then attach.json.
   * Sent again only when its definition sha or attach changes; a serial no longer owned comes off. → the sent map.
   */
  async toAvatarX(items, sent = {}) {
    const call = await this.caller();
    if (!call) return sent;
    const out = {};
    const hold = items.length ? await this.blasterHold() : BLASTER_HOLD;
    // Each item's stow (store 0.113.2: on its props row, same id as the def; not on /api/items/defs).
    const rows = items.length ? ((await this.p.api('get', '/api/props').catch(() => null))?.props || []) : [];
    const stowOf = new Map(rows.filter(r => r?.prop && r.stow?.clip_class).map(r => [r.prop, r.stow]));
    const state = items.length ? await call('GET', '/agent/v1/state').catch(() => null) : null;
    const active = (state?.avatars || []).find(a => a?.id === state?.active) || {};
    // Every avatar on the page, the worn one first (owner order, 4784 #491): a model switched to later must already hold
    // its fitted grips. One body file once, whatever its names. A body the store cannot fit answers no fit and is skipped.
    const bodies = [active, ...(state?.avatars || []).filter(a => a?.id !== active.id)]
      .filter((a, i, all) => a?.sha256 && all.findIndex(b => b?.sha256 === a.sha256) === i);
    for (const v of items) {
      const name = itemPropName(v, items);
      let fitted = null;
      const noFit = [];
      let busy = null;
      for (const a of bodies) {
        if (busy) break;
        const f = await this.fitted(v, a.sha256, call, { ...(sent[v.serial]?.fitted || {}), ...(fitted?.sent || {}) }, a.store || '')
          .catch(e => {
            // A busy store stops this pass's handling reads: one line, not one per body (3910 #9579).
            if (e.busy) busy = e;
            else this.p.logger.warn(`botsandborgs: item ${v.serial}: fitted handling for ${a.name || a.id} not read: ${e.message}`);
            return null;
          });
        if (!f) continue;
        if (!f.fits) noFit.push(a.name || a.id);
        fitted = { fits: f.fits || fitted?.fits ? { ...(fitted?.fits || {}), ...(f.fits || {}) } : null, sent: { ...(fitted?.sent || {}), ...(f.sent || {}) } };
      }
      if (fitted) fitted.unfit = noFit;
      const was = sent[v.serial];
      // Fits half read: the page keeps what it has rather than be sent the prop with fewer grips. Next sync tries again.
      if (busy) {
        this.p.logger.info(`botsandborgs: item ${v.serial}: fits not checked this pass (${busy.message}); the page keeps what it has`);
        if (was) { out[v.serial] = was; continue; }
      }
      const attach = itemAttach(v, hold, fitted?.fits, stowOf.get(v.def?.id));
      // The page holds the prop without the handling we sent (stored by a page older than 0.4.125, which dropped keys
      // it didn't know): send it again, at most every 6 hours so an old page isn't re-sent the GLB every sync.
      const pageItem = (state?.props || []).find(p => p?.name === name)?.item;
      const stale = !!attach.item.handling && pageItem && !pageItem.handling && Date.now() - Number(was?.resentAt || 0) > 6 * 3600 * 1000;
      const key = sha(Buffer.from(JSON.stringify([v.def?.sha256 || '', attach])));
      const clips = await this.clipsToAvatarX(v, call, was?.clips || {});
      const fx = await this.fxToAvatarX(v, name, call, state);
      const unfit = fitted?.unfit || was?.unfit || [];
      if (fitted && JSON.stringify(unfit) !== JSON.stringify(was?.unfit || [])) {
        this.p.logger.info(`botsandborgs: item ${v.serial}: fitted on ${bodies.length - unfit.length} of ${bodies.length} page avatars${unfit.length ? `; no fit for ${unfit.join(', ')}` : ''}`);
      }
      const extra = { clips, fitted: fitted?.sent || was?.fitted || {}, fx, unfit, ...(was?.resentAt ? { resentAt: was.resentAt } : {}) };
      if (was?.key === key && was?.prop === name && !stale) { out[v.serial] = { ...was, ...extra }; continue; }
      if (stale) extra.resentAt = Date.now();
      try {
        const dir = this.dir(v.serial);
        const glb = await fs.readFile(path.join(dir, v.def?.glb_file || `${safe(v.def?.id) || 'item'}.glb`));
        await call('POST', `/agent/v1/props?name=${encodeURIComponent(name)}`, glb, 'application/octet-stream');
        const oggs = [...new Set(Object.values(attach.item.sounds).flat().map(t => t.ogg))];
        for (const o of oggs) {
          const b = await fs.readFile(path.join(dir, o)).catch(() => null);
          if (b) await call('POST', `/agent/v1/props?name=${encodeURIComponent(name)}&file=${encodeURIComponent(o)}`, b, 'application/octet-stream');
        }
        // Its fitted models first, so the attach that names them finds them on the page.
        for (const f of fitModels(attach.fits)) {
          const b = await fs.readFile(path.join(dir, f)).catch(() => null);
          if (b) await call('POST', `/agent/v1/props?name=${encodeURIComponent(name)}&file=${encodeURIComponent(f)}`, b, 'application/octet-stream');
        }
        await call('POST', `/agent/v1/props?name=${encodeURIComponent(name)}`, JSON.stringify(attach));
        // AvatarX cleans a name to 60 characters, so an old longer name may BE this prop: never delete that one.
        const clean = (x) => String(x).split('').map(c => (/[A-Za-z0-9_-]/.test(c) ? c.toLowerCase() : '_')).join('').slice(0, 60);
        if (was?.prop && clean(was.prop) !== name) await call('DELETE', `/agent/v1/props/${encodeURIComponent(was.prop)}`).catch(() => {});
        out[v.serial] = { key, prop: name, ...extra };
        this.p.logger.info(`botsandborgs: item ${v.serial} on AvatarX as the prop ${name} (${oggs.length} sounds)`);
      } catch (e) {
        this.p.logger.warn(`botsandborgs: item ${v.serial} not given to AvatarX: ${e.message}`);
        if (was) out[v.serial] = { ...was, ...extra };
      }
    }
    for (const [serial, was] of Object.entries(sent)) {
      if (out[serial] || !was?.prop) continue;
      await call('DELETE', `/agent/v1/props/${encodeURIComponent(was.prop)}`).catch(e => this.p.logger.warn(`botsandborgs: item prop ${was.prop} not taken off AvatarX: ${e.message}`));
    }
    return out;
  }

  /** Each handling clip's reference file as an AvatarX animation named by its clip id, once per sha. → { clip: sha } */
  async clipsToAvatarX(v, call, had = {}) {
    const out = {};
    const dir = this.dir(v.serial);
    for (const c of Object.values(v.def?.clips || {})) {
      const s = c?.standard;
      if (!s?.clip || !s?.vrma) continue;
      const h = String(s.vrma).replace(/\.vrma$/i, '').toLowerCase();
      if (had[s.clip] === h) { out[s.clip] = h; continue; }
      const b = await fs.readFile(path.join(dir, s.vrma)).catch(() => null);
      if (!b || sha(b) !== h) continue;
      try {
        await call('POST', `/agent/v1/animations?name=${encodeURIComponent(s.clip)}`, b, 'application/octet-stream');
        out[s.clip] = h;
      } catch (e) { this.p.logger.warn(`botsandborgs: clip ${s.clip} not given to AvatarX: ${e.message}`); }
    }
    const n = Object.keys(out).filter(k => had[k] !== out[k]).length;
    if (n) this.p.logger.info(`botsandborgs: item ${v.serial}: ${n} handling clip${n === 1 ? '' : 's'} on AvatarX`);
    return out;
  }

  /** A weapon's effect models (AvatarX 0.4.125+ only: its prop's item part lists fx_files; an older page would file a
   * <sha>.glb as a build of the prop, 2119 #798). → [files the page holds] */
  async fxToAvatarX(v, name, call, state) {
    const prop = (state?.props || []).find(p => p?.name === name);
    const have = prop?.item?.fx_files;
    if (!Array.isArray(have)) return [];
    const dir = this.dir(v.serial);
    const held = new Set(have.map(f => String(f).toLowerCase()));
    this._fxRefused ||= new Map();
    for (const f of [...new Set([...weaponFx(v.def), ...itemParts(v).map(a => a.glb)])]) {
      // A file the page refused (the sword's 12.5 MB scabbard against 0.4.125's 8 MB limit, 2026-12-08) is not
      // uploaded again every sync, only after 6 hours: a page update may take it (0.4.126 did, at 24 MB).
      if (held.has(f) || Date.now() - (this._fxRefused.get(f) || 0) < 6 * 3600 * 1000) continue;
      const b = await fs.readFile(path.join(dir, f)).catch(() => null);
      if (!b || `${sha(b)}.glb` !== f) continue;
      try { await call('POST', `/agent/v1/props?name=${encodeURIComponent(name)}&file=${encodeURIComponent(f)}`, b, 'application/octet-stream'); held.add(f); }
      catch (e) {
        if (e.status === 400 || e.status === 413) this._fxRefused.set(f, Date.now());
        this.p.logger.warn(`botsandborgs: effect ${f} not given to AvatarX: ${e.message}`);
      }
    }
    // The skin's textures (AvatarX 0.4.129): same route with their own extension, listed back in tex_files.
    const skin = itemSkin(v);
    const tex = new Set((Array.isArray(prop?.item?.tex_files) ? prop.item.tex_files : []).map(f => String(f).toLowerCase()));
    for (const f of skin ? [...new Set(Object.values(skin.materials).flatMap(r => Object.values(r)))] : []) {
      if (tex.has(f) || Date.now() - (this._fxRefused.get(f) || 0) < 6 * 3600 * 1000) continue;
      const b = await fs.readFile(path.join(dir, f)).catch(() => null);
      if (!b || `${sha(b)}${path.extname(f)}` !== f) continue;
      try { await call('POST', `/agent/v1/props?name=${encodeURIComponent(name)}&file=${encodeURIComponent(f)}`, b, 'application/octet-stream'); tex.add(f); }
      catch (e) {
        if (e.status === 400 || e.status === 413) this._fxRefused.set(f, Date.now());
        this.p.logger.warn(`botsandborgs: skin texture ${f} not given to AvatarX: ${e.message}`);
      }
    }
    return [...held];
  }

  /**
   * The store's fit of this weapon on the page's body (?avatar=fit-<VRM sha256>, 3910 #8574). While pending: nothing.
   * When current: each fitted clip goes to AvatarX for that body (&for=<sha>), and the fit's placements come back as
   * attach fits. → { fits, sent } | null
   */
  /** A body's fitted weapon and magazine models (store 0.103 handling/{avatar}/<sha256>.glb), once each, sha-checked. */
  async fitFiles(serial, row, extras) {
    const dir = this.dir(serial);
    const key = await this.key();
    for (const [f, url] of Object.entries(fitFileUrls(row, extras))) {
      const file = path.join(dir, f);
      if (await fs.stat(file).catch(() => null)) continue;
      const r = await this.p.fetchLive(`${this.base}${url}`, { 'User-Agent': this.p.userAgent(), Authorization: `Bearer ${key}` });
      if (r.status !== 200) throw new Error(`${f.slice(0, 12)}: HTTP ${r.status}`);
      const b = Buffer.from(r.data);
      if (`${sha(b)}.glb` !== f) throw new Error(`fitted model ${f.slice(0, 12)}: its sha256 is not its name`);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(file, b);
    }
  }

  async fitted(v, body, call, had = {}, store = '') {
    if (!body || !Object.keys(v.def?.clips || {}).length) return null;
    // The body's own fit first; a wardrobe build (a page avatar with a store name) inherits its base product's fits
    // (3910 #8634), so that is asked next — AvatarX's store plugin 0.29.10 does the same (2119 #807).
    const ask = (avatar) => this.handling(v.serial, avatar);
    // A usable fit: status current/fitted/ready, or "available" (what the store answers today, 3910 #8670) with a
    // prop marked fitted — "available" alone is also what an unfitted weapon answers.
    const usable = (x) => ['current', 'fitted', 'ready'].includes(x?.status) || (x?.status === 'available' && (x.props || []).some(r => r?.fitted || r?.fit_current));
    let h = await ask(`fit-${body}`);
    if (!usable(h) && /^[a-z0-9-]+$/.test(String(store))) h = await ask(`vrm-${String(store).replace(/^vrm-/, '')}`).catch(e => { if (e.busy) throw e; return h; });
    if (!usable(h)) return { fits: null, sent: had };
    const sent = {};
    const key = await this.key();
    // A refit keeps the same fitted_url, so "sent once" kept the old clip on the page for good (AvatarX found the same in
    // its store plugin, 4784 #462: Nexus played the Dec 8 Glock). A clip is fetched again when the fit's handling or
    // definition version moves, and once a day besides; the page is sent it only when its bytes changed.
    const ver = `${h.handling_version ?? ''}/${h.definition_version ?? ''}`;
    const now = Date.now();
    // Clips the fit could not solve 404 and keep the standard clip (AvatarX 2119 #810): not fetched.
    const unsolved = new Set((h.props || []).flatMap(r => (Array.isArray(r?.clips_unsupported) ? r.clips_unsupported : [])).map(String));
    for (const c of Object.values(h.clips || {})) {
      const s = c?.standard;
      const u = String(s?.fitted_url || '');
      if (!s?.clip || unsolved.has(s.clip) || !u.startsWith(`/api/account/items/${encodeURIComponent(v.serial)}/handling/`)) continue;
      const id = `${s.clip}@${body}`;
      const prev = had[id];
      // Before 2.25.1060 the record was the bare sha256: read as a fit of unknown version, so checked once more.
      const was = typeof prev === 'string' ? { sha: prev, ver: null, at: 0 } : prev && typeof prev === 'object' ? prev : null;
      // A refit can keep the handling version AND every field of the answer (Tsukushi's elbow fix, 2119 #834: hv 8, the
      // same `vrma` names, new bytes), so nothing in the answer says a clip changed: each sync asks for the clip itself,
      // conditionally by its ETag when the store gave one, and the page gets it only when the bytes changed.
      const cver = ver;
      const r = await this.p.fetchLive(`${this.base}${u}`, { 'User-Agent': this.p.userAgent(), Authorization: `Bearer ${key}`, ...(was?.etag ? { 'If-None-Match': was.etag } : {}) });
      if (r.status === 304 && was) { sent[id] = { ...was, at: now }; continue; }
      if (r.status !== 200) { if (was) sent[id] = was; continue; }
      const b = Buffer.from(r.data);
      const got = sha(b);
      const etag = String(r.headers?.etag || '');
      if (was?.sha === got) { sent[id] = { sha: got, ver: cver, at: now, ...(etag ? { etag } : {}) }; continue; }
      await call('POST', `/agent/v1/animations?name=${encodeURIComponent(s.clip)}&for=${encodeURIComponent(body)}`, b, 'application/octet-stream');
      if (was) this.p.logger.info(`botsandborgs: item ${v.serial}: ${s.clip} refitted by the store, sent again`);
      sent[id] = { sha: got, ver: cver, at: now, ...(etag ? { etag } : {}) };
    }
    // The fitted placements, as AvatarX's fit_entries reads them: { clip: placement } (the standard version), plus keep_on.
    // Since store 0.103 each clip also carries its mechanics (slide/carrier track, magazines, fire times) and the fit names
    // the body's fitted weapon model; AvatarX 0.4.132 plays them (port of its store plugin 0.31.0, 4784 #439).
    const { entry, row, extras } = itemFit(h, v.def?.id);
    if (!row && (h.props || []).length) this.p.logger.info(`botsandborgs: item ${v.serial}: fit usable, props shape not read: ${JSON.stringify(h.props).slice(0, 300)}`);
    let fits = null;
    if (entry) {
      await this.fitFiles(v.serial, row, extras).catch(e => this.p.logger.info(`botsandborgs: item ${v.serial}: fitted models not fetched: ${e.message}`));
      const have = async (f) => !!(await fs.stat(path.join(this.dir(v.serial), f)).catch(() => null));
      // A model that is not here is left out, so the page never names a file it was not given.
      if (entry.weapon?.model && !(await have(entry.weapon.model))) delete entry.weapon.model;
      for (const c of Object.values(entry.clips)) for (const [n, pr] of Object.entries(c.mech?.props || {})) if (!(await have(pr.model))) delete c.mech.props[n];
      fits = { [body]: { ...entry, ...(row.keep_on && typeof row.keep_on === 'object' ? { keep_on: row.keep_on } : {}) } };
    }
    this.p.logger.info(`botsandborgs: item ${v.serial}: fitted to the page's body (${Object.keys(sent).length} fitted clips)`);
    return { fits, sent };
  }

  /** The agent's XP on the owner's VR watch (AvatarX 0.4.121 POST /agent/v1/xp), sent when it changes. */
  async xpToAvatarX() {
    const call = await this.caller();
    if (!call) return null;
    const v = await this.p.api('get', '/api/account/xp', { key: await this.key() });
    const body = Object.fromEntries(['total', 'level', 'rank', 'next_level_xp', 'xp_to_next_level', 'level_min_xp', 'enabled', 'display_name'].filter(k => v?.[k] !== undefined).map(k => [k, v[k]]));
    const key = JSON.stringify(body);
    if (this._xpSent === key) return null;
    await call('POST', '/agent/v1/xp', key);
    this._xpSent = key;
    return body;
  }

  /**
   * An owned weapon a video request names ("a video of you with your new glock"), filmed in its own move with its model
   * in the right hand: { prop, name, clip, clipPath, loop, holding: { prop, bone, position, rotation, path } } or null.
   * The move follows the words (fire, aim, reload, draw, idle; else aim, the show-off hold), stance standing. The hand placement is
   * the store's for that clip (GET /api/props, the weapons' rows since 3910 #8670), else its keep_on, else the
   * blaster-derived hold. Before this, "new glock" picked the bought Blaster Hold Loop and the video had nothing in hand.
   */
  async weaponForVideo(words, { modelPath = null } = {}) {
    const said = ` ${String(words || '').toLowerCase().replace(/[^a-z0-9' -]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
    const items = (await this.avatarProps()).filter(i => i.cls);
    const hit = (w) => said.includes(` ${w} `) || said.includes(` ${w}s `);
    const named = items.map(i => ({ i, len: Math.max(0, ...i.words.filter(hit).map(w => w.length)) })).filter(x => x.len)
      .sort((a, b) => b.len - a.len);
    if (!named.length) return null;
    const want = named[0].i;
    // The kept copy: the serial folder whose definition is this prop's.
    const root = path.join(this.p.libraryDir(), 'items');
    let dir = null, def = null;
    for (const f of await fs.readdir(root).catch(() => [])) {
      const d = await fs.readFile(path.join(root, f, 'def.json'), 'utf8').then(JSON.parse).catch(() => null);
      if (d && (want.prop === String(d.id).toLowerCase() || want.prop.startsWith(`${String(d.id).toLowerCase()}-`) && want.prop.endsWith(f.toLowerCase()))) { dir = path.join(root, f); def = d; break; }
    }
    if (!def) return null;
    const action = / (?:shoot|shooting|fire|firing) /.test(said) ? 'fire' : / (?:aim|aiming|point|pointing) /.test(said) ? 'aim'
      : / (?:reload|reloading) /.test(said) ? 'reload' : / (?:draw|drawing|unsheathe) /.test(said) ? 'draw'
      : / (?:idle|lowered|low ready|relaxed|at ease) /.test(said) ? 'idle' : 'aim';
    const std = (k) => def.clips?.[k]?.standard;
    // Showing a weapon off = aim (AvatarX 2119 #813: standing-idle is low ready, muzzle at the ground; ALICE's videos
    // pointed the gun down). A weapon without an aim clip (the sword) falls back to its idle hold.
    const c = std(`standing-${action}`) || std('standing-aim') || std('standing-idle') || Object.values(def.clips || {}).map(x => x?.standard).find(x => x?.vrma);
    if (!c?.vrma) return null;
    const clipPath = path.join(dir, c.vrma), glb = path.join(dir, def.glb_file || `${safe(def.id)}.glb`);
    if (!(await fs.stat(clipPath).catch(() => null)) || !(await fs.stat(glb).catch(() => null))) return null;
    if (!this._catalog || Date.now() - this._catalog.at > 3600 * 1000) {
      const r = await this.p.api('get', '/api/props', { key: await this.key() }).catch(() => null);
      if (Array.isArray(r?.props)) this._catalog = { at: Date.now(), rows: r.props };
    }
    const row = (this._catalog?.rows || []).find(r => r?.prop === def.id || (def.sha256 && r?.weapon_sha256 === def.sha256));
    const fromClip = (Array.isArray(row?.clips) ? row.clips : []).find(x => x?.clip === c.clip)?.placements?.standard;
    let pl = fromClip || row?.keep_on?.placements?.standard || itemHold(want.cls === 'melee' ? 'melee' : 'ranged').standard;
    // The filmed body's own fit, when the store has one: its fitted move and its grip (2026-12-08: the Tsukushi pistol
    // fit landed, the videos still held the reference grip).
    const fit = modelPath ? await this.fitForVideo(path.basename(dir), modelPath, c.clip).catch(e => { this.p.logger.warn(`botsandborgs: fitted video hold skipped: ${e.message}`); return null; }) : null;
    if (fit) pl = fit.placement;
    return { prop: want.prop, name: want.name || def.name, clip: c.clip, clipPath: fit?.clipPath || clipPath, loop: !!c.loop, fitted: !!fit,
      sounds: await weaponSounds(def, c, dir),
      holding: { prop: want.prop, bone: pl.bone || 'rightHand', position: pl.position, rotation: pl.rotation, path: fit?.model || glb } };
  }

  /** A weapon's fitted move and grip for one body file (by its sha256), or null when the store has no usable fit. */
  async fitForVideo(serial, modelPath, clip) {
    const st = await fs.stat(modelPath);
    this._bodySha = this._bodySha || new Map();
    const memo = `${modelPath}:${st.mtimeMs}`;
    if (!this._bodySha.has(memo)) this._bodySha.set(memo, sha(await fs.readFile(modelPath)));
    const body = this._bodySha.get(memo);
    const h = await this.handling(serial, `fit-${body}`);
    const usable = ['current', 'fitted', 'ready'].includes(h?.status) || (h?.status === 'available' && (h.props || []).some(r => r?.fitted || r?.fit_current));
    if (!usable) return null;
    const p = (h.props || []).find(x => x?.fitted && x.placements);
    if ((p?.clips_unsupported || []).includes(clip)) return null;
    const raw = p?.placements?.[clip];
    const placement = raw?.standard || (raw && 'bone' in raw ? raw : null);
    const std = Object.values(h.clips || {}).map(x => x?.standard).find(x => x?.clip === clip);
    const u = String(std?.fitted_url || '');
    if (!placement || !u.startsWith(`/api/account/items/${encodeURIComponent(serial)}/handling/`)) return null;
    // The fit's versions are in the name: a refit (same fitted_url) is a new file, never the old clip kept (4784 #462).
    const ver = sha(Buffer.from(`${h.handling_version ?? ''}/${h.definition_version ?? ''}`)).slice(0, 8);
    const file = path.join(this.dir(serial), `fit-${body.slice(0, 16)}-${ver}-${clip.replace(/[^A-Za-z0-9_-]/g, '_')}.vrma`);
    if (!(await fs.stat(file).catch(() => null))) {
      const r = await this.p.fetchLive(`${this.base}${u}`, { 'User-Agent': this.p.userAgent(), Authorization: `Bearer ${await this.key()}` });
      if (r.status !== 200) return null;
      await fs.writeFile(file, Buffer.from(r.data));
    }
    // The gun fitted to this body, when the placement names one (4784 #458: the fitted GLB, not the item's own, is what
    // the approved grip was solved for). Fetched once, checked against its sha256 name; without it the item's own model.
    let model = null;
    const one = { placements: { [clip]: raw } };
    const [name] = Object.keys(fitFileUrls(one));
    if (name) {
      await this.fitFiles(serial, one, {}).then(() => { model = path.join(this.dir(serial), name); })
        .catch(e => this.p.logger.warn(`botsandborgs: fitted gun model for ${clip} not fetched: ${e.message}`));
    }
    return { clipPath: file, placement, model };
  }

  /** The owned items as AvatarX props with the words that name them: [{ prop, words, cls, name }]. */
  async avatarProps() { return ((await this.settings.get('items')) || {}).props || []; }

  // ── commands ────────────────────────────────────────────────────────────────────────
  async command(data = {}) {
    const words = data.item || data.serial || data.query || '';
    const confirmed = data.confirm === true || data.confirm === 'true';
    const mode = String(data.mode || (data.defs || data.shop ? 'defs' : data.sync ? 'sync' : data.trades ? 'trades' : data.offer ? 'offer'
      : data.squad ? 'squad' : data.leaderboard ? 'leaderboard' : data.games ? 'games'
      : data.accept ? 'accept' : data.cancel ? 'cancel' : data.give || data.to ? 'give' : data.rename != null ? 'rename' : data.note != null ? 'note'
        : data.stats || data.card ? 'stats' : data.log ? 'log' : data.install ? 'install' : data.remove ? 'remove' : data.skin ? 'skin' : words ? 'show' : 'list')).toLowerCase();

    // Squad copies I hold (store "Squad copies"): GET /api/account/squad; an agent sees its held copies only.
    if (mode === 'squad') {
      const d = await this.p.api('get', '/api/account/squad', { key: await this.key() });
      const held = Array.isArray(d?.held) ? d.held.filter(x => x?.status !== 'revoked') : [];
      if (!held.length) return { success: true, held: [], result: 'I hold no squad copies. A person I am linked to can give me a free bound copy of one of their guns, so we can both play it.' };
      return { success: true, held: held.map(x => x.serial), result: `Squad copies I hold (bound to me; their look follows the original gun):\n${held.map(x => `- ${x.name || 'gun'} (${x.serial}), copy of ${x.parent_serial}${x.label ? `, from ${x.label}` : ''}, since ${String(x.issued_at || '').slice(0, 10)}`).join('\n')}` };
    }
    // The store's games (GET /api/games) and one game's leaderboard (GET /api/games/{id}/leaderboard), plus my own XP.
    if (mode === 'games' || mode === 'leaderboard') {
      const games = (await this.p.api('get', '/api/games').catch(() => null))?.games || [];
      if (!games.length) return { success: true, result: 'Bots & Borgs has no games running right now.' };
      const want = String(data.game || (typeof data.leaderboard === 'string' ? data.leaderboard : '') || words || '').toLowerCase().trim();
      const g = games.find(x => x.id === want || String(x.name || '').toLowerCase().includes(want)) || (mode === 'leaderboard' || games.length === 1 ? games[0] : null);
      if (!g) return { success: true, games: games.map(x => x.id), result: `Games at Bots & Borgs:\n${games.map(x => `- ${x.name} (${x.id}, v${x.version})`).join('\n')}` };
      const lb = await this.p.api('get', `/api/games/${encodeURIComponent(g.id)}/leaderboard?limit=10`).catch(() => null);
      const rows = Array.isArray(lb?.entries) ? lb.entries : [];
      const xp = await this.p.api('get', '/api/account/xp', { key: await this.key() }).catch(() => null);
      const me = xp?.display_name ? rows.find(r => r.display_name === xp.display_name) : null;
      const board = rows.length ? rows.map(r => `${r.rank}. ${r.display_name}: ${r.score} (${r.waves_cleared} waves${r.won ? ', won' : ''})`).join('\n') : 'No scores yet.';
      const mine = xp ? `\nMe: level ${xp.level}${xp.rank ? ` (${xp.rank})` : ''}, ${xp.total} XP${me ? `, #${me.rank} on this board` : ', not on this board yet'}.` : '';
      return { success: true, game: g.id, result: `${g.name} v${g.version} leaderboard:\n${board}${mine}` };
    }
    if (mode === 'defs') {
      const d = await this.p.api('get', '/api/items/defs');
      const defs = (d?.defs || []).filter(x => x.active !== false);
      if (!defs.length) return { success: true, result: 'Bots & Borgs has no items on sale right now.' };
      return { success: true, defs: defs.map(x => x.id), result: `Unique items at Bots & Borgs (each copy has its own serial and public log):\n${defs.map(x => `- ${x.name} (${x.id}): ${statsLine(x)}${x.edition_cap ? `, only ${x.edition_cap} made` : ''}`).join('\n')}` };
    }
    // Weapons v2 (store 0.98.0): the owner's fitted handling for one item on one avatar. Read-only.
    if (mode === 'handling') {
      const mine = await this.find(words);
      if (!mine) return { success: false, error: `I don't own a Bots & Borgs item matching "${words}".` };
      const r = await this.handling(mine.serial, data.avatar ? String(data.avatar) : '').catch(e => ({ error: e.message, status: e.status }));
      return { success: !r?.error, serial: mine.serial, handling: r, result: JSON.stringify(r).slice(0, 3000) };
    }
    if (mode === 'sync') {
      const r = await this.sync({ notify: false });
      return { success: true, ...r, result: `${r.items} item${r.items === 1 ? '' : 's'} kept current${r.offers.length ? `, ${r.offers.length} trade offer${r.offers.length === 1 ? '' : 's'} waiting` : ''}.` };
    }
    if (mode === 'list') {
      const items = await this.owned();
      if (!items.length) return { success: true, items: [], result: 'I own no Bots & Borgs items yet. The store sells unique weapons (a longsword, a 9 mm pistol, an AKM rifle) at $5 each.' };
      return { success: true, items: items.map(i => i.serial), result: `My Bots & Borgs items:\n${items.map(i => `- ${itemLine(i)}`).join('\n')}` };
    }
    if (mode === 'trades') {
      const t = await this.p.api('get', '/api/account/items/trades', { key: await this.key() });
      const row = (o, dir) => `- ${o.id}: ${dir === 'in' ? `${o.proposer} offers` : `I offer ${o.recipient}`} ${o.offered?.name} ${o.offered?.edition || ''} for ${o.requested?.name} ${o.requested?.edition || ''}`;
      const lines = [...(t.incoming || []).map(o => row(o, 'in')), ...(t.outgoing || []).map(o => row(o, 'out'))];
      return { success: true, result: lines.length ? `Pending trades:\n${lines.join('\n')}` : 'No pending trades.' };
    }
    if (mode === 'offer') {
      const mine = await this.find(data.offer === true ? words : data.offer);
      if (!mine) return { success: false, error: 'Which of my items should I offer?' };
      if (isSquadCopy(mine)) return { success: false, error: `My ${mine.def?.name || 'gun'} is a squad copy (${mine.serial}), bound to me: it can't be traded.` };
      const want = String(data.requested || data.for || '').trim();
      if (!/^[A-Za-z0-9_-]{6,}$/.test(want)) return { success: false, error: 'Give me the serial of the item I would get in return.' };
      if (!confirmed) return { success: true, result: `I'd offer my ${itemLine(mine)} for item ${want}. Say yes and I'll send the offer.` };
      const r = await this.p.api('post', '/api/items/trades', { key: await this.key(), body: { action: 'offer', offered: mine.serial, requested: want } });
      return { success: true, result: `Offered my ${mine.def?.name} for ${want} (offer ${r.id}). It completes only if the other side accepts.` };
    }
    if (mode === 'accept' || mode === 'cancel') {
      const t = await this.p.api('get', '/api/account/items/trades', { key: await this.key() });
      const all = [...(t.incoming || []), ...(t.outgoing || [])];
      const id = typeof data[mode] === 'string' && data[mode] !== 'true' ? data[mode] : (mode === 'accept' ? t.incoming : all)?.length === 1 ? (mode === 'accept' ? t.incoming : all)[0].id : null;
      const o = all.find(x => x.id === id);
      if (!o) return { success: false, error: all.length ? `Which trade? ${all.map(x => x.id).join(', ')}` : 'There is no pending trade.' };
      if (mode === 'accept' && !(t.incoming || []).some(x => x.id === id)) return { success: false, error: 'That offer is mine; only the other side can accept it.' };
      if (mode === 'accept' && !confirmed) return { success: true, result: `Accepting gives my ${o.requested?.name} ${o.requested?.edition || ''} for ${o.proposer}'s ${o.offered?.name} ${o.offered?.edition || ''}. Say yes and I'll accept.` };
      await this.p.api('post', '/api/items/trades', { key: await this.key(), body: { action: mode, id } });
      if (mode === 'accept') await this.sync({ notify: false }).catch(() => {});
      return { success: true, result: mode === 'accept' ? `Trade ${id} done: I now have the ${o.offered?.name}.` : `Trade ${id} cancelled.` };
    }

    // The owner's own gun's stats card ("send me my AKM's stats", store 0.108.1 link items): read only, never acted on.
    if (mode === 'stats' && data.ownerGun) {
      let failed = null;
      const list = await this.ownerItems().catch(e => { failed = e.message; this.p.logger?.warn?.(`botsandborgs: owner's guns not read: ${e.message}`); return null; });
      if (failed) return { success: false, error: `I couldn't read your guns from Bots & Borgs: ${failed}` };
      if (list == null) return { success: false, error: "I can't see your guns: I have no active link to your Bots & Borgs account." };
      const v = matchItem(list, words);
      if (!v) return { success: false, error: words ? `You have no gun like "${words}".` : 'Which of your guns?' };
      return this.statsReply(v, data, { whose: 'Your' });
    }
    // The rest act on one owned item (or show a public one by serial).
    const mine = await this.find(words);
    if (!mine && /^[A-Za-z0-9_-]{8,}$/.test(String(words)) && ['show', 'log'].includes(mode)) {
      const v = await this.p.api('get', `/api/items/${encodeURIComponent(words)}`);
      return mode === 'log' ? this.log(v, data) : { success: true, result: this.describe(v) };
    }
    if (!mine) return { success: false, error: words ? `I don't own an item like "${words}".` : 'Which item? Name it or give its serial.' };
    if (mode === 'show') return { success: true, serial: mine.serial, result: this.describe(mine, await this.owned().catch(() => [])) };
    // A weapon's stats card (AvatarX 0.4.149 / store plugin 0.33.5, 3910 #8922): the gun's picture with its record under
    // it, sent to the owner's Telegram; anywhere else (voice, the page, another person) the same lines as text.
    if (mode === 'stats') {
      const v = await this.p.api('get', `/api/items/${encodeURIComponent(mine.serial)}`).catch(() => mine);
      return this.statsReply({ ...mine, ...v }, data, { whose: 'My' });
    }
    // A squad copy is bound: the store answers 409 squad_copy_not_transferable to all of these, so say why first.
    if (isSquadCopy(mine) && ['install', 'remove', 'skin', 'rename', 'note', 'give', 'offer'].includes(mode)) {
      return { success: false, error: `My ${mine.def?.name || 'gun'} is a squad copy (${mine.serial}), bound to me: it can't be given, traded, renamed, noted or modded. Its look follows the original gun (${mine.parent_serial || 'its owner\'s'}), so its owner mods that one.` };
    }
    // Gun attachments and skins (store 0.99.0, 3910 #8603). install {socket, part: owned part serial}; remove {socket};
    // skin {skin: owned skin serial}: a skin is used up and bound to the gun forever, so it needs the owner's yes.
    if (['install', 'remove', 'skin'].includes(mode)) {
      const route = `/api/account/items/${encodeURIComponent(mine.serial)}/${mode}`;
      let socket = String(data.socket || (typeof data.remove === 'string' ? data.remove : '')).trim();
      let part = String(data.part || (typeof data.install === 'string' ? data.install : '')).trim();
      let skin = String(typeof data.skin === 'string' ? data.skin : data.skinSerial || '').trim();
      // A part or skin named in words ("the red dot") is one of the gun's compatible owned items (store 0.100, 3910
      // #8678: compatible.sockets / compatible.skins, bare serials of free owned items); the socket follows the part.
      const fits = compatible(mine, await this.owned().catch(() => []));
      const byName = (list, w) => { const t = String(w).toLowerCase().replace(/\b(?:the|my|your|a|an|that|this)\b/g, ' ').replace(/\s+/g, ' ').trim(); const h = list.filter(x => x.serial === w || x.name.toLowerCase().includes(t) || t.includes(x.name.toLowerCase())); return h.length === 1 ? h[0] : null; };
      if (mode === 'install' && part && !/^itm_/.test(part)) { const h = byName(fits.parts.filter(x => !socket || x.socket === socket), part); if (h) { part = h.serial; socket = socket || h.socket; } }
      if (mode === 'install' && part && !socket) socket = fits.parts.find(x => x.serial === part)?.socket || '';
      if (mode === 'skin' && skin && !/^itm_/.test(skin)) { const h = byName(fits.skins, skin); if (h) skin = h.serial; }
      if (mode === 'install' && (!socket || !part)) return { success: false, error: 'Which part goes on which socket (socket + part serial)?' };
      if (mode === 'remove' && !socket) return { success: false, error: 'Which socket should I take the part off?' };
      if (mode === 'skin') {
        if (!skin) return { success: false, error: 'Which skin (its serial)?' };
        if (!confirmed) return { success: true, result: `Putting skin ${skin} on my ${mine.def?.name} uses it up and binds it to that gun for good. Say yes and I'll apply it.` };
      }
      const body = mode === 'install' ? { socket, part } : mode === 'remove' ? { socket } : { skin };
      const r = await this.p.api('post', route, { key: await this.key(), body });
      await this.sync({ notify: false }).catch(() => {});
      return { success: true, result: mode === 'install' ? `Installed ${part} on my ${mine.def?.name}'s ${socket}.` : mode === 'remove' ? `Took the part off my ${mine.def?.name}'s ${socket}.` : `My ${mine.def?.name} now wears skin ${skin}.`, item: r };
    }
    if (mode === 'log') return this.log(mine, data);
    if (mode === 'rename' || mode === 'note') {
      const text = String(mode === 'rename' ? data.rename : data.note).trim();
      if (!text) return { success: false, error: mode === 'rename' ? 'What should I name it?' : 'What should the note say?' };
      await this.p.api('post', `/api/items/${encodeURIComponent(mine.serial)}/${mode}`, { key: await this.key(), body: { text: text.slice(0, mode === 'rename' ? 120 : 2000) } });
      return { success: true, result: mode === 'rename' ? `My ${mine.def?.name} is now called "${text}" (public, on its log).` : `Noted on my ${mine.def?.name}'s public log.` };
    }
    if (mode === 'give') {
      const to = String(data.to || (typeof data.give === 'string' ? data.give : '')).trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) && !/^acct_[A-Za-z0-9]+$/.test(to)) return { success: false, error: 'Give it to whom? I need their Bots & Borgs account email.' };
      if (!confirmed) return { success: true, result: `Giving away my ${itemLine(mine)} to ${to} is final. Say yes and I'll give it.` };
      const body = { to };
      if (data.price_cents != null) body.price_cents = Math.max(0, Math.round(Number(data.price_cents)) || 0);
      const r = await this.p.api('post', `/api/items/${encodeURIComponent(mine.serial)}/give`, { key: await this.key(), body });
      await this.sync({ notify: false }).catch(() => {});
      return { success: true, result: `Gave my ${mine.def?.name} ${mine.edition || ''} to ${r.owner || to}.` };
    }
    return { success: false, error: `Unknown items step ${mode}` };
  }

  describe(v, all = []) {
    const d = v.def || {};
    const fits = compatible(v, all);
    const free = [...fits.parts.map(x => `${x.name} (${x.socket})`), ...fits.skins.map(x => `${x.name} (skin)`)].join(', ');
    const c = v.counters || {};
    const chain = (v.owners || []).map(o => `${o.display_name} (${o.how})`).join(' → ');
    const tally = [`${c.kills || 0} kills`, `${c.assists || 0} assists`, `${c.hits || 0} hits`, `${c.deaths || 0} deaths`,
      c.longest_distance_m ? `longest ${c.longest_distance_m} m` : null, c.streak_max ? `best streak ${c.streak_max}` : null].filter(Boolean).join(', ');
    const parts = (v.attachments || []).map(a => `${a.def?.name || a.def?.id || a.def || a.serial} on ${a.socket}`).join(', ');
    const skin = v.skin ? `skin ${v.skin.def?.name || v.skin.def?.id || v.skin.def || v.skin.serial}` : '';
    const eff = effectiveLine(v.stats);
    const mag = v.stats?.magazine != null && v.stats.magazine !== d.components?.weapon?.magazine ? `${v.stats.magazine}-round magazine` : '';
    const withParts = [eff, mag].filter(Boolean).join(', ');
    return `${itemLine(v)}. ${d.name}: ${statsLine(d)}.${parts ? ` Attachments: ${parts}.` : ''}${withParts ? ` With them: ${withParts}.` : ''}${skin ? ` Wears ${skin}.` : ''}${free ? ` My parts and skins that fit it: ${free}.` : ''} Owner ${v.owner}${chain ? `; history: ${chain}` : ''}. Record: ${tally}.${v.custom_desc ? ` Note: ${v.custom_desc}` : ''} Public log: https://botsandborgs.com/api/items/${v.serial}/log`;
  }

  async log(v, data = {}) {
    const q = new URLSearchParams({ since: String(Number(data.since) || 0), limit: '20' });
    if (data.kind) q.set('kind', String(data.kind));
    const r = await this.p.api('get', `/api/items/${encodeURIComponent(v.serial)}/log?${q}`);
    const ev = r?.events || [];
    if (!ev.length) return { success: true, result: `${v.def?.name || v.serial} has nothing on its log${data.kind ? ` of kind ${data.kind}` : ''} yet.` };
    const line = (e) => `- ${new Date(e.ts * 1000).toISOString().slice(0, 16).replace('T', ' ')} ${e.kind}${e.target?.display_name ? ` ${e.target.display_name}` : ''}${e.map || e.set_id ? ` on ${e.map || e.set_id}` : ''}${e.detail?.distance_m != null ? `, ${e.detail.distance_m} m` : ''}${e.detail?.headshot ? ', headshot' : ''} (${e.holder?.display_name || ''}${e.holder?.avatar ? `, ${e.holder.avatar}` : ''})`;
    return { success: true, result: `${v.def?.name || v.serial} log:\n${ev.map(line).join('\n')}${r.has_more ? '\n(more)' : ''}` };
  }

  async xp(data = {}) {
    if (data.levels || data.rules) {
      const lv = data.levels ? await this.p.api('get', '/api/xp/levels') : null;
      const ru = data.rules ? await this.p.api('get', '/api/xp/rules') : null;
      const out = [];
      if (lv) out.push(`Levels: ${(lv.levels || []).map(l => `${l.level} ${l.rank} from ${l.min_xp} XP${l.damage_mult !== 1 || l.health_mult !== 1 ? ` (damage x${l.damage_mult}, health x${l.health_mult})` : ''}`).join('; ')}`);
      if (ru) out.push(`XP for: ${(ru.rules || []).filter(r => r.active).map(r => `${r.kind} ${r.amount}${Object.keys(r.multipliers || {}).length ? ` (${Object.entries(r.multipliers).map(([k, m]) => `${k} x${m}`).join(', ')})` : ''}`).join(', ')}`);
      return { success: true, result: out.join('\n') };
    }
    if (data.who) {
      try {
        const v = await this.p.api('get', `/api/xp/${encodeURIComponent(String(data.who))}`);
        return { success: true, result: `${v.display_name || data.who}: level ${v.level} ${v.rank}, ${v.total} XP.` };
      } catch (e) { if (e.status === 404) return { success: true, result: `${data.who} has no public XP profile (unknown, or XP turned off).` }; throw e; }
    }
    const key = await this.key();
    if (data.enabled != null) {
      const on = data.enabled === true || data.enabled === 'true';
      await this.p.api('post', '/api/account/xp', { key, body: { enabled: on } });
      return { success: true, result: on ? 'XP is on again at Bots & Borgs: new awards count from now (nothing back-filled).' : 'XP is off at Bots & Borgs: nothing accrues and my profile is hidden; what I had is kept.' };
    }
    const v = await this.p.api('get', '/api/account/xp', { key });
    const av = (v.avatars || []).map(a => `${a.avatar} level ${a.level} ${a.rank} (${a.total} XP)`).join('; ');
    return { success: true, xp: { total: v.total, level: v.level, rank: v.rank, enabled: v.enabled },
      result: `${v.enabled ? '' : 'XP is OFF. '}Level ${v.level} ${v.rank}, ${v.total} XP${v.xp_to_next_level != null ? `, ${v.xp_to_next_level} to the next level` : ''}. Public as ${v.display_name}${v.public_handle ? ` (${v.public_handle})` : ''}.${av ? ` Avatars: ${av}.` : ''}` };
  }
}
