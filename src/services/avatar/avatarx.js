/**
 * Tell an AvatarX sidecar which VRM this agent wears. AvatarX is an optional extra body for the agent, beside the
 * avatar designer and playground, which stay as they are. The agent pushes and AvatarX never polls (AvatarX README,
 * "Other agents"). Off unless AVATARX_URL and AVATARX_AGENT_KEY_FILE are set. A .vrm stays on this machine.
 * AvatarX makes its own certificate: AVATARX_CA_FILE names it, and it is verified, never skipped.
 */
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import https from 'node:https';
import axios from 'axios';
import { DATA_PATH } from '../../utils/paths.js';
import { logger } from '../../utils/logger.js';

/** fetch's shape over axios, which can be told which certificate to trust. */
function fetcherTrusting(ca) {
  const httpsAgent = ca ? new https.Agent({ ca }) : undefined;
  return async (url, { method, body, headers, raw = false }) => {
    const res = await axios({ url, method, data: body, headers, httpsAgent, timeout: 120000, maxBodyLength: Infinity, validateStatus: () => true,
      ...(raw ? { responseType: 'arraybuffer' } : {}) });
    const text = () => Buffer.isBuffer(res.data) || res.data instanceof ArrayBuffer ? Buffer.from(res.data).toString('utf8')
      : typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');
    // text(): AvatarX's refusal reason reaches the log (2.25.973 read it, but this fetcher had none until 2.25.979).
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.data, text: async () => text(),
      bytes: async () => Buffer.from(res.data), type: res.headers?.['content-type'] || '' };
  };
}

/** An authorized caller for the sidecar's agent API, or null when AvatarX is not set up here. */
async function connect({ url = process.env.AVATARX_URL, keyFile = process.env.AVATARX_AGENT_KEY_FILE, caFile = process.env.AVATARX_CA_FILE, fetchFn } = {}) {
  if (!url || !keyFile) return null;
  const send = fetchFn || fetcherTrusting(caFile ? await fs.readFile(caFile) : null);
  const key = (await fs.readFile(keyFile, 'utf8')).trim();
  const base = String(url).replace(/\/+$/, '');
  return async (method, route, body, type = 'application/json', { raw = false } = {}) => {
    const res = await send(`${base}${route}`, {
      method, body, raw, headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': type } : {}) }
    });
    if (!res.ok) {
      // AvatarX says why ({"error": "set.json: 1 to 16 marks"}); keep it in the message, short.
      const why = await res.text?.().then(t => { try { return JSON.parse(t).error || t; } catch { return t; } }).catch(() => '') || '';
      const err = new Error(`AvatarX ${method} ${route}: ${res.status}${why ? ` (${String(why).slice(0, 160)})` : ''}`);
      err.status = res.status;
      throw err;
    }
    if (raw) return { data: await res.bytes(), type: res.type || '' };
    return res.json();
  };
}

/**
 * Whether someone is talking on AvatarX (0.4.53+ /api/health `busy {asks, quiet_s}`): asks = agent turns the voice is
 * waiting on, quiet_s = seconds since anyone spoke (null: nobody since it started). A restart of this agent mid-ask cuts the
 * owner's answer short, so the deploy gates hold on it. → { asks, quietS, busy } or null when AvatarX is not set up here,
 * is unreachable, or is older (no `busy`): never a reason to hold by itself.
 */
export async function avatarxBusy(opts = {}) {
  const call = await connect(opts).catch(() => null);
  if (!call) return null;
  const h = await Promise.race([call('GET', '/api/health').catch(() => null), new Promise(r => setTimeout(r, 4000, null))]);
  if (!h?.busy) return null;
  const asks = Number(h.busy.asks) || 0;
  const quietS = h.busy.quiet_s == null ? null : Number(h.busy.quiet_s);
  return { asks, quietS, busy: asks > 0 || (quietS !== null && quietS < 120) };
}

/** The agent-API caller, or null when AvatarX is not set up here. */
export const avatarxCaller = (opts) => connect(opts);

/** AvatarX's name for a clip: its file stem, lower case, [a-z0-9_-] (AvatarX store::clean_name), at most 120 chars. AvatarX
 * 0.4.207 keeps 120 (3910 #9089): at 60, "weapon-<gun>-with-<shield>-standing-<action>" cut to one name for six clips. An
 * older page still cuts to 60 itself. */
export const CLIP_NAME_MAX = 120;
export function avatarxClipName(file) {
  const stem = path.basename(String(file || '')).replace(/\.(vrma|fbx)$/i, '');
  return stem.split('').map(c => /[A-Za-z0-9_-]/.test(c) ? c.toLowerCase() : '_').join('').slice(0, CLIP_NAME_MAX);
}

/**
 * Give AvatarX the clips this agent owns, so each is a button there and the agent can play it. Clips are keyed by name
 * and a re-upload replaces, so this is safe to repeat. A name that is one of AvatarX's built-in gestures gets a bnb-
 * prefix, never shadowing it. clips: [{ file (absolute path), name?, replace? }]: `replace` uploads even when AvatarX holds
 * the name already (the store reissued the file: Set One's Wave, 2026-11-09). Returns the names AvatarX holds, or 'not connected'.
 * `info` on a clip ({ dance, loop, faces, energy, bodies, root_motion, pair }) is sent with opts.allClips only: AvatarX
 * 0.4.35+ POST /agent/v1/clip-info REPLACES its whole file, so only the full list may send it (2119 #705), never a partial push.
 */
export async function pushClipsToAvatarX(clips, opts = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const state = await call('GET', '/agent/v1/state');
  const builtIn = new Set(state.gestures || []);
  const have = new Set(state.animations || []);
  const names = [];
  const info = {};
  for (const c of clips) {
    let name = avatarxClipName(c.name || c.file);
    if (!name) continue;
    // bnb- once a built-in had the name: keep that name though AvatarX has since dropped the built-in (its wave, 0.3.4).
    if (builtIn.has(name) || have.has(`bnb-${name}`.slice(0, CLIP_NAME_MAX))) name = `bnb-${name}`.slice(0, CLIP_NAME_MAX);
    if (!have.has(name) || c.replace) {
      const up = await call('POST', `/agent/v1/animations?name=${encodeURIComponent(name)}`, await fs.readFile(c.file), 'application/octet-stream');
      name = up.animation || name;
      logger.info(`AvatarX: added clip ${name}`);
    }
    names.push(name);
    if (c.info) info[name] = c.info;
  }
  if (opts.allClips && Object.keys(info).length) {
    const r = await call('POST', '/agent/v1/clip-info', JSON.stringify(info))
      .catch(e => { logger.warn(`AvatarX: clip info not sent (${e.message}); AvatarX before 0.4.35 has no clip-info`); return null; });
    if (r) logger.info(`AvatarX: clip info for ${r.clips ?? Object.keys(info).length} clips`);
  }
  return names;
}

/** What AvatarX's meeting page needs to know of a listed store clip (store.json entry + its pack's clips.json entry). */
export function avatarxClipInfo(entry, packEntry = {}) {
  const info = { dance: entry.gesture === 'dance', loop: !!entry.loop };
  for (const k of ['faces', 'energy', 'bodies']) if (entry[k]) info[k] = entry[k];
  for (const k of ['root_motion', 'pair']) if (packEntry[k] && typeof packEntry[k] === 'object') info[k] = packEntry[k];
  // Tempo (AvatarX 0.4.55, 3910 #8213): the page plays a dance at the music's beat. bpm 40-240, beat0 >= 0 seconds.
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const bpm = num(packEntry.bpm);
  if (bpm !== null && bpm >= 40 && bpm <= 240) {
    info.bpm = bpm;
    const beat0 = num(packEntry.beat0 ?? packEntry.first_beat_s);
    if (beat0 !== null && beat0 >= 0) info.beat0 = beat0;
    const beats = num(packEntry.beats);
    if (beats !== null && beats > 0) info.beats = Math.round(beats);
  }
  // The body's posture for idle/talk/sit clips (4784 #46/#47): the page talks and idles within the posture it is in,
  // instead of standing up to speak.
  const posture = packEntry.posture ?? entry.posture;
  if (['standing', 'seated', 'floor', 'perch'].includes(posture)) info.posture = posture;
  // Which loop to talk or idle with in that posture (4784 #52): `posture_role`, never `role` (that names companions).
  const pr = packEntry.posture_role ?? entry.posture_role;
  if (pr === 'talk' || pr === 'idle') info.posture_role = pr;
  // Where the hands grip the pole, so AvatarX can stand the body at a room's pole (0.4.55).
  const vec3 = (v) => Array.isArray(v) && v.length === 3 && v.every(x => num(x) !== null);
  if (packEntry.pole && vec3(packEntry.pole.position) && (packEntry.pole.axis == null || vec3(packEntry.pole.axis))) {
    info.pole = { position: packEntry.pole.position, ...(packEntry.pole.axis ? { axis: packEntry.pole.axis } : {}) };
  }
  return info;
}

/**
 * Give AvatarX (0.3.16+, POST /agent/v1/props) the props this agent owns: each .glb and an attach.json naming the
 * AvatarX clips it goes with. listed = store.json entries ({ file, props: [{prop, file, bone, position, rotation}] }),
 * vrmDir = where their files are. The .glb goes up only when AvatarX lacks it or holds another size; the attach when
 * its placements differ. One prop failing is logged and the rest go on. Returns the prop names AvatarX holds, or
 * 'not connected'. An AvatarX older than props answers 404 and gets nothing: 'unsupported'.
 */
// Props sent with a spring or hit this run of the process, when the page does not echo them: sent once, not each round.
const sentExtra = new Set();
// The prop's own fields passed as the store gives them: the balloon's spring and hit (0.4.210), a pack's stow fields (0.4.224).
// 0.4.245: `optics`, `grabbable` and `grab` too (the range finder has no clip; the page refuses it without them).
const EXTRA_KEYS = ['spring', 'hit', 'stow_points', 'hair_collider', 'capacity', 'stow_rule', 'conflicts_with', 'pack_moves', 'optics', 'grabbable', 'grab'];

export async function pushPropsToAvatarX(listed, vrmDir, { keepOn = new Map(), heldOnly = [], ...opts } = {}) {
  const byProp = new Map();
  for (const c of Array.isArray(listed) ? listed : []) {
    // AvatarX shows a prop whenever its clip plays, with no request to ask: on-request props (the mic) stay off it.
    for (const p of (c.props || []).filter(x => !x.onRequest)) {
      const base = avatarxClipName(p.prop || p.file);
      if (!base) continue;
      // One AvatarX prop per build (2119 #559: a placement can name its own .glb).
      const file = path.join(vrmDir, p.file);
      let name = base;
      for (const [k, v] of byProp) if (v.prop === base && v.file === file) name = k;
      if (byProp.has(base) && byProp.get(base).file !== file && name === base) name = `${base}-${path.basename(file, '.glb')}`.slice(0, 60);
      if (!byProp.has(name)) byProp.set(name, { prop: base, file, clips: {}, not: new Map(), families: p.families || [] });
      for (const k of EXTRA_KEYS) if (p[k] != null && byProp.get(name)[k] == null) byProp.get(name)[k] = p[k];
      if (p.unsupported_on?.length) byProp.get(name).not.set(avatarxClipName(c.file), p.unsupported_on);
      const at = { bone: p.bone, position: p.position, rotation: p.rotation };
      for (const k of ['scale', 'scale_with', 'ref_hips', 'show', 'prop_loop', 'prop_anim', 'fire_at']) if (p[k] != null) at[k] = p[k];
      byProp.get(name).clips[avatarxClipName(c.file)] = at;
    }
  }
  // Props held with no clip of their own (store 0.89.3 keep_on: beach-ball, gnome): AvatarX shows them in VR Things.
  for (const h of heldOnly) {
    const name = avatarxClipName(h.name);
    if (name && !byProp.has(name)) byProp.set(name, { ...(h.extra || {}), prop: name, file: h.file, clips: {}, not: new Map(), families: [] });
  }
  if (!byProp.size) return [];
  const call = await connect(opts);
  if (!call) return 'not connected';
  const state = await call('GET', '/agent/v1/state');
  if (!Array.isArray(state.props)) return 'unsupported';
  const held = new Map(state.props.map(p => [p.name, p]));
  // What went up, by content: AvatarX's rev is "<bytes>-<ms>", so a refit glb of the same size (the daypack's white and
  // Netrunner builds, store 0.113.3) looked unchanged. Kept beside the props; a file with no record goes up once.
  const shaFile = path.join(vrmDir, 'props', '.avatarx-sent.json');
  const sentSha = await fs.readFile(shaFile, 'utf8').then(JSON.parse).catch(() => ({}));
  let shaDirty = false;
  const isUp = (key, buf, rev) => {
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    if (String(rev || '').startsWith(`${buf.length}-`) && sentSha[key] === sha) return true;
    return false;
  };
  const wentUp = (key, buf) => { sentSha[key] = crypto.createHash('sha256').update(buf).digest('hex'); shaDirty = true; };
  const same = (a, b) => ['bone', 'position', 'rotation', 'scale_with', 'ref_hips', 'show', 'prop_loop', 'prop_anim', 'fire_at'].every(k => JSON.stringify(a?.[k]) === JSON.stringify(b?.[k]))
    && (a?.scale ?? 1) === (b?.scale ?? 1);
  const done = [];
  for (const [name, want] of byProp) {
    try {
      const glb = await fs.readFile(want.file);
      const there = held.get(name);
      if (!there || !isUp(name, glb, there.rev)) {
        await call('POST', `/agent/v1/props?name=${encodeURIComponent(name)}`, glb, 'application/octet-stream');
        wentUp(name, glb);
        logger.info(`AvatarX: ${there ? 'updated' : 'added'} prop ${name}`);
      }
      const clipsThere = there?.clips || {};
      const changed = Object.keys(want.clips).length !== Object.keys(clipsThere).length
        || Object.entries(want.clips).some(([k, v]) => !same(v, clipsThere[k]));
      // Which bodies it is not for, and the seat and build of a family of bodies (AvatarX 0.4.15).
      const not = unsupportedList(want.not);
      const families = Object.fromEntries(want.families.map(({ name: n, ...f }) => [n, f]));
      const sort = (l) => JSON.stringify((l || []).map(e => [[...e.bodies].sort(), [...(e.clips || [])].sort(), e.reason || '']).sort());
      const seats = (f) => JSON.stringify(Object.entries(f || {}).map(([n, x]) => [n, [...(x.bodies || [])].sort(), x.bone, x.position, x.rotation, x.scale ?? 1, x.file ? avatarxClipName(String(x.file).replace(/\.glb$/i, '')) : null]).sort());
      // Where the prop stays when kept on (store keep_on, AvatarX 0.4.59 worn props): passed as the store gives it.
      const keep = keepOn.get(want.prop) || null;
      // A spring or hit the page does not show back (before 0.4.210) is sent with the clips' next change, not every round.
      const extra = (k) => want[k] != null && there?.[k] !== undefined && JSON.stringify(want[k]) !== JSON.stringify(there[k]);
      const wanted = EXTRA_KEYS.filter(k => want[k] != null);
      const more = sort(not) !== sort(there?.unsupported) || seats(families) !== seats(there?.families)
        || JSON.stringify(keep) !== JSON.stringify(there?.keep_on ?? null) || wanted.some(extra)
        || (wanted.length && there && wanted.some(k => !(k in there)) && !sentExtra.has(name));
      // A keep_on placement may name its own build (book_closed.glb, a body's crown fit): it goes up beside the prop.
      const keepFiles = new Set([...Object.values(keep?.placements || {}), ...Object.values(keep?.bodies || {})].map(x => x?.file).filter(Boolean));
      for (const b of keepFiles) {
        const build = await fs.readFile(path.join(path.dirname(want.file), b)).catch(() => null);
        if (!build) continue;
        if (isUp(`${name}/${b}`, build, there?.files?.[avatarxClipName(b.replace(/\.glb$/i, ''))])) continue;
        await call('POST', `/agent/v1/props?name=${encodeURIComponent(name)}&file=${encodeURIComponent(b)}`, build, 'application/octet-stream');
        wentUp(`${name}/${b}`, build);
      }
      const builds = new Set(want.families.map(f => f.file).filter(Boolean));
      for (const b of builds) {
        const build = await fs.readFile(path.join(path.dirname(want.file), b));
        if (isUp(`${name}/${b}`, build, there?.files?.[avatarxClipName(b.replace(/\.glb$/i, ''))])) continue;
        await call('POST', `/agent/v1/props?name=${encodeURIComponent(name)}&file=${encodeURIComponent(b)}`, build, 'application/octet-stream');
        wentUp(`${name}/${b}`, build);
      }
      if (!there || changed || more) {
        const full = { clips: want.clips, ...(not.length ? { unsupported_on: not } : {}), ...(want.families.length ? { families } : {}), ...(keep ? { keep_on: keep } : {}),
          ...Object.fromEntries(wanted.map(k => [k, want[k]])) };
        if (wanted.length) sentExtra.add(name);
        await call('POST', `/agent/v1/props?name=${encodeURIComponent(name)}`, JSON.stringify(full));
      }
      done.push(name);
    } catch (e) {
      logger.warn(`AvatarX: prop ${name} not given: ${e.message}`);
    }
  }
  if (shaDirty) await fs.mkdir(path.dirname(shaFile), { recursive: true }).then(() => fs.writeFile(shaFile, JSON.stringify(sentSha))).catch(e => logger.warn(`AvatarX: prop record not kept: ${e.message}`));
  return done;
}

/**
 * Play a gesture or an owned clip on AvatarX now, for `seconds` when given (a looping clip, whole passes). Returns
 * 'played', or 'not connected'; `onAnswer` gets AvatarX's answer, which names `seconds` when it took them (0.4.18; 0.5 to 120, else it refuses).
 */
export async function playOnAvatarX(name, { seconds = null, at = null, onAnswer = null, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  // `at` (0.4.139): the whole body turns to face a thing in the room, left, right, away, degrees or owner, for this move.
  const face = String(at || '').trim().slice(0, 80);
  const r = await call('POST', '/agent/v1/gesture', JSON.stringify({ name, ...(seconds ? { seconds: Math.min(120, Math.max(0.5, Math.round(seconds * 100) / 100)) } : {}), ...(face ? { at: face } : {}) }));
  onAnswer?.(r);
  logger.info(`AvatarX: played ${name}${seconds ? ` for ${Math.round(seconds)} s` : ''}${face ? ` facing ${face}` : ''}`);
  return 'played';
}

/** Who knows which clips a model must not play: async (modelId) => { reason, clips: iterable of stems } | null (the store plugin). */
let blockedFor = null;
export function setBlockedSource(fn) { blockedFor = fn; }

/** Who knows a model's store name ("racer-blue"), by which AvatarX picks a prop's seat: async (modelId) => name | null. */
let bodyNameOf = null;
export function setBodyNameSource(fn) { bodyNameOf = fn; }

/** AvatarX (0.4.13+) matches a pack's bodies by the avatar's store name: told when it has none or another. */
async function sendBodyName(call, id, modelId, state) {
  if (!bodyNameOf || !id) return;
  const name = await Promise.resolve(bodyNameOf(modelId)).catch(() => null);
  if (!name || (state?.avatars || []).find(a => a.id === id)?.store === name) return;
  await call('PATCH', '/agent/v1/state', JSON.stringify({ stores: { [id]: name } })).catch(e => logger.warn(`AvatarX: store name not set on ${id}: ${e.message}`));
}

/** A prop's `unsupported_on` as AvatarX takes it, its clips gathered by bodies and reason. */
export function unsupportedList(byClip) {
  const out = new Map();
  for (const [clip, list] of byClip) for (const e of list || []) {
    const k = JSON.stringify([e.bodies, e.reason]);
    if (!out.has(k)) out.set(k, { bodies: e.bodies, clips: [], reason: e.reason });
    out.get(k).clips.push(clip);
  }
  return [...out.values()];
}

/** The blocked entry AvatarX wants for a body: the clip names it plays them under, and the reason; null lifts it. */
export function blockedEntry(not) {
  const stems = [...(not?.clips || [])];
  if (!stems.length) return null;
  // A name's spaces are underscores in AvatarX and hyphens in the store's stems: both are named.
  const clips = [...new Set(stems.flatMap(s => [avatarxClipName(s), avatarxClipName(s).replace(/-/g, '_'), avatarxClipName(s).replace(/-(\d+)$/, '_$1')]))];
  return { clips, reason: String(not.reason || '').slice(0, 500) };
}

/**
 * Tell AvatarX (0.4.14) which clips a body must not play. Sent when there is a list, or to lift one it was given; an
 * older AvatarX refuses the field, which is logged and changes nothing else.
 */
async function sendBlocked(call, id, modelId, state) {
  if (!blockedFor || !id) return;
  const want = blockedEntry(await Promise.resolve(blockedFor(modelId)).catch(() => null));
  const held = (state?.avatars || []).find(a => a.id === id)?.blocked || null;
  if (!want && !blockedSent.has(id) && !held) return;
  if (blockedSent.get(id) === JSON.stringify(want)) return;
  try {
    await call('PATCH', '/agent/v1/state', JSON.stringify({ blocked: { [id]: want } }));
    blockedSent.set(id, JSON.stringify(want));
    logger.info(want ? `AvatarX: ${want.clips.length} clip names blocked on ${id}: ${want.reason}` : `AvatarX: no clips blocked on ${id} any more`);
  } catch (e) { logger.warn(`AvatarX: blocked clips not set on ${id}: ${e.message}`); }
}
const blockedSent = new Map();

/** The blocked list of one gallery model, for a body AvatarX already has (by name and size). Returns its id, or null. */
export async function pushBlockedToAvatarX(modelId, { vrmDir = path.join(DATA_PATH, 'vrm-models'), ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const model = JSON.parse(await fs.readFile(path.join(vrmDir, 'manifest.json'), 'utf8')).find(m => m.id === modelId);
  if (!model?.file) return null;
  const { size } = await fs.stat(path.join(vrmDir, model.file));
  const state = await call('GET', '/agent/v1/state');
  const id = (state.avatars || []).find(a => a.name === (model.name || modelId) && (a.size == null || Number(a.size) === size))?.id || null;
  await sendBlocked(call, id, modelId, state);
  return id;
}

/** Are two looks the same, whatever order their keys come in? */
export function sameLook(a, b) {
  const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v);
  return !!a && !!b && JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

/** Copies AvatarX refused to delete this run (the owner's own upload, a role's body): not asked again. */
const REFUSED_DELETE = new Set();

export async function pushModelToAvatarX(modelId, {
  url = process.env.AVATARX_URL,
  keyFile = process.env.AVATARX_AGENT_KEY_FILE,
  caFile = process.env.AVATARX_CA_FILE,
  vrmDir = path.join(DATA_PATH, 'vrm-models'),
  fetchFn,
  link = null,
  look = null,
  clearLook = false, // the owner picked the plain outfit: a look left on this lent body comes off (AvatarX takes null, 2119 #612)
  activate = true, // false: put it in the owner's body picker without showing it (every lent body, store 0.90)
  onlyIfHeld = false // true: only refresh a body AvatarX already holds by this name; never add a new one ('not held')
} = {}) {
  const call = await connect({ url, keyFile, caFile, fetchFn });
  if (!call) return 'not connected';
  const manifest = JSON.parse(await fs.readFile(path.join(vrmDir, 'manifest.json'), 'utf8'));
  const model = manifest.find(m => m.id === modelId);
  if (!model?.file) throw new Error(`model ${modelId} is not in the gallery`);
  const name = model.name || modelId;
  // An upload always adds an entry and the agent's key can't delete one, so look by name first.
  const state = await call('GET', '/agent/v1/state');
  // Same name AND same size is the same file. A store fix keeps the name and changes the bytes (Racer Blue's hair,
  // 2026-11-08): then the new file goes up and is shown. The agent's key can't delete, so the old copy stays in
  // AvatarX's list (Settings) until the owner removes it; the log says which.
  // Only its size is needed unless it goes up: a linked body is 200 to 900 MB, and this runs on every sync.
  const { size } = await fs.stat(path.join(vrmDir, model.file));
  const same = (state.avatars || []).filter(a => a.name === name);
  if (onlyIfHeld && !same.length) return 'not held';
  let id = same.find(a => a.size == null || Number(a.size) === size)?.id;
  if (!id) {
    // A body lent through a store link (AvatarX 0.4.5): tagged, so the agent may remove it when the owner unlinks.
    const bytes = await fs.readFile(path.join(vrmDir, model.file));
    const up = await call('POST', `/agent/v1/avatars?name=${encodeURIComponent(name)}${link ? `&link=${encodeURIComponent(link)}` : ''}`, bytes, 'application/octet-stream');
    id = up.avatar?.id;
    if (!id) throw new Error('AvatarX answered an upload with no id');
  }
  // Older copies of a bought body (a store fix changed the bytes) come off too: AvatarX 0.4.73 lets the agent key delete
  // a copy it uploaded once a newer one of the name is there, never the body showing, one a role uses, or the owner's
  // own upload (403). A refusal is remembered, so a sync does not ask again for the same copy.
  if (!link) {
    for (const old of same.filter(a => a.id !== id && a.id !== state.active && !a.link && !REFUSED_DELETE.has(a.id))) {
      await call('DELETE', `/agent/v1/avatars/${encodeURIComponent(old.id)}`)
        .then(() => logger.info(`AvatarX: older copy of ${name} removed (${old.id})`))
        .catch(e => { REFUSED_DELETE.add(old.id); logger.info(`AvatarX: older copy of ${name} kept (${old.id}): ${e.status === 403 ? 'AvatarX keeps it (showing, a role, or the owner\'s upload); remove it in Settings' : e.message}`); });
    }
  }
  // The owner's saved look on a lent body (AvatarX 0.4.5+: lent bodies only), sent only when AvatarX holds another one:
  // every sync sent it again for a look that had not changed (8 times in 40 minutes, 2026-11-23).
  const holds = (state.avatars || []).find(a => a.id === id)?.look ?? null;
  if (look && link && !sameLook(holds, look)) await call('PATCH', '/agent/v1/state', JSON.stringify({ looks: { [id]: look } })).catch(e => logger.warn(`AvatarX: look not set on ${name}: ${e.message}`));
  else if (!look && clearLook && link && holds) await call('PATCH', '/agent/v1/state', JSON.stringify({ looks: { [id]: null } })).catch(e => logger.warn(`AvatarX: look not taken off ${name}: ${e.message}`));
  await sendBodyName(call, id, modelId, state);
  await sendBlocked(call, id, modelId, state); // before it shows
  const changed = activate && state.active !== id;
  if (changed) {
    await call('PATCH', '/agent/v1/state', JSON.stringify({ active: id }));
    logger.info(`AvatarX: now showing ${name} (${id})`);
  }
  // Older copies of a lent body (a store fix changed the bytes) come off: the agent's key may delete a lent body
  // (0.4.5). Four Tsukushi and two Maid Girl sat in the owner's picker (2026-12-04). Only the same link's copies,
  // never the one now showing, never a body that is not lent.
  if (link) {
    for (const old of same.filter(a => a.id !== id && a.link === link)) {
      await call('DELETE', `/agent/v1/avatars/${encodeURIComponent(old.id)}`)
        .then(() => logger.info(`AvatarX: older copy of ${name} removed (${old.id})`))
        .catch(e => logger.warn(`AvatarX: older copy of ${name} not removed: ${e.message}`));
    }
  }
  return changed ? 'updated' : 'unchanged';
}

/**
 * AvatarX 0.4.72: pictures in a room's frames, on the owner's own page only (renders keep the room's paintings).
 * GET /agent/v1/pictures?set= -> { room, title, frames: [{ node, label, aspect, picture }], rooms_with_frames }.
 * The room is the one showing unless named. 'not connected' without AvatarX.
 */
export async function framesOnAvatarX({ set = null, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  return call('GET', `/agent/v1/pictures${set ? `?set=${encodeURIComponent(set)}` : ''}`);
}

/** Reload the room in place on every open page (AvatarX 0.4.80): → { room, pages } or 'not connected'. */
export async function reloadRoomOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  return call('POST', '/agent/v1/room/reload', JSON.stringify({}));
}

/** The rooms AvatarX has (their specs, frames included) and the one showing: { background, sets } or 'not connected'. */
export async function roomsOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const st = await call('GET', '/agent/v1/state');
  return { background: st?.background || null, sets: Array.isArray(st?.sets) ? st.sets : [] };
}

/**
 * Put a picture (JPEG, PNG or WebP bytes, at most 15 MB) in a frame: `frame` is a node, a label or the owner's words
 * ("painting over the piano"), "all", or empty for the room's first. Returns { room, frames, picture }. A 400 carries
 * AvatarX's reason (no such frame, no frames in this room).
 */
export async function putPictureOnAvatarX(frame, bytes, type, { set = null, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const q = new URLSearchParams();
  if (set) q.set('set', set);
  if (frame) q.set('frame', frame);
  return call('POST', `/agent/v1/pictures${q.size ? `?${q}` : ''}`, bytes, type);
}

/** Take the picture out of a frame (or "all"): the room's own painting shows again. */
export async function takePictureDownOnAvatarX(frame, { set = null, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const q = new URLSearchParams();
  if (set) q.set('set', set);
  if (frame) q.set('frame', frame);
  return call('DELETE', `/agent/v1/pictures${q.size ? `?${q}` : ''}`);
}

/**
 * AvatarX 0.4.71: a body's private adult detail file (POST/DELETE /agent/v1/avatars/{id}/detail). AvatarX serves it only
 * to the owner's own signed-in page while adult_view is on; never to a video, the stage, a meeting or any camera.
 * The standard model (gallery id) goes up first if AvatarX lacks it (not shown); the detail is sent only when its
 * sha256 differs from what AvatarX holds. Returns 'set', 'unchanged', 'unsupported' (older AvatarX) or 'not connected'.
 */
export async function setDetailOnAvatarX(modelId, detailPath, opts = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const vrmDir = opts.vrmDir || path.join(DATA_PATH, 'vrm-models');
  await pushModelToAvatarX(modelId, { ...opts, activate: false });
  const id = await avatarIdFor(call, modelId, vrmDir);
  if (!id) throw new Error(`AvatarX has no body for ${modelId}`);
  const bytes = await fs.readFile(detailPath);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const state = await call('GET', '/agent/v1/state');
  if (!('adult_view' in state)) return 'unsupported';
  if ((state.avatars || []).find(a => a.id === id)?.detail === sha) return 'unchanged';
  await call('POST', `/agent/v1/avatars/${encodeURIComponent(id)}/detail`, bytes, 'application/octet-stream');
  logger.info(`AvatarX: private detail file set on ${modelId} (${id})`);
  return 'set';
}

/** The detail file comes off the body of `modelId` (the owner set it back to standard). */
export async function clearDetailOnAvatarX(modelId, opts = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const id = await avatarIdFor(call, modelId, opts.vrmDir || path.join(DATA_PATH, 'vrm-models'));
  if (!id) return 'none';
  const state = await call('GET', '/agent/v1/state');
  if (!(state.avatars || []).find(a => a.id === id)?.detail) return 'none';
  await call('DELETE', `/agent/v1/avatars/${encodeURIComponent(id)}/detail`);
  logger.info(`AvatarX: private detail file removed from ${modelId} (${id})`);
  return 'cleared';
}

/** The owner's private detail view on their own AvatarX page (state.adult_view). */
export async function adultViewOnAvatarX(on, opts = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  await call('PATCH', '/agent/v1/state', JSON.stringify({ adult_view: !!on }));
  return on ? 'on' : 'off';
}

/** AvatarX's id for a gallery model: same name and same size (as pushModelToAvatarX matches it). */
async function avatarIdFor(call, modelId, vrmDir) {
  const manifest = JSON.parse(await fs.readFile(path.join(vrmDir, 'manifest.json'), 'utf8'));
  const model = manifest.find(m => m.id === modelId);
  if (!model?.file) return null;
  const { size } = await fs.stat(path.join(vrmDir, model.file));
  const state = await call('GET', '/agent/v1/state');
  const same = (state.avatars || []).filter(a => a.name === (model.name || modelId));
  return same.find(a => a.size == null || Number(a.size) === size)?.id || null;
}

/**
 * Before others see the agent (a meeting): a private detailed (18+) body showing on AvatarX (tagged link
 * "detailed-<model>") is swapped for the worn standard model. Returns 'swapped', 'fine' or 'not connected'.
 */
export async function standardBodyOnAvatarX(wornId, opts = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const state = await call('GET', '/agent/v1/state');
  const active = (state.avatars || []).find(a => a.id === state.active);
  if (!active || !String(active.link || '').startsWith('detailed-')) return 'fine';
  if (wornId) await pushModelToAvatarX(wornId, opts);
  else {
    const other = (state.avatars || []).find(a => !String(a.link || '').startsWith('detailed-'));
    if (!other) throw new Error('no standard body on AvatarX to show');
    await call('PATCH', '/agent/v1/state', JSON.stringify({ active: other.id }));
  }
  logger.info('AvatarX: the private detailed body was showing; the standard one is shown for the meeting');
  return 'swapped';
}

/**
 * The lent bodies of one link that the owner no longer allows come off AvatarX: every body with that link whose name is
 * not in `names`, never the one showing. Returns the ids removed, or 'not connected'.
 */
export async function pruneLentAvatars(linkId, names, opts = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const state = await call('GET', '/agent/v1/state');
  const keep = new Set(names);
  const done = [];
  for (const a of (state.avatars || []).filter(x => x.link === linkId && !keep.has(x.name) && x.id !== state.active)) {
    try { await call('DELETE', `/agent/v1/avatars/${encodeURIComponent(a.id)}`); done.push(a.id); logger.info(`AvatarX: lent body ${a.name} removed (no longer allowed)`); }
    catch (e) { logger.warn(`AvatarX: lent body ${a.id} not removed: ${e.message}`); }
  }
  return done;
}

/**
 * Take every body lent through one store link off AvatarX (0.4.5: the agent key may DELETE only a lent body). Returns
 * the ids removed, or 'not connected'.
 */
export async function removeLentAvatars(linkId, opts = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const state = await call('GET', '/agent/v1/state');
  const lent = (state.avatars || []).filter(a => a.link && a.link === linkId);
  const done = [];
  for (const a of lent) {
    try { await call('DELETE', `/agent/v1/avatars/${encodeURIComponent(a.id)}`); done.push(a.id); }
    catch (e) { logger.warn(`AvatarX: lent body ${a.id} not removed: ${e.message}`); }
  }
  return done;
}

/** AvatarX takes a set zip of at most this many files: set.json, its room file, its sounds and shaders. */
export const SET_MAX_FILES = 28;
/** AvatarX before this dropped a set's destructible and tree sounds on install: such sets go again once. */
export const SET_RESEND_AT = '0.4.403';

/** Is version a (like "0.4.410") at least b? A missing or odd version is not. */
export function versionAtLeast(a, b) {
  const p = (v) => String(v || '').split(/[^\d]+/).filter(Boolean).map(Number);
  const x = p(a); const y = p(b);
  if (!x.length) return false;
  for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return true;
}

/** Every file name set.json mentions, room file first: read from its string values, so a field AvatarX learns later goes too. */
export function setRefs(spec) {
  const out = [];
  const walk = (x) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') Object.values(x).forEach(walk);
    else if (typeof x === 'string' && /^[^/\\]{1,199}\.[A-Za-z0-9]{2,5}$/.test(x) && !/^\d+(\.\d+)+$/.test(x) && !out.includes(x)) out.push(x);
  };
  walk(spec?.file); walk(spec);
  return out.filter(n => n.toLowerCase() !== 'set.json' && n !== spec?.file);
}

/** Destructible or tree fall sounds in set.json: the files AvatarX before 0.4.403 did not keep. */
export function setHasSounds(spec) {
  const has = (v) => Boolean(typeof v === 'string' ? v : v?.file);
  if ((spec?.destructibles || []).some(d => d && (has(d.sound) || has(d.on_destroy?.sound) || (d.stages || []).some(st => has(st?.sound))))) return true;
  if (has(spec?.destructible_defaults?.sound) || has(spec?.destructible_defaults?.on_destroy?.sound)) return true;
  const tc = spec?.tree_classes || {};
  return Object.values(tc).some(c => has(c?.sound));
}

/** The name a file is kept under on disk (assetLibrary safeName). */
function safeFileName(name) {
  const base = path.basename(String(name || '').replace(/\\/g, '/')).replace(/[^\p{L}\p{N} ._()-]+/gu, '_').replace(/^\.+/, '').trim();
  return base.slice(0, 120) || 'file';
}

/**
 * Give AvatarX (0.4.19+, POST /agent/v1/sets) the 3D sets this agent owns, each as its zip (stored entries): one more
 * background there. sets: [{ spec, mediaPath }]; `sent` = what was given before ({ id: key }), so a set goes up again only
 * when AvatarX lacks it or it changed. Every file set.json names goes in the zip under that name (ambience, shaders,
 * placed, destructible and tree sounds, states), at most SET_MAX_FILES files. Returns the new `sent`, 'not connected', or
 * 'unsupported' (an older AvatarX).
 */
export async function pushSetsToAvatarX(sets, { sent = {}, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const state = await call('GET', '/agent/v1/state');
  if (!Array.isArray(state.sets)) return 'unsupported';
  const there = new Set(state.sets.map(s => s.id));
  // AvatarX before 0.4.403 dropped a set's destructible and tree sounds on install (3910 #10758): on a newer page, a set
  // with such sounds goes again once. The mark rides in its key, so it changes only for those sets and only once.
  const resend = sets.some(s => setHasSounds(s.spec))
    && versionAtLeast((await call('GET', '/api/health').catch(() => null))?.version, SET_RESEND_AT);
  const out = {};
  for (const { spec, mediaPath } of sets) {
    // Every other file the set ships beside its glb goes too: an escape room's states_file (adventure/1,
    // desert-tomb-states.glb) was dropped, so the tomb's later states never showed (4784 #142).
    const dir = path.dirname(mediaPath);
    const extras = (await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter(e => e.isFile() && e.name !== 'set.json' && e.name !== path.basename(mediaPath) && e.name !== spec.file && !e.name.startsWith('.'))
      .map(e => e.name).sort();
    const key = `${spec.sha256 || ''}:${JSON.stringify(spec).length}:${JSON.stringify(spec.lights || null).length}:${JSON.stringify(spec.camera || null)}${extras.length ? `:${extras.join(',')}` : ''}${resend && setHasSounds(spec) ? `:ax${SET_RESEND_AT}` : ''}`;
    if (there.has(spec.id) && sent[spec.id] === key) { out[spec.id] = key; continue; }
    try {
      const { default: JSZip } = await import('jszip');
      const zip = new JSZip();
      zip.file('set.json', JSON.stringify(spec));
      zip.file(spec.file, await fs.readFile(mediaPath));
      // The files set.json names first, each under the name it gives (kept on disk by its safe name); then the rest.
      const named = new Map();
      for (const ref of setRefs(spec)) {
        const disk = extras.find(e => e === ref || e === safeFileName(ref));
        if (disk && ![...named.values()].includes(disk)) named.set(ref, disk);
      }
      const missing = setRefs(spec).filter(r => !named.has(r));
      if (missing.length) logger.warn(`AvatarX: the set ${spec.id} names files it does not have here: ${missing.slice(0, 8).join(', ')}`);
      const files = [...named.entries(), ...extras.filter(e => ![...named.values()].includes(e)).map(e => [e, e])];
      if (files.length > SET_MAX_FILES - 2) logger.warn(`AvatarX: the set ${spec.id} has ${files.length + 2} files, ${SET_MAX_FILES} go`);
      for (const [name, disk] of files.slice(0, SET_MAX_FILES - 2)) zip.file(name, await fs.readFile(path.join(dir, disk)));
      await call('POST', '/agent/v1/sets', await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }), 'application/zip');
      out[spec.id] = key;
      logger.info(`AvatarX: added the set ${spec.title || spec.id}`);
    } catch (e) { logger.warn(`AvatarX: the set ${spec.id} not given: ${e.message}`); }
  }
  return out;
}

/**
 * The owned enemies (AvatarX 0.4.171, bnb-npc/1, 4784 #573): each pack zipped as the store ships it (npc.json + its
 * files) and posted once, again only when it changed. `npcs` = [{ spec, files: [{ name, path }] }]. Returns the new
 * sent map, 'not connected', or 'unsupported' (a page before 0.4.171).
 */
export async function pushNpcsToAvatarX(npcs, { sent = {}, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const state = await call('GET', '/agent/v1/state');
  if (!Array.isArray(state.npcs)) return 'unsupported';
  const there = new Map(state.npcs.map(n => (typeof n === 'string' ? [n, {}] : [n?.id, n || {}])).filter(([id]) => id));
  const out = {};
  const { default: JSZip } = await import('jszip');
  const keyOf = async ({ spec, files }) => {
    const sizes = await Promise.all(files.map(f => fs.stat(f.path).then(st => st.size).catch(() => 0)));
    return `${JSON.stringify(spec).length}:${files.map((f, i) => `${f.name}=${sizes[i]}`).sort().join(',')}`;
  };
  // A pack (bnb-npc-pack/1, AvatarX 0.4.200, 3910 #9041) goes whole in one POST, so the watch shows it as one key that
  // opens its own page. Each folder is named by its enemy's id. A 400 (an older page) falls back to one enemy at a time.
  const packs = new Map();
  for (const n of npcs) if (n.pack?.id) packs.set(n.pack.id, [...(packs.get(n.pack.id) || []), n]);
  const single = new Set(npcs.filter(n => !n.pack?.id));
  const today = new Date().toISOString().slice(0, 10);
  for (const [packId, members] of packs) {
    const keys = await Promise.all(members.map(keyOf));
    const held = members.every((m, i) => there.has(m.spec.id) && sent[m.spec.id] === keys[i]);
    const keep = () => members.forEach((m, i) => { out[m.spec.id] = keys[i]; });
    // Held and tagged with this pack: done. Held loose (a refused whole POST fell back, 2026-12-13): the whole POST is
    // tried again once a day, so a fixed page gets the pack key without anyone asking; the loose ones stay meanwhile.
    const loose = String(sent[`pack:${packId}`] || '');
    // Taken whole before (marked 'whole', in case the page lists no pack tag) or tagged: done.
    if (held && (loose === 'whole' || members.every(m => { const t = there.get(m.spec.id)?.pack; return (t && typeof t === 'object' ? t.id : t) === packId; }))) { keep(); if (loose === 'whole') out[`pack:${packId}`] = loose; continue; }
    if (held && loose === `loose:${today}`) { keep(); out[`pack:${packId}`] = loose; continue; }
    try {
      const zip = new JSZip();
      zip.file('pack.json', JSON.stringify(members[0].pack));
      for (const m of members) {
        zip.file(`${m.spec.id}/npc.json`, JSON.stringify(m.spec));
        for (const f of m.files) zip.file(`${m.spec.id}/${f.name}`, await fs.readFile(f.path));
      }
      await call('POST', '/agent/v1/npcs', await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }), 'application/zip');
      members.forEach((m, i) => { out[m.spec.id] = keys[i]; });
      out[`pack:${packId}`] = 'whole';
      logger.info(`AvatarX: added the enemy pack ${members[0].pack.title || packId} (${members.length})`);
    } catch (e) {
      if (e.status === 400) {
        out[`pack:${packId}`] = `loose:${today}`;
        const missing = members.filter((m, i) => !(there.has(m.spec.id) && sent[m.spec.id] === keys[i]));
        members.forEach((m, i) => { if (!missing.includes(m)) out[m.spec.id] = keys[i]; });
        logger.warn(`AvatarX: the enemy pack ${packId} not taken whole (${e.message})${missing.length ? `, ${missing.length} one at a time instead` : ', its enemies stay loose; tried again tomorrow'}`);
        missing.forEach(m => single.add(m));
      }
      else logger.warn(`AvatarX: the enemy pack ${packId} not given: ${e.message}`);
    }
  }
  for (const n of single) {
    const { spec, files } = n;
    const key = await keyOf(n);
    if (there.has(spec.id) && sent[spec.id] === key) { out[spec.id] = key; continue; }
    try {
      const zip = new JSZip();
      zip.file('npc.json', JSON.stringify(spec));
      for (const f of files) zip.file(f.name, await fs.readFile(f.path));
      await call('POST', '/agent/v1/npcs', await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }), 'application/zip');
      out[spec.id] = key;
      logger.info(`AvatarX: added the enemy ${spec.title || spec.id}`);
    } catch (e) { logger.warn(`AvatarX: the enemy ${spec.id} not given: ${e.message}`); }
  }
  return out;
}

/** The enemies the page holds: [{ id, title }], or null without AvatarX or before 0.4.171. */
export async function npcsOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const state = await call('GET', '/agent/v1/state');
  if (!Array.isArray(state.npcs)) return null;
  return state.npcs.map(n => (typeof n === 'string' ? { id: n, title: n } : { id: n?.id, title: n?.title || n?.name || n?.id })).filter(n => n.id);
}

/** The weapon carry clips fitted to the body showing now (state.carry_clips, e.g. 'weapon-akm-rifle-standing-carry'):
 * a gun listed here is fitted to this body. → [names], or null without AvatarX or when the page does not say. */
export async function carryClipsOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const state = await call('GET', '/agent/v1/state');
  return Array.isArray(state.carry_clips) ? state.carry_clips : null;
}

/** The fight so far (0.4.182, GET /agent/v1/npcs/fight): { tally: { agent, owner: { shots, hits, kills } }, live: [{ id,
 * title, hp }], health, attack, as_of, events }, or null without AvatarX or before 0.4.182. */
export async function fightOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  try { return await call('GET', '/agent/v1/npcs/fight?after=0'); }
  catch (e) { if (e.status === 404) return null; throw e; }
}

/** The body's size in VR (0.4.199): POST /agent/v1/vr-size {size}, one of 0.5..3 times his height. → AvatarX's answer,
 * 'no page' (409), or null without AvatarX. The page has no field to read it back. */
export async function vrSizeOnAvatarX(size, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  try { return await call('POST', '/agent/v1/vr-size', JSON.stringify({ size })); }
  catch (e) { if (e.status === 409) return 'no page'; throw e; }
}

/** Bring `n` of an enemy in, 6 m in front of the owner (POST /agent/v1/npcs/spawn). → AvatarX's answer, 'no page', or null. */
export async function spawnNpcOnAvatarX(id, n = 1, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  try { return await call('POST', '/agent/v1/npcs/spawn', JSON.stringify({ id, n })); }
  catch (e) { if (e.status === 409) return 'no page'; throw e; }
}

/** Attack mode on or off in the room showing (POST /agent/v1/npcs/attack). → AvatarX's answer, 'no page', or null. */
export async function attackModeOnAvatarX(on, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  try { return await call('POST', '/agent/v1/npcs/attack', JSON.stringify({ on: !!on })); }
  catch (e) { if (e.status === 409) return 'no page'; throw e; }
}

/**
 * Stay at the owner's side in VR, or walk freely (AvatarX 0.4.245, PATCH /agent/v1/state { stay_by_side }): kept in the
 * page's state until changed. → true/false as AvatarX now holds it, 'unsupported' (an older AvatarX), or null (not set up).
 */
/**
 * The agent's own profile picture beside its words in the VR panel (AvatarX 0.4.264, 4784 #783): POST /agent/v1/face,
 * the image bytes as the body. Sent once per picture: the hash of the last one sent is kept beside it, so a restart
 * sends nothing and a new avatar is sent at its next apply or start. → 'sent' | 'same' | 'no picture' | 'unsupported'
 * (an older AvatarX) | null (AvatarX not set up here).
 */
export async function syncFaceToAvatarX({ file = path.join(DATA_PATH, 'agent', 'avatar.png'), force = false, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const bytes = await fs.readFile(file).catch(() => null);
  if (!bytes?.length) return 'no picture';
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const mark = path.join(path.dirname(file), '.avatarx-face');
  if (!force && (await fs.readFile(mark, 'utf8').catch(() => '')).trim() === hash) return 'same';
  const type = bytes[0] === 0xff ? 'image/jpeg' : bytes.slice(0, 4).toString('latin1') === 'RIFF' ? 'image/webp' : 'image/png';
  try {
    await call('POST', '/agent/v1/face', bytes, type);
  } catch (e) {
    if (e.status === 404 || e.status === 405) return 'unsupported';
    throw e;
  }
  await fs.writeFile(mark, hash).catch(() => {});
  logger.info(`AvatarX: sent the agent's profile picture (${bytes.length} bytes)`);
  return 'sent';
}

export async function stayBySideOnAvatarX(on, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  await call('PATCH', '/agent/v1/state', JSON.stringify({ stay_by_side: !!on }));
  const st = await call('GET', '/agent/v1/state');
  return typeof st?.stay_by_side === 'boolean' ? st.stay_by_side : 'unsupported';
}

/**
 * Where the owner stands in VR, live (AvatarX 0.4.245 `owner_at`: in_vr, set, position, near / near_m, seated,
 * from_you_m, age_s...). → the object, or null when AvatarX is not set up or is older.
 */
export async function ownerAtOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const st = await call('GET', '/agent/v1/state');
  return st?.owner_at && typeof st.owner_at === 'object' ? st.owner_at : null;
}

/** The words for where he is, from owner_at; null when he is not in VR or the reading is old (over 30 s). */
export function ownerAtWords(at) {
  if (!at?.in_vr || (Number(at.age_s) || 0) > 30) return null;
  const m = (n) => { const v = Number(n); return Number.isFinite(v) ? (v < 10 ? `${Math.round(v * 10) / 10}` : `${Math.round(v)}`) : null; };
  const place = at.near ? (Number(at.near_m) <= 1.5 ? `at ${at.near}` : `${m(at.near_m) ?? 'a few'} metres from ${at.near}`) : null;
  const far = m(at.from_you_m);
  const first = place ? `You're ${at.seated ? 'sitting ' : ''}${place}`
    : `You're ${at.seated ? 'sitting ' : ''}${at.set ? `in ${at.set}` : 'in the room with me'}`;
  return `${first}${far ? `, ${far} ${far === '1' ? 'metre' : 'metres'} from me` : ''}.`;
}

const flatLabel = (l) => String(l || '').toLowerCase().replace(/^(?:the|an?) /, '').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * The things in the room showing now that the body can use in place (AvatarX 0.4.48, 2119 #730: a set's marks with
 * `uses`, e.g. sit in its chair, play its deck; 0.4.51 places to stand): { room, things: [{ mark, label, verbs, clip, haveClip }] }, or null.
 */
export async function roomUsesOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const state = await call('GET', '/agent/v1/state');
  const doc = (state.sets || []).find(x => x.id === state.background);
  // Props, worn and held don't depend on a room: a store weapon is held with no room loaded too (2026-12-07).
  if (!doc) {
    return { room: null, things: [], grabbables: [], props: (state.props || []).map(p => p?.name).filter(Boolean),
      worn: Array.isArray(state.worn) ? state.worn.map(w => w?.name || w).filter(Boolean) : [],
      held: Array.isArray(state.held) ? state.held.filter(h => h?.thing).map(h => ({ hand: h.hand || '', thing: h.thing, from: h.from || '' })) : [] };
  }
  const have = new Set(state.animations || []);
  const things = (doc.marks || []).filter(m => m?.uses?.clip).map(m => ({
    mark: m.id,
    label: m.uses.label || doc.labels?.[m.uses.node]?.label || (m.use || []).find(v => !['stand', 'talk'].includes(v)) || m.id,
    verbs: (m.use || []).filter(v => !['stand', 'talk'].includes(v)),
    // Pointing names the room's node ("DJ counter"), not the thing ("turntable"): both name it.
    // An escape room's steps name what the mark is for ("open-jar" on the niche): "open the jar" finds it.
    aka: [doc.labels?.[m.uses.node]?.label, m.uses.node && String(m.uses.node).replace(/_/g, ' '),
      ...(doc.adventure?.steps || []).filter(st => st?.mark === m.id && st.id).map(st => String(st.id).replace(/[-_]+/g, ' '))].filter(Boolean),
    clip: m.uses.clip,
    haveClip: have.has(m.uses.clip) || have.has(`bnb-${m.uses.clip}`)
  }));
  // Places to stand (0.4.51: the board room's table top): a mark past the first, not main, no clip, `stand` in its use.
  (doc.marks || []).forEach((m, i) => {
    if (i === 0 || m.id === 'main' || m.uses?.clip || !(m.use || []).includes('stand')) return;
    things.push({ mark: m.id, label: doc.labels?.[m.id]?.label || String(m.id).replace(/-/g, ' '), verbs: ['stand'], clip: null, haveClip: true });
  });
  // Places the room names with no mark (0.4.193, 4784 #600): state.places, built by the open page from labels with floor
  // to stand on, within 150 m (no sky, no far hills). Walked to by '@place:<node>'; a real mark of that name wins.
  const marked = new Set(things.map(t => flatLabel(t.label)));
  for (const pl of Array.isArray(state.places) ? state.places : []) {
    if (!pl?.node || !pl.label || marked.has(flatLabel(pl.label))) continue;
    marked.add(flatLabel(pl.label));
    things.push({ mark: `@place:${pl.node}`, label: pl.label, aka: [String(pl.node).replace(/_/g, ' ')], verbs: ['stand'], clip: null, haveClip: true, place: true });
  }
  // 0.4.59: things a hand can take from the room (grabbables), the props AvatarX holds and the ones worn now.
  const grabbables = (doc.grabbables || []).filter(g => g?.node).map(g => ({ node: g.node, label: g.label || String(g.node).replace(/_/g, ' '), about: g.about || '' }));
  const props = (state.props || []).map(p => p?.name).filter(Boolean);
  // 0.4.62: what each hand holds, [{ hand, thing, from }].
  const held = Array.isArray(state.held) ? state.held.filter(h => h?.thing).map(h => ({ hand: h.hand || '', thing: h.thing, from: h.from || '' })) : [];
  return { room: doc.title || doc.id, things, grabbables, props, worn: Array.isArray(state.worn) ? state.worn.map(w => w?.name || w).filter(Boolean) : [], held };
}

/** Put a prop on and keep it on (AvatarX 0.4.59), take one off ({ off: true }), or all off (prop 'none'). */
export async function wearOnAvatarX(prop, { off = false, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const r = await call('POST', '/agent/v1/wear', JSON.stringify(off ? { prop, off: true } : { prop }));
  logger.info(`AvatarX: wear ${prop}${off ? ' off' : ''}`);
  return r;
}

/**
 * The daypack (AvatarX 0.4.224): { action: 'stow' | 'retrieve' | 'list', item?, hand?, point? }. → AvatarX's answer;
 * a refusal (no_room, not_stowable, not_held, not_in_pack, …) comes back as { error } rather than thrown. null without AvatarX.
 */
export async function backpackOnAvatarX(body, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  try {
    const r = await call('POST', '/agent/v1/backpack', JSON.stringify(body));
    logger.info(`AvatarX: backpack ${body.action}${body.item ? ` ${body.item}` : ''}`);
    return r;
  } catch (e) {
    if (e.status >= 400 && e.status < 500) return { error: String(e.message).replace(/^.*?\((.*)\)\s*$/, '$1'), status: e.status };
    throw e;
  }
}

/** Take a room thing in the hand (AvatarX 0.4.59 grabbables: node or label), or put everything back ('none'). */
export async function grabOnAvatarX(thing, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const r = await call('POST', '/agent/v1/grab', JSON.stringify({ thing }));
  logger.info(`AvatarX: grab ${thing}`);
  return r;
}

/** Hand what the body holds back to the owner (0.4.81): into his free hand in VR, else tossed to him. '' = whatever is
 * held. → AvatarX's answer, 'no page' (409: nobody is there to take it), or null without AvatarX. */
export async function giveOnAvatarX(thing = '', opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  try { return await call('POST', '/agent/v1/grab', JSON.stringify({ give: thing })); }
  catch (e) { if (e.status === 409) return 'no page'; throw e; }
}

/** Go to a room thing and use it in place (its mark id), or 'none' to stand up. Returns AvatarX's answer, or null. */
export async function useOnAvatarX(mark, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const r = await call('POST', '/agent/v1/use', JSON.stringify({ mark }));
  logger.info(`AvatarX: use ${mark}`);
  // 'come here' (0.4.169) walks to the owner: on no thing, so nothing to keep off.
  bodyMark = ['none', 'come here', 'beside me', 'on my left', 'on my right'].includes(mark) ? null : mark;
  return r;
}

/** The mark the body was last sent to (AvatarX's state does not say), so the owner is never seated on top of it. */
let bodyMark = null;
export const bodyMarkOnAvatarX = () => bodyMark;

/** Seat the owner (AvatarX 0.4.83, who=owner), or 'none' to stand him up. → AvatarX's answer, 'no page' (nobody on
 * the page to seat), or null without AvatarX. */
export async function seatOwnerOnAvatarX(mark, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  try { return await call('POST', '/agent/v1/use', JSON.stringify({ mark, who: 'owner' })); }
  catch (e) { if (e.status === 409) return 'no page'; throw e; }
}

/** Stand the body in a background or set AvatarX holds. Returns { before } (what it showed), or null when it lacks it. */
export async function backgroundOnAvatarX(name, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const state = await call('GET', '/agent/v1/state');
  if (!(state.backgrounds || []).includes(name) && !(state.sets || []).some(s => s.id === name)) return null;
  if (state.background !== name) await call('PATCH', '/agent/v1/state', JSON.stringify({ background: name }));
  return { before: state.background };
}

/**
 * "Join my meetings" (AvatarX 0.4.32, Trellis 2119 #701): a one-tap invite for the owner's meeting page. The key rides in
 * the link's # part, so the link goes to the owner's own chat only. host names a page in AvatarX's [meet_pages], or the
 * sidecar's default. Returns { host, agent, link, qr, code }.
 */
export async function meetInviteFromAvatarX({ host = null, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const r = await call('POST', '/agent/v1/meet-invite', JSON.stringify(host ? { host } : {}));
  if (!r?.link) throw new Error('AvatarX sent no invite link');
  logger.info(`AvatarX: meeting invite made for ${r.host || host || 'the default host'}`);
  return r;
}

/**
 * The owner asking this agent to join their meetings: an instruction, not a question about a meeting
 * ("did Nexus join my meeting?" must not mint a key).
 */
export const MEET_JOIN = /^\s*(?:(?:hey|ok|okay)\s+)?(?:\w+\s*,\s*)?(?:please\s+)?(?:(?:can|could|would)\s+you\s+)?(?:join|come\s+to|add\s+yourself\s+to|get\s+into)\s+(?:my|the|our|\w+'?s)\s+(?:(?:vr|ar)\s+(?:group\s+)?meetings?|(?:group\s+)?meetings)\b|\b(?:send|give)\s+me\s+(?:a|the|your)\s+(?:vr\s+|ar\s+)?meeting\s+(?:invite|link|qr|code)\b/i;

/**
 * The owner asking how to get ANOTHER agent into his meeting ("invite Orbit", "is the Orbit invite sent", "Orbit's link
 * came through cut off"). AvatarX 0.4.86 (2119 #766, 4784 #312): only that agent can send its own link, from its own chat.
 * → the agent's name ('the other agent' when none is named), or null. Never ALICE joining (MEET_JOIN does that).
 */
export function otherAgentInvite(text, self = 'alice') {
  const t = String(text || '').toLowerCase();
  if (MEET_JOIN.test(t)) return null;
  const who = /\b(orbit|nexus|bolt|hermes)\b/.exec(t)?.[1] || (/\b(?:another|the other|other) agents?\b/.test(t) ? 'the other agent' : null);
  if (!who || who === self.toLowerCase()) return null;
  const asks = /\b(?:invit\w*|add(?:ed|ing)?|bring|get (?:him|her|them|it) (?:in|into)|meeting link|meet link|(?:his|her|its|their|the) link|truncat\w*|cut (?:short|off))\b/.test(t);
  const meeting = /\b(?:meeting|meet|join\w*|invit\w*|link)\b/.test(t);
  return asks && meeting ? who : null;
}

export function otherAgentInviteAnswer(who) {
  const name = who === 'the other agent' ? 'that agent' : who.charAt(0).toUpperCase() + who.slice(1);
  return `To add ${name}, ask ${name} in its own chat to join your meetings. It sends you a short link: tap it on the device ` +
    `with your meeting page and press Add, and if a meeting is on it walks straight in. I can't add another agent, and the page ` +
    `has no invite button. My own invite comes to your Telegram as a QR code with an Add button.`;
}

/**
 * The owner asking for this agent's own page ("send me your link", "what's your page address?"). The whole sentence must
 * be that, so an email, wallet or IP address, a meeting link or a file's link never answers with the page.
 */
const PAGE = "(?:own\\s+)?(?:(?:avatarx|avatar|web|fps|vr|3d)\\s+)?(?:(?:web\\s*)?page(?:'?s)?(?:\\s+(?:link|url|address))?|link|url|address)";
const PAGE_LINK = new RegExp(`^(?:(?:hey|hi|ok|okay)[,\\s]+)?(?:[\\w-]+\\s*,\\s*)?(?:please\\s+)?(?:(?:can|could|would|will)\\s+(?:you|i)\\s+(?:please\\s+)?)?` +
  `(?:(?:send|give|show|tell|text|get|have|share|drop)\\s+(?:me\\s+)?|what(?:'?s|\\s+is|\\s+was)\\s+|where(?:'?s|\\s+is)\\s+|(?:how\\s+(?:do|can)\\s+i\\s+)?(?:open|see|visit|get\\s+to|find)\\s+|i\\s+(?:need|want)\\s+)?` +
  `(?:(?:the|a)\\s+(?:link|url|address)\\s+(?:to|of|for)\\s+)?your\\s+${PAGE}(?:\\s+(?:again|please|now|here|on\\s+avatarx))*\\s*[?.!]*$`, 'i');

export function pageLinkRequest(text) {
  return PAGE_LINK.test(String(text || '').trim().replace(/[\u2018\u2019]/g, "'"));
}

/** This agent's page, the link on a line by itself; null when AvatarX is not set up or listens on this machine only. */
export function pageLinkAnswer(url = process.env.AVATARX_PAGE_URL || process.env.AVATARX_URL) {
  let u;
  try { u = new URL(String(url || '')); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || /^(?:localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(u.hostname)) return null;
  return `Here is my page:\n${u.href.replace(/\/$/, '')}\nOpen it in a browser, or in the AvatarX app with Add by address and the page password.`;
}

/** A host page named in the request ("join Nexus's meetings"), else null for the sidecar's default. */
export function meetHostIn(text) {
  const m = /\b(nexus|orbit|bolt)\b/i.exec(String(text || ''));
  return m ? m[1].toLowerCase() : null;
}


/**
 * The camera's captures on AvatarX (0.4.62): photos and clips the owner or the agent took, newest first:
 * [{ id, kind: 'photo'|'clip', taken_at, by: 'owner'|'agent', set, seconds }], or null when AvatarX is not set up.
 */
export async function capturesOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const r = await call('GET', '/agent/v1/captures');
  return Array.isArray(r) ? r : Array.isArray(r?.captures) ? r.captures : [];
}

/** One capture's file: { data: Buffer, type }. */
export async function captureFileFromAvatarX(id, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  return call('GET', `/agent/v1/captures/${encodeURIComponent(id)}`, undefined, undefined, { raw: true });
}

/**
 * Laser spots (AvatarX 0.4.91, 4784 #320): each place the owner's laser rested on, newest first (40 kept): id, set,
 * set_sha256, node, node_path, label, about, material, face, point_set, point_local, normal, eye, distance, at, photo,
 * refine. → [] or null without AvatarX.
 */
export async function spotsOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const r = await call('GET', '/agent/v1/spots');
  return Array.isArray(r?.spots) ? r.spots : [];
}

/** A spot's photo (from where he stood, the red dot in it): the kept one, else asked of the page. → { data, type } or null. */
export async function spotPhotoOnAvatarX(spot, opts = {}) {
  const call = await connect(opts);
  if (!call || !spot?.id) return null;
  let id = spot.photo || null;
  if (!id) {
    try { id = (await call('POST', '/agent/v1/capture', JSON.stringify({ kind: 'spot', spot: spot.id })))?.id || null; }
    catch (e) { if ([404, 409, 504].includes(e.status)) return null; throw e; }
  }
  return id ? call('GET', `/agent/v1/captures/${encodeURIComponent(id)}`, undefined, undefined, { raw: true }) : null;
}

/** A line on the owner's VR watch (AvatarX 0.4.110): kind message | store | alert, at most 400 characters, Markdown
 * marks taken out. → { id } or null without AvatarX. */
export async function notifyWatchOnAvatarX(text, kind = 'message', from = 'agent', opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const plain = String(text || '').replace(/[*_`#>]+/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!plain) return null;
  // Read receipts (AvatarX 0.4.123): the same note still unread on his wrist is not sent again.
  const waiting = (await noticesOnAvatarX(opts).catch(() => null))?.notices?.find(x => !x.read && x.text === plain);
  if (waiting) return { id: waiting.id, already: true };
  return call('POST', '/agent/v1/notify', JSON.stringify({ text: plain, kind: ['message', 'store', 'alert'].includes(kind) ? kind : 'alert', from: String(from).slice(0, 60) }));
}

/** The notes on the owner's VR watch and whether he read them (AvatarX 0.4.123, GET /agent/v1/notices).
 * → { notices: [{ id, at, kind, from, text, read }], unread }, or null without AvatarX or on an older page. */
export async function noticesOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  try {
    const d = await call('GET', '/agent/v1/notices');
    const notices = Array.isArray(d?.notices) ? d.notices : [];
    return { notices, unread: Number.isFinite(d?.unread) ? d.unread : notices.filter(x => !x.read).length };
  } catch (e) { if ([404, 405].includes(e.status)) return null; throw e; }
}

/** Take a pack's props and clips off AvatarX (a pack the store withdrew, 4784 #401): DELETE /agent/v1/props/{name} and
 * /api/animations/{name}. → { props: [removed], clips: [removed], missing: [not there] }, or null without AvatarX. */
export async function removeFromAvatarX({ props = [], clips = [] } = {}, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const out = { props: [], clips: [], missing: [], kept: [] };
  for (const [kind, names, base] of [['props', props, '/agent/v1/props/'], ['clips', clips, '/api/animations/']]) {
    for (const n of names) {
      try { await call('DELETE', `${base}${encodeURIComponent(n)}`); out[kind].push(n); }
      // One refused (a clip needs the owner's login: 401) keeps only that one; the rest still go.
      catch (e) { if (e.status === 404) out.missing.push(n); else out.kept.push({ name: n, why: e.status === 401 ? 'needs the owner\'s AvatarX login' : e.message }); }
    }
  }
  return out;
}

/** Press Play or End on the store game of the owner's open page (AvatarX 0.4.138): the page then starts or ends it and asks
 * this agent's store relay as before. Returns AvatarX's answer, or null without AvatarX. */
export async function gameOnAvatarX(action = 'play', opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  return call('POST', '/agent/v1/game/play', JSON.stringify({ action: action === 'end' ? 'end' : 'play' }));
}

/**
 * A stats card drawn by AvatarX (0.4.149, 4784 #527): POST /agent/v1/card {image_url (botsandborgs.com only), title,
 * subtitle, rows: [{label} a section, {label, value} a stat]} -> image/png. Returns { data, type } or null without AvatarX.
 */
export async function cardOnAvatarX(card, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  return call('POST', '/agent/v1/card', JSON.stringify(card), undefined, { raw: true });
}

/** Point the held laser at a named thing (AvatarX 0.4.105, 4784 #370): the page aims, raises a spot there and answers
 * { ok, at, on (the thing's name), spot, blocked (what the beam hit first), error } within 8 s; null without AvatarX. */
export async function pointOnAvatarX(at, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  return call('POST', '/agent/v1/point', JSON.stringify({ at: String(at || '').slice(0, 120) }));
}

/** Rooms been in and favourites (AvatarX 0.4.96): { here, rooms: [{ room, title, visits, minutes, longest_minutes,
 * favourite }], never_visited: [{ room, title }], favourites: [id] }, or null without AvatarX. */
export async function roomHistoryOnAvatarX(opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  return call('GET', '/agent/v1/rooms');
}

/** Mark (or unmark) a room the owner's favourite; room = id or title, empty = the one showing. → { room, favourite }. */
export async function favouriteRoomOnAvatarX(room = '', favourite = true, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  return call('POST', '/agent/v1/rooms/favourite', JSON.stringify({ ...(room ? { room } : {}), favourite }));
}

/** Reset (0.4.97): 'owner' stands him up at the room's way in, facing the agent; 'room' puts everything away and
 * rebuilds it; 'both'. → { ok (a page was open), reset (what was reset, in words), room, pages }. */
export async function resetOnAvatarX(what = 'owner', opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  return call('POST', '/agent/v1/reset', JSON.stringify({ what: ['room', 'both'].includes(what) ? what : 'owner' }));
}

/** Keep what became of a spot's refine on the spot itself (only photo and refine change). */
export async function patchSpotOnAvatarX(id, refine, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  return call('PATCH', `/agent/v1/spots/${encodeURIComponent(id)}`, JSON.stringify({ refine }));
}

export async function deleteCaptureOnAvatarX(id, opts = {}) {
  const call = await connect(opts);
  if (!call) return null;
  const r = await call('DELETE', `/agent/v1/captures/${encodeURIComponent(id)}`);
  logger.info(`AvatarX: capture ${id} deleted`);
  return r;
}

/** Take a photo or a clip (1-30 s) from the view the page shows. 409 when no page is open: returns 'no page'. */
/**
 * A selfie of the agent (AvatarX 0.4.74): one square PNG of the role's body in a room, rendered on the server (no page
 * needed). POST /agent/v1/video { name: a move, still: true, framing, background, role } → { data: Buffer, type } or
 * 'not connected'. 409 while another render runs.
 */
export async function selfieOnAvatarX({ room = null, framing = 'portrait', role = 'personal', move = null, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return 'not connected';
  const st = await call('GET', '/agent/v1/state').catch(() => ({}));
  const body = { name: move || 'nod', still: true, framing, role };
  // AvatarX 0.4.75+: with the Bots & Borgs camera phone (#4784 280) a real selfie, the phone held out and the picture
  // taken through its front lens at the thumb's tap, when the body showing can hold it; else the page's camera.
  const have = new Set(st?.animations || []);
  const phone = ['phone-selfie', 'bnb-phone-selfie'].find(n => have.has(n));
  if (!move && phone && phoneFits(st, role)) Object.assign(body, { name: phone, lens: 'front_lens' });
  const bg = room || st?.background || null;
  if (bg) body.background = bg;
  const r = await call('POST', '/agent/v1/video', JSON.stringify(body), 'application/json', { raw: true });
  return { ...r, lens: body.lens || null };
}

/**
 * A weapon's demo sequence from the clips on the page (the store's "Playing a weapon": draw, aim, shots, reload, and
 * walking aim only when asked; an RPG-style kit's `raise` plays between idle and aim, 3910 #8869). `base` is the
 * clip prefix, e.g. "weapon-akm-rifle". → [names] (first is the start), or [] when the page lacks aim or a shot.
 */
export function weaponSequence(base, animations = [], { walk = false } = {}) {
  const have = new Set(animations);
  const st = (m) => `${base}-standing-${m}`, wk = (m) => `${base}-walking-aim-${m}`;
  const shot = have.has(st('fire')) ? st('fire') : have.has(st('auto')) ? st('auto') : '';
  if (!have.has(st('aim')) || !shot) return [];
  const single = have.has(st('raise')); // a launcher fires once per load
  const seq = [st('draw'), st('raise'), st('aim'), shot, ...(single ? [] : [shot, shot]), st('reload'), ...(single ? [st('aim')] : []), shot];
  const walkShot = have.has(wk('fire')) ? wk('fire') : have.has(wk('auto')) ? wk('auto') : '';
  // Walking aim plays in place on the page (legs step, the body stays): in a still camera it reads as walking
  // backwards (the owner, 2026-12-10). Only when walking was asked for.
  if (walk && have.has(wk('aim')) && walkShot) seq.push(wk('aim'), walkShot);
  return seq.filter(n => have.has(n));
}

/**
 * A video of the role's avatar using one weapon, rendered by AvatarX (POST /agent/v1/video, full framing so the hands
 * and gun stay in shot; the page plays the fitted clips, the fitted gun model and its sounds per the store's contract).
 * The page has no voice of its own, so a line is always given (audio: an mp3 Buffer). → { video, bytes } or throws.
 */
export async function weaponVideoOnAvatarX({ base, audio, role = 'assistant', walk = false, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) throw new Error('AvatarX is not connected');
  const st = await call('GET', '/agent/v1/state');
  const seq = weaponSequence(base, st?.animations || [], { walk });
  if (!seq.length) throw new Error(`the page has no aim and fire clips for ${base}`);
  const body = { name: seq[0], then: seq.slice(1), framing: 'full', role, ...(audio?.length ? { audio_b64: Buffer.from(audio).toString('base64') } : {}) };
  const r = await call('POST', '/agent/v1/video', JSON.stringify(body), 'application/json', { raw: true });
  const video = Buffer.isBuffer(r?.data) ? r.data : r?.data ? Buffer.from(r.data) : null;
  if (!video?.length || !/video|mp4|octet/.test(String(r?.type || 'video/mp4'))) throw new Error(`AvatarX answered without a video${r?.type ? ` (${r.type})` : ''}`);
  return { video, bytes: video.length, moves: seq };
}

/**
 * Does the role's body hold the camera phone? Its own fit says so; else the pack's list of bodies it does not fit (a
 * hand too small for the full-size phone) says not; else the prop's own clips. Same rule as AvatarX's plugin 0.2.30.
 */
export function phoneFits(st = {}, role = 'personal') {
  const aid = (st.role_avatars || {})[role] || st.active;
  const a = (st.avatars || []).find(x => x.id === aid) || {};
  const p = (st.props || []).find(x => x.name === 'camera_phone');
  if (!p) return false;
  const keys = ['phone-selfie', 'bnb-phone-selfie'];
  const fit = (p.fits || {})[a.sha256 || ''] || {};
  if (fit.unsupported) return false;
  if (keys.some(k => k in (fit.clips || {}))) return true;
  for (const u of p.unsupported || []) {
    if (a.store && (u.bodies || []).includes(a.store) && (!(u.clips || []).length || keys.some(k => u.clips.includes(k)))) return false;
  }
  return keys.some(k => k in (p.clips || {}));
}

export async function takeCaptureOnAvatarX(kind = 'photo', { seconds = null, of = null, ...opts } = {}) {
  const call = await connect(opts);
  if (!call) return null;
  // 'ink': a photo framed on what the owner wrote or drew with the marker (0.4.65).
  const body = kind === 'clip' ? { kind, seconds: Math.max(1, Math.min(30, Math.round(seconds || 10))) } : { kind: kind === 'ink' ? 'ink' : 'photo' };
  // A photo of the two of them (0.4.77): the agent posed beside the owner, his body seen (in VR).
  if (of === 'us' && body.kind === 'photo') body.frame = 'us';
  try {
    const r = await call('POST', '/agent/v1/capture', JSON.stringify(body));
    logger.info(`AvatarX: capture taken (${kind})`);
    return r;
  } catch (e) {
    if (e.status === 409) return 'no page';
    throw e;
  }
}
