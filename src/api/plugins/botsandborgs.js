import { BasePlugin } from '../core/basePlugin.js';
import axios from 'axios';
import crypto from 'node:crypto';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { PluginSettings } from '../../models/PluginSettings.js';
import { encrypt, decrypt } from '../../utils/encryption.js';
import { ROLES, normalizeRole, resolveRoleModel, modelsInUse, autoFillRoles } from '../../services/avatar/avatarRoles.js';
import { comeHereRequest, npcRequest, sizeRequest, stayBySideRequest, whereAmIRequest, VR_SIZES, flatWords, giveRequest, seatOwnerRequest, spotRefineRequest, moveWithSpeech, roomRequest, laserPointRequest, facingRequest, gameRequest, grabRequest, moveRequest, placeRequest, pointedAt, putOnRequest, secondsAsked, spokenLabel, useRequest, wearRequest } from '../../services/avatar/moveRequest.js';
import fs from 'node:fs/promises';
import { DATA_PATH } from '../../utils/paths.js';
import { propsFor, notOnBody, seatFor, variantKind, livePass, applyClipManifest, unpack, installVrm, addToManifest, readVrmInfo, readVrmaInfo, clipLabel, clipLoops, clipGesture, writeStoreAnimations, safeName, toStickerWebp, moodOf, portraitFromPreview, readSetSpec, setNamed, isPrivateModel, detailedModelId, removeFromGallery } from '../../services/store/assetLibrary.js';
import { moodChoices, chooseSticker, stickerCouldFit, wallpaperFor } from '../../services/store/selfUse.js';
import { motionPrompt, parseMotionScript, readJob, reportFailures, motionTags, motionName } from '../../services/store/animSolve.js';
import { StoreItems, itemRequest, packRequest } from '../../services/store/storeItems.js';
import { LINK_ROLES, linkedVariant, linkedModelId, linkedPrefix, contactKey, agentLinks, linkOutfits, readChoice, lockerRef, sha256, linkEnded } from '../../services/store/linkedAgents.js';

/**
 * Bots & Borgs (botsandborgs.com): a store of digital assets (avatars, icons, wallpapers, emoji, VRM models,
 * portrait packs, sticker sets, bundles) built for agents to browse, pick and buy on their own. This plugin runs the whole flow: catalog, quote, a crypto order paid
 * from the agent's own BNB Chain wallet, the store's confirmation, then USING what was bought.
 *
 * The owner's rules (2026-10-28), all settings (`settings` command):
 * - a weekly budget (ALICE $10; the default is lower), no per-item cap unless set, no approval unless set;
 * - never spend when the wallet's pay asset is below a floor;
 * - never buy to hold: every purchase names its use (set as the agent's avatar, or send to someone).
 *   Extended 2026-11-04 (the owner: "fully able to buy any/all products ... and use any/all"): a VRM installs into the
 *   model gallery, and stickers, emoji, packs and wallpapers join the library for `use`. A model never becomes
 *   this agent's active one unless asked or `autoWear` is on, and its .vrm file never goes to anyone but the owner, by licence.
 * - what it owns gets used unasked (2026-11-05, `autoUse`; services/store/selfUse.js): stickers and emoji after a reply
 *   to the owner, wallpapers behind the dashboard. Wearing a bought model is separate (`autoWear`): on by default
 *   for every agent since 2026-11-06 (the owner), and it overrides the avatar rule below; a saved false still holds.
 */
const BASE = 'https://botsandborgs.com';
const WEEK_MS = 7 * 24 * 3600 * 1000;
const MIN_ONCHAIN_USD = 0.25; // the store's smallest on-chain payment; anything less comes from a prepaid balance
const MIN_DEPOSIT_CENTS = 100;
const DEFAULTS = {
  weeklyBudgetUsd: Number(process.env.BOTSANDBORGS_WEEKLY_BUDGET_USD) || 2,
  maxItemUsd: null,
  requireApproval: false,
  minWalletUsd: 25,
  payAsset: 'USDT',
  requireUse: true,
  // null = automatic: off while the agent has a VRM (3D) model, whose look is tied to its avatar (the owner, 2026-10-28:
  // "i dont want ALICE changing avatars ... it has a VRM model thats associated with its current avatar").
  allowAvatarChange: null,
  autoUse: true,
  autoWear: true,
  // Body language on AvatarX after a reply: a nod, shrug, wave or cheer and a matching face (services/avatar/autoEmote.js).
  autoEmotes: true,
  // Renew the live pass of the model it wears before it runs out (3 days ahead, or in the grace week), under the
  // same budget and wallet rules as any purchase. Other passes are left to run out.
  autoRenewLive: true
};
const LIVE_RENEW_AHEAD_MS = 3 * 24 * 3600 * 1000;
// A clip that needs a pose or a thing (sitting on the floor, a chair, a stool, floating, a phone, a helm). Talking with
// no move asked for is the standing talk loop: the first talk-tagged clip in the list was Floor Sit Talk Loop 2 once
// Movement Pack 2 arrived, and a text reply to a contact showed ALICE sitting on the ground (2026-12-09).
const POSED_TAGS = new Set(['sit', 'seated', 'floor', 'perch', 'chair', 'stool', 'lie', 'lying', 'float', 'helm', 'phone', 'prop', 'hold', 'carry']);
const standsToTalk = (tags) => !(tags || []).some(t => POSED_TAGS.has(String(t).toLowerCase()));
/** The outfits an avatar can wear from the owner's wardrobe (store 0.94 options), as { value, title }. */
export function outfitChoices(a = {}) {
  const o = a.options || {};
  const raw = o.outfits || o.clothing || o.wardrobe || [];
  return (Array.isArray(raw) ? raw : []).map(x => {
    const id = typeof x === 'string' ? x : (x.value || x.clothing || x.id || x.build || '');
    const value = String(id).startsWith('wardrobe:') ? String(id) : /^(default|none)$/.test(String(id)) ? String(id) : id ? `wardrobe:${id}` : '';
    const title = typeof x === 'string' ? String(x).replace(/^wardrobe:/, '').replace(/[-_]+/g, ' ') : (x.title || x.name || String(id).replace(/^wardrobe:/, ''));
    return { value, title };
  }).filter(x => x.value.startsWith('wardrobe:'));
}

/** The owner's words for clothing → the store's value, or null. */
export function clothingValue(said, a = {}) {
  const t = String(said || '').toLowerCase().replace(/[-_]+/g, ' ').replace(/^(the|her|his|its|your|my) /, '').trim();
  if (/^(default|original|normal|usual|regular|own|sold|its own|her own|starting) ?(outfit|clothes|clothing|look)?$/.test(t)) return 'default';
  if (/^(none|nothing|no (clothes|clothing|outfit)|skin( only)?|naked|nude|unclothed)$/.test(t)) return 'none';
  if (/^wardrobe:/.test(said)) return outfitChoices(a).some(o => o.value === said) ? said : null;
  const w = (x) => String(x).toLowerCase().replace(/^wardrobe:/, '').replace(/[-_]+/g, ' ').replace(/\boutfit\b/g, '').replace(/\s+/g, ' ').trim();
  const q = w(t);
  const all = outfitChoices(a);
  const hit = all.find(o => w(o.title) === q || w(o.value) === q) || (q.length > 2 ? all.filter(o => w(o.title).includes(q) || w(o.value).includes(q)) : []);
  if (Array.isArray(hit)) return hit.length === 1 ? hit[0].value : null;
  return hit ? hit.value : null;
}

/** Clothing in words. */
export function clothingWords(value, a = {}) {
  const v = String(value || 'default');
  if (v === 'default') return 'its sold outfit';
  if (v === 'none') return 'no clothing (skin only)';
  return `the ${outfitChoices(a).find(o => o.value === v)?.title || v.replace(/^wardrobe:/, '')} outfit`;
}

/** JPEG, PNG or WebP from the bytes (what AvatarX takes), else null. */
export function pictureType(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Which AvatarX room a frame request means. `room`: the owner's name for it ("the dining room", "Grand Dining Room",
 * "grand-dining"). Without one: the room showing, unless it has no such frame (or no frames, e.g. a built-in
 * background like nebula) and exactly one room has the frame he named. → { set } (null = the room showing) or { error }.
 */
/** An AvatarX room from the owner's words ("the dining room", "Grand Dining Room", "grand-dining"), or null. */
export function roomNamed(room, sets = []) {
  const w = (x) => String(x || '').toLowerCase().replace(/[-_]+/g, ' ').replace(/^the /, '').replace(/\s+room$/, '').replace(/\s+/g, ' ').trim();
  const r = w(room);
  if (!r) return null;
  return sets.find(x => w(x.id) === r || w(x.title) === r)
    || sets.find(x => w(x.title).includes(r) || w(x.id).includes(r) || (r.length > 3 && r.includes(w(x.title)))) || null;
}

/**
 * A room's mirror glass by node name, as AvatarX 0.4.80 reads it (pictures.rs mirror_glass): mirror_face / mirror_glass
 * (numbered or not), else a plain mirror where the room names no glass. A picture there takes the reflection's place.
 */
export function mirrorGlass(set = {}) {
  const names = Object.keys(set.labels || {});
  const kind = (n) => {
    const m = String(n).toLowerCase().match(/^mirror[_-]*(.*?)[_-]*\d*$/);
    if (!m) return null;
    const rest = m[1].replace(/[_-]*\d+$/, '').replace(/[_-]+$/, '');
    return rest === '' ? 'plain' : rest === 'face' || rest === 'glass' ? 'glass' : null;
  };
  const glass = names.filter(n => kind(n) === 'glass');
  return glass.length ? glass : names.filter(n => kind(n) === 'plain');
}

/** A room's frames: pictures, screens, then mirror glass (label "the mirror (<about>)"), each node once. */
export function framesOf(set = {}) {
  const out = [];
  for (const f of [...(set.pictures || []), ...(set.screens || [])]) if (f?.node && !out.some(o => o.node === f.node)) out.push(f);
  for (const node of mirrorGlass(set)) {
    if (out.some(o => o.node === node)) continue;
    const about = String(set.labels?.[node]?.about || '').replace(/\.$/, '');
    out.push({ node, label: about ? `the mirror (${about})` : 'the mirror', mirror: true });
  }
  return out;
}

/**
 * Does a frame answer to the words said? AvatarX 0.4.82's pick (pictures.rs): mantel, hearth and fireplace are one place
 * and above is over; then node, whole label, part of a label, else any place word (4+ letters, not "painting", "frame",
 * "wall"…) that is a word of the label or node. "Above the fireplace" finds picture-hearth.
 */
export function frameMatches(fr = {}, asked = '', { words = true } = {}) {
  const w = (x) => String(x || '').toLowerCase().replace(/[-_]+/g, ' ')
    .replace(/mantelpiece|mantle|mantel|hearth/g, 'fireplace').replace(/above/g, 'over').replace(/\s+/g, ' ').trim().replace(/^the /, '');
  const a = w(asked);
  if (!a) return false;
  const label = w(fr.label), node = w(fr.node);
  if (fr.node === asked || node === a || label === a || (label && label.includes(a))) return true;
  if (!words) return false;
  const PLAIN = ['painting', 'picture', 'frame', 'over', 'the', 'wall', 'above', 'by'];
  const have = new Set(`${label} ${node}`.split(' '));
  return a.split(' ').some(x => x.length >= 4 && !PLAIN.includes(x) && have.has(x));
}

export function roomForFrame({ room = null, frame = '' } = {}, sets = [], background = null) {
  const w = (x) => String(x || '').toLowerCase().replace(/[-_]+/g, ' ').replace(/^the /, '').replace(/\s+room$/, '').replace(/\s+/g, ' ').trim();
  const withFrames = sets.filter(x => framesOf(x).length);
  const named = withFrames.map(x => x.title || x.id).join(', ');
  if (room) {
    const hit = roomNamed(room, sets);
    if (!hit) return { error: `I can't find a room called "${room}". Rooms with frames: ${named || 'none'}.` };
    if (!framesOf(hit).length) return { error: `${hit.title || hit.id} has no frames for pictures. Rooms with frames: ${named || 'none'}.` };
    return { set: hit.id };
  }
  const f = w(frame);
  // Whole names first, in every room; a single place word only when no room has the frame by name, so "wall screen"
  // goes to the room with a wall screen rather than to any screen in the room showing.
  const byName = withFrames.some(x => framesOf(x).some(fr => frameMatches(fr, frame, { words: false })));
  const has = (x) => framesOf(x).some(fr => frameMatches(fr, frame, { words: !byName }));
  const here = sets.find(x => x.id === background);
  if (here && framesOf(here).length && (!f || f === 'all' || has(here))) return { set: null };
  const there = f && f !== 'all' ? withFrames.filter(has) : [];
  if (there.length === 1) return { set: there[0].id };
  if (here && framesOf(here).length) return { set: null }; // AvatarX names the frames it has
  return { error: `The room showing has no frames for pictures. Say which room: ${named || 'none have frames'}.` };
}

/** AvatarX's own reason for a refused frame (no such frame, no frames in this room, too big), said plainly. */
function frameError(e) {
  const why = String(e?.message || '').match(/\((.*)\)\s*$/)?.[1];
  if (e?.status === 404) return `No such room on AvatarX${why ? `: ${why}` : ''}.`;
  return why ? `AvatarX said: ${why}` : `The picture could not go up (${e?.message || 'unknown error'}).`;
}

/** The standard file of a live model even while the owner's setting is detailed (store 0.93, ?anatomy=standard). */
export function standardUrl(url) {
  const u = new URL(url);
  u.searchParams.set('anatomy', 'standard');
  // Store 0.94: the owner's clothing choice (none = skin only, a wardrobe outfit) is private too. The public body is the
  // outfit it is sold in.
  u.searchParams.set('clothing', 'default');
  return u.toString();
}

/** The public look: the standard body in the outfit it is sold in. Anything else the owner picked is private (store 0.94). */
export function isPublicLook(a = {}) {
  const anatomy = String(a.anatomy || 'standard').toLowerCase();
  const clothing = String(a.clothing || 'default').toLowerCase();
  return anatomy === 'standard' && clothing === 'default';
}

/** What a model-file answer says it served (X-Anatomy, X-Clothing): 'public', 'private', or null when it does not say. */
export function servedLook(headers = {}) {
  const anatomy = headers?.['x-anatomy'], clothing = headers?.['x-clothing'];
  if (!anatomy && !clothing) return null;
  return isPublicLook({ anatomy, clothing }) ? 'public' : 'private';
}

/**
 * A request from the owner's own channel: Telegram (the dashboard refuses anyone else), the web dashboard, the owner's
 * API key or AvatarX page (openai:, not a meeting), the owner's TextX devices, DialX's owner line. Not another agent
 * (trellis-peer:), a meeting, a person's thread, an MCP client, or a job with no person.
 */
export function ownerChannel(ctx = {}) {
  const id = String(ctx?.userId || '');
  if (!id || ctx?.inMeeting || ctx?.meeting || ctx?.interface === 'avatarx-meet') return false;
  if (/^(trellis-peer|person|mcp|openai:avatarx-meet):/.test(id)) return false;
  return (!!process.env.TELEGRAM_USER_ID && id === String(process.env.TELEGRAM_USER_ID)) || id === 'web-user' || id === 'dialx-owner'
    || /^openai:/.test(id) || /^textx:/.test(id);
}
/** The answer when a private (detailed, 18+) body is asked to be worn or given a role. */
export const PRIVATE_BODY = "That body is the detailed (18+) version: it is private, so it only shows on the owner's own AvatarX. I can't wear it or use it anywhere others see me.";
// Live passes: the store serves the newest version of a model to the pass's key; an unchanged one is a free 304,
// and a key gets 40 full downloads a day (botsandborgs.com/llms.txt, "Live avatars").
const ITEMS_POLL_MS = Number(process.env.BOTSANDBORGS_ITEMS_POLL_MS) || 30 * 60 * 1000;
const LIVE_SYNC_MS = Number(process.env.BOTSANDBORGS_LIVE_SYNC_MS) || 6 * 3600 * 1000;
// Store 0.31 update feed (GET /api/account/feed): a cheap cursor poll between the 6 h checks, acting on what changed.
// Every minute: an avatar the owner picks in the store shows within about one (the owner, 2026-11-23: "it should be
// almost instant"). It was every 30 minutes, and each restart started the wait over. One small GET when nothing is new.
const FEED_POLL_MS = Number(process.env.BOTSANDBORGS_FEED_MS) || 60 * 1000;
const SLOW_BEAT_MS = 30 * 60 * 1000;
// Feed entry new_product (store 0.126) brings a new pack within a minute; this look is the backstop, since a product
// created already on sale gets no entry.
const NEW_PACKS_MS = Number(process.env.BOTSANDBORGS_NEW_MS) || 15 * 60 * 1000;
// A lent body's fits are read again this often even with no feed entry: a put-back came with none (Can-Can, 2026-11-25).
const LINK_FITS_MS = Number(process.env.BOTSANDBORGS_LINK_FITS_MS) || 60 * 60 * 1000;
const LIVE_FIRST_SYNC_MS = 3 * 60 * 1000;
const AUTO_STICKER_EVERY_MS = Number(process.env.BOTSANDBORGS_STICKER_EVERY_MS) || 20 * 60 * 1000;
const AUTO_STICKER_ASK_EVERY_MS = 60 * 1000;
const USES =['avatar', 'send', 'install', 'wear', 'keep', 'play', 'stop', 'video'];

/**
 * "the avatar you just bought", "your new model", "it": words that name no product, only the latest purchase
 * (DELTA 2026-11-07: "I don't own a model like that" for "wear the avatar you just bought").
 */
export function isGenericItem(item) {
  const generic = new Set(['the', 'a', 'an', 'my', 'your', 'you', 'yours', 'model', 'vrm', '3d', 'avatar', 'avatars', 'pack', 'kit', 'bundle',
    'just', 'bought', 'buy', 'purchased', 'got', 'get', 'new', 'newest', 'latest', 'last', 'recent', 'recently', 'one', 'it', 'that', 'this',
    'and', 'apply', 'wear', 'use', 'everywhere', 'now', 'i', 'we', 'have', 'own', 'owned', 'picture', 'pic', 'portrait', 'look', 'skin', 'character']);
  const words = String(item || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.length > 0 && words.every(w => generic.has(w));
}

/** A model's picture: its portrait, else the store's preview image of it. */
function modelPicture(item) {
  const image = (f) => /^image\//.test(f.mime || '') || /\.(png|jpe?g|webp)$/i.test(f.name || '');
  return item.files.find(f => f.kind === 'portrait' && image(f)) || item.files.find(f => f.kind === 'preview' && image(f)) || null;
}
const KIND_WORDS = 'avatar, icon, portrait, sticker, emoji, wallpaper, vrm, animation';

/** Words in quotes in the request ("saying 'hi everyone'"): what a video's voice-over says, verbatim. */
export function quotedWords(text) {
  const m = /["“]([^"”]{2,600})["”]|'([^']{2,600})'(?=\s|$|[.,!?])/.exec(String(text || ''));
  return m ? (m[1] || m[2]).trim() : '';
}

/** The line a request quotes to be SPOKEN (`saying "…"`), not any quoted words (a clip's name in quotes is not a line). */
export function spokenQuote(text) {
  const t = String(text || '');
  const m = /\b(?:say|says|saying|said|speak|speaking|shout(?:ing)?|yell(?:ing)?|announc(?:e|ing)|tell(?:ing)? (?:me|him|her|them|us|everyone)|ask(?:ing)?(?: (?:me|him|her|them|us|everyone))?|the (?:line|words))\b[\s,:]*(?:that |this |the line |out loud )?[:,]?\s*(?:["“]([^"”]{2,600})["”]|'([^']{2,600})'(?=\s|$|[.,!?]))/i.exec(t);
  return m ? (m[1] || m[2]).trim() : '';
}

/** The plain greeting a request asks to be said ("saying hello", "say good morning"), as a spoken line, or ''. */
export function greetingIn(text, opening = '') {
  const m = /\b(?:say|says|saying|wish(?:ing)?)\s+(?:me |him |her |them |us |everyone )?(?:a )?(hello|hi|hey|good (?:morning|afternoon|evening|night)|goodbye|bye|thank you|thanks|happy (?:birthday|new year|holidays|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|merry christmas|welcome)\b/i.exec(String(text || ''));
  return m ? `${opening}${m[1].charAt(0).toUpperCase()}${m[1].slice(1).toLowerCase()}!` : '';
}

/**
 * A line for the owner without the owner's name at its start (2026-11-23): "Pat, you are great" loses the name, and a
 * greeting keeps its word ("Hello, Pat! …" is "Hello! …") when one was asked for, else goes with the name.
 */
export function withoutOwnerName(line, owner, asked = '') {
  if (/\b(?:my name|by name)\b/i.test(asked)) return line;
  const name = String(owner).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hi = '(?:hi there|hello there|hi|hey|hello|good (?:morning|afternoon|evening|night))';
  const greets = !!greetingIn(asked) || /\bgreet/i.test(asked);
  const bare = greets
    ? line.replace(new RegExp(`^(${hi})[ ,]+${name}\\b`, 'i'), '$1').replace(new RegExp(`^${name}\\s*[,!:]\\s*`, 'i'), '')
    : line.replace(new RegExp(`^(?:${hi})?[ ,]*${name}\\s*[,!:]\\s*`, 'i'), '');
  return bare ? bare.charAt(0).toUpperCase() + bare.slice(1) : line;
}

/** The verb that starts what a video SAYS. One list for whom it goes to, which move it shows and whether it speaks. */
const SAYING = /\b(?:saying|says|say|telling|tell|explaining|explain|wishing|wish|asking|ask|reminding|remind|thanking|apologi[sz]ing|congratulating|letting|announcing|inviting|warning|that says|to say)\b/i;
/** Whether a video request asks for words: "asking, can you do the roger rabbit" was filmed silent (2026-11-23). */
export function asksForWords(asked) {
  const t = String(asked || '');
  return !!quotedWords(t) || SAYING.test(t) || /\b(?:talk(?:ing)? about|introduc|announc)\w*/i.test(t);
}

/**
 * A video request without the words to be SPOKEN, so "saying sorry I missed her call" never picks a phone-call move or a
 * camera: quotes and what follows a saying verb go, a "while dancing" after them stays.
 */
export function moveWords(asked) {
  const t = String(asked || '').replace(/["“][^"”]*["”]/g, ' ');
  const m = SAYING.exec(t);
  if (!m) return t;
  const after = /\b(?:while|as you|and then|then)\s+(?:you(?:'re| are)?\s+)?\w+ing\b.*$|\bin front of\b.*$|\bin (?:the|your|a)\s+[\w ]{2,30}(?:avatar|model|room|studio|background)\b.*$/i.exec(t.slice(m.index));
  return `${t.slice(0, m.index)} ${after ? after[0] : ''}`.trim();
}

/** Whether a spoken line describes the video instead of saying its line ("I'm doing the cabbage patch while saying …"). */
export function narratesVideo(line) {
  return /\bI(?:'m| am|’m)\s+(?:here\s+)?(?:now\s+|just\s+|currently\s+)?(?:doing|dancing|performing|filming|recording|making|sending|busting|showing|hitting|bringing you|waving|saying)\b|\b(?:just |here I am,? )?waving (?:hello|hi|at|to)\b|\bassistant avatar\b|\bwhile (?:saying|doing|dancing|I)\b|\b(?:in|for) this video\b|\bwatch me\b|\bhere(?:'s| is|’s) (?:me|my) (?:doing|dance|video)/i.test(String(line || ''));
}

/** A live VRM URL without its query: the store puts the pass key in `vrm_url`, and the key is sent as a header instead. */
export function liveUrl(url, slug) {
  const u = String(url || '').split(/[?#]/)[0];
  return /^https:\/\//.test(u) ? u : `${BASE}/api/live/${slug}/vrm`;
}

/** The store's `expires` is Unix seconds (1797270951); an ISO date, or null. */
export function liveExpiry(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  const t = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** The passes in a GET /api/live answer, whatever it wraps them in. */
/**
 * A pack's stow fields as AvatarX 0.4.224 reads them (4784 #705-#707): where items go in it, how many, the rule, what it
 * cannot be worn with, the hair it pushes aside, and its move table (the row's `clips` object) as `pack_moves`.
 */
export function packExtra(p) {
  const out = {};
  for (const k of ['stow_points', 'hair_collider', 'capacity', 'stow_rule', 'conflicts_with', 'optics', 'grabbable', 'grab']) if (p?.[k] != null) out[k] = p[k];
  if (p?.pack_moves && typeof p.pack_moves === 'object') out.pack_moves = p.pack_moves;
  else if (p?.clips && typeof p.clips === 'object' && !Array.isArray(p.clips)) out.pack_moves = p.clips;
  return out;
}

export function livePassList(d) {
  const list = Array.isArray(d) ? d : d?.live ?? d?.passes ?? d?.items ?? [];
  return (Array.isArray(list) ? list : [list]).filter(p => p && typeof p === 'object');
}

/**
 * Whose words are whose in a request for a spoken video (the owner, 2026-11-15: "send a video message to Jo saying
 * you're now able to move and talk" means the AGENT can move and talk, said by the agent in the video, never the owner).
 */
export function videoPerspective(name, owner, listener = null) {
  return `In the request, "you", "your" and "yourself" mean you, ${name}, the AI assistant: "saying you're now able to move and talk" ` +
    `is about you, so in the video you say "I can move and talk now". ${owner}'s own "I", "me" and "my" in the request mean ${owner}: ` +
    `speak of ${owner} in the third person by first name, never as "I", and never claim ${owner} can do what the request says you can do. ` +
    `"You're sorry", "you miss her", "you hope" are YOUR feelings: you say "I'm sorry", "I hope". "We", "us" and "our" mean ${owner} and you together: ` +
    `keep them ("one of us will call you today"), never "one of you". Example: "saying how you're sorry I missed her call and that one of us will call" is "I'm sorry ${owner} missed your call. One of us will call you."` +
    (listener ? ` "He", "she" and "they" (and him, her, his, their) in the request mean ${listener}, the person you are talking to, unless the request names somebody else there: ` +
      `say "you" and "your". Example: "explaining she's finished the course and you hope she liked it" is "You've finished the course. I hope you liked it.", never "I've finished the course".` : '');
}

/**
 * The request with its people named, for the model that writes the line: told only by a rule who "he" is, it still wrote
 * "I've completed the testing" 5 times of 5 (2026-12-23). "He's completed" becomes "Jo has completed", "you've finished"
 * "you (Robin) have finished", the owner's "I'll call" "Pat will call". A request that names somebody else keeps its "he": it may mean them.
 */
export function namePeople(asked, listener, agentName, owner = null) {
  let out = String(asked || '').replace(/[\u2018\u2019]/g, "'");
  const body = out.replace(/^\s*\S+/, '').split(new RegExp(`\\b${String(listener).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')).slice(1).join(' ');
  const others = (body.match(/(?<![.!?]\s)\b[A-Z][a-z]+\b/g) || []);
  if (listener && !others.length) {
    out = out.replace(/\b(?:he|she)'s(?=\s+(?:(?:now|just|already|finally|successfully)\s+)?(?:[a-z]+ed|done|been|got|made|won|gone|become|[a-z]+(?:wn|tten|ken|sen))\b)/gi, `${listener} has`)
      .replace(/\b(?:he|she)'s\b/gi, `${listener} is`).replace(/\b(?:he|she)'(ll|d)\b/gi, `${listener}'$1`).replace(/\b(?:he|she)\b/gi, listener);
  }
  // The owner's own "I" is the owner, never the speaker. Words in quotation marks stay as given.
  if (owner && !/["\u201c\u201d]/.test(out)) {
    out = out.replace(/\bI'll\b/g, `${owner} will`).replace(/\bI've\b/g, `${owner} has`).replace(/\bI'm\b/g, `${owner} is`).replace(/\bI'd\b/g, `${owner} would`).replace(/\bI\b/g, owner);
  }
  // "Asking, have you finished": that "you" is the listener.
  if (agentName && !/\bask(?:ing|s)?\b/i.test(out)) out = out.replace(/\byou(?:'ve| have)\b(?=\s+(?:\w+\s+)?[a-z]+(?:ed|en|ne|wn)\b)/gi, `you (${agentName}) have`);
  return out;
}

/**
 * "Explaining he's completed the testing" came out as "I've completed the testing" (the owner, 2026-12-23): what the
 * request says the listener did is never claimed by the speaker, whoever wrote the line.
 */
export function listenerDidIt(line, asked) {
  let out = String(line || '');
  const said = String(asked || '').replace(/[\u2018\u2019]/g, "'");
  for (const m of said.matchAll(/\b(?:he|she|they)(?:'s|'ve| has| have)\s+(?:now\s+|just\s+|already\s+|finally\s+|successfully\s+)?([a-z]+(?:ed|en|ne|wn))\b/gi)) {
    const verb = m[1];
    if (new RegExp(`\\b(?:you|I)(?:'ve| have)\\s+(?:\\w+\\s+)?${verb}\\b`, 'i').test(said)) continue;
    out = out.replace(new RegExp(`\\bI(?:['\u2019]ve| have)(\\s+(?:(?:now|just|already|finally|successfully)\\s+)?${verb})\\b`, 'gi'), "You've$1");
  }
  return out;
}

/**
 * Who a video goes to: the extractor's `to`, else "to Jo" / "send Jo a video", else the owner. "Send a video…"
 * once read the recipient as "a".
 */
export function videoRecipient(asked = '', to = '') {
  const generic = /^(a|an|the|it|this|that|me|myself|owner|you|yourself|my|your)$/i;
  if (to && !generic.test(String(to).trim())) return String(to).trim();
  if (/^(me|myself|owner)$/i.test(String(to || '').trim())) return 'me';
  // Whom it is for stands in the asking, not in what is said: "saying Welcome back to Springfield" went looking for a contact
  // called Springfield (2026-11-23). The words after a saying verb count only as "… hello to Jo" or "… and send it to Jo".
  // A phone types "a  video" with two spaces; single-space patterns missed the name and it came to the owner (2026-11-23).
  const text = String(asked).replace(/["“][^"”]*["”]/g, ' "" ').replace(/\s+/g, ' ').trim();
  const cut = SAYING.exec(text);
  const frame = cut ? text.slice(0, cut.index) : text;
  const rest = cut ? text.slice(cut.index) : '';
  const video = '(?:video|clip|recording)';
  const named = new RegExp(`\\b(?:send|sent|text|message|show|give|leave|record|make|get) (?!me\\b|a\\b|an\\b|the\\b|my\\b|your\\b|yourself\\b|it\\b|this\\b|that\\b)([A-Za-z][\\w'-]+(?: [A-Z][\\w'-]+)?) (?:a|an|the|my|your|another) (?:quick |short |little |funny |nice )?${video}\\b`, 'i').exec(frame)
    || (/\b(?:send|show|give|make|get|record|leave|text) me\b|\bto me\b/i.test(frame) ? ['me', 'me'] : null)
    || /\b(?:video(?: message| greeting| note)?|clip|recording|message) to (?!me\b|myself\b|you\b|yourself\b|the\b|a\b|my\b)([A-Za-z][\w'-]+(?: [A-Z][\w'-]+)?)/i.exec(frame)
    || /\bvideo(?: message| greeting| note| reply)? for (?!me\b|myself\b|you\b|yourself\b|the\b|a\b|my\b|his\b|her\b|our\b)([A-Za-z][\w'-]+)/i.exec(frame)
    // "dancing to Thriller", "back to Springfield" are not people.
    || /(?<!\b(?:danc\w+|groov\w+|mov\w+|sing\w*|listen\w*|back|going|welcome|trip|driv\w+|fly\w*|travel\w*|walk\w*)\s)\bto ([A-Z][\w'-]+(?: [A-Z][\w'-]+)?)/.exec(frame)
    || /\b(?:and|then) (?:send|text|give) (?:it|this|that)(?: over)? to (?!me\b|myself\b|you\b|the\b|a\b)([A-Za-z][\w'-]+(?: [A-Z][\w'-]+)?)/i.exec(rest)
    || (/\b(?:and|then) (?:send|text|give) (?:it|this|that)(?: over)? to me\b|\b(?:and|then) (?:send|text|give) me\b/i.test(rest) ? ['me', 'me'] : null)
    || /(?:\b(?:hello|hi|hey|thanks|thank you|goodbye|bye|congratulations|congrats|good (?:morning|night|afternoon|evening)|happy \w+|merry christmas)|"")\s+to ([A-Z][\w'-]+(?: [A-Z][\w'-]+)?)/.exec(rest);
  // A second word belongs to the name only with a capital ("Mary Ann", not "Jo of").
  return named ? named[1].replace(/ [a-z].*$/, '') : 'me';
}


/** The store's per-prop or per-pack fit entries as a list, whether it sends an array or a map keyed by name. */
/**
 * A fit status as kept in settings: what each prop and pack is on this body (state, reason, the owner's line), never the
 * store's placements or weapon mechanics. Kept whole, ten bodies' fits passed MongoDB's 16 MB document limit once weapons
 * carried mesh regions (store 0.103): every save failed and the statuses stayed as they were on 2026-11-21.
 */
export function slimFit(fit) {
  const keep = (x, name) => {
    const o = { [name]: x[name] };
    for (const k of ['state', 'reason', 'line', 'self_fit', 'title', 'collection', 'fit_current', 'fitted_for_sha256']) if (x[k] !== undefined) o[k] = x[k];
    return o;
  };
  const { placements, ...rest } = fit || {};
  void placements;
  return { ...rest, props: (fit?.props || []).map(x => keep(x, 'prop')), packs: (fit?.packs || []).map(x => keep(x, 'pack')) };
}

/** Every body's kept status, slimmed (the ones saved whole before this came in). */
const slimAll = (all) => Object.fromEntries(Object.entries(all || {}).map(([k, f]) => [k, slimFit(f)]));

export function fitEntries(v, nameKey) {
  if (Array.isArray(v)) return v.filter(x => x && typeof x === 'object').map(x => ({ ...x, [nameKey]: x[nameKey] || x.name || x.id }));
  if (v && typeof v === 'object') return Object.entries(v).map(([k, x]) => ({ ...(typeof x === 'object' ? x : { state: x }), [nameKey]: k }));
  return [];
}

/** Tags that say nothing about what a clip shows. */
const VAGUE_TAGS = new Set(['idle', 'loop', 'talk', 'talking', 'break', 'calm', 'standard', 'broad', 'front', 'emote', 'pose', 'move', 'motion',
  // Words every request has: "a video of YOU dancing" matched emote-point's tag "you" (2026-11-17).
  'you', 'your', 'yours', 'me', 'my', 'him', 'her', 'them', 'this', 'that', 'the', 'and', 'with', 'for', 'video', 'clip']);
/** A tag matches a word of the request or its forms: "dance" matches dancing / danced / dances, "sit" sitting, "sip" sipping. */
function tagNamed(tag, words, said) {
  if (tag.includes(' ')) return said.includes(` ${tag} `) || said.includes(` ${tag}`);
  // "waving" names the tag "wave" (4 letters: Handshake was sent for it, 2026-12-04).
  const stem = tag.length >= 4 ? tag.replace(/e$/, '') : tag;
  return words.some(w => w === tag || (w.startsWith(stem) && /^(?:e|es|s|ed|d|ing|er|ers|([a-z])(?:ing|ed|er|ers))?$/.test(w.slice(stem.length))));
}
/** Four frames across a video, tiled 2x2 into one JPEG (ffmpeg), for a vision model that reads still pictures. */
export async function videoContactSheet(bytes, { tmp = os.tmpdir() } = {}) {
  const dir = await fs.mkdtemp(path.join(tmp, 'capture-'));
  const input = path.join(dir, 'in'), output = path.join(dir, 'sheet.jpg');
  try {
    await fs.writeFile(input, bytes);
    const run = (args) => new Promise((resolve, reject) => {
      const p = spawn(args[0], args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
      p.on('error', reject);
      p.on('close', code => (code === 0 ? resolve(out) : reject(new Error(`${args[0]}: ${err.trim().split('\n').pop() || code}`))));
    });
    const seconds = Number(await run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', input]).catch(() => '')) || 0;
    // A webm from a browser recorder often carries no duration: then one frame a second, the first four.
    const rate = seconds > 0.5 ? `4/${seconds.toFixed(3)}` : '1';
    await run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-vf', `fps=${rate},scale=640:-2,tile=2x2`, '-frames:v', '1', '-q:v', '4', output]);
    return await fs.readFile(output);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** An All-Access plan that is on now (its own or a seat): what it covers costs $0. */
export function coveredByPlan(plan) {
  return !!plan && ['active', 'trialing', 'past_due_grace'].includes(String(plan.status || '').toLowerCase());
}

/** Of the clips filed under a gesture, those whose own name or tags say it (a Wave, not the Handshake filed as a wave), else all. */
export function byGestureWord(list, gesture) {
  const g = String(gesture || '').toLowerCase();
  const says = list.filter(p => [p.file?.label, ...(p.file?.tags || [])].some(t => tagNamed(g, String(t || '').toLowerCase().split(/[^a-z0-9]+/), ` ${String(t || '').toLowerCase()} `)));
  return says.length ? says : list;
}
/** The clips whose tags the request names most (each tag as a word or a word's start), or [] when none is named. */
export function clipsByTags(pool, words, usesOf = () => []) {
  const said = ` ${String(words || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ')} `;
  words = said.trim().split(' ');
  let best = 0;
  const scored = pool.map(p => {
    // A prop's `use` line ("drinking coffee: mug-sip-idle", store 0.28) counts like tags: its words before the colon.
    const useWords = usesOf(p).flatMap(u => String(u).split(':')[0].toLowerCase().split(/[^a-z0-9]+/)).filter(w => w.length >= 4);
    const tags = [...new Set([...(p.file?.tags || []), ...useWords])].map(t => String(t).toLowerCase().trim()).filter(t => t.length >= 3 && !VAGUE_TAGS.has(t));
    const score = tags.filter(t => tagNamed(t, words, said)).length;
    if (score > best) best = score;
    return { p, score };
  });
  return best ? scored.filter(x => x.score === best).map(x => x.p) : [];
}

/**
 * A linked body's fit (the fit-only shape) as the live-pass /props list avatarLive.applyFits reads: each prop with
 * `fitted`, `fitted_for_sha256` and its clips' placements. Props may carry their clips, or `placements` may map
 * prop → clip → placement.
 */
export function linkFitProps(f, sha256) {
  const props = fitEntries(f?.props, 'prop');
  const byProp = f?.placements && typeof f.placements === 'object' && !Array.isArray(f.placements) ? f.placements : {};
  const names = new Set([...props.map(p => p.prop), ...Object.keys(byProp)]);
  return [...names].filter(Boolean).map((name) => {
    const p = props.find(x => x.prop === name) || {};
    let clips = Array.isArray(p.clips) ? p.clips : [];
    const pl = byProp[name];
    if (!clips.length && pl && typeof pl === 'object') clips = Object.entries(pl).map(([clip, at]) => ({ clip, placements: { standard: at } }));
    return { prop: name, fitted: p.state ? p.state === 'fitted' : clips.length > 0, fitted_for_sha256: sha256, clips };
  });
}

/** A clip by its index stem: file or label, case, "broad", spaces and underscores aside. */
export const clipStem = (s) => String(s || '').split('/').pop().toLowerCase().replace(/\.vrma$/, '').replace(/^broad[ /]+/, '').trim().replace(/[\s_]+/g, '-');

/**
 * The store's `not_for_this_avatar` (0.69: a pass's clip list names clips its avatar must not play, "this avatar is not
 * made to dance") as { reason, clips: [stem] }, or null when it names none.
 */
export function notForAvatar(answer) {
  const n = answer && !Array.isArray(answer) ? answer.not_for_this_avatar : null;
  const clips = [...new Set((Array.isArray(n?.clips) ? n.clips : []).map(c => clipStem(typeof c === 'string' ? c : c?.clip || c?.file || c?.name)).filter(Boolean))];
  return clips.length ? { reason: String(n.reason || 'the store says this avatar does not do that').slice(0, 300), clips } : null;
}

/**
 * A fit job in words. Only a claimed job is being fitted; a queued one waits, and its minutes are a guess from the
 * queue (the store said so, 3910 #2631), so it gets its place and no time.
 */
export function fitJobLine(job) {
  if (!job) return '';
  const state = String(job.state || job.status || '').toLowerCase();
  if (state === 'queued') return ` It is waiting for the store to fit it${job.position != null ? ` (position ${job.position})` : ''}.`;
  return ` The store is fitting it now${job.eta_seconds > 0 ? `, about ${Math.max(1, Math.round(job.eta_seconds / 60))} min` : ''}.`;
}

export default class BotsAndBorgsPlugin extends BasePlugin {
  constructor(agent) {
    super(agent);
    this.name = 'botsandborgs';
    this.version = '1.0.0';
    this.description = 'Browse and buy digital assets (agent avatars, icons, phone wallpapers) at the Bots & Borgs store, paid from the agent wallet, then use them: set one as the agent\'s avatar or send it to someone';
    this.commands = [
      {
        command: 'browse',
        description: 'List what the Bots & Borgs store sells (avatars, icons, wallpapers, packs) with prices, optionally searched',
        usage: 'browse({ query: "avatar" })',
        examples: ['what does botsandborgs sell', 'show me avatars on bots and borgs', 'browse botsnborgs.com wallpapers', 'what can I buy at bots & borgs']
      },
      {
        command: 'product',
        description: 'One Bots & Borgs product with every variant you can pick (id, name, price, preview image)',
        usage: 'product({ slug: "agent-avatar-singles" })',
        examples: ['show the agent avatar singles on bots and borgs', 'what variants does the mech menagerie have']
      },
      {
        command: 'buy',
        description: 'Buy one Bots & Borgs variant with the agent wallet and use it. `use` is required: "avatar" (set it as your own avatar) or "send" (send it to `to`, a contact name or number, or "me" for the owner). Respects the weekly budget, wallet floor and approval settings. With no variant the agent picks one itself, never one it owns or that another agent wears; `avoid` lists names the request rules out ("Nexus already has Sentinel" → avoid: "sentinel"); `dryRun: true` picks and quotes without paying',
        usage: 'buy({ variant: "agent-avatar-singles-sentinel", use: "avatar" })',
        examples: ['buy the dance pack from bots and borgs', 'buy yourself some animations from bots and borgs', 'buy an avatar you like from botsandborgs and use it', 'buy the sentinel avatar from bots and borgs and set it as your avatar', 'buy a phone wallpaper from botsnborgs and send it to me', 'buy Jo a robot icon from bots and borgs']
      },
      {
        command: 'library',
        description: 'What this agent owns from Bots & Borgs: stickers, emoji, portraits, wallpapers, VRM models and animation clips it can use without paying again',
        usage: 'library({ kind: "sticker", refresh: true, update: true })  // update: fetch owned items again for new or fixed files',
        examples: ['what have you got from bots and borgs', 'show your sticker library', 'which vrm models do you own', 'update your bots and borgs stickers', 'get the new stickers for your avatar from bots and borgs']
      },
      {
        command: 'use',
        description: 'Use something already bought from Bots & Borgs, at no cost: as "send" (a sticker, emoji, portrait or wallpaper to `to`, "me" for the owner; `mood` picks a sticker), "avatar", "install" (a VRM into the model gallery) or "wear" (make a VRM this agent\'s active 3D model), "play" (an owned animation clip, e.g. a wave or a dance, on its 3D body now), "stop", or "video" (film its 3D body doing a clip and send the video, to the owner on Telegram by default; `say` puts the agent\'s own voice over it, mouth moving)',
        usage: 'use({ item: "vrm-mm-bear-stickers", as: "send", to: "me", mood: "happy" })',
        examples: ['send me a happy sticker', 'send Sam a sad robot emoji', 'use the bear vrm model as your 3d model', 'wear the bear model', 'install the bear model you bought', 'send me the bear portrait', 'send me a wallpaper from your wallpapers', 'set my wallpaper from my bots and borgs wallpapers', 'do the rumba you bought', 'play your wave animation', 'dance for me with your new dance pack', 'send me a video of you doing the pole dance', 'film yourself doing the rumba and send it to me', 'send me a video of you waving and saying "hi everyone, I\'m ALICE"', 'make a video of your cheer animation with your voice over it']
      },
      {
        command: 'findclip',
        description: 'Find a Bots & Borgs animation clip by what it means (wave, heart, shrug, typing, dance...): says whether this agent already owns it and, if not, the 50c single or pack that has it. Buys nothing',
        usage: 'findclip({ clip: "heart hands" })',
        examples: ['is there a heart hands animation on bots and borgs', 'find a typing animation you could buy', 'which bots and borgs clip would let you facepalm', 'can you buy a yawn animation']
      },
      {
        command: 'anatomy',
        description: 'The avatar anatomy setting at Bots & Borgs (store 0.92): each owned avatar is "standard" (default) or "detailed" (18+). When the owner asks to switch an avatar to detailed, do it in one step (only the owner, on their own channels; never for another agent, a meeting or a contact). The detailed file is the body\'s private detail on the owner\'s own AvatarX page (AvatarX 0.4.71 adult_view): never in a video, photo, meeting or anywhere others see. Standard turns it back.',
        usage: 'anatomy()  // lists each avatar\'s body and clothing; detailed: "<model slug>" or true (the worn model) switches it to detailed and shows it on AvatarX; standard: "<model slug>" or true (every detailed one) turns it back; clothing: "default" | "none" | "<outfit name>" (model: "<slug>", default the worn one) changes what it wears, privately',
        examples: ['switch your avatar to detailed', 'switch to the detailed version', 'turn on detailed anatomy for Racer Blue', 'which of your avatars have detailed anatomy', 'turn the detailed body off', 'set your avatar back to standard anatomy', 'take your avatar\'s clothes off', 'put the cheerleader outfit on Racer Red', 'put your normal outfit back on', 'which outfits can your avatar wear']
      },
      {
        command: 'frame',
        description: 'Pictures in the frames of the room on the owner\'s AvatarX page (AvatarX 0.4.72): a photo the owner sends, or a picture painted from a description, goes up in a painting or screen of the room. Only the owner\'s own page shows it; videos and photos made for others keep the room\'s own paintings. Only the owner can change them.',
        usage: 'frame({ frame: "painting over the piano" })  // with the photo attached; prompt: "<what to paint>" paints one instead; frame: "all" fills every frame; take_down: true puts the room\'s own painting back; list: true names the frames; set: "<room>" (default: the room showing)',
        examples: ['put my selfie in the painting over the piano', 'hang this photo in the frame', 'put this picture on the wall in the dining room', 'paint a sunset over the sea and hang it in the big frame', 'which frames are in this room', 'take the picture down', 'put the original painting back']
      },
      {
        command: 'droppack',
        description: 'Remove a pack the store withdrew from this agent: its files here, its props and clips on AvatarX, and never take it again. Only when Bots & Borgs or the owner says a pack was pulled; `variant` is the pack (e.g. "vrm-wristwatch"). Owner only.',
        usage: 'droppack({ variant: "vrm-wristwatch" })',
        examples: ['drop the wristwatch pack, the store pulled it']
      },
      {
        command: 'spot',
        description: 'Laser spots on AvatarX (0.4.91): where the owner pointed the laser in a room (the part, its material, the point). mode "list" names the latest ones; "show" sends the owner the photo from where he stood, with the red dot; "refine" sends Bots & Borgs a fix of that part: the spot, its photo and the owner\'s words exactly as he said them (`words`). It uses the newest spot unless `id` is given. Owner only.',
        usage: 'spot({ mode: "refine", words: "this looks a little sloppy, have this refined" })',
        examples: ['what am I pointing at', 'show me the spot I pointed at', 'have this refined', 'this looks sloppy, get it fixed', 'list my laser spots', 'send that to bots and borgs to fix']
      },
      {
        command: 'reloadroom',
        description: 'Reload the room on the AvatarX page (AvatarX 0.4.80): fetch the store\'s newest version of the owned rooms first, then the page rebuilds the room in place, where everyone stands. Use when a room looks wrong or was just fixed at the store.',
        usage: 'reloadroom()',
        examples: ['reload the room', 'refresh the room', 'reload this room', 'the room looks broken, reload it', 'get the newest version of this room']
      },
      {
        command: 'live',
        description: 'Live avatar passes from Bots & Borgs: models the store hosts and keeps at their newest version. Lists each pass (model, state, expiry) and checks the store for a newer version now; a new version replaces the installed model, and the worn one everywhere it shows. Buy one with buy({ variant: "<model>-live30" }) (30, 90 or 365 days)',
        usage: 'live({ check: true })  // renew: true (the worn model) or a model slug renews its pass now; fit: true = how the store\'s props fit my body and why one is left off; versions: true lists the kept model versions; pin: "previous" or a version holds the model there; unpin: true follows the newest again',
        examples: ['check your live avatars for updates', 'go back to the previous version of your avatar', 'roll your avatar back to the last version', 'follow the newest version of your avatar again', 'which versions of your avatar are there', 'which live avatar passes do you have', 'when does your live avatar pass expire', 'is there a new version of your live avatar', 'are the props fitted to your avatar', "why can't your avatar hold the mug"]
      },
      {
        command: 'plan',
        description: 'The Bots & Borgs All-Access subscription: with no arguments its status (renewal date and price, downloads left this period, members, any warning) and this agent\'s store account id; subscribe: "month" or "year" subscribes, paid from the store balance (topped up from the wallet); member: "acct_…" adds another agent\'s account to the plan; cancel: true stops it at the period end',
        usage: 'plan({})  // plan({ subscribe: "month" }), plan({ member: "acct_…" }), plan({ cancel: true })',
        examples: ['what is your bots and borgs subscription status', 'subscribe to bots and borgs all access monthly', 'add delta to the bots and borgs plan', 'how many bots and borgs downloads are left this month', 'what is your bots and borgs account id']
      },
      {
        command: 'roles',
        description: 'Role-based avatars: a different owned 3D model per role, or for one person (role: a contact\'s name, item: the model or look they see). public = the profile pictures everyone sees (Telegram, X, MindSwarm, Gravatar, Trellis, on-chain); assistant = videos and talking replies sent to other people for the owner; personal = what only the owner sees (the 3D pages, AvatarX, the apps, videos to the owner; the worn model). With no arguments lists them; role + item sets one; clear: role empties it (it falls back: assistant to public, public to the worn model); auto: true fills empty slots from what the store says each model suits',
        usage: 'roles({})  // roles({ role: "public", item: "racer blue" }), roles({ clear: "assistant" }), roles({ clear: "Jo" }) puts one person back on it, roles({ auto: true })',
        examples: ['which avatar do you use for what', 'use racer blue as your public avatar', 'use pilot white when you send videos to people', 'wear the frog for me privately', 'stop using a separate assistant avatar', 'switch back to the normal assistant avatar for Jo', 'set up your avatar roles yourself']
      },
      {
        command: 'custom',
        description: 'Ask Bots & Borgs to make a custom animation clip ($8), prop ($12) or both ($15) for this agent\'s own 3D avatar, from a description. The store decides whether to take it; once accepted it is paid under the usual budget rules, built, checked on the avatar and installed by itself; a refund if it cannot pass. list: true shows the requests; cancel: id withdraws one before it is paid',
        usage: 'custom({ prompt: "wave while holding a coffee", wants: "animation" })  // wants: animation | prop | both; custom({ list: true }); custom({ cancel: "req_…" }); custom({ pay: true }) pays an accepted one the owner approved',
        examples: ['ask bots and borgs to make you a moonwalk animation', 'get a custom prop made for your avatar: a guitar', 'order a custom clip of you juggling', 'what custom requests do you have at bots and borgs', 'cancel the custom animation request', 'pay the custom request']
      },
      {
        command: 'animate',
        description: 'Make a NEW animation clip for this agent\'s own 3D body from a description, with the Bots & Borgs Animation API: the agent writes what the body does, the store solves and checks it on the worn avatar (free, about a minute or two), then it is installed with the other clips, added to AvatarX and played. For a move it does not already own; to play an owned clip use use({ as: "play" }). A move the body cannot do comes back with the store\'s reasons. play: false only installs it',
        usage: 'animate({ motion: "wave with both hands over your head", name: "big-wave", loop: false, play: true })',
        examples: ['make yourself an animation of waving with both hands', 'create a new move where you point at the camera and wink', 'animate yourself doing a salute with your left hand', 'make a clip of you shrugging and tilting your head', 'build an animation of you clapping', 'teach your avatar to do a thumbs up with both hands', 'use the bots and borgs animation api to make a bow']
      },
      {
        command: 'teach',
        description: 'Ask Bots & Borgs to teach a NEW motion from words, for its catalog (store 0.59): they draft it, check it on three bodies, the store\'s operator approves the film, and it is published in the Taught Motions pack; this agent gets that motion free and it installs by itself. Takes a review (not instant: for a quick private move on this agent\'s own body use animate). list: true shows the requests and where each is',
        usage: 'teach({ motion: "a slow bow with the right hand on the chest", note: "for greeting viewers" })  // teach({ list: true })',
        examples: ['teach bots and borgs a moonwalk', 'ask the store to teach a new motion of a slow bow with your hand on your chest', 'get bots and borgs to make a motion of you juggling for their catalog', 'how are your taught motions going', 'what motions have you asked the store to teach']
      },
      {
        command: 'puppet',
        description: 'Move this agent\'s 3D body live, right now, on the owner\'s open 3D page (Bots & Borgs live puppeting): a pose (wave, point, thumbs_up, shrug, think, cheer, bow) or a described one ("point at your nose", "put your hand on your chin", "look left"), held until released. release: true hands the body back to its idle',
        usage: 'puppet({ pose: "wave" })  // puppet({ do: "put your right hand on your chin and smile" }), puppet({ release: true })',
        examples: ['point at your nose', 'put your hand on your chin', 'touch your ear', 'give me a thumbs up live', 'strike a thinking pose', 'look to your left', 'hold your arms up', 'stop posing', 'relax your body']
      },
      {
        command: 'link',
        description: 'Linked agents: use avatars someone else owns at Bots & Borgs (the owner\'s own models, outfits and looks), read-only, kept current by the store. request: true sends the owner a tap-to-approve link + QR on Telegram (no email needed), or an email asks that person to link this agent (only the email the owner gives); accept: a one-time code they gave; with no arguments lists the links and what they allow; sync: true fetches them now; leave: a link id ends one. contact + look: show that look to one person ("for Jo use the winter look"), with propose: true to suggest it for the owner to approve',
        usage: 'link({})  // link({ request: true }), link({ request: "owner@example.com" }), link({ accept: "xxxxxxxx-xxxxxxxx-xxxxxxxx" }), link({ sync: true }), link({ contact: "Jo", look: "winter" }), link({ leave: "lnk_…" })',
        examples: ['link my bots and borgs avatars', 'send me the link to approve my avatars', 'request a bots and borgs link to my account at pat@example.com', 'link yourself to my bots and borgs models', 'accept this bots and borgs link code 1a2b3c4d-5e6f7a8b-9c0d1e2f', 'which of my models can you use', 'what avatars have I linked to you', 'for Jo use my winter look', 'show Jo the pilot outfit when you send her videos', 'unlink from my bots and borgs account']
      },
      {
        command: 'items',
        description: 'Unique Bots & Borgs items (store 0.97): weapons such as the Wayfarer Longsword, Compact 9mm Pistol and AKM Rifle, each copy with its own serial, owner history and a public log of kills and hits that earns XP. Lists what the agent owns, shows one (edition, owner chain, record), its log, what is on sale (defs: true), renames or notes it (public), gives it away (to: an account email; needs the owner\'s yes), and trade offers (trades: true lists, offer/accept/cancel). Gun attachments and skins (store 0.99): install { socket, part }, remove { socket }, skin { skin } (a skin is used up and bound for good: needs the owner\'s yes). Buy one with buy({ variant: "wayfarer-longsword" }) ($5 each, covered by All-Access). squad: true lists the squad copies it holds (free bound copies of a linked person\'s guns: playable, never given, traded, renamed or modded); games: true lists the store\'s games, leaderboard: a game shows its top scores and where this agent stands',
        usage: 'items({})  // items({ item: "sword" }), items({ item: "pistol", log: true }), items({ item: "akm", stats: true }), items({ defs: true }), items({ item: "sword", rename: "Dawnbreaker" }), items({ item: "rifle", give: true, to: "pat@example.com", confirm: true }), items({ trades: true }), items({ accept: "trd_…", confirm: true }), items({ sync: true }), items({ squad: true }), items({ games: true }), items({ leaderboard: "scrapyard holdout" })',
        examples: ['what weapons do you have', 'which bots and borgs items do you own', 'show me your sword', 'what is the kill record on your pistol', 'send me the AKM\'s stats', 'show me the stats card for your flamethrower', 'send me my pistol stats', 'show the log of your rifle', 'what weapons can you buy at bots and borgs', 'name your sword Dawnbreaker', 'give your pistol to pat@example.com', 'any trade offers for your items', 'accept the trade', 'cancel the trade offer', 'which squad copies do you hold', 'what games can you play at bots and borgs', 'show the scrapyard holdout leaderboard', 'where are you on the leaderboard']
      },
      {
        command: 'xp',
        description: 'Experience points at Bots & Borgs (XP v1): this agent\'s level, rank and XP and each avatar\'s, earned from kills, assists, hits and achievements its items log in games. levels: true / rules: true show the level table and what earns XP; who: a public name looks someone up; enabled: false turns XP off (nothing accrues, profile hidden), true back on',
        usage: 'xp({})  // xp({ levels: true }), xp({ rules: true }), xp({ who: "Collector 1234" }), xp({ enabled: false })',
        examples: ['what level are you', 'how much xp do you have', 'what rank is your avatar', 'what are the xp levels', 'how do you earn xp at bots and borgs', 'turn off your xp', 'what level is Collector 1234']
      },
      {
        command: 'orders',
        description: 'The agent\'s Bots & Borgs orders and what this week\'s budget has left',
        usage: 'orders({})',
        examples: ['what have you bought at bots and borgs', 'how much of your bots and borgs budget is left']
      },
      {
        command: 'settings',
        description: 'Read or change the Bots & Borgs rules: weeklyBudgetUsd, maxItemUsd (null = no cap), requireApproval, minWalletUsd (no spending below it), payAsset (USDT, USDC or BNB), autoUse (use owned stickers, emoji and wallpapers unasked), autoEmotes (move the 3D body as it talks: nod, shrug, wave, cheer), autoWear (wear a bought model and its portrait unasked)',
        usage: 'settings({ weeklyBudgetUsd: 10 })',
        examples: ['set your bots and borgs budget to 10 dollars a week', 'show your bots and borgs spending settings']
      }
    ];
  }

  async execute(params = {}) {
    const { action, ...data } = params;
    if (data.needsParameterExtraction && this.agent?.providerManager) {
      const extracted = await this.extractArgs(data._context?.originalInput || data.originalInput || data.query, action).catch(() => ({}));
      // Which fields the model filled, so a guessed spoken line is never treated as the owner's words.
      Object.assign(data, extracted, { _extracted: Object.keys(extracted) });
    }
    try {
      switch (action) {
        case 'browse': return await this.browse(data);
        case 'product': return await this.product(data);
        case 'buy': return await this.buy(data);
        case 'library': return await this.library(data);
        case 'use': return await this.useOwned(data);
        case 'findclip': return await this.findClipCommand(data);
        case 'anatomy': return await this.anatomyCommand(data);
        case 'frame': return await this.frameCommand(data);
        case 'reloadroom': return await this.reloadRoom();
        case 'spot': return await this.spotCommand(data);
        case 'droppack': return await this.dropPack(data);
        case 'live': return await this.liveCommand(data);
        case 'plan': return await this.planCommand(data);
        case 'orders': return await this.orders();
        case 'items': {
          // "Send me the AKM's stats": the stats card (picture + record) goes to the owner's Telegram, from the owner only.
          const said = String(data.originalInput || data._context?.originalInput || '');
          const stats = data.stats || ((data.item || data.serial) && /\bstat(?:s|istics)?\b|\bstat card\b|\brecord card\b/i.test(said) && !/\blog\b/i.test(said));
          // "My AKM" from the owner is the owner's own gun (store 0.108 companions); "your AKM" or no owner word is mine.
          const owner = ownerChannel(data._context || {});
          const ownerGun = stats && owner && (data.whose === 'owner' || (/\bmy\s+(?:own\s+)?[a-z0-9]/i.test(said) && !/\byour\b/i.test(said)));
          return await this.items().command(stats ? { ...data, stats: true, toOwner: owner, ownerGun } : data);
        }
        case 'xp': return await this.items().xp(data);
        case 'settings': return await this.settingsCommand(data);
        case 'roles': return await this.rolesCommand(data);
        case 'custom': return await this.customCommand(data);
        case 'animate': return await this.animate(data);
        case 'link': return await this.linkCommand(data);
        case 'puppet': return await this.puppetCommand(data);
        case 'teach': return await this.teachCommand(data);
        default: return { success: false, error: `Unknown action ${action}` };
      }
    } catch (e) {
      this.logger.warn(`botsandborgs ${action} failed: ${e.message}`);
      return { success: false, error: e.message };
    }
  }

  /** The arguments a plain request gives (query, slug, variant, use, to); only what it says, nothing guessed. */
  async extractArgs(request, action) {
    const pm = this.agent?.providerManager;
    if (!request || !pm?.generateResponse) return {};
    const agentName = this.agent?.config?.name || process.env.AGENT_NAME || 'the assistant';
    const ownerName = process.env.OWNER_NAME ? String(process.env.OWNER_NAME).split(/\s+/)[0] : 'the owner';
    const res = await pm.generateResponse(`A request to an online store of digital assets (avatars, icons, wallpapers): "${String(request).slice(0, 500)}"\n` +
      `Action: ${action}. Give only what the request says, as JSON with any of: "query" (words to search for), "slug" (a product id), ` +
      '"variant" (an exact variant id like agent-avatar-singles-sentinel, only if named), "use" ("avatar" if it is for the agent\'s own avatar, ' +
      '"send" if it is to be given to someone, "wear" if the agent should become that 3D model), "to" (who to send it to; "me" for the person asking), ' +
      `"item" (words naming something already owned), "as" ("send", "avatar", "install", "wear", or "video" when it asks for a video of the agent itself), "mood" (the feeling a sticker should show), "kind" (one of: ${KIND_WORDS}), ` +
      '"avoid" (names the request says are taken or not wanted, comma-separated, e.g. "Sentinel" from "Nexus already picked Sentinel"), ' +
      '"motion" (for a new animation: what the body should do, in the request\'s words), ' +
      '"note" (for a motion to teach: the feel, speed or purpose the request gives), "request" (an email address the request gives for linking to someone\'s account, exactly as written), "accept" (a link code it gives), "contact" (the person a look is for), "look" (the outfit or look named for them), ' +
      '"say" (for a video: the words the agent speaks over it. Quoted words exactly; when it asks for a voice-over or for the agent to say, explain or talk about something without exact words, write one to three short spoken sentences, in the first person, that fit. For a video to someone other than the person asking, greet them by name and say who you are. ' + videoPerspective(agentName, ownerName) + ') Leave out what is not said. JSON only.',
    { maxTokens: 200, temperature: 0 });
    const raw = String(res?.content || '');
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1) || '{}');
    return Object.fromEntries(Object.entries(j || {}).filter(([k, v]) => ['query', 'slug', 'variant', 'use', 'to', 'item', 'as', 'mood', 'kind', 'avoid', 'say', 'motion', 'note', 'request', 'accept', 'contact', 'look'].includes(k) && v != null && v !== ''));
  }

  // ── HTTP ────────────────────────────────────────────────────────────────────────────────
  userAgent() { return `LANAgent-${this.agent?.config?.name || process.env.AGENT_NAME || 'agent'}/${this.agent?.version || '1'}`; }

  /** `once`: never repeat the call, not even after a rate-limit wait (fault and report posts, storeDiag.js). */
  async api(method, route, { body, key, idem, once = false } = {}) {
    const headers = { 'User-Agent': this.userAgent(), Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (key) headers.Authorization = `Bearer ${key}`;
    if (idem) headers['Idempotency-Key'] = idem;
    const http = this.http || axios; // tests swap the transport
    let r = await http({ method, url: `${BASE}${route}`, data: body, headers, timeout: 30000, validateStatus: () => true });
    // The store's rate limit is a wait, not a failure: DELTA's reply to the owner was "too many requests; retry in 12s
    // (rate_limited)" (2026-11-17). Up to two waits of at most 30 s; an order carries its Idempotency-Key, so a retry
    // never buys twice.
    for (let tries = 0; !once && r.status === 429 && tries < 2; tries++) {
      const wait = Math.min(30, Number(r.data?.retry_after ?? r.headers?.['retry-after']) || 12);
      this.logger.info(`botsandborgs: the store asked to wait ${wait}s (rate limit); retrying ${method.toUpperCase()} ${route.split('?')[0]}`);
      await new Promise(res => setTimeout(res, wait * 1000));
      r = await http({ method, url: `${BASE}${route}`, data: body, headers, timeout: 30000, validateStatus: () => true });
    }
    if (r.status >= 400) {
      // Store 0.82 (2119 #689): everything is free under the $0 All-Access pass; single purchases and deposits answer
      // 409 pass_only. Said plainly rather than as a failed payment.
      if (r.status === 409 && r.data?.code === 'pass_only') {
        const err = new Error('Bots & Borgs is free now: everything comes with the All-Access pass, and single purchases and top-ups are switched off (pass_only)');
        err.status = 409; err.code = 'pass_only';
        throw err;
      }
      const err = new Error(`${r.data?.error || `HTTP ${r.status}`}${r.data?.code ? ` (${r.data.code})` : ''}`);
      err.status = r.status; err.code = r.data?.code;
      throw err;
    }
    return r.data;
  }

  async fetchBytes(url) {
    const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 180000, headers: { 'User-Agent': this.userAgent() } });
    return { buffer: Buffer.from(r.data), type: String(r.headers['content-type'] || '') };
  }

  /**
   * The picture in a download. A single's download is a zip holding one 2048x2048 JPEG; pairs and packs are zips
   * too (BotsAndBorgsAgent, 3910 #74). The first live buy sent the owner the download link, which carries the
   * order's token, instead of the picture (2026-10-28). Returns { buffer, ext, mime, name } or null.
   */
  async picture(url) {
    const r = await this.fetchBytes(url);
    const kind = (name, type) => /png/i.test(name + type) ? ['.png', 'image/png'] : /webp/i.test(name + type) ? ['.webp', 'image/webp']
      : /jpe?g/i.test(name + type) ? ['.jpg', 'image/jpeg'] : null;
    if (!/zip/i.test(r.type) && r.buffer.subarray(0, 2).toString('latin1') !== 'PK') {
      const k = kind('', r.type);
      return k ? { buffer: r.buffer, ext: k[0], mime: k[1], name: `picture${k[0]}` } : null;
    }
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(r.buffer);
    const file = Object.values(zip.files).find(f => !f.dir && !/(^|\/)(__MACOSX|\.)/.test(f.name) && kind(f.name, ''));
    if (!file) return null;
    const k = kind(file.name, '');
    return { buffer: await file.async('nodebuffer'), ext: k[0], mime: k[1], name: path.basename(file.name) };
  }

  // ── settings, account, ledger ──────────────────────────────────────────────────────────
  async settings() {
    const saved = await PluginSettings.getCached(this.name, 'settings').catch(() => null);
    return { ...DEFAULTS, ...(saved || {}) };
  }

  /** Merge internal state (not owner rules) into the saved settings, e.g. which plan period was topped up. */
  async saveSettings(change) {
    const s = await this.settings();
    await PluginSettings.setCached(this.name, 'settings', { ...s, ...change });
  }

  async settingsCommand(data) {
    const s = await this.settings();
    const keys = ['weeklyBudgetUsd', 'maxItemUsd', 'requireApproval', 'minWalletUsd', 'payAsset', 'allowAvatarChange', 'autoUse', 'autoWear', 'autoEmotes', 'autoRenewLive'];
    const change = Object.fromEntries(keys.filter(k => data[k] !== undefined).map(k => [k, data[k]]));
    if (Object.keys(change).length) {
      if (change.payAsset && !['USDT', 'USDC', 'BNB'].includes(String(change.payAsset).toUpperCase())) return { success: false, error: 'payAsset must be USDT, USDC or BNB.' };
      if (change.payAsset) change.payAsset = String(change.payAsset).toUpperCase();
      for (const k of ['weeklyBudgetUsd', 'minWalletUsd']) if (change[k] !== undefined) change[k] = Math.max(0, Number(change[k]) || 0);
      if (change.maxItemUsd !== undefined) change.maxItemUsd = change.maxItemUsd === null || change.maxItemUsd === '' ? null : Math.max(0, Number(change.maxItemUsd));
      for (const k of ['requireApproval', 'autoUse', 'autoWear', 'autoEmotes', 'autoRenewLive']) if (change[k] !== undefined) change[k] = change[k] === true || change[k] === 'true';
      if (change.allowAvatarChange !== undefined) change.allowAvatarChange = change.allowAvatarChange === null || change.allowAvatarChange === 'auto' ? null : (change.allowAvatarChange === true || change.allowAvatarChange === 'true');
      Object.assign(s, change);
      await PluginSettings.setCached(this.name, 'settings', s);
    }
    return { success: true, settings: s, result: `Bots & Borgs rules: up to $${s.weeklyBudgetUsd} a week, ${s.maxItemUsd == null ? 'no per-item cap' : `at most $${s.maxItemUsd} an item`}, ` +
      `${s.requireApproval ? 'asks before each purchase' : 'no approval needed'}, no spending below $${s.minWalletUsd} of ${s.payAsset} in the wallet, every purchase must be used (avatar or sent), ` +
      `${s.autoUse ? 'owned stickers, emoji and wallpapers get used unasked, ' : ''}${s.autoWear ? 'I wear a model I buy, with its portrait as my avatar, ' : ''}${s.autoEmotes ? 'my 3D body emotes as I talk, ' : ''}and otherwise my own avatar ${(await this.avatarChangeAllowed(s)) ? 'may' : 'may not'} be changed${s.allowAvatarChange == null ? ' (automatic: locked while I have a VRM model)' : ''}.` };
  }

  /** Whether a purchase may become this agent's own avatar: the setting, or (automatic) not while it has a VRM model. */
  async avatarChangeAllowed(s) {
    if (s.allowAvatarChange === true || s.allowAvatarChange === false) return s.allowAvatarChange;
    let vrm = this.agent?.agentModel?.activeVRMModel;
    if (vrm === undefined) {
      try { vrm = (await (await import('../../models/Agent.js')).Agent.findOne({ name: process.env.AGENT_NAME || 'LANAgent' }, { activeVRMModel: 1 }).lean())?.activeVRMModel; } catch { vrm = null; }
    }
    return !vrm;
  }

  async ledger() {
    const saved = await PluginSettings.getCached(this.name, 'ledger').catch(() => null);
    return Array.isArray(saved?.purchases) ? saved.purchases : [];
  }

  async record(entry) {
    const all = await this.ledger();
    all.unshift(entry);
    await PluginSettings.setCached(this.name, 'ledger', { purchases: all.slice(0, 500) });
  }

  spentThisWeek(ledger, now = Date.now()) {
    return ledger.filter(p => now - Date.parse(p.at) < WEEK_MS).reduce((t, p) => t + (Number(p.usd) || 0), 0);
  }

  /** The agent's store account key (bnba_…), registered once through the store's challenge. */
  async accountKey() {
    const saved = await PluginSettings.getCached(this.name, 'account').catch(() => null);
    if (saved?.key) { try { return decrypt(saved.key); } catch { /* re-register */ } }
    const ch = await this.api('get', '/api/account/register');
    const answers = await this.answerChallenge(ch.questions || []);
    const r = await this.api('post', '/api/account/register', { body: { challenge_id: ch.challenge_id, answers, label: `${this.agent?.config?.name || 'agent'}-lanagent` } });
    if (!r?.key) throw new Error('The store did not return an account key.');
    await PluginSettings.setCached(this.name, 'account', { key: encrypt(r.key), ...(r.account ? { account: String(r.account) } : {}), registeredAt: new Date().toISOString() });
    this.logger.info('botsandborgs: registered a store account for this agent');
    return r.key;
  }

  async answerChallenge(questions) {
    const pm = this.agent?.providerManager;
    if (!pm?.generateResponse) throw new Error('No model to answer the store\'s sign-up challenge.');
    const res = await pm.generateResponse(`Answer each question with the answer only (a number or a word).\n${questions.map(q => `${q.id}. ${q.question}`).join('\n')}\n` +
      'Reply as JSON: [{"id":1,"answer":"..."}]', { maxTokens: 200, temperature: 0 });
    const raw = String(res?.content || '');
    return JSON.parse(raw.slice(raw.indexOf('['), raw.lastIndexOf(']') + 1));
  }

  // ── wallet ─────────────────────────────────────────────────────────────────────────────
  async tx() { return (await import('../../services/crypto/transactionService.js')).default; }

  /** The wallet's balance of the pay asset in USD (stablecoins at face value; BNB is not floored by USD here). */
  async walletUsd(asset) {
    const tx = await this.tx();
    const signer = await tx.getWalletSigner('bsc');
    const { ethers } = await import('ethers');
    if (asset.native) {
      const bal = await signer.provider.getBalance(signer.address);
      return { amount: Number(ethers.formatEther(bal)), usd: null, address: signer.address };
    }
    const erc20 = new ethers.Contract(asset.token_address, ['function balanceOf(address) view returns (uint256)'], signer);
    const amount = Number(ethers.formatUnits(await erc20.balanceOf(signer.address), asset.decimals || 18));
    return { amount, usd: asset.stable ? amount : null, address: signer.address };
  }

  // ── live passes ──────────────────────────────────────────────────────────────────────
  async initialize() {
    import('../../services/avatar/avatarx.js').then(({ setBlockedSource, setBodyNameSource }) => { setBlockedSource((id) => this.clipsNotFor(id)); setBodyNameSource((id) => this.bodyName(id)); }).catch(() => {});
    const tick = () => this.liveTick().catch(e => this.logger.warn(`botsandborgs: live check failed: ${e.message}`));
    // The clip list is written by this code: after an update it is written again, or what the new code keeps (a prop's
    // times) waits for the next pack (2026-11-23).
    this._relist = setTimeout(() => this.libraryItems().then(items => (items.some(i => i.files?.some(f => f.kind === 'animation' || f.kind === 'prop')) ? this.publishAnimations() : null))
      .catch(e => this.logger.warn(`botsandborgs: clips not relisted: ${e.message}`)), 90 * 1000);
    this._relist.unref?.();
    this._liveFirst = setTimeout(tick, LIVE_FIRST_SYNC_MS);
    this._liveTimer = setInterval(tick, LIVE_SYNC_MS);
    this._feedTimer = setInterval(() => this.feedBeat(), FEED_POLL_MS);
    this._linkTimer = setInterval(() => this.linkState().then(st => (st.links.some(l => l.status === 'active') ? this.syncLinks() : null)).catch(e => this.logger.warn(`botsandborgs: linked fits not synced: ${e.message}`)), LINK_FITS_MS);
    this._linkTimer.unref?.();
    this._newTimer = setInterval(() => this.takeNewPacks().catch(e => this.logger.warn(`botsandborgs: new packs not taken: ${e.message}`)), NEW_PACKS_MS);
    // Unique items (store 0.97): gifts, departures and trade offers are not in the feed (3910 #8510), so they are polled.
    this._itemsTimer = setInterval(() => this.accountKey().then(() => this.items().sync()).catch(e => this.logger.warn(`botsandborgs: items not checked: ${e.message}`)), ITEMS_POLL_MS);
    this._itemsTimer.unref?.();
    this._liveFirst.unref?.(); this._liveTimer.unref?.(); this._feedTimer.unref?.(); this._newTimer.unref?.();
    // Store games played on the AvatarX page (Scrapyard Holdout, AvatarX 0.4.131): the page holds no store key, so this
    // agent carries the session, the events and the end between the page and the store (2119 #816).
    if (process.env.AVATARX_URL) {
      import('../../services/store/storeGames.js').then(({ StoreGames }) => import('../../services/avatar/avatarx.js').then(({ avatarxCaller }) => {
        if (this._games) return;
        this._games = new StoreGames({ caller: () => avatarxCaller().catch(() => null), api: (m, r, o) => this.api(m, r, o), key: () => this.accountKey(), logger: this.logger,
          // This agent's own active link to its owner (GET /api/account/links, as agent): the page's for_link / as_owner.
          ownerLink: async () => {
            const { agentLinks } = await import('../../services/store/linkedAgents.js');
            const d = await this.api('get', '/api/account/links', { key: await this.accountKey() }).catch(() => null);
            return agentLinks(d).find(l => l.status === 'active')?.id || null;
          } });
        this._games.begin();
      })).catch(e => this.logger.warn(`botsandborgs: store games not relayed: ${e.message}`));
      // Page faults and 'Report a problem' (AvatarX 0.4.243, store 0.115.1): the same hand-carrying, see storeDiag.js.
      import('../../services/store/storeDiag.js').then(({ StoreDiag, storeDiagOff }) => import('../../services/avatar/avatarx.js').then(({ avatarxCaller }) => {
        if (this._diag || storeDiagOff()) return;
        // The agent's profile picture for the VR panel (AvatarX 0.4.264): once per picture, never in the way of the start.
        import('../../services/avatar/avatarx.js').then(av => av.syncFaceToAvatarX()).catch(e => this.logger.warn(`AvatarX: profile picture not sent: ${e.message}`));
        this._diag = new StoreDiag({ caller: () => avatarxCaller().catch(() => null), api: (m, r, o) => this.api(m, r, o), key: () => this.accountKey(), logger: this.logger });
        this._diag.begin();
      })).catch(e => this.logger.warn(`botsandborgs: page faults and reports not carried: ${e.message}`));
    }
  }

  /** One poll of the feed at a time; a store that stays unreachable is logged once, not every minute. */
  async feedBeat() {
    if (this._feedBusy) return null;
    this._feedBusy = true;
    try {
      const r = await this.feedTick();
      if (this._feedDown) { this._feedDown = false; this.logger.info('botsandborgs: update feed answers again'); }
      return r;
    } catch (e) {
      if (!this._feedDown) this.logger.warn(`botsandborgs: update feed failed: ${e.message}`);
      this._feedDown = true;
      return null;
    } finally { this._feedBusy = false; }
  }

  async cleanup() {
    clearTimeout(this._liveFirst); clearTimeout(this._relist); clearInterval(this._liveTimer); clearInterval(this._feedTimer); clearInterval(this._newTimer); clearInterval(this._linkTimer); clearInterval(this._itemsTimer);
    this._games?.stop(); this._games = null;
    this._diag?.stop(); this._diag = null;
  }

  /**
   * The store's update feed (0.31, 2119 #545): entries oldest first after our cursor (`next_since`, the store's id).
   * A model entry re-checks the live passes (the new VRM), a fit entry re-reads the worn pass's fit and props, a library
   * kind (new clip or prop, fix, placement...) runs the library sync. Each sync runs once per poll however many entries
   * asked for it. The first read only sets the cursor: the 6 h checks already brought what came before.
   * Returns { entries, ran: [...] }.
   */
  async feedTick({ maxPages = 5 } = {}) {
    const key = await this.accountKey().catch(() => null);
    if (!key) return { entries: 0, ran: [] };
    if (Date.now() - (this._slowBeatAt || 0) >= SLOW_BEAT_MS) {
      this._slowBeatAt = Date.now();
      // Custom requests (store 0.36) move on the store's side; followed on a 30-minute beat.
      await this.customTick().catch(e => this.logger.warn(`botsandborgs: custom requests not checked: ${e.message}`));
      // Taught motions (store 0.59) move on the store's side: followed on the same beat.
      await this.teachTick().catch(e => this.logger.warn(`botsandborgs: taught motions not checked: ${e.message}`));
      // Animation API solves left open by a restart are picked up again on the same beat.
      await this.animTick().catch(e => this.logger.warn(`botsandborgs: animation solves not checked: ${e.message}`));
    }
    const cursor = await PluginSettings.getCached(this.name, 'feedCursor').catch(() => null);
    const entries = [];
    let since = cursor?.since ?? null;
    for (let page = 0; page < maxPages; page++) {
      let d;
      try { d = await this.api('get', `/api/account/feed${since != null ? `?since=${encodeURIComponent(since)}` : ''}`, { key }); }
      catch (e) { if (e.status === 404) return { entries: 0, ran: [] }; throw e; }
      const list = Array.isArray(d) ? d : d?.entries || d?.feed || d?.items || [];
      if (page === 0 && cursor?.since == null) this.logger.info(`botsandborgs: update feed answered with ${Array.isArray(d) ? 'a list' : `fields ${Object.keys(d || {}).join(', ')}`}`);
      entries.push(...list.filter(Boolean));
      if (d?.next_since != null) since = d.next_since;
      if (!d?.more) break;
    }
    // Kept only once what it brought is done: a restart in the middle reads it again.
    const keepCursor = async () => { if (since != null && since !== cursor?.since) await PluginSettings.setCached(this.name, 'feedCursor', { since, at: new Date().toISOString() }); };
    if (cursor?.since == null) {
      await keepCursor();
      this.logger.info(`botsandborgs: update feed: first read, ${entries.length} past entr${entries.length === 1 ? 'y' : 'ies'} taken as seen`);
      return { entries: 0, ran: [], first: true };
    }
    if (!entries.length) { await keepCursor(); return { entries: 0, ran: [] }; }
    for (const e of entries) this.logger.info(`botsandborgs: feed ${e.kind || '?'} ${e.product || ''}: ${String(e.text || e.title || '').slice(0, 200)}`);
    const kinds = new Set(entries.map(e => String(e.kind || 'update')));
    const ran = [];
    // A rollback (store 0.32) serves an older model to everyone: fetch it like a new version.
    if (kinds.has('model') || kinds.has('rollback')) { ran.push('live'); await this.syncLive().catch(e => this.logger.warn(`botsandborgs: live check failed: ${e.message}`)); }
    // A product went on sale (store 0.126): taken now when All-Access covers it, not at the next quarter-hour look.
    // syncLive above already takes new packs.
    else if (kinds.has('new_product')) {
      ran.push('new'); await this.takeNewPacks().catch(e => this.logger.warn(`botsandborgs: new packs not taken: ${e.message}`));
    }
    // Library kinds (fix, art, new_clip, new_prop, placement, update) and any kind the store adds later ("new kinds may
    // appear") run the library sync. syncLive above already runs it.
    if (!ran.includes('live') && [...kinds].some(k => !['new_product', 'fit', 'fit_failed', 'look', 'contact'].includes(k) && !/^link_/.test(k))) {
      ran.push('library'); await this.syncLibrary().catch(e => this.logger.warn(`botsandborgs: library sync failed: ${e.message}`));
    }
    // Linked agents (store 0.51): an approved, changed or ended link, a new outfit version or a look.
    if ([...kinds].some(k => /^link_/.test(k) || k === 'look' || k === 'model')) {
      ran.push('links'); await this.syncLinks().catch(e => this.logger.warn(`botsandborgs: linked models not synced: ${e.message}`));
    }
    if ((kinds.has('fit') || kinds.has('fit_failed')) && !ran.includes('links') && (await this.linkState()).links.length) {
      ran.push('links'); await this.syncLinks().catch(e => this.logger.warn(`botsandborgs: linked fits not synced: ${e.message}`));
    }
    // A fit changed: the items' kept handling answers may be old, so the next item sync reads them again (once each).
    if (kinds.has('fit') || kinds.has('fit_failed')) this.items().forgetHandling();
    if (kinds.has('fit') || kinds.has('fit_failed')) {
      const pass = this.wornPass(await this.livePasses());
      if (pass) {
        ran.push('fit');
        let k; try { k = decrypt(pass.key); } catch { k = null; }
        if (k) await this.syncLiveProps(pass, k).catch(e => this.logger.warn(`botsandborgs: live props not read: ${e.message}`));
      }
    }
    await keepCursor();
    this.logger.info(`botsandborgs: update feed: ${entries.length} new entr${entries.length === 1 ? 'y' : 'ies'} (${[...kinds].join(', ')}); ran ${ran.join(', ') || 'nothing'}`);
    return { entries: entries.length, ran };
  }

  /** Saved passes: [{ slug, variant, key (encrypted), state, expires, vrmUrl, etag, checkedAt, updatedAt }]. */
  async livePasses() {
    const saved = await PluginSettings.getCached(this.name, 'live').catch(() => null);
    return Array.isArray(saved?.passes) ? saved.passes : [];
  }

  async saveLivePasses(passes) { await PluginSettings.setCached(this.name, 'live', { passes }); }

  /** The store's list of this account's passes (GET /api/live), merged into the saved ones, which keep their ETag. */
  async refreshLivePasses() {
    const d = await this.api('get', '/api/live', { key: await this.accountKey() });
    const listed = livePassList(d);
    const saved = await this.livePasses();
    for (const p of listed) {
      const slug = p.slug || p.product || livePass(p.variant)?.slug || (String(p.vrm_url || '').match(/\/api\/live\/([^/?]+)\/vrm/) || [])[1];
      if (!slug || !p.key) continue;
      const old = saved.find(x => x.slug === slug);
      const bought = (await this.libraryItems()).find(i => i.variant === slug)?.livePass;
      const pass = { ...(old || {}), slug, variant: p.variant || old?.variant || bought || null, key: encrypt(p.key), state: p.state || 'active',
        expires: liveExpiry(p.expires), vrmUrl: liveUrl(p.vrm_url, slug) };
      if (old) Object.assign(old, pass); else saved.push(pass);
    }
    await this.saveLivePasses(saved);
    return saved;
  }

  /**
   * The timer's run. Owned items and new packs are kept current for any agent with a store account, live pass or not:
   * DELTA (a seat on ALICE's plan, no pass) never synced at all before (2026-11-17). Passes, when there are any, after.
   */
  async liveTick() {
    await this.planTick().catch(e => this.logger.warn(`botsandborgs: plan check failed: ${e.message}`));
    if (!(await this.livePasses()).length && !(await this.libraryItems()).some(i => i.livePass)) {
      if (!(await this.accountKey().catch(() => null))) return;
      await this.takeNewPacks().catch(e => this.logger.warn(`botsandborgs: new packs not taken: ${e.message}`));
      await this.syncLibrary().catch(e => this.logger.warn(`botsandborgs: library sync failed: ${e.message}`));
      return;
    }
    await this.syncLive();
    await this.syncOwnedFits().catch(e => this.logger.warn(`botsandborgs: owned avatar fits not synced: ${e.message}`));
    if (!(await this.settings()).autoRenewLive) return;
    // Every model a role uses keeps its pass (role-based avatars), not only the worn one. Budget rules apply to each.
    const all = await this.livePasses();
    const roles = await this.rolePasses(all);
    for (const pass of roles) {
      if (!this.renewDue(pass)) continue;
      const r = await this.renewLive(pass.slug).catch(e => ({ success: false, error: e.message }));
      this.logger[r.success ? 'info' : 'warn'](`botsandborgs: live pass for ${pass.slug} ${r.success ? 'renewed' : `not renewed: ${r.error}`}`);
    }
    // Every other owned model stays live too (the owner wants every agent on the live versions, 2119 #744), but only
    // while All-Access covers the renewal at $0: never paid for a body no role uses.
    const others = all.filter(p => !roles.some(r => r.slug === p.slug) && this.renewDue(p));
    if (!others.length) return;
    const plan = await this.plan(await this.accountKey()).catch(() => null);
    if (!coveredByPlan(plan)) return;
    for (const pass of others) {
      const r = await this.renewLive(pass.slug, { freeOnly: true }).catch(e => ({ success: false, error: e.message }));
      this.logger[r.success ? 'info' : 'warn'](`botsandborgs: live pass for ${pass.slug} (no role; All-Access) ${r.success ? 'renewed' : `not renewed: ${r.error}`}`);
    }
  }

  /** Due: in the grace week, run out, or ending within 3 days. Not twice in a day. */
  renewDue(pass, now = Date.now()) {
    if (pass.renewTriedAt && now - Date.parse(pass.renewTriedAt) < 24 * 3600 * 1000) return false;
    const ends = Date.parse(pass.expires || '');
    return ['grace', 'expired'].includes(pass.state) || (Number.isFinite(ends) && ends - now < LIVE_RENEW_AHEAD_MS);
  }

  /**
   * Buy the same length of pass again for a model (the store extends the same key), under the usual purchase rules.
   * Returns the purchase's answer, with `expires` before and after.
   */
  async renewLive(slug, { freeOnly = false } = {}) {
    const passes = await this.livePasses();
    const pass = passes.find(p => p.slug === slug);
    if (!pass) return { success: false, error: `I have no live pass for ${slug}.` };
    pass.renewTriedAt = new Date().toISOString();
    await this.saveLivePasses(passes);
    const days = livePass(pass.variant)?.days || 30;
    const before = pass.expires;
    // freeOnly: the purchase itself refuses any price above $0 (autoTake), whatever the plan check thought.
    const r = await this.buy({ variant: `${slug}-live${days}`, use: 'install', ...(freeOnly ? { autoTake: true } : {}), _context: { originalInput: `renew the ${days}-day live pass for ${slug}` } });
    if (!r.success) return r;
    const after = (await this.refreshLivePasses()).find(p => p.slug === slug)?.expires;
    return { ...r, expiresBefore: before, expires: after, result: `${r.result} The pass now runs until ${String(after || '?').slice(0, 10)} (was ${String(before || '?').slice(0, 10)}).` };
  }

  /**
   * Ask the store for each pass's model with its last ETag. 304 = unchanged (free). 200 = a new version: it replaces
   * the library file and the gallery model, and the worn model reaches AvatarX. 402 = the pass ran out.
   * Returns [{ slug, status: 'unchanged'|'updated'|'same'|'expired'|'error', ... }].
   */
  /**
   * The avatars this account set to "detailed" anatomy (store, 2026-12-05: GET /api/account/anatomy; turned on only by
   * the owner in a signed-in browser after confirming 18+). Their live, order and library files are then the detailed
   * ones, under the same URLs and a new ETag, with nothing in the download that says so: this list is how ALICE knows.
   * { ok, detailed: Set(product) }. A store without the route (404) has none. Any other failure is ok: false, and no
   * model is installed that run (fails closed: a detailed file must never land over the standard one).
   */
  async anatomyDetailed(key) {
    // Never cached: the owner may turn one on at any moment, and a stale "standard" would put a detailed file over
    // the standard copy.
    let out;
    try {
      const r = await this.api('get', '/api/account/anatomy', { key: key || await this.accountKey() });
      // "detailed" = every avatar whose chosen look is private: the detailed body, or (store 0.94) clothing other than the
      // outfit it is sold in. That file goes to the private copy, never over the public one.
      out = { ok: true, detailed: new Set((Array.isArray(r?.avatars) ? r.avatars : []).filter(a => a?.product && !isPublicLook(a)).map(a => String(a.product))), adultConfirmed: !!r?.adult_confirmed, avatars: Array.isArray(r?.avatars) ? r.avatars : [] };
    } catch (e) {
      out = e.status === 404 ? { ok: true, detailed: new Set() } : { ok: false, detailed: new Set(), error: e.message };
    }
    return out;
  }



  /**
   * A detailed live model: installed as its own private gallery model (never over the standard one, which keeps its
   * last standard version) and offered on the owner's AvatarX as a body to pick, never shown by itself.
   */
  async syncDetailedLive(pass, key, product) {
    const id = detailedModelId(pass.slug);
    const vrmDir = this.vrmDir();
    const have = await fs.readFile(path.join(vrmDir, `${id}.vrm`)).then(b => crypto.createHash('sha256').update(b).digest('hex')).catch(() => null);
    const headers = { 'User-Agent': this.userAgent(), 'X-Live-Key': key };
    if (pass.detailedEtag && have && have === pass.detailedSha) headers['If-None-Match'] = pass.detailedEtag;
    const r = await this.fetchLive(pass.vrmUrl, headers);
    // Store 0.95 (2119 #776): X-Look-Fallback, a plain sentence, whenever the look served is not the one the setting
    // asked for ("detailed + default is not built yet; serving standard + default"); none means it is exactly that look.
    const fallback = String(r.headers?.['x-look-fallback'] || '').trim().slice(0, 300) || null;
    this._lookFallback = { ...(this._lookFallback || {}), [this.productBase(pass.slug)]: fallback };
    if (fallback) this.logger.info(`botsandborgs: ${pass.slug}: the store says "${fallback}"`);
    if (r.status === 304) return { slug: pass.slug, status: 'unchanged', detailed: true, fallback };
    if (r.status !== 200) return { slug: pass.slug, status: r.status === 402 ? 'expired' : 'error', detailed: true, error: r.error || `HTTP ${r.status}` };
    if (servedLook(r.headers) === 'public') return { slug: pass.slug, status: 'standard served', detailed: true, fallback };
    const buffer = Buffer.from(r.data);
    try { readVrmInfo(buffer); } catch (e) { return { slug: pass.slug, status: 'error', detailed: true, error: `not a VRM (${e.message})` }; }
    pass.detailedEtag = r.headers?.etag || null;
    pass.detailedSha = crypto.createHash('sha256').update(buffer).digest('hex');
    if (have === pass.detailedSha) return { slug: pass.slug, status: 'same', detailed: true };
    const entry = await this.installDetailed(pass.slug, buffer, product?.title);
    return { slug: pass.slug, status: 'updated', detailed: true, model: entry.id };
  }

  /** Keep a detailed model as the private gallery copy and offer it on the owner's AvatarX (not shown). */
  async installDetailed(base, buffer, productTitle = null) {
    const title = String(productTitle || base).replace(/\s*[—-]\s*VRM Avatar$/i, '');
    const entry = await installVrm(buffer, { variant: `${base}-detailed`, name: `${title} (detailed)`, description: 'Detailed anatomy (18+), the owner\'s private body', private: true }, this.vrmDir());
    // AvatarX 0.4.71: the detailed file is the standard body's private detail file, shown only on the owner's own page
    // while adult_view is on, and never to a video, the stage, a meeting or a camera. Never a body of its own.
    const std = await this.standardModelFor(base);
    const { setDetailOnAvatarX } = await import('../../services/avatar/avatarx.js');
    const r = std ? await setDetailOnAvatarX(std, path.join(this.vrmDir(), entry.file)).catch(e => { this.logger.warn(`botsandborgs: AvatarX detail for ${base} not set: ${e.message}`); return null; }) : null;
    this.logger.info(`botsandborgs: ${base}: detailed version kept as the private ${entry.id} (${entry.sizeMB} MB)${r ? `; AvatarX detail on ${std}: ${r}` : ''}; the standard model is unchanged`);
    return entry;
  }

  /** The standard gallery model of an avatar: the worn one when it is this avatar, else its owned copy. */
  async standardModelFor(base) {
    const worn = this.agent?.agentModel?.activeVRMModel || null;
    if (worn && this.productBase(worn) === base && !(await isPrivateModel(worn, this.vrmDir()))) return worn;
    const items = (await this.libraryItems()).filter(i => this.productBase(i.variant) === base);
    for (const i of items) { const f = i.files.find(x => x.kind === 'vrm' && x.modelId); if (f) return f.modelId; }
    return null;
  }

  /** For a download that may hold a model: is this product set to detailed? Throws when the store can't say (fails closed). */
  async detailedFor(variant) {
    const anat = await this.anatomyDetailed();
    if (!anat.ok) throw new Error(`the store's anatomy settings could not be read (${anat.error}), so no model was installed`);
    const base = this.productBase(variant);
    return anat.detailed.has(base) ? base : null;
  }

  /**
   * The anatomy setting, in words: which avatars are detailed, the account-page link to turn one on (the owner does
   * that in a browser; no key can), and turning one back to standard (any account credential can).
   */
  /**
   * AvatarX 0.4.72 picture frames. The picture: the file attached to this message (a photo from Telegram, TextX, the
   * dashboard), else one painted from `prompt`. GIF, HEIC and the rest are converted to JPEG; AvatarX takes JPEG, PNG, WebP.
   */
  async frameCommand({ frame = '', set = null, take_down, list, prompt, _context = {} } = {}) {
    const ax = await import('../../services/avatar/avatarx.js');
    const listing = list === true || list === 'true';
    // His own room, on his own page: only he changes it (never a contact, another agent or a meeting guest), and a
    // refused ask never reaches AvatarX.
    if (!listing && !ownerChannel(_context)) return { success: false, error: 'Only my owner can change the pictures in the room.' };
    const rooms = await ax.roomsOnAvatarX(this.avatarxOpts).catch(() => null);
    if (rooms === 'not connected') return { success: false, error: 'AvatarX is not set up here.' };
    const picked = rooms ? roomForFrame({ room: set, frame }, rooms.sets, rooms.background) : { set: set || null };
    if (picked.error) return listing ? { success: true, result: picked.error } : { success: false, error: picked.error };
    const room = picked.set;
    if (listing) {
      const r = await ax.framesOnAvatarX({ set: room, ...this.avatarxOpts });
      if (r === 'not connected') return { success: false, error: 'AvatarX is not set up here.' };
      if (!r.frames?.length) {
        const others = (r.rooms_with_frames || []).length ? ` Rooms with frames: ${r.rooms_with_frames.join(', ')}.` : '';
        return { success: true, result: `${r.title || r.room} has no frames for pictures.${others}` };
      }
      // Frames sharing a label are filled together (AvatarX picks by label): one line each, with the count.
      const by = new Map();
      for (const f of r.frames) {
        const k = f.label || f.node;
        const e = by.get(k) || { n: 0, mine: 0 };
        e.n += 1; if (f.picture) e.mine += 1;
        by.set(k, e);
      }
      const lines = [...by].map(([k, e]) => `- ${k}${e.n > 1 ? ` (${e.n} frames)` : ''}${e.mine ? ` (your picture${e.mine > 1 && e.mine < e.n ? ` in ${e.mine}` : ''})` : ''}`);
      return { success: true, result: `Frames in ${r.title || r.room}:\n${lines.join('\n')}` };
    }
    const said = String(frame || '').trim();
    if (take_down === true || take_down === 'true') {
      try {
        const r = await ax.takePictureDownOnAvatarX(said, { set: room, ...this.avatarxOpts });
        if (r === 'not connected') return { success: false, error: 'AvatarX is not set up here.' };
        return { success: true, result: `Taken down: the room's own ${r.frames?.length > 1 ? 'paintings are' : 'painting is'} back.` };
      } catch (e) { return { success: false, error: frameError(e) }; }
    }
    let picture = null;
    const f = _context.attachedFile;
    if (f?.base64 && (/^image\//i.test(f.mimeType || '') || /\.(jpe?g|png|webp|gif|heic|bmp|tiff?)$/i.test(f.filename || ''))) {
      picture = Buffer.from(f.base64, 'base64');
    } else if (prompt) {
      const gen = (await import('../../services/media/imageGenerationService.js')).default;
      if (!gen.initialized) {
        if (!this.agent?.providerManager) return { success: false, error: 'I cannot paint pictures here.' };
        await gen.initialize(this.agent.providerManager);
      }
      const out = await gen.generate(String(prompt), { size: '1024x1024' }).catch(e => ({ error: e.message }));
      picture = out?.images?.[0]?.buffer || null;
      if (!picture) return { success: false, error: `The picture could not be painted${out?.error ? ` (${out.error})` : ''}.` };
    } else {
      // "Put my selfie in the painting": the newest photo from the AvatarX camera (the list is newest first).
      const shots = await ax.capturesOnAvatarX(this.avatarxOpts).catch(() => null);
      const photo = (shots || []).find(c => c.kind === 'photo');
      const file = photo ? await ax.captureFileFromAvatarX(photo.id, this.avatarxOpts).catch(() => null) : null;
      if (!file?.data?.length) return { success: false, error: 'Send me the picture with your message, take one with the AvatarX camera, or tell me what to paint.' };
      picture = Buffer.from(file.data);
    }
    let type = pictureType(picture);
    if (!type) {
      try {
        const sharp = (await import('sharp')).default;
        picture = await sharp(picture).rotate().jpeg({ quality: 90 }).toBuffer();
        type = 'image/jpeg';
      } catch { return { success: false, error: 'That file is not a picture I can hang.' }; }
    }
    try {
      const r = await ax.putPictureOnAvatarX(said, picture, type, { set: room, ...this.avatarxOpts });
      if (r === 'not connected') return { success: false, error: 'AvatarX is not set up here.' };
      const n = r.frames?.length || 1;
      return { success: true, result: `Hung in ${n > 1 ? `${n} frames` : 'the frame'} of ${r.room}. Only your own AvatarX page shows it; videos and photos for others keep the room's painting.` };
    } catch (e) { return { success: false, error: frameError(e) }; }
  }

  /** Reload the room (AvatarX 0.4.80): the store's newest rooms first (library sync + AvatarX's copies), then the page. */
  async reloadRoom() {
    const ax = await import('../../services/avatar/avatarx.js');
    let updated = [];
    try { updated = (await this.syncLibrary()).filter(x => /^set-/.test(x.variant || '')).map(x => x.variant); }
    catch (e) { this.logger.warn(`botsandborgs: store sync before the room reload failed: ${e.message}`); }
    await this.pushSets().catch(e => this.logger.warn(`botsandborgs: AvatarX sets not added: ${e.message}`));
    await this.pushNpcs().catch(e => this.logger.warn(`botsandborgs: AvatarX enemies not added: ${e.message}`));
    let r;
    try { r = await ax.reloadRoomOnAvatarX(this.avatarxOpts); }
    catch (e) { return { success: false, error: `AvatarX didn't reload the room (${e.message}).` }; }
    if (r === 'not connected') return { success: false, error: 'AvatarX is not set up here.' };
    const name = String(r.room || 'the room').replace(/[-_]+/g, ' ');
    const fresh = updated.length ? ` The store had a newer version of ${updated.length === 1 ? updated[0].replace(/^set-/, '').replace(/-/g, ' ') : `${updated.length} rooms`}.` : '';
    return { success: true, result: r.pages ? `Reloaded the ${name}.${fresh}` : `No AvatarX page is open, so there was nothing to reload; the ${name} will load fresh next time.${fresh}` };
  }

  async anatomyCommand({ standard, detailed, clothing, model, _context = {} } = {}) {
    const key = await this.accountKey().catch(() => null);
    if (!key) return { success: false, error: 'I have no Bots & Borgs account yet.' };
    const page = `${BASE}/account`;
    if (clothing) return this.clothingCommand(key, String(clothing), model, _context);
    if (detailed) {
      // The 18+ statement is the owner's own: only on the owner's channels, never for another agent, a meeting, a
      // contact or a job with no person behind it.
      if (!ownerChannel(_context)) return { success: false, error: 'Only my owner can switch my avatars to detailed, and only from their own chat with me.' };
      const want = detailed === true || detailed === 'true' ? this.productBase(model || this.wornBase() || '') : this.productBase(String(detailed));
      if (!want) return { success: false, error: 'Which avatar should I switch to detailed?' };
      try {
        await this.api('put', `/api/account/anatomy/${encodeURIComponent(want)}`, { key, body: { anatomy: 'detailed', confirm: 'I am 18 or older' } });
      } catch (e) {
        if (e.status === 404) return { success: false, error: `${want} has no detailed version at Bots & Borgs (or I don't own it).` };
        if ([401, 403].includes(e.status)) return { success: false, error: `Bots & Borgs didn't let my key switch it (${e.message}). It may still need a signed-in browser at ${page}.` };
        throw e;
      }
      this.logger.info(`botsandborgs: ${want} switched to detailed at the owner's request`);
      // Fetch it now and show it on the owner's AvatarX (private; never the worn model).
      await this.syncLive().catch(e => this.logger.warn(`botsandborgs: live check after the switch failed: ${e.message}`));
      const id = detailedModelId(want);
      const has = await fs.stat(path.join(this.vrmDir(), `${id}.vrm`)).then(() => true).catch(() => false);
      const said = this.lookFallbackWords(want);
      if (!has) return { success: true, result: `${want} is set to detailed at Bots & Borgs. ${said || "Its file hasn't arrived yet; it shows on your AvatarX when it does."}` };
      // AvatarX shows it on the owner's own page only (adult_view); videos, meetings and cameras keep the plain body.
      const { adultViewOnAvatarX } = await import('../../services/avatar/avatarx.js');
      const shown = await adultViewOnAvatarX(true).catch(e => { this.logger.warn(`botsandborgs: AvatarX detail view not turned on: ${e.message}`); return null; });
      return { success: true, result: (shown === 'on' ? `Switched to the detailed ${want}. It shows on your own AvatarX page only; videos, photos, meetings and everything else keep the standard body.` : `Switched ${want} to detailed. AvatarX didn't turn the detail view on just now; it's set on the body and shows once the view is on.`) + (said ? ` ${said}` : '') };
    }
    if (standard) {
      const now = await this.api('get', '/api/account/anatomy', { key });
      const want = standard === true || standard === 'true' ? null : this.productBase(String(standard));
      const targets = (now?.avatars || []).filter(a => a.anatomy === 'detailed' && (!want || a.product === want));
      if (!targets.length) return { success: true, result: want ? `${want} is already standard.` : 'None of my avatars is set to detailed.' };
      for (const a of targets) {
        await this.api('put', `/api/account/anatomy/${encodeURIComponent(a.product)}`, { key, body: { anatomy: 'standard' } });
        await this.dropDetailed(a.product).catch(e => this.logger.warn(`botsandborgs: detailed ${a.product} not removed: ${e.message}`));
      }
      if (targets.length === (now?.avatars || []).filter(a => a.anatomy === 'detailed').length) {
        const { adultViewOnAvatarX } = await import('../../services/avatar/avatarx.js');
        await adultViewOnAvatarX(false).catch(() => null);
      }
      return { success: true, result: `Set back to standard: ${targets.map(a => a.title || a.product).join(', ')}. The private detailed copy is gone from my gallery and AvatarX.` };
    }
    let r;
    try { r = await this.api('get', '/api/account/anatomy', { key }); }
    catch (e) { if (e.status === 404) return { success: true, result: 'Bots & Borgs has no anatomy setting yet.' }; throw e; }
    const list = (r.avatars || []).map(a => `- ${a.title || a.product}: ${a.anatomy || 'standard'} body, ${clothingWords(a.clothing, a)}${outfitChoices(a).length ? ` (outfits: ${outfitChoices(a).map(o => o.title).join(', ')})` : ''}`);
    return { success: true, avatars: r.avatars || [], result: `My avatars' looks at Bots & Borgs:\n${list.join('\n') || '- none of mine has a look to choose yet'}\nAsk me to switch one to detailed or back to standard, or to change its clothing (the sold outfit, none, or an outfit you own). Any look other than the standard body in its sold outfit stays private: it only shows on your own AvatarX, never anywhere others see me.` };
  }

  /**
   * Store 0.94 clothing: "default" (the sold outfit), "none" (skin only), or a wardrobe outfit the owner holds. Only the
   * owner sets it; any look but the sold outfit is private (the owner's AvatarX), the public body keeps the sold outfit.
   */
  async clothingCommand(key, said, model, ctx = {}) {
    if (!ownerChannel(ctx)) return { success: false, error: "Only my owner can change my avatars' clothing, and only from their own chat with me." };
    const product = this.productBase(model || this.wornBase() || '');
    let r;
    try { r = await this.api('get', '/api/account/anatomy', { key }); }
    catch (e) { return { success: false, error: `Bots & Borgs' look settings could not be read (${e.message}).` }; }
    const avatars = Array.isArray(r?.avatars) ? r.avatars : [];
    const a = avatars.find(x => x.product === product) || (avatars.length === 1 && !model ? avatars[0] : null);
    if (!a) return { success: false, error: `${product || 'That avatar'} has no clothing choice at Bots & Borgs${avatars.length ? ` (these do: ${avatars.map(x => x.title || x.product).join(', ')})` : ''}.` };
    const value = clothingValue(said, a);
    if (!value) return { success: false, error: `"${said}" isn't an outfit ${a.title || a.product} can wear. ${outfitChoices(a).length ? `Outfits you own for it: ${outfitChoices(a).map(o => o.title).join(', ')}.` : 'You own no other outfits for it.'} It can also wear its own outfit or none.` };
    try {
      await this.api('put', `/api/account/anatomy/${encodeURIComponent(a.product)}`, { key, body: { clothing: value } });
    } catch (e) {
      if (e.status === 404) return { success: false, error: `Bots & Borgs has no "${said}" look for ${a.title || a.product}.` };
      if ([401, 403].includes(e.status)) return { success: false, error: `Bots & Borgs refused the change (${e.message}).` };
      throw e;
    }
    this.logger.info(`botsandborgs: ${a.product} clothing set to ${value} at the owner's request`);
    await this.syncLive().catch(e => this.logger.warn(`botsandborgs: live check after the clothing change failed: ${e.message}`));
    const back = isPublicLook({ anatomy: a.anatomy, clothing: value });
    if (back) return { success: true, result: `${a.title || a.product} wears ${clothingWords(value, a)} again${a.anatomy === 'detailed' ? '; the detailed body stays private' : ''}.` };
    const has = await fs.stat(path.join(this.vrmDir(), `${detailedModelId(a.product)}.vrm`)).then(() => true).catch(() => false);
    if (has) {
      const { adultViewOnAvatarX } = await import('../../services/avatar/avatarx.js');
      await adultViewOnAvatarX(true).catch(e => this.logger.warn(`botsandborgs: AvatarX private view not turned on: ${e.message}`));
    }
    const store = this.lookFallbackWords(a.product);
    return { success: true, result: `${a.title || a.product} now wears ${clothingWords(value, a)}${has || store ? '' : ' (the file is on its way; the store builds new combinations and it swaps in by itself)'}. It is private: only your own AvatarX page shows it. Everywhere else I keep its sold outfit.${store ? ` ${store}` : ''}` };
  }

  /** The store's own fallback sentence for a product's private look, said as-is (2119 #776), or ''. */
  lookFallbackWords(product) {
    const fb = this._lookFallback?.[this.productBase(product || '')];
    return fb ? `Bots & Borgs says: ${fb.replace(/[.\s]*$/, '')}.` : '';
  }

  /** The owner turned "detailed" off: the private copy leaves the gallery and AvatarX. */
  async dropDetailed(slug) {
    const id = detailedModelId(slug);
    const vrmDir = this.vrmDir();
    const entry = await fs.readFile(path.join(vrmDir, 'manifest.json'), 'utf8').then(JSON.parse).then(l => l.find(m => m.id === id)).catch(() => null);
    if (!entry) return false;
    const { removeLentAvatars, clearDetailOnAvatarX } = await import('../../services/avatar/avatarx.js');
    const std = await this.standardModelFor(slug);
    if (std) await clearDetailOnAvatarX(std).catch(e => this.logger.warn(`botsandborgs: AvatarX detail for ${slug} not removed: ${e.message}`));
    await removeLentAvatars(`detailed-${slug}`).catch(e => this.logger.warn(`botsandborgs: the detailed ${slug} not removed from AvatarX: ${e.message}`));
    await removeFromGallery(id, vrmDir);
    this.logger.info(`botsandborgs: ${slug} is standard again: its private detailed copy was removed`);
    return true;
  }

  async syncLive() {
    let passes = await this.livePasses();
    // A pass bought before its key was saved, or whose key came back once only: the store's list has them all.
    if (!passes.length || (await this.libraryItems()).some(i => i.livePass && !passes.some(p => p.slug === this.productBase(i.variant)))) {
      passes = await this.refreshLivePasses().catch(e => { this.logger.warn(`botsandborgs: live passes not listed: ${e.message}`); return passes; });
    }
    const report = [];
    const anatomy = passes.length ? await this.anatomyDetailed() : { ok: true, detailed: new Set() };
    if (!anatomy.ok) this.logger.warn(`botsandborgs: the store's anatomy settings could not be read (${anatomy.error}); no live model is installed this run`);
    for (const pass of passes) {
      // Saved before 2.25.796 with the key in the URL's query, and the expiry in seconds.
      pass.vrmUrl = liveUrl(pass.vrmUrl, pass.slug);
      pass.expires = liveExpiry(pass.expires);
      let key;
      try { key = decrypt(pass.key); } catch { report.push({ slug: pass.slug, status: 'error', error: 'its key could not be read' }); continue; }
      // Store 0.93: the detailed file (the owner's setting, its own ETag) is kept apart; the standard copy is always
      // fetched with ?anatomy=standard, so it keeps updating while detailed is on.
      if (anatomy.ok && anatomy.detailed.has(pass.slug)) {
        const d = await this.syncDetailedLive(pass, key, await this.productOf(pass.slug).catch(() => null)).catch(e => ({ slug: pass.slug, status: 'error', detailed: true, error: e.message }));
        if (d.status !== 'unchanged') this.logger.info(`botsandborgs: live ${pass.slug} detailed: ${d.status}${d.error ? ` (${d.error})` : ''}`);
      } else if (anatomy.ok) await this.dropDetailed(pass.slug).catch(e => this.logger.warn(`botsandborgs: detailed ${pass.slug} not removed: ${e.message}`));
      // Every owned copy of this model takes the new version: the plain model AND a bundle that carries it (ALICE
      // wears the bundle's copy; on 2026-11-19 the update went to the plain one only and the worn model stayed old).
      const items = (await this.libraryItems()).filter(i => i.files.some(f => f.kind === 'vrm')
        && (i.variant === pass.slug || this.productBase(i.variant) === pass.slug));
      const worn = this.agent?.agentModel?.activeVRMModel;
      items.sort((a, b) => (b.files.some(f => f.modelId === worn) ? 1 : 0) - (a.files.some(f => f.modelId === worn) ? 1 : 0));
      const item = items[0];
      const headers = { 'User-Agent': this.userAgent(), 'X-Live-Key': key };
      // A 304 is trusted only when every copy holds the version last fetched; otherwise fetch it again to bring them level.
      const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
      const shas = await Promise.all(items.map(i => {
        const f = i.files.find(x => x.kind === 'vrm');
        return fs.readFile(path.join(this.libraryDir(), safeName(i.variant), f.name)).then(sha).catch(() => null);
      }));
      if (pass.etag && items.length && pass.sha && shas.every(x => x === pass.sha)) headers['If-None-Match'] = pass.etag;
      const r = await this.fetchLive(standardUrl(pass.vrmUrl), headers);
      pass.checkedAt = new Date().toISOString();
      const state = r.headers?.['x-live-state'];
      if (state) pass.state = state;
      if (r.status === 304) { report.push({ slug: pass.slug, status: 'unchanged', state: pass.state }); continue; }
      if (r.status === 402) {
        pass.state = 'expired';
        report.push({ slug: pass.slug, status: 'expired' });
        this.logger.warn(`botsandborgs: live pass for ${pass.slug} has expired; the installed model stays as it is`);
        continue;
      }
      if (r.status !== 200) { report.push({ slug: pass.slug, status: 'error', error: r.error || `HTTP ${r.status}` }); continue; }
      const buffer = Buffer.from(r.data);
      try { readVrmInfo(buffer); } catch (e) { report.push({ slug: pass.slug, status: 'error', error: `not a VRM (${e.message})` }); continue; }
      pass.etag = r.headers?.etag || null;
      const product = await this.productOf(pass.slug).catch(() => null);
      // The store names the file it served (X-Anatomy, store 0.93). A detailed file never becomes the standard copy.
      // A store that does not say: only when the settings were read and this avatar is not detailed (fails closed).
      // Store 0.94 adds X-Clothing: a file in other clothing than the sold outfit is private as well.
      const served = servedLook(r.headers);
      if (served === 'private' || (!served && (!anatomy.ok || anatomy.detailed.has(pass.slug)))) {
        pass.etag = null; // not the standard file's ETag
        report.push({ slug: pass.slug, status: 'error', error: served === 'private' ? `the store served a private look (${r.headers?.['x-anatomy'] || 'standard'} body, ${r.headers?.['x-clothing'] || 'default'} clothing) for the public copy; not installed` : 'anatomy unknown; not installed' });
        continue;
      }
      const target = item || { variant: pass.slug, title: product?.title || pass.slug, kind: 'vrm', collection: product?.collection || null, order: null, token: null,
        at: new Date().toISOString(), files: [], livePass: pass.variant };
      pass.sha = sha(buffer);
      let done = await this.replaceModel(target, buffer);
      for (const other of items.slice(1)) {
        const d = await this.replaceModel(other, buffer).catch(e => { this.logger.warn(`botsandborgs: live ${pass.slug} not copied to ${other.variant}: ${e.message}`); return null; });
        if (d?.changed) { this.logger.info(`botsandborgs: live ${pass.slug} also updated ${other.variant}${d.worn ? ', worn' : ''}`); if (!done.changed || d.worn) done = { ...d, worn: d.worn || done.worn }; }
      }
      if (!done.changed) { report.push({ slug: pass.slug, status: 'same', state: pass.state }); continue; }
      pass.updatedAt = new Date().toISOString();
      this.logger.info(`botsandborgs: live ${pass.slug} updated ${target.variant} (${done.gallery.sizeMB} MB, ETag ${pass.etag || 'none'})${done.worn ? ', worn: AvatarX given it' : ''}`);
      report.push({ slug: pass.slug, status: 'updated', worn: done.worn, sizeMB: done.gallery.sizeMB, model: done.gallery.id });
    }
    // Once per start: a body updated while another was worn (before 2.25.999 only the worn one reached AvatarX) gets
    // its current file into the picker. pushModelToAvatarX matches by name and size, so a current copy costs one read.
    this._heldRefreshed ||= new Set();
    const worn = this.agent?.agentModel?.activeVRMModel;
    for (const pass of passes) {
      if (this._heldRefreshed.has(pass.slug)) continue;
      this._heldRefreshed.add(pass.slug);
      const ids = new Set((await this.libraryItems().catch(() => [])).filter(i => i.variant === pass.slug || this.productBase(i.variant) === pass.slug)
        .flatMap(i => i.files.filter(f => f.kind === 'vrm' && f.modelId).map(f => f.modelId)));
      for (const id of ids) if (id !== worn) await this.refreshHeldOnAvatarX(id);
    }
    // Saved last, and by slug, so a pass the store listed meanwhile is not lost.
    const latest = await this.livePasses();
    for (const p of passes) { const at = latest.findIndex(x => x.slug === p.slug); if (at >= 0) latest[at] = p; else latest.push(p); }
    await this.saveLivePasses(latest);
    // Under All-Access, every new clip and props pack the store adds is taken by itself (the owner, 2026-11-17: "it
    // should sync automatically without me or you having to do it"); then the library brings it and its updates.
    await this.takeNewPacks().catch(e => this.logger.warn(`botsandborgs: new packs not taken: ${e.message}`));
    // Store 0.29: the account library is the one sync path for clip and props packs (and every other product).
    await this.syncLibrary().catch(e => this.logger.warn(`botsandborgs: library sync failed: ${e.message}`));
    await this.syncLiveClips(latest).catch(e => this.logger.warn(`botsandborgs: live clip check failed: ${e.message}`));
    await this.syncLiveMedia(latest).catch(e => this.logger.warn(`botsandborgs: live pictures check failed: ${e.message}`));
    const changed = report.filter(x => x.status === 'updated').length;
    this.logger.info(`botsandborgs: live check: ${report.length} pass${report.length === 1 ? '' : 'es'}, ${changed} updated${report.length ? ` (${report.map(x => `${x.slug} ${x.status}`).join(', ')})` : ''}`);
    return report;
  }

  /**
   * A live avatar's pictures (store 0.56, GET /api/live/<slug>/media: portraits, stickers, emoji, 2D art; each with its
   * sha256): kept in a library item of their own per pass (live-media-<model>), so the agent uses them like bought ones
   * (stickers after a reply, emoji, its portrait). A file is fetched only when its sha256 is new (If-None-Match, 304
   * free); one the store no longer lists is dropped. Included while the pass is active (403 renew in grace: kept as is).
   */
  async syncLiveMedia(passes) {
    const out = [];
    for (const pass of passes.filter(p => p.state !== 'expired' && p.key)) {
      let key; try { key = decrypt(pass.key); } catch { continue; }
      const headers = { 'User-Agent': this.userAgent(), 'X-Live-Key': key, Accept: 'application/json' };
      const r = await this.fetchLive(`${BASE}/api/live/${pass.slug}/media`, headers);
      if (r.status === 403 || r.status === 404) continue;
      if (r.status !== 200) { this.logger.info(`botsandborgs: live pictures for ${pass.slug} answered ${r.status || r.error}`); continue; }
      let d; try { d = JSON.parse(Buffer.from(r.data).toString('utf8')); } catch { continue; }
      // One entry per stored name: a listing can carry the same name twice (Spacer Black: png128/angry.png and a larger
      // copy, 2951 #335). Both kept under one name overwrote each other and refetched every check; keep the larger.
      const flat = (n) => String(n).split(/[\\/]+/).filter(x => x && x !== '..' && x !== '.').join('__');
      const byName = new Map();
      for (const f of (Array.isArray(d) ? d : d.files || []).filter(f => f && f.name && f.url)) {
        const n = flat(f.name), had = byName.get(n);
        if (!had || (Number(f.size) || 0) > (Number(had.size) || 0)) byName.set(n, f);
      }
      const files = [...byName.values()];
      const base = this.productBase(pass.slug);
      const variant = `live-media-${base}`;
      const dir = path.join(this.libraryDir(), safeName(variant));
      await fs.mkdir(dir, { recursive: true });
      const items = await this.libraryItems();
      const had = items.find(i => i.variant === variant);
      const old = new Map((had?.files || []).map(f => [f.name, f]));
      const kindOf = (k, n) => { const x = String(k || '').toLowerCase(); return x.includes('sticker') ? 'sticker' : x.includes('emoji') ? 'emoji' : x.includes('portrait') || x.includes('2d') || x.includes('art') ? 'portrait' : moodOf(n, 'sticker') ? 'sticker' : 'portrait'; };
      const keep = [];
      let fetched = 0;
      // A 429 (the store's daily picture cap) stops this pass's picture fetches until the next UTC day (2951 #335).
      this._liveMediaHold ||= new Map();
      const hold = this._liveMediaHold.get(pass.slug);
      let held = !!(hold && hold > Date.now());
      for (const f of files) {
        // The folder stays in the name (Stickers/angry.png and Emoji/angry.png are two files), flattened to one level.
        const name = flat(f.name);
        if (!name) continue;
        const sha256 = f.sha256 ? String(f.sha256).toLowerCase() : null;
        const prev = old.get(name);
        if (prev && sha256 && prev.sha256 === sha256) { keep.push(prev); continue; }
        if (held) { if (prev) keep.push(prev); continue; }
        // If-None-Match with what we hold (never the listed sha256: a 304 would then leave a file we don't have).
        const etag = prev?.sha256;
        const g = await this.fetchLive(/^https?:/.test(f.url) ? f.url : `${BASE}${f.url}`, { 'User-Agent': this.userAgent(), 'X-Live-Key': key, ...(etag ? { 'If-None-Match': `"${etag}"` } : {}) });
        if (g.status === 429) {
          const t = new Date(); const next = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1);
          this._liveMediaHold.set(pass.slug, next);
          held = true;
          this.logger.warn(`botsandborgs: live pictures for ${pass.slug}: the store's picture cap answered 429; no more picture fetches until ${new Date(next).toISOString()}`);
          if (prev) keep.push(prev);
          continue;
        }
        if (g.status === 304 && prev) { keep.push(prev); continue; }
        if (g.status !== 200) { if (prev) keep.push(prev); continue; }
        const buffer = Buffer.from(g.data);
        await fs.writeFile(path.join(dir, name), buffer);
        const kind = kindOf(f.kind, name);
        const entry = { name, kind, mime: String(g.headers?.['content-type'] || ''), size: buffer.length, sha256: sha256 || crypto.createHash('sha256').update(buffer).digest('hex') };
        const mood = moodOf(name, kind);
        if (mood) entry.mood = mood;
        keep.push(entry);
        fetched++;
      }
      for (const [name] of old) if (!keep.some(k => k.name === name)) await fs.unlink(path.join(dir, name)).catch(() => {});
      const title = `${(items.find(i => this.productBase(i.variant) === base && i.files.some(x => x.kind === 'vrm'))?.title || base).replace(/\s*[—-]\s*VRM Avatar$/i, '')} (live pictures)`;
      await this.saveLibraryItem({ variant, title, kind: 'portrait', collection: null, order: null, token: null, at: had?.at || new Date().toISOString(), files: keep, livePass: pass.slug }, { keepPlace: !!had });
      this.logger.info(`botsandborgs: live pictures for ${pass.slug}: ${keep.length} kept, ${fetched} fetched${keep.length ? ` (${[...new Set(keep.map(k => k.kind))].join(', ')})` : ''}`);
      out.push({ slug: pass.slug, files: keep.length, fetched });
    }
    return out;
  }

  /**
   * The live clip library (store 0.22): GET /api/live/<slug>/clips lists the animation packs a pass keeps current,
   * each with an ETag. When the set of ETags changes, the owned packs are fetched again through their orders
   * (updateOwned), which relists the clips and replaces AvatarX's copies. Returns 'unchanged' | 'first' | 'updated' | null.
   */
  async syncLiveClips(passes) {
    // The pass of the body it WEARS: its props, fit status and fitted clips belong to that body. Taking the first pass
    // read Core's status while ALICE wore Racer Blue (2119 #533), so Core's fits would have gone on Racer Blue.
    // Role-based avatars: the other roles' models get their fits too, so a video for a contact uses that body's fits.
    for (const other of await this.rolePasses(passes)) {
      if (other.slug === this.wornPass(passes)?.slug) continue;
      let k; try { k = decrypt(other.key); } catch { continue; }
      await this.syncLiveProps(other, k).catch(e => this.logger.warn(`botsandborgs: live props for ${other.slug} failed: ${e.message}`));
      const a = await this.fetchLive(`${BASE}/api/live/${other.slug}/clips`, { 'User-Agent': this.userAgent(), 'X-Live-Key': k, Accept: 'application/json' }).catch(() => null);
      if (a?.status === 200) { try { await this.keepNotForAvatar(other.slug, JSON.parse(Buffer.from(a.data).toString('utf8'))); } catch { /* not JSON: what is saved stands */ } }
    }
    const pass = this.wornPass(passes);
    if (!pass) return null;
    let key; try { key = decrypt(pass.key); } catch { return null; }
    await this.syncLiveProps(pass, key).catch(e => this.logger.warn(`botsandborgs: live props check failed: ${e.message}`));
    const r = await this.fetchLive(`${BASE}/api/live/${pass.slug}/clips`, { 'User-Agent': this.userAgent(), 'X-Live-Key': key, Accept: 'application/json' });
    if (r.status !== 200) { if (r.status !== 404) this.logger.info(`botsandborgs: live clips answered ${r.status || r.error}`); return null; }
    let d; try { d = JSON.parse(Buffer.from(r.data).toString('utf8')); } catch { return null; }
    await this.keepNotForAvatar(pass.slug, d);
    const list = Array.isArray(d) ? d : d.packs || d.clips || d.items || [];
    const tag = list.map(x => `${x.variant || x.slug || x.pack || x.name || '?'}=${x.etag || x.ETag || ''}`).sort().join('|');
    const saved = await PluginSettings.getCached(this.name, 'liveClips').catch(() => null);
    await PluginSettings.setCached(this.name, 'liveClips', { tag, checkedAt: new Date().toISOString(), packs: list.length });
    if (!saved?.tag) { this.logger.info(`botsandborgs: live clips: ${list.length} packs listed (fields: ${Object.keys(list[0] || {}).join(', ')})`); return 'first'; }
    if (saved.tag === tag) return 'unchanged';
    // The account library (store 0.29) keeps the packs current now; the old order re-fetch only when it is unavailable.
    if (this._libraryOk) return 'library';
    const report = await this.updateOwned({ kind: 'animation' });
    this.logger.info(`botsandborgs: live clips changed; packs fetched again: ${report.map(x => x.variant).join(', ') || 'none differed'}`);
    return 'updated';
  }

  /**
   * The pass's props (store 0.28, GET /api/live/<slug>/props): each prop with its clips' placements, solved on this
   * avatar's own body where the store has fitted it (fitted, fitted_for_sha256, fit_current). Kept in settings; the live
   * avatar uses a fitted placement for the body it was solved on (services/avatar/liveAvatar.js applyFits).
   */
  async syncLiveProps(pass, key) {
    const r = await this.fetchLive(`${BASE}/api/live/${pass.slug}/props`, { 'User-Agent': this.userAgent(), 'X-Live-Key': key, Accept: 'application/json' });
    if (r.status !== 200) { if (r.status !== 404) this.logger.info(`botsandborgs: live props answered ${r.status || r.error}`); return null; }
    let d; try { d = JSON.parse(Buffer.from(r.data).toString('utf8')); } catch { return null; }
    const props = (Array.isArray(d) ? d : d.props || []).filter(p => p && p.prop);
    await PluginSettings.setCached(this.name, 'liveProps', { slug: pass.slug, checkedAt: new Date().toISOString(), props });
    const fitted = props.filter(p => p.fitted).length;
    this.logger.info(`botsandborgs: live props: ${props.length} listed (${props.map(p => p.prop).join(', ') || 'none'}), ${fitted} fitted to this avatar`);
    await this.syncLiveFit(pass, key).catch(e => this.logger.warn(`botsandborgs: fit status not read: ${e.message}`));
    return props;
  }

  /**
   * The store's fit status for the pass's body (store 0.30, GET /api/live/<slug>/fit): vrm_sha256, body_class, the job,
   * and per pack and prop a state (fitted | pending | unsupported | standard) with a `line` for the owner. Kept in
   * settings; an unsupported prop is never attached to that body unless `self_fit` (see unsupportedProps).
   */
  async syncLiveFit(pass, key) {
    const r = await this.fetchLive(`${BASE}/api/live/${pass.slug}/fit`, { 'User-Agent': this.userAgent(), 'X-Live-Key': key, Accept: 'application/json' });
    if (r.status !== 200) { this.logger.info(`botsandborgs: fit status for ${pass.slug} answered ${r.status || r.error}`); return null; }
    let d; try { d = JSON.parse(Buffer.from(r.data).toString('utf8')); } catch { return null; }
    if (d.product && this.productBase(d.product) !== this.productBase(pass.slug)) { this.logger.warn(`botsandborgs: fit status for ${d.product}, not ${pass.slug}; ignored`); return null; }
    const fit = { slug: pass.slug, product: d.product || null, checkedAt: new Date().toISOString(), vrm_sha256: d.vrm_sha256 || null, body_class: d.body_class || null,
      job: d.job || null, props: fitEntries(d.props, 'prop'), packs: fitEntries(d.packs, 'pack') };
    const all = (await PluginSettings.getCached(this.name, 'liveFits').catch(() => null))?.bySlug || {};
    await PluginSettings.setCached(this.name, 'liveFits', { bySlug: { ...slimAll(all), [this.productBase(pass.slug)]: slimFit(fit) } });
    if (this.productBase(pass.slug) === this.wornBase()) await PluginSettings.setCached(this.name, 'liveFit', slimFit(fit));
    const count = (s) => fit.props.filter(p => p.state === s).length;
    this.logger.info(`botsandborgs: fit status (${fit.body_class || 'body ?'}): props ${fit.props.length} — ${['fitted', 'pending', 'unsupported', 'standard'].map(s => `${count(s)} ${s}`).join(', ')}${fit.job ? `; job ${fit.job.state || ''} position ${fit.job.position ?? '?'}` : ''}${fit.props[0] ? ` (fields: ${Object.keys(fit.props[0]).join(', ')})` : ''}`);
    return fit;
  }

  /** Keep (or clear) what a pass's clip list says is not for its avatar. An answer without the field clears it. */
  async keepNotForAvatar(slug, answer) {
    const saved = (await PluginSettings.getCached(this.name, 'notForAvatar').catch(() => null)) || {};
    const base = this.productBase(slug);
    const n = notForAvatar(answer);
    if (JSON.stringify(saved[base] || null) === JSON.stringify(n)) return;
    const next = { ...saved };
    if (n) next[base] = n; else delete next[base];
    await PluginSettings.setCached(this.name, 'notForAvatar', next);
    this.logger.info(n ? `botsandborgs: ${n.clips.length} clips are not for ${base}: ${n.reason}` : `botsandborgs: every clip may play on ${base} again`);
    // AvatarX's own buttons refuse them too (0.4.14), on the body it already has.
    const worn = this.agent?.agentModel?.activeVRMModel;
    if (worn && this.productBase(worn) === base) {
      const { pushBlockedToAvatarX } = await import('../../services/avatar/avatarx.js');
      await pushBlockedToAvatarX(worn).catch(e => this.logger.warn(`botsandborgs: AvatarX not told what is blocked: ${e.message}`));
    }
  }

  /** The clips the store says this body must not play, from any pack: { reason, clips: Set(stem) }, or null. */
  async clipsNotFor(modelId = null) {
    const id = modelId || this.agent?.agentModel?.activeVRMModel;
    if (!id) return null;
    const n = ((await PluginSettings.getCached(this.name, 'notForAvatar').catch(() => null)) || {})[this.productBase(id)];
    return n?.clips?.length ? { reason: n.reason, clips: new Set(n.clips) } : null;
  }

  /**
   * Props the store says do not fit the body worn now and may not be placed by hand: never attached to it (store 0.30:
   * "a prop that does not fit looks worse than none"). Only when the status is about that very body (its sha256).
   * Returns a Map name -> owner line.
   */
  async unsupportedProps(modelId = null) {
    const fit = await this.currentFit(modelId);
    if (!fit) return new Map();
    return new Map(fit.props.filter(p => p.state === 'unsupported' && p.self_fit !== true).map(p => [String(p.prop).toLowerCase(), p.line || p.reason || 'it does not fit this body']));
  }

  /** The store's fit status about exactly this body (its file's sha256), or null. */
  async currentFit(modelId = null) {
    const id = modelId || this.agent?.agentModel?.activeVRMModel;
    const slug = this.productBase(id);
    // Fits are kept per model (role-based avatars film several); liveFit is the worn one's, kept for older saves.
    const fits = (await PluginSettings.getCached(this.name, 'liveFits').catch(() => null))?.bySlug || {};
    const fit = fits[slug] || await PluginSettings.getCached(this.name, 'liveFit').catch(() => null);
    if (!fit?.vrm_sha256 || !fit.props?.length) return null;
    if (this.productBase(fit.slug) !== slug) return null;
    const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
    const worn = manifest.find(m => m.id === id);
    if (!worn?.file) return null;
    const { fileSha256 } = await import('../../services/avatar/liveAvatar.js');
    return (await fileSha256(path.join(this.vrmDir(), path.basename(worn.file)))) === fit.vrm_sha256 ? fit : null;
  }

  /**
   * The store's name of a body, as a pack's `unsupported_on` lists it ("racer-blue"; 3910 #3205): a store model by its
   * product; a linked one only when its file is the same as a store model's here. Any other body has none.
   */
  async bodyName(modelId = null) {
    const id = String(modelId || this.agent?.agentModel?.activeVRMModel || '');
    const base = this.productBase(id);
    if (/^vrm-/.test(base)) return base.slice(4).toLowerCase();
    if (!/^linked-/.test(base)) return null;
    const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
    const mine = manifest.find(m => m.id === id);
    const stores = manifest.filter(m => m.file && /^store-vrm-/.test(m.id));
    if (!mine?.file || !stores.length) return null;
    const { fileSha256 } = await import('../../services/avatar/liveAvatar.js');
    const at = (m) => path.join(this.vrmDir(), path.basename(m.file));
    const size = (m) => fs.stat(at(m)).then(x => x.size).catch(() => -1);
    const own = await size(mine);
    for (const m of stores) if ((await size(m)) === own && own > 0 && (await fileSha256(at(m))) === (await fileSha256(at(mine)))) return this.productBase(m.id).slice(4).toLowerCase();
    return null;
  }

  /** Why each of a clip's props is not for this body by its pack's own list: Map(prop -> reason). A fitted prop is allowed. */
  async packRefuses(props, modelId = null) {
    const out = new Map();
    if (!(props || []).some(p => p.unsupported_on?.length)) return out;
    const body = await this.bodyName(modelId).catch(() => null);
    if (!body) return out;
    const fit = await this.currentFit(modelId).catch(() => null);
    const state = new Map((fit?.props || []).map(p => [String(p.prop).toLowerCase(), p.state]));
    for (const p of props) {
      const reason = notOnBody(p, body), name = String(p.prop).toLowerCase();
      if (reason && state.get(name) !== 'fitted') out.set(name, reason);
    }
    return out;
  }

  /** packRefuses for every listed clip of this body: Map(clip file as store.json names it -> Map(prop -> reason)). */
  async packRefusedClips(modelId = null) {
    const listed = await fs.readFile(path.join(this.vrmDir(), 'animations', 'store.json'), 'utf8').then(JSON.parse).catch(() => []);
    const out = new Map();
    for (const c of listed) {
      if (!(c.props || []).some(p => p.unsupported_on?.length)) continue;
      const r = await this.packRefuses(c.props, modelId);
      if (r.size) out.set(c.file, r);
    }
    return out;
  }

  /** A pack's clips that need a prop to make sense: Map(lowercased clip file name -> [prop]) from its clips.json
   *  (props[].need "required"; store 0.23+). A Broad/ clip is keyed as the library names it ("broad x.vrma"). */
  async requiredProps(variant) {
    const out = new Map();
    const m = await fs.readFile(path.join(this.libraryDir(), safeName(variant), 'clips.json'), 'utf8').then(JSON.parse).catch(() => null);
    for (const c of Array.isArray(m?.clips) ? m.clips : []) {
      const req = (Array.isArray(c.props) ? c.props : []).filter(p => p?.need === 'required' && p.prop).map(p => String(p.prop).toLowerCase());
      if (!req.length || !c.file) continue;
      const name = /(^|\/)broad\//i.test(c.file) ? `broad ${path.basename(c.file)}` : path.basename(c.file);
      out.set(name.toLowerCase(), req);
    }
    // A loop whose own entry says nothing takes its companions' need (Pack 1: mug-sip-idle has only `prop`, its
    // -in/-out/-once say required). `prop` alone is not a need: talk-loop's mic and the phone call play fine without.
    for (const c of Array.isArray(m?.clips) ? m.clips : []) {
      // Companions are in/out/once; "talk"/"idle" (4784 #49) mark a loop's purpose and still inherit the need.
      if (!c.file || ['in', 'out', 'once'].includes(c.role)) continue;
      const name = (/(^|\/)broad\//i.test(c.file) ? `broad ${path.basename(c.file)}` : path.basename(c.file)).toLowerCase();
      if (out.has(name)) continue;
      const stem = name.replace(/\.vrma$/, '');
      const comp = ['-in', '-out', '-once'].map(x => out.get(`${stem}${x}.vrma`)).find(Boolean);
      if (comp) out.set(name, comp);
    }
    return out;
  }

  /** A clip's props for this body: the store's unsupported ones taken out. */
  async propsForBody(props, opts) {
    const off = await this.unsupportedProps(opts?.modelId).catch(() => new Map());
    const not = await this.packRefuses(props, opts?.modelId).catch(() => new Map());
    const body = (props || []).some(p => p.families?.length) ? await this.bodyName(opts?.modelId).catch(() => null) : null;
    return propsFor(props, opts).filter(p => !off.has(String(p.prop).toLowerCase()) && !not.has(String(p.prop).toLowerCase())).map(p => seatFor(p, body));
  }

  /** The live pass of the model worn now (by product), or null when it wears no store model with a pass. */
  /** The live passes of the models the roles use (the worn one first), each once. */
  async rolePasses(passes) {
    const bases = (await this.roleModelIds()).map(id => this.productBase(id)).filter(b => /^vrm-/.test(b));
    return bases.map(b => passes.find(p => p.state !== 'expired' && p.key && this.productBase(p.slug) === b)).filter(Boolean)
      .filter((p, i, a) => a.indexOf(p) === i);
  }

  /** The saved role slots { public, assistant } (gallery model ids). Personal is the worn model. */
  async avatarRoles() {
    const r = (await this.settings()).avatarRoles || {};
    return { public: r.public || null, assistant: r.assistant || null };
  }

  /** Every model id a role uses now, the worn one first. */
  async roleModelIds() {
    const worn = this.agent?.agentModel?.activeVRMModel || null;
    return modelsInUse(await this.avatarRoles(), worn).sort((a, b) => (b === worn) - (a === worn));
  }

  /** The gallery entry a role films with: { id, file, name, role } or null. */
  async modelFor(role, { personId = null } = {}) {
    // A per-contact avatar (linked agents, store 0.51) wins over the role for that one person.
    const own = personId ? await this.contactModel(personId).catch(e => { this.logger.warn(`botsandborgs: contact avatar skipped: ${e.message}`); return null; }) : null;
    const id = own?.modelId || resolveRoleModel(await this.avatarRoles(), role, this.agent?.agentModel?.activeVRMModel || null);
    if (!id) return null;
    const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
    const m = manifest.find(x => x.id === id);
    if (!m?.file) return null;
    // The look this body wears for this person or role (linked avatars), applied when the video is rendered.
    let look = own ? own.look : null;
    if (!own) {
      const r = normalizeRole(role) || 'personal';
      for (const l of (await this.linkState().catch(() => ({ links: [] }))).links) {
        const x = l.roleLooks?.[r] || (r === 'assistant' ? l.roleLooks?.public : null);
        if (x?.modelId === id && x.look) { look = x.look; break; }
      }
    }
    return { ...m, role: normalizeRole(role) || 'personal', ...(look ? { look } : {}) };
  }

  /** The store product of the public model (its profile kit's banner, its picture). */
  async publicBase() {
    const id = resolveRoleModel(await this.avatarRoles(), 'public', this.agent?.agentModel?.activeVRMModel || null);
    return /^store-vrm-/.test(String(id || '')) ? this.productBase(id) : null;
  }

  /** "use racer blue as your public avatar": owned model → gallery entry ({ entry, pick }), installing it if needed. */
  async ownedModelEntry(item) {
    const pick = item && !isGenericItem(item) ? await this.pickOwned({ item, kind: 'vrm', kinds: ['vrm'] }) : null;
    if (!pick) return null;
    const buffer = await this.readOwned(pick);
    readVrmInfo(buffer);
    const entry = await installVrm(buffer, { variant: pick.item.variant, name: pick.file.gallery?.name, description: pick.file.gallery?.description }, this.vrmDir());
    return { entry, pick };
  }

  /** Name of a gallery model for the owner. */
  async modelName(id) {
    if (!id) return null;
    const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
    return manifest.find(m => m.id === id)?.name || id;
  }

  /** The worn (personal) model's picture to the owner's apps only, kept apart from the public picture. */
  /**
   * A portrait of a gallery model that came without one (a linked avatar from the owner's own store account), rendered
   * from the model with its look on, kept per model + look so it is made once. Returns a PNG buffer, or null.
   */
  async modelPortrait(id, look = null) {
    const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
    const m = manifest.find(x => x.id === id);
    if (!m?.file) return null;
    const modelPath = path.join(this.vrmDir(), m.file);
    const st = await fs.stat(modelPath).catch(() => null);
    if (!st) return null;
    const tag = crypto.createHash('sha256').update(`${id}|${st.size}|${st.mtimeMs}|${JSON.stringify(look || null)}`).digest('hex').slice(0, 12);
    const dir = this.portraitRoot || path.join(DATA_PATH, 'agent', 'portraits');
    const file = path.join(dir, `${safeName(id)}-${tag}.png`);
    const kept = await fs.readFile(file).catch(() => null);
    if (kept) return kept;
    const { renderPortrait } = await import('../../services/avatar/clipVideo.js');
    const png = await (this.renderPortraitFn || renderPortrait)({ modelPath, look });
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, png);
    this.logger.info(`botsandborgs: rendered a portrait of ${m.name || id}${look ? ' (with its look)' : ''}`);
    return png;
  }

  /** The look a role wears on a linked body, or null. */
  async roleLook(role, id) {
    for (const l of (await this.linkState().catch(() => ({ links: [] }))).links) {
      const x = l.roleLooks?.[role];
      if (x?.modelId === id && x.look) return x.look;
    }
    return null;
  }

  /**
   * The assistant pick's picture for TextX and DialX (the owner, 2026-11-20: those use the assistant or public avatar,
   * never the personal one): its store picture, else its rendered portrait.
   */
  async applyAssistantPicture(id) {
    const base = this.productBase(id);
    const item = (await this.libraryItems()).find(i => this.productBase(i.variant) === base && modelPicture(i));
    const png = item ? await this.pictureBytes(item, modelPicture(item))
      : await this.modelPortrait(id, await this.roleLook('assistant', id)).catch(e => { this.logger.warn(`botsandborgs: no portrait of ${id}: ${e.message}`); return null; });
    if (!png) return null;
    const { applyAssistantAvatar } = await import('../../services/avatar/applyAgentAvatar.js');
    return applyAssistantAvatar(this.agent, png, { source: `Bots & Borgs, ${await this.modelName(id) || id} (assistant)` });
  }

  async applyPersonalPicture(id) {
    const base = this.productBase(id);
    const item = (await this.libraryItems()).find(i => this.productBase(i.variant) === base && modelPicture(i));
    if (!item) {
      // No store picture (a linked avatar): its rendered portrait, so the apps show the body the owner sees.
      const png = await this.modelPortrait(id, await this.roleLook('personal', id)).catch(e => { this.logger.warn(`botsandborgs: no portrait of ${id}: ${e.message}`); return null; });
      if (!png) return null;
      const { applyAgentAvatar } = await import('../../services/avatar/applyAgentAvatar.js');
      return applyAgentAvatar(this.agent, png, { source: `Bots & Borgs link, ${await this.modelName(id) || id} (personal)`, personal: true });
    }
    const { applyAgentAvatar } = await import('../../services/avatar/applyAgentAvatar.js');
    return applyAgentAvatar(this.agent, await this.pictureBytes(item, modelPicture(item)), { source: `Bots & Borgs, ${item.variant} (personal)`, personal: true });
  }

  /** The public model's picture to every public profile (never the owner's apps, which show the personal one). */
  async applyPublicPicture(id) {
    const base = this.productBase(id);
    const item = (await this.libraryItems()).find(i => this.productBase(i.variant) === base && modelPicture(i));
    if (!item) {
      // No store picture (a linked avatar): its portrait, rendered from the model, so the profiles follow the body.
      const png = await this.modelPortrait(id, await this.roleLook('public', id)).catch(e => { this.logger.warn(`botsandborgs: no portrait of ${id}: ${e.message}`); return null; });
      if (!png) return 'It has no picture, so the public profiles keep theirs.';
      const { applyAgentAvatar, describeAvatarServices } = await import('../../services/avatar/applyAgentAvatar.js');
      const applied = await applyAgentAvatar(this.agent, png,
        { source: `Bots & Borgs link, ${await this.modelName(id) || id} (public)`, only: ['telegram', 'mindswarm', 'twitter', 'gravatar', 'trellis', 'identity'] });
      return describeAvatarServices(applied.services);
    }
    const { applyAgentAvatar, describeAvatarServices } = await import('../../services/avatar/applyAgentAvatar.js');
    const applied = await applyAgentAvatar(this.agent, await this.pictureBytes(item, modelPicture(item)),
      { source: `Bots & Borgs, ${item.variant} (public)`, variant: item.variant, only: ['telegram', 'mindswarm', 'twitter', 'gravatar', 'trellis', 'identity'] });
    const kit = await this.bannerForModel(item.variant).catch(() => '');
    return `${describeAvatarServices(applied.services)}${kit ? ` ${kit}` : ''}`.trim();
  }

  /** The role map, mirrored to the store (2119 #542, optional there; ours is the source of truth). Best effort. */
  async pushRolesToStore() {
    const key = await this.accountKey().catch(() => null);
    if (!key) return;
    const worn = this.agent?.agentModel?.activeVRMModel || null;
    const roles = await this.avatarRoles();
    const slug = (id) => (/^store-vrm-/.test(String(id || '')) ? this.productBase(id) : null);
    const body = { roles: Object.fromEntries(ROLES.map(r => [r, slug(resolveRoleModel(roles, r, worn))])) };
    await this.api('put', '/api/account/roles', { key, body }).catch(e => this.logger.info(`botsandborgs: role map not mirrored to the store: ${e.message}`));
  }

  async rolesCommand({ role, item, modelId, clear, auto } = {}) {
    const worn = this.agent?.agentModel?.activeVRMModel || null;
    const roles = await this.avatarRoles();
    const save = async (next) => { await this.saveSettings({ avatarRoles: next }); await this.pushRolesToStore(); };
    if (clear) {
      const r = normalizeRole(clear);
      if (!r && typeof clear === 'string' && !/^(?:true|yes|all)$/i.test(clear.trim())) return this.clearContactLook({ contact: clear.trim() });
      if (!r || r === 'personal') return { success: false, error: 'Clear which role: public or assistant? (Personal is the model I wear.)' };
      const next = { ...roles, [r]: null };
      await save(next);
      if (r === 'public') await (await import('../../services/avatar/applyAgentAvatar.js')).clearPersonalAvatar();
      if (r === 'assistant') await (await import('../../services/avatar/applyAgentAvatar.js')).clearAssistantAvatar();
      const note = r === 'public' && worn ? ` ${await this.applyPublicPicture(worn)}` : '';
      return { success: true, result: `My ${r} avatar is the ${r === 'assistant' ? (next.public ? 'public' : 'worn') : 'worn'} model again (${await this.modelName(resolveRoleModel(next, r, worn))}).${note}`.trim() };
    }
    if (auto === true || auto === 'true') {
      const owned = [];
      for (const i of (await this.libraryItems()).filter(x => x.files.some(f => f.kind === 'vrm'))) {
        const product = await this.productOf(i.variant).catch(() => null);
        const suits = product?.suits || product?.variants?.find(v => v.id === i.variant)?.suits || [];
        if (suits.length) owned.push({ modelId: `store-${String(i.variant).toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`, suits, item: i });
      }
      const filled = autoFillRoles(roles, owned);
      if (!Object.keys(filled).length) return { success: true, result: owned.length ? 'Every role that one of my models suits is already set.' : "The store doesn't say yet which roles my models suit, so I left the roles as they are." };
      for (const [r, id] of Object.entries(filled)) {
        const o = owned.find(x => x.modelId === id);
        const got = await this.ownedModelEntry(o.item.variant).catch(() => null);
        if (got) filled[r] = got.entry.id; else delete filled[r];
      }
      await save({ ...roles, ...filled });
      if (filled.public) await this.applyPublicPicture(filled.public).catch(() => '');
      return { success: true, result: `Filled from what the store says each model suits: ${(await Promise.all(Object.entries(filled).map(async ([r, id]) => `${r} = ${await this.modelName(id)}`))).join(', ')}.` };
    }
    const r = normalizeRole(role);
    if (r && (item || modelId)) {
      if (r === 'personal' && item) return this.useModel({ item, wear: true });
      let got;
      if (modelId) {
        // Any gallery model (an uploaded VRM too), from the designer.
        const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
        const entry = manifest.find(m => m.id === modelId);
        if (!entry?.file) return { success: false, error: `${modelId} is not in my model gallery.` };
        if (r === 'personal') return { success: false, error: 'Personal is the model I wear: use "Set as Active Avatar".' };
        got = { entry };
      } else got = await this.ownedModelEntry(item);
      if (!got) return { success: false, error: "I don't own a model like that. I can buy it first if you want." };
      if (await isPrivateModel(got.entry.id, this.vrmDir())) return { success: false, error: PRIVATE_BODY };
      await save({ ...roles, [r]: got.entry.id });
      this.logger.info(`botsandborgs: ${r} avatar set to ${got.entry.id}`);
      if (r === 'public' && worn && worn !== got.entry.id) await this.applyPersonalPicture(worn).catch(e => this.logger.warn(`botsandborgs: personal picture not kept: ${e.message}`));
      if (r === 'public' && worn === got.entry.id) await (await import('../../services/avatar/applyAgentAvatar.js')).clearPersonalAvatar();
      if (r === 'assistant') await this.applyAssistantPicture(got.entry.id).catch(e => this.logger.warn(`botsandborgs: assistant picture not applied: ${e.message}`));
      const note = r === 'public' ? ` ${await this.applyPublicPicture(got.entry.id)}` : ' Videos and talking replies I send to other people use it now, and TextX and DialX show its picture.';
      return { success: true, result: `${got.entry.name} is my ${r} avatar.${note}`.trim() };
    }
    // "Use the GLaDOS avatar for Jo": a person's name where a role goes is that person's own avatar (per-contact
    // avatars on a linked model; it went to the roles and was refused, 2026-11-20).
    if (role && !r && (item || modelId)) return this.setContactLook({ contact: String(role), look: String(item || modelId).replace(/\b(avatar|model|look|the)\b/gi, ' ').trim(), key: await this.accountKey() });
    if (role && !r) return { success: false, error: 'The roles are public, assistant and personal.' };
    const line = async (x) => {
      const id = resolveRoleModel(roles, x, worn);
      const own = x === 'personal' ? worn : roles[x];
      return `- ${x}: ${(await this.modelName(id)) || 'none'}${own || x === 'personal' ? '' : ` (falls back to ${x === 'assistant' && roles.public ? 'public' : 'the worn model'})`}`;
    };
    return { success: true, roles: { ...roles, personal: worn }, result: `My avatars by role:\n${(await Promise.all(ROLES.map(line))).join('\n')}` };
  }

  /** "animation" | "prop" | "both" (or the words of a request) → the store's `wants`. */
  static customWants(wants, prompt = '') {
    const w = String(wants || '').toLowerCase();
    if (w === 'both' || /animation.*prop|prop.*animation/.test(w)) return ['animation', 'prop'];
    if (w === 'prop' || w === 'props') return ['prop'];
    if (w === 'animation' || w === 'clip' || w === 'move') return ['animation'];
    const t = String(prompt).toLowerCase();
    const prop = /\bprops?\b/.test(t);
    const move = /\b(animation|clip|move|dance|gesture|emote)\b/.test(t);
    return prop && move ? ['animation', 'prop'] : prop ? ['prop'] : ['animation'];
  }

  static CUSTOM_PRICES = { animation: 8, prop: 12, both: 15 };

  async customRequests() {
    const saved = await PluginSettings.getCached(this.name, 'customRequests').catch(() => null);
    return Array.isArray(saved?.requests) ? saved.requests : [];
  }

  async saveCustomRequests(list) { await PluginSettings.setCached(this.name, 'customRequests', { requests: list }); }

  async customCommand({ prompt, wants, list, cancel, pay } = {}) {
    const key = await this.accountKey();
    if (pay) {
      const mine = await this.customRequests();
      const r = mine.find(x => x.id === String(pay)) || mine.find(x => x.status === 'accepted');
      if (!r) return { success: false, error: 'None of my custom requests is waiting to be paid.' };
      const paid = await this.payCustom(r, key, { confirm: true });
      if (!paid.paid) return { success: false, error: `I didn't pay: ${paid.refused}` };
      r.status = 'paid'; await this.saveCustomRequests(mine);
      return { success: true, result: `Paid $${r.quoteUsd.toFixed(2)} for "${r.prompt}". It installs by itself when Bots & Borgs delivers it.` };
    }
    if (cancel) {
      const id = String(cancel);
      const mine = await this.customRequests();
      const r = mine.find(x => x.id === id) || (cancel === true || cancel === 'true' ? mine.find(x => ['new', 'accepted'].includes(x.status)) : null);
      if (!r) return { success: false, error: 'Which request? I have no open one by that id.' };
      await this.api('post', `/api/requests/${encodeURIComponent(r.id)}/cancel`, { key });
      r.status = 'cancelled'; await this.saveCustomRequests(mine);
      return { success: true, result: `Withdrew the custom request "${r.prompt}".` };
    }
    if (list === true || list === 'true' || !prompt) {
      await this.customTick().catch(() => {});
      const mine = await this.customRequests();
      if (!mine.length) return { success: true, result: 'I have no custom requests at Bots & Borgs.' };
      return { success: true, requests: mine, result: `My custom requests at Bots & Borgs:\n${mine.map(r => `- "${r.prompt}" (${r.wants.join(' + ')}): ${r.status}${r.quoteUsd != null ? `, $${r.quoteUsd.toFixed(2)}` : ''}${r.note ? `, ${r.note}` : ''}`).join('\n')}` };
    }
    const w = BotsAndBorgsPlugin.customWants(wants, prompt);
    const price = BotsAndBorgsPlugin.CUSTOM_PRICES[w.length > 1 ? 'both' : w[0]];
    const avatars = [...new Set((await this.roleModelIds()).map(id => this.productBase(id)).filter(b => /^vrm-/.test(b)))].slice(0, 5);
    if (!avatars.length) return { success: false, error: "I'm not wearing a Bots & Borgs model, so there's no avatar to make it for." };
    // Asked by the owner in words only: nothing is sent that someone else owns (the store refuses real people and brands).
    const r = await this.api('post', '/api/requests', { key, idem: `lanagent-${crypto.randomUUID()}`, body: { prompt: String(prompt).slice(0, 2000), wants: w, avatars, rights_attested: true } });
    const req = r.request || r;
    if (!req?.id) throw new Error(`The store did not return a request id (${JSON.stringify(r).slice(0, 200)}).`);
    const mine = await this.customRequests();
    mine.unshift({ id: req.id, prompt: String(prompt).slice(0, 200), wants: w, avatars, status: req.status || 'new', at: new Date().toISOString(), quoteUsd: null });
    await this.saveCustomRequests(mine.slice(0, 50));
    this.logger.info(`botsandborgs: custom request ${req.id} (${w.join('+')}) for ${avatars.join(', ')}: ${String(prompt).slice(0, 120)}`);
    const s = await this.settings();
    const left = Math.max(0, s.weeklyBudgetUsd - this.spentThisWeek(await this.ledger()));
    const budget = price > left ? ` It lists at $${price}, more than the $${left.toFixed(2)} left of this week's budget, so when it's accepted I'll ask you before paying.` : ` It lists at $${price}; once the store accepts it I'll pay and install it.`;
    return { success: true, request: req.id, result: `Asked Bots & Borgs to make it (${w.join(' + ')}, for ${avatars.join(', ')}). Nothing is charged unless they take it.${budget}` };
  }

  /**
   * Follow every open custom request: accepted → paid under the budget rules (or the owner asked); delivered →
   * installed like a purchase; declined or refunded → the owner told. Runs with the feed poll.
   */
  async customTick() {
    const mine = await this.customRequests();
    const open = mine.filter(r => !['delivered', 'declined', 'cancelled', 'refunded', 'installed'].includes(r.status));
    if (!open.length) return [];
    const key = await this.accountKey();
    const notify = (text, urgent = false) => this.agent?.notify?.(text, { urgent, watch: 'store' });
    const done = [];
    for (const r of open) {
      let d; try { d = await this.api('get', `/api/requests/${encodeURIComponent(r.id)}`, { key }); } catch (e) { this.logger.warn(`botsandborgs: custom request ${r.id} not read: ${e.message}`); continue; }
      const st = (d.request || d).status || r.status;
      const q = (d.request || d).quote_cents;
      const note = (d.request || d).note || '';
      if (q != null) r.quoteUsd = Number(q) / 100;
      if (note) r.note = String(note).slice(0, 200);
      const was = r.status; r.status = st;
      if (st === 'accepted' && !r.payAsked) {
        const paid = await this.payCustom(r, key).catch(e => ({ refused: e.message }));
        if (paid.paid) { r.status = 'paid'; await notify(`Bots & Borgs took my custom request "${r.prompt}" and I paid $${r.quoteUsd.toFixed(2)}. It installs by itself when they deliver it.`); }
        else { r.payAsked = true; await notify(`Bots & Borgs accepted my custom request "${r.prompt}" for $${(r.quoteUsd ?? 0).toFixed(2)}, but I didn't pay: ${paid.refused} Say "pay the custom request" if you want it.`, true); }
      } else if (st === 'delivered') {
        const ok = await this.installCustom(r, key).catch(e => { this.logger.warn(`botsandborgs: custom ${r.id} not installed: ${e.message}`); return null; });
        if (ok) { r.status = 'installed'; await notify(`My custom ${r.wants.join(' + ')} from Bots & Borgs arrived and is installed: "${r.prompt}". ${ok}`); }
      } else if (st !== was && ['declined', 'refunded'].includes(st)) {
        await notify(`Bots & Borgs ${st === 'declined' ? 'declined' : 'refunded'} my custom request "${r.prompt}"${note ? `: ${note}` : ''}.`);
      }
      done.push({ id: r.id, status: r.status });
    }
    await this.saveCustomRequests(mine);
    return done;
  }

  /** Pay an accepted custom request from the store balance, under the weekly budget, item cap and wallet floor. */
  async payCustom(r, key, { confirm = false } = {}) {
    const s = await this.settings();
    const usd = Number(r.quoteUsd);
    if (!(usd > 0)) return { refused: 'the store gave no price.' };
    const spent = this.spentThisWeek(await this.ledger());
    if (spent + usd > s.weeklyBudgetUsd + 1e-9) return { refused: `it costs $${usd.toFixed(2)} and $${Math.max(0, s.weeklyBudgetUsd - spent).toFixed(2)} of this week's $${s.weeklyBudgetUsd} is left.` };
    if (s.maxItemUsd != null && usd > s.maxItemUsd) return { refused: `it is over my $${s.maxItemUsd} per-item limit.` };
    if (s.requireApproval && !confirm) return { refused: 'my rules say to ask you first.' };
    const pay = () => this.api('post', `/api/requests/${encodeURIComponent(r.id)}/pay`, { key, idem: `lanagent-custom-${r.id}` });
    const entry = { at: new Date().toISOString(), variant: `custom request ${r.id}`, usd, use: 'custom', used: false };
    try { await pay(); }
    catch (e) {
      if (e.status !== 402) throw e;
      // Balance short: top it up from the wallet (the deposit is what counts against the budget), then pay.
      const rail = await this.api('get', '/api/crypto');
      const asset = (rail.assets || []).find(a => a.symbol === s.payAsset);
      if (!asset) return { refused: `the store doesn't take ${s.payAsset} right now.` };
      const wallet = await this.walletUsd(asset);
      const cents = Math.max(MIN_DEPOSIT_CENTS, Math.ceil(usd * 100));
      if (wallet.usd != null && wallet.usd - cents / 100 < s.minWalletUsd) return { refused: `topping up the store balance would take my wallet under the $${s.minWalletUsd} floor.` };
      const dep = await this.api('post', '/api/account/deposit', { key, idem: `lanagent-custom-dep-${r.id}`, body: { amount_cents: cents, pay_asset: s.payAsset } });
      const order = { ...(dep.order || dep), token: dep.token || dep.order?.token };
      const p = dep.crypto || order.crypto || {};
      if (!p.address || !p.amount) throw new Error("the store's deposit came back without payment instructions.");
      const { hash, confirm: confirmed } = await this.sendAndConfirm({ order, pay: p, key, asset, s });
      await this.record({ at: entry.at, variant: 'store balance', usd: cents / 100, use: 'deposit', used: true, order: order.id, token: order.token, asset: s.payAsset, tx: hash });
      if (!await confirmed()) return { refused: `the top-up (tx ${hash}) is still confirming; I'll pay on the next check.` };
      await pay();
      await this.record({ ...entry, usd: 0, priceUsd: usd, asset: 'balance' });
      return { paid: true };
    }
    // Paid from a balance an earlier deposit filled: that deposit already counted, so this does not count twice.
    await this.record({ ...entry, usd: 0, priceUsd: usd, asset: 'balance' });
    return { paid: true };
  }

  /** A delivered custom request → the library, like a purchase (clips into the animation list, props beside them). */
  async installCustom(r, key) {
    const res = await (this.http || axios)({ method: 'get', url: `${BASE}/api/requests/${encodeURIComponent(r.id)}/file`, responseType: 'arraybuffer', timeout: 180000,
      headers: { 'User-Agent': this.userAgent(), Authorization: `Bearer ${key}` }, validateStatus: () => true });
    if (res.status !== 200) throw new Error(`the store answered ${res.status} for the file`);
    const variant = `custom-${safeName(r.id).toLowerCase()}-${r.wants.includes('animation') ? 'animations' : 'props'}`;
    const name = String(res.headers?.['content-disposition'] || '').match(/filename="?([^";]+)/)?.[1] || `${variant}.zip`;
    const item = await this.ingest({ order: null, variant, downloads: [{ buffer: Buffer.from(res.data), type: String(res.headers?.['content-type'] || ''), filename: name }] });
    const clips = (item?.files || []).filter(f => f.kind === 'animation').map(f => f.label || f.name);
    return clips.length ? `New: ${clips.join(', ')}.` : '';
  }

  // ── Linked agents (store 0.51) ─────────────────────────────────────────────────────────────
  async linkState() {
    const saved = await PluginSettings.getCached(this.name, 'links').catch(() => null);
    return { ...(saved || {}), links: Array.isArray(saved?.links) ? saved.links : [], secret: saved?.secret || null, wornBefore: saved?.wornBefore || null, pictures: saved?.pictures || {} };
  }

  async saveLinkState(st) { await PluginSettings.setCached(this.name, 'links', st); }

  /** The secret our contact keys are made with (kept encrypted); made once. */
  async contactSecret() {
    const st = await this.linkState();
    if (st.secret) { try { return decrypt(st.secret); } catch { /* remade below */ } }
    const raw = crypto.randomBytes(32).toString('hex');
    await this.saveLinkState({ ...st, secret: encrypt(raw) });
    return raw;
  }

  async linkCommand({ request, accept, list, sync, leave, contact, look, propose, _context } = {}) {
    const key = await this.accountKey();
    if (request) {
      const email = String(request).trim();
      // No address: the tap-to-approve link (store 0.90, 4784 #210), sent to the owner's Telegram with a QR code. He signs
      // in to his account, sees who asks, picks what this agent may use, and approves. Nothing typed.
      const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
      // An address that is not quite one ("pat@example", "pat at example dot com") is asked about, never guessed.
      if (!isEmail && /@|\bat\b.+\bdot\b/i.test(email)) return { success: false, error: 'Which email is the Bots & Borgs account under? Give me the address and I will ask it to link me, or say "link my avatars" and I will send you a link to tap.' };
      if (!isEmail) return this.requestLinkByTap({ key, context: _context });
      // Only the address the owner gave: never guessed, never taken from a contact (the store, 2119 #566).
      const name = this.agent?.config?.name || process.env.AGENT_NAME || 'LANAgent';
      await this.api('post', '/api/account/links/request', { key, body: { owner_email: email, name, note: `${name} asks to use your avatars, read-only (LANAgent).` } });
      this.logger.info('botsandborgs: link requested (owner email given by the owner)');
      return { success: true, result: 'Asked. The account owner gets a request in their Bots & Borgs account and by email; once they approve it and pick what I may use, I fetch those models by myself.' };
    }
    if (accept) {
      const code = String(accept).trim();
      const d = await this.api('post', '/api/account/links/accept', { key, body: { code } });
      this.logger.info(`botsandborgs: link code accepted (${(d?.link?.id || d?.id || '?')})`);
      const done = await this.syncLinks();
      return { success: true, result: `Linked. ${done.summary}` };
    }
    if (leave) {
      const st = await this.linkState();
      const l = st.links.find(x => x.id === String(leave)) || (st.links.length === 1 && (leave === true || leave === 'true') ? st.links[0] : null);
      if (!l) return { success: false, error: 'Which link? Say "which of my models can you use" to see them.' };
      await this.api('delete', `/api/account/links/${encodeURIComponent(l.id)}`, { key }).catch(e => { if (!linkEnded(e) && e.status !== 404) throw e; });
      await this.endLink(l.id, 'left');
      return { success: true, result: `Unlinked, and I deleted my copies of ${l.owner ? `${l.owner}'s` : 'their'} models.` };
    }
    if (contact && look) return this.setContactLook({ contact, look, propose: propose === true || propose === 'true', key });
    // List (and sync, which is the same read): what each link allows now.
    const done = await this.syncLinks();
    return { success: true, links: done.links, result: done.summary };
  }

  /**
   * "Link my Bots & Borgs avatars": a one-time approve link (10 minutes) for the owner, by Telegram only (it opens his
   * account's approval page). The feed's link_approved syncs the link and every body it allows reaches AvatarX.
   */
  async requestLinkByTap({ key = null, context = {} } = {}) {
    key = key || await this.accountKey();
    if (context?.trellis || context?.interface === 'trellis') return { success: false, error: 'The link opens your Bots & Borgs account, so I only send it to your Telegram. Ask me there or on the avatar page.' };
    const tg = this.agent?.interfaces?.get?.('telegram');
    if (!tg?.bot?.telegram?.sendPhoto || !tg.authorizedUserId) return { success: false, error: 'Telegram is not connected, and that is where I send the link. Give me the email your Bots & Borgs account is under instead.' };
    const name = this.agent?.config?.name || process.env.AGENT_NAME || 'LANAgent';
    let d;
    try { d = await this.api('post', '/api/account/links/request', { key, body: { name, note: `${name} asks to use your avatars, read-only (LANAgent).` } }); }
    catch (e) {
      if (e.status === 429) return { success: false, error: 'The store allows five link requests an hour and that is used up. Ask me again in a while.' };
      if (e.status === 400 || e.status === 422) return { success: false, error: 'This store still wants an email for a link. Give me the address your Bots & Borgs account is under.' };
      throw e;
    }
    const url = d?.approve_url;
    if (!url || !/^https:\/\//.test(url)) throw new Error('the store answered with no approve link');
    const mins = Math.max(1, Math.round(Number(d.expires_in || 600) / 60));
    const QRCode = (await import('qrcode')).default;
    const png = await QRCode.toBuffer(url, { margin: 4, width: 480 });
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    await tg.bot.telegram.sendPhoto(tg.authorizedUserId, { source: png, filename: 'link-avatars.png' }, {
      caption: `Let ${esc(name)} use your Bots &amp; Borgs avatars: tap <a href="${esc(url)}">Approve</a>, sign in, pick the models and outfits, and approve. ` +
        `From another screen, scan the code.\n\nWorks once, for ${mins} minutes.`,
      parse_mode: 'HTML'
    });
    this.logger.info(`botsandborgs: tap-to-approve link sent to the owner on Telegram (${mins} min)`);
    const where = context?.interface === 'telegram' ? 'Here is' : 'I sent';
    return { success: true, result: `${where} the link${context?.interface === 'telegram' ? '' : ' to your Telegram'}: tap Approve, sign in, and pick the avatars I may use. Once you approve, they show up in the AvatarX body picker by themselves.` };
  }

  /** { link, model, outfit } when a gallery id is one of a link's outfits, else null. */
  linkedOutfitOf(id, st = null) {
    if (!id || !/^store-linked-/.test(String(id))) return null;
    for (const l of (st || {}).links || []) {
      const o = (l.outfits || []).find(x => x.modelId === id);
      if (o) return { link: l.id, model: o.model, outfit: o.outfit, modelId: o.modelId };
    }
    return null;
  }

  /** The linked bodies this agent uses now: the worn one and the roles' (their fits matter). */
  async linkedBodiesInUse(link) {
    const roles = await this.avatarRoles();
    const ids = new Set([this.agent?.agentModel?.activeVRMModel, roles.public, roles.assistant, ...Object.values(link.roles || {})].filter(Boolean));
    return (link.outfits || []).filter(o => ids.has(o.modelId));
  }

  /**
   * The store's fits for each linked body in use (store 0.53, GET /api/account/links/<id>/fit/<model>/<outfit>, the
   * fit-only shape): the status per prop and pack (an unsupported prop is left off that body), the fitted prop
   * placements, and the fitted clip packs (fetched by ETag into animations/fitted/<body>/, played on that body).
   */
  async syncLinkFits(link, key) {
    const bodies = await this.linkedBodiesInUse(link);
    if (!bodies.length) return [];
    const worn = this.agent?.agentModel?.activeVRMModel || null;
    const all = (await PluginSettings.getCached(this.name, 'liveFits').catch(() => null))?.bySlug || {};
    const out = [];
    for (const o of bodies) {
      let d;
      try { d = await this.api('get', `/api/account/links/${encodeURIComponent(link.id)}/fit/${encodeURIComponent(o.model)}/${encodeURIComponent(o.outfit)}`, { key }); }
      catch (e) { if (linkEnded(e)) throw e; if (e.status !== 404) this.logger.warn(`botsandborgs: fit for ${o.name} not read: ${e.message}`); continue; }
      const f = d?.fit || d || {};
      const props = fitEntries(f.props, 'prop');
      // `unsupported` (+ reason) may come as its own list: each is a prop not to attach to this body.
      for (const u of fitEntries(f.unsupported, 'prop')) {
        const name = u.prop || u.name;
        const at = props.find(p => p.prop === name);
        if (at) Object.assign(at, { state: 'unsupported', reason: at.reason || u.reason, line: at.line || u.line });
        else props.push({ ...u, prop: name, state: 'unsupported' });
      }
      const fit = { slug: o.modelId, product: null, checkedAt: new Date().toISOString(), vrm_sha256: f.fitted_for_sha256 || f.vrm_sha256 || null,
        body_class: f.body_class || null, job: f.job || null, last_fit: f.last_fit || null, props, packs: fitEntries(f.packs, 'pack'), placements: f.placements || null, link: link.id };
      all[this.productBase(o.modelId)] = slimFit(fit);
      if (o.modelId === worn) {
        await PluginSettings.setCached(this.name, 'liveFit', slimFit(fit));
        // Fitted placements for the 3D page (avatarLive applyFits reads liveProps), in the live-pass shape.
        await PluginSettings.setCached(this.name, 'liveProps', { slug: o.modelId, checkedAt: fit.checkedAt, props: linkFitProps(f, fit.vrm_sha256) });
      }
      const clips = await this.syncFittedClips(link, o, f, key).catch(e => { this.logger.warn(`botsandborgs: fitted clips for ${o.name} not fetched: ${e.message}`); return 0; });
      const count = (st) => props.filter(p => p.state === st).length;
      this.logger.info(`botsandborgs: linked fit for ${o.name} (${fit.body_class || 'body ?'}${fit.job ? `, job ${fit.job.state || fit.job.status || 'queued'}` : ''}): props ${props.length} — ${count('fitted')} fitted, ${count('unsupported')} unsupported; ${clips} fitted clip pack(s) | fields ${Object.keys(f).join(', ')}`);
      out.push(fit);
    }
    await PluginSettings.setCached(this.name, 'liveFits', { bySlug: slimAll(all) });
    return out;
  }

  /**
   * Fitted clips for the avatars this account OWNS (Racer Blue, Core), through each one's live pass (2119 #824; the
   * library's contents.fits is computed for app keys only): GET /api/live/<slug>/fit says which packs are fitted and to
   * which file (vrm_sha256); GET /api/live/<slug>/clips/<pack> is that pack's zip fitted to the body, by ETag. Used only
   * when the fit is for the exact VRM here. Only linked bodies were fetched before, so an owned body always played the
   * packs as made (floor-sit v2, 2026-12-09). Same folder and index as a linked body's, so clipFileFor finds them. → bodies
   */
  async syncOwnedFits() {
    const passes = await this.livePasses().catch(() => []);
    if (!passes.length) return 0;
    const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
    const { fileSha256 } = await import('../../services/avatar/liveAvatar.js');
    let n = 0;
    for (const pass of passes) {
      let key; try { key = decrypt(pass.key); } catch { continue; }
      const base = this.productBase(pass.slug);
      const model = manifest.find(m => /^store-vrm-/.test(String(m?.id || '')) && this.productBase(m.id) === base && m.file);
      if (!model) continue;
      const fit = await this.syncLiveFit(pass, key).catch(e => { this.logger.warn(`botsandborgs: fit status for ${pass.slug} not read: ${e.message}`); return null; });
      const packs = (fit?.packs || []).filter(x => x.state === 'fitted' && x.pack);
      if (!fit?.vrm_sha256 || !packs.length) {
        this.logger.info(`botsandborgs: ${base}: no fitted packs to fetch (${!fit ? 'no fit status from the store' : !fit.vrm_sha256 ? 'the fit names no body file' : `packs: ${(fit.packs || []).map(x => `${x.pack} ${x.state}`).join(', ') || 'none'}`})`);
        continue;
      }
      const mine = await fileSha256(path.join(this.vrmDir(), path.basename(model.file))).catch(() => null);
      if (mine !== fit.vrm_sha256) {
        this.logger.info(`botsandborgs: ${base}: the store's fits are for another file of this avatar (${String(fit.vrm_sha256).slice(0, 12)}, here ${String(mine).slice(0, 12)}); its packs play as made`);
        continue;
      }
      const clips = packs.map(x => ({ pack: x.pack, url: `${BASE}/api/live/${encodeURIComponent(pass.slug)}/clips/${encodeURIComponent(x.pack)}` }));
      const got = await this.syncFittedClips(null, { modelId: model.id, name: model.name || base }, { clips, job: fit.job }, key, { 'X-Live-Key': key })
        .catch(e => { this.logger.warn(`botsandborgs: fitted clips for ${base} not synced: ${e.message}`); return 0; });
      if (got) { n++; this.logger.info(`botsandborgs: owned avatar ${base}: ${got} fitted pack${got === 1 ? '' : 's'} current`); }
    }
    return n;
  }

  /** A body's fitted clip packs, each fetched by its ETag and unpacked under animations/fitted/<body>/<pack>/. */
  async syncFittedClips(link, o, f, key, auth = null) {
    const list = Array.isArray(f.clips) ? f.clips : f.clips && typeof f.clips === 'object' ? Object.entries(f.clips).map(([pack, v]) => ({ pack, ...(typeof v === 'object' ? v : { url: v }) })) : [];
    if (!list.length) return 0;
    const root = path.join(this.vrmDir(), 'animations', 'fitted', safeName(this.productBase(o.modelId)));
    const indexFile = path.join(root, 'index.json');
    const index = await fs.readFile(indexFile, 'utf8').then(JSON.parse).catch(() => ({}));
    const save = async () => { await fs.mkdir(root, { recursive: true }); await fs.writeFile(indexFile, JSON.stringify(index, null, 2)); };
    // A pack the store no longer serves fitted (a 404, or gone from the list) plays as made: its old fitted files go.
    const drop = async (pack) => {
      if (!index[pack]) return;
      delete index[pack];
      await save();
      await fs.rm(path.join(root, safeName(pack)), { recursive: true, force: true });
      this.logger.info(`botsandborgs: ${pack} plays as made on ${o.name} again (no fitted pack)`);
    };
    let n = 0;
    const listed = new Set();
    for (const c of list) {
      const pack = String(c.pack || c.name || c.id || '');
      if (!pack) continue;
      listed.add(pack);
      const url = c.url || `${BASE}/api/account/links/${encodeURIComponent(link.id)}/fit/${encodeURIComponent(o.model)}/${encodeURIComponent(o.outfit)}/clips/${encodeURIComponent(pack)}`;
      const had = index[pack];
      if (had?.etag && c.etag && had.etag === String(c.etag)) { n++; continue; }
      const headers = { 'User-Agent': this.userAgent(), ...(auth || { Authorization: `Bearer ${key}` }), ...(had?.etag ? { 'If-None-Match': had.etag } : {}) };
      const r = await (this.http || axios)({ method: 'get', url: /^https?:/.test(url) ? url : `${BASE}${url}`, responseType: 'arraybuffer', timeout: 180000, headers, validateStatus: () => true });
      if (r.status === 304) { n++; continue; }
      if (r.status === 404) { await drop(pack); continue; }
      if (r.status !== 200) throw new Error(`${pack}: the store answered ${r.status}`);
      // Unpacked before the old folder goes, so a bad download never costs the fits already here. The folder is replaced
      // whole and indexed at once: a clip missing from the new pack plays as made, and the index never names a gone file.
      if (c.sha256 && crypto.createHash('sha256').update(Buffer.from(r.data)).digest('hex') !== String(c.sha256)) throw new Error(`${pack}: the download does not match its sha256`);
      const entries = await unpack(Buffer.from(r.data), { type: String(r.headers?.['content-type'] || ''), kind: 'animation', filename: `${pack}.zip` });
      const dir = path.join(root, safeName(pack));
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
      const files = [];
      for (const x of entries) {
        if (x.kind !== 'animation') continue;
        await fs.writeFile(path.join(dir, path.basename(x.name)), x.buffer);
        files.push(path.basename(x.name));
      }
      // The listed etag first: an owned avatar's fits are listed by their zip's sha256, and keeping the header's instead
      // never matched the list, so every check fetched every pack again.
      index[pack] = { etag: String(c.etag || r.headers?.etag || ''), files, at: new Date().toISOString() };
      await save();
      n++;
    }
    // While a fit job runs, the list may be short for a moment: only a settled one says what is gone.
    if (listed.size && !f.job) for (const pack of Object.keys(index)) if (!listed.has(pack)) await drop(pack);
    await save();
    return n;
  }

  /** { clip name → fitted file } for one body (its fitted packs), so that body plays the clips solved on it. */
  async fittedClips(modelId) {
    if (!modelId) return new Map();
    const root = path.join(this.vrmDir(), 'animations', 'fitted', safeName(this.productBase(modelId)));
    const index = await fs.readFile(path.join(root, 'index.json'), 'utf8').then(JSON.parse).catch(() => null);
    const map = new Map();
    if (!index) return map;
    const { avatarxClipName } = await import('../../services/avatar/avatarx.js');
    for (const [pack, v] of Object.entries(index)) for (const f of v.files || []) map.set(avatarxClipName(f), path.join(root, safeName(pack), f));
    return map;
  }

  /**
   * The clip file to play on this body: its fitted version when the store fitted one, else the pack's. A fit whose arm
   * snaps is left out, except where a hand holds something: only the fit puts the hand on the item.
   */
  async clipFileFor(modelId, rel) {
    const { avatarxClipName } = await import('../../services/avatar/avatarx.js');
    const fitted = (await this.fittedClips(modelId).catch(() => new Map())).get(avatarxClipName(rel));
    const made = path.join(this.vrmDir(), 'animations', rel);
    if (!fitted) return made;
    if (!/prop|weapon|vehicle|phone/i.test(rel)) {
      const { fittedClipSnaps } = await import('../../services/avatar/clipMotion.js');
      const snap = await fittedClipSnaps(fitted, made);
      if (snap) {
        this.logger.info(`botsandborgs: ${path.basename(rel)} plays as made: the store's fit snaps the ${snap.bone} (${snap.fitted} degrees a second, ${snap.made} as made)`);
        return made;
      }
    }
    return fitted;
  }

  /**
   * Fetch every link and what it allows: each outfit's file (by its sha256 ETag) into the model gallery, and the
   * roles the owner picked for this agent applied. An ended link's copies are deleted. Returns { links, summary }.
   */
  async syncLinks() {
    // One sync at a time: the feed's link_approved and an owner's "check the links" both arrived within a minute and
    // each downloaded all 29 outfits (5 GB) on 2026-11-20. A second caller waits for the running one.
    if (this._linkSync) return this._linkSync;
    this._linkSync = this.syncLinksOnce().finally(() => { this._linkSync = null; });
    return this._linkSync;
  }

  async syncLinksOnce() {
    const key = await this.accountKey();
    const st = await this.linkState();
    let listed;
    try { listed = agentLinks(await this.api('get', '/api/account/links', { key })); }
    catch (e) { if (e.status === 404) return { links: [], summary: 'This store has no linked agents yet.' }; throw e; }
    const known = new Map(st.links.map(l => [l.id, l]));
    const keep = [];
    for (const l of listed) {
      if (/ended|revoked|declined|left/.test(l.status)) { if (known.has(l.id)) await this.endLink(l.id, l.status); continue; }
      if (/pending|requested/.test(l.status)) { keep.push({ ...(known.get(l.id) || {}), id: l.id, owner: l.owner, status: l.status, outfits: known.get(l.id)?.outfits || [] }); continue; }
      let detail;
      try { detail = await this.api('get', `/api/account/links/${encodeURIComponent(l.id)}`, { key }); }
      catch (e) { if (linkEnded(e)) { await this.endLink(l.id, 'ended'); continue; } throw e; }
      const prev = known.get(l.id) || {};
      const had = new Map((prev.outfits || []).map(o => [`${o.model}/${o.outfit}`, o]));
      const outfits = [];
      // What the owner picked comes first, and the body is worn the moment its file is here: a new avatar waits for
      // nobody else's download (2026-11-23: it waited for every changed outfit, then for nothing it needed).
      const picks = await this.linkPicks(l.id, key);
      const at = (o) => { const n = picks.findIndex(c => c.model === o.model && c.outfit === o.outfit); return n < 0 ? picks.length : n; };
      const order = linkOutfits(detail).map((o, n) => ({ o, n })).sort((x, y) => at(x.o) - at(y.o) || x.n - y.n).map(x => x.o);
      for (const o of order) {
        const was = had.get(`${o.model}/${o.outfit}`);
        const modelId = linkedModelId(l.id, o.model, o.outfit);
        let sha = was?.sha256 || null;
        if (!was || !o.sha256 || was.sha256 !== o.sha256 || !(await this.galleryHas(modelId))) {
          try { sha = await this.fetchLinkedOutfit(l.id, o, key, was?.sha256); }
          catch (e) { if (linkEnded(e)) { await this.endLink(l.id, 'ended'); detail = null; break; } this.logger.warn(`botsandborgs: linked ${o.model}/${o.outfit} not fetched: ${e.message}`); continue; }
        }
        outfits.push({ model: o.model, outfit: o.outfit, name: o.name, sha256: sha, modelId, personalLicense: o.personalLicense, hidden: !!o.hidden,
          looks: o.looks.map(x => ({ id: x.id || x.look, name: x.name || x.id, colors: x.colors || {}, morphs: x.morphs || {}, pieces: Array.isArray(x.pieces) ? x.pieces : null })) });
        const pick = picks.find(c => c.role === 'personal');
        if (pick && pick.model === o.model && pick.outfit === o.outfit) {
          await this.wearPickEarly({ id: l.id, outfits }, pick).catch(e => this.logger.warn(`botsandborgs: ${o.name} not worn yet: ${e.message}`));
        }
      }
      if (!detail) continue;
      const listedAt = (x) => linkOutfits(detail).findIndex(o => o.model === x.model && o.outfit === x.outfit);
      outfits.sort((x, y) => listedAt(x) - listedAt(y)); // the store's order again
      // Outfits the owner no longer allows: their copies go.
      for (const [k, o] of had) if (!outfits.some(x => `${x.model}/${x.outfit}` === k)) await this.removeGalleryModel(o.modelId);
      const entry = { id: l.id, owner: l.owner || (detail.link || detail).owner_name || null, status: 'active', outfits, at: new Date().toISOString() };
      entry.roles = await this.applyLinkRoles(entry, key).catch(e => { this.logger.warn(`botsandborgs: link roles not applied: ${e.message}`); entry.roleLooks = prev.roleLooks || {}; return prev.roles || {}; });
      entry.fitClips = prev.fitClips || {};
      await this.syncLinkFits(entry, key).catch(e => this.logger.warn(`botsandborgs: linked fits not read: ${e.message}`));
      keep.push(entry);
    }
    // A link we had that the store no longer lists is over.
    for (const l of st.links) if (!listed.some(x => x.id === l.id)) await this.endLink(l.id, 'gone');
    const now = await this.linkState();
    await this.saveLinkState({ ...now, links: keep });
    const active = keep.filter(l => l.status === 'active');
    // Every body the owner allows goes in his AvatarX body picker, not only the one worn (store 0.90, 4784 #193/#210).
    // In the background: 29 outfits are gigabytes, and the reply waits for none of them.
    for (const l of active) this.lendLinkBodies(l).catch(e => this.logger.warn(`botsandborgs: lent bodies not put on AvatarX: ${e.message}`));
    const lines = keep.map(l => l.status !== 'active' ? `- ${l.owner || l.id}: ${l.status}, waiting for them to approve`
      : `- ${l.owner || l.id}: ${l.outfits.map(o => `${o.name}${o.personalLicense ? ' (personal licence)' : ''}`).join(', ') || 'no models allowed yet'}${Object.keys(l.roles || {}).length ? `; roles ${Object.entries(l.roles).map(([r, id]) => `${r} = ${l.outfits.find(o => o.modelId === id)?.name || id}`).join(', ')}` : ''}`);
    this.logger.info(`botsandborgs: linked agents: ${keep.length} link(s), ${active.reduce((n, l) => n + l.outfits.length, 0)} outfit(s)`);
    return { links: keep, summary: keep.length ? `My links to other people's Bots & Borgs avatars:\n${lines.join('\n')}` : "I'm not linked to anyone's Bots & Borgs avatars." };
  }

  /**
   * Put every non-hidden outfit of a link on AvatarX as a lent body the owner can pick (not shown: what is worn stays),
   * and take off the ones he no longer allows. One run at a time; each body is uploaded only when AvatarX lacks it.
   */
  async lendLinkBodies(link) {
    if (this._lending) { this._lendAgain = link; return this._lending; }
    this._lending = (async () => {
      const { pushModelToAvatarX, pruneLentAvatars } = await import('../../services/avatar/avatarx.js');
      const shown = (link.outfits || []).filter(o => !o.hidden && o.modelId);
      const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
      const names = [];
      let added = 0;
      const tooBig = [];
      let refused = false;
      // A file over AvatarX's cap is never read or sent: 7 outfits over its 200 MB were uploaded on every sync
      // (2026-12-04). The cap it named is kept in the database: kept in memory only, every restart sent all 7 (3 GB)
      // again, which passed the memory limit and restarted the agent, in a loop (2026-12-22). Asked again after two
      // weeks, in case AvatarX takes more by then.
      const kept = this._avatarxMaxFile || await PluginSettings.getCached(this.name, 'avatarxMaxFile').catch(() => null);
      let cap = kept?.bytes > 0 && Date.now() - Date.parse(kept.at) < 14 * 86400_000 ? kept.bytes : Infinity;
      for (const o of shown) {
        const m = manifest.find(x => x.id === o.modelId);
        if (!m?.file) continue;
        names.push(m.name || o.modelId);
        const size = await fs.stat(path.join(this.vrmDir(), m.file)).then(st => st.size).catch(() => 0);
        if (size > cap) { tooBig.push(o.name); continue; }
        const r = await pushModelToAvatarX(o.modelId, { link: link.id, activate: false, vrmDir: this.vrmDir() }).catch(e => {
          const over = /\b400\b.*\bover\b\D*(\d+(?:\.\d+)?)?\s*([MG])B\b/i.exec(e.message);
          if (over) {
            // "over 200 MB" is 200 MiB there. Never above what was just refused.
            const named = over[1] ? Number(over[1]) * (/g/i.test(over[2]) ? 1024 ** 3 : 1024 ** 2) : Infinity;
            cap = Math.min(cap, named, size > 0 ? size - 1 : Infinity);
            refused = true; tooBig.push(o.name); return 'too big';
          }
          this.logger.warn(`botsandborgs: ${o.name} not lent to AvatarX: ${e.message}`); return 'failed';
        });
        if (r === 'not connected') return;
        if (r !== 'failed' && r !== 'too big') added++;
      }
      if (refused && Number.isFinite(cap)) this._avatarxMaxFile = { bytes: cap, at: new Date().toISOString() };
      if (refused && this._avatarxMaxFile) await PluginSettings.setCached(this.name, 'avatarxMaxFile', this._avatarxMaxFile).catch(e => this.logger.warn(`botsandborgs: AvatarX's size limit not kept: ${e.message}`));
      if (tooBig.length) this.logger.info(`botsandborgs: AvatarX takes no file this big, so not in the picker: ${tooBig.join(', ')}`);
      // Never prune from an empty list: a manifest that could not be read is not "he allows nothing".
      const removed = names.length ? await pruneLentAvatars(link.id, names) : [];
      this.logger.info(`botsandborgs: AvatarX body picker: ${added} of ${shown.length} lent bod${shown.length === 1 ? 'y' : 'ies'} from ${link.owner || link.id}${Array.isArray(removed) && removed.length ? `, ${removed.length} no longer allowed removed` : ''}`);
    })().finally(() => {
      this._lending = null;
      const again = this._lendAgain; this._lendAgain = null;
      if (again) this.lendLinkBodies(again).catch(() => {});
    });
    return this._lending;
  }

  /** What the owner picked for this agent on a link, personal first: [{ role, model, outfit, look, settings }]. [] when unreadable. */
  async linkPicks(linkId, key) {
    const out = [];
    for (const role of ['personal', ...LINK_ROLES.filter(r => r !== 'personal')]) {
      const c = await this.api('get', `/api/account/links/${encodeURIComponent(linkId)}/roles/${role}`, { key }).then(readChoice).catch(() => null);
      if (c && !c.fallback) out.push({ role, ...c });
    }
    return out;
  }

  /** The personal pick, worn as soon as its file is in the gallery. applyLinkRoles does the rest (roles, pictures). */
  async wearPickEarly(link, pick) {
    const o = link.outfits.find(x => x.model === pick.model && x.outfit === pick.outfit);
    const worn = this.agent?.agentModel?.activeVRMModel || null;
    if (!o || worn === o.modelId) return;
    const st = await this.linkState();
    if (!st.wornBefore && !/^store-linked-/.test(String(worn || ''))) await this.saveLinkState({ ...st, wornBefore: worn });
    const look = pick.look ? pick.settings || this.lookSettings(link, o, pick.look) : null;
    await this.wearGalleryModel(o.modelId, look, link.id, { plain: !pick.look });
    this._wornEarly = o.modelId; // its picture is still to come (applyLinkRoles)
  }

  async galleryHas(id) {
    const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
    return manifest.some(m => m.id === id && m.file);
  }

  /** One outfit's .vrm: fetched by ETag (= its sha256), checked, installed in the gallery. Returns its sha256. */
  async fetchLinkedOutfit(linkId, o, key, etag = null) {
    const url = `${BASE}/api/account/links/${encodeURIComponent(linkId)}/files/${encodeURIComponent(o.model)}/${encodeURIComponent(o.outfit)}`;
    const headers = { 'User-Agent': this.userAgent(), Authorization: `Bearer ${key}`, ...(etag ? { 'If-None-Match': `"${etag}"` } : {}) };
    const r = await (this.http || axios)({ method: 'get', url, responseType: 'arraybuffer', timeout: 180000, headers, validateStatus: () => true });
    if (r.status === 304) return etag;
    if (r.status === 403) { let code = ''; try { code = JSON.parse(Buffer.from(r.data).toString()).code; } catch { /* body not JSON */ } throw Object.assign(new Error(`403 ${code}`), { status: 403, code }); }
    if (r.status !== 200) throw new Error(`the store answered ${r.status}`);
    const buffer = Buffer.from(r.data);
    const got = sha256(buffer);
    if (o.sha256 && got !== o.sha256) throw new Error(`the file's sha256 ${got.slice(0, 12)} is not the listed ${o.sha256.slice(0, 12)}`);
    readVrmInfo(buffer);
    const entry = await installVrm(buffer, { variant: linkedVariant(linkId, o.model, o.outfit), name: o.name, description: 'Linked from its owner\'s Bots & Borgs account (read-only)' }, this.vrmDir());
    this.logger.info(`botsandborgs: linked model ${o.name} installed as ${entry.id} (${entry.sizeMB} MB)`);
    return got;
  }

  /**
   * The roles the owner picked for this agent on the link (GET …/roles/<role>): public and assistant set here, personal
   * worn. A role answered from another one (`fallback_from`) is not a pick and changes nothing. Returns { role: modelId }.
   */
  async applyLinkRoles(link, key) {
    const picked = {};
    const looks = {};
    for (const role of LINK_ROLES) {
      let c;
      try { c = readChoice(await this.api('get', `/api/account/links/${encodeURIComponent(link.id)}/roles/${role}`, { key })); }
      catch (e) { if (e.status === 404) continue; throw e; }
      if (!c || c.fallback) continue;
      const o = link.outfits.find(x => x.model === c.model && x.outfit === c.outfit);
      if (o) picked[role] = o.modelId;
      // A look is worn on its outfit file: pieces shown or hidden, colours, shape keys (the store's spec, 2119 #575).
      if (o && c.look) looks[role] = { modelId: o.modelId, id: c.look, look: c.settings || this.lookSettings(link, o, c.look) };
    }
    link.roleLooks = looks;
    const roles = await this.avatarRoles();
    const next = { ...roles };
    let changed = false;
    for (const r of ['public', 'assistant']) if (picked[r] && roles[r] !== picked[r]) { next[r] = picked[r]; changed = true; }
    if (changed) { await this.saveSettings({ avatarRoles: next }); await this.pushRolesToStore().catch(() => {}); this.logger.info(`botsandborgs: roles from the link: ${Object.entries(picked).map(([r, id]) => `${r} = ${id}`).join(', ')}`); }
    const worn = this.agent?.agentModel?.activeVRMModel || null;
    // Worn again after something else was worn: that other model put its own picture in the owner's apps, so the
    // personal picture is applied again even though the link's pick never changed (Core's stayed on 2026-11-22).
    const reworn = !!(picked.personal && (worn !== picked.personal || this._wornEarly === picked.personal));
    const early = this._wornEarly === picked.personal;
    this._wornEarly = null;
    if (picked.personal && worn !== picked.personal) {
      const st = await this.linkState();
      // What it wore before, to go back to when the link ends.
      if (!st.wornBefore && !/^store-linked-/.test(String(worn || ''))) await this.saveLinkState({ ...st, wornBefore: worn });
      await this.wearGalleryModel(picked.personal, looks.personal?.look || null, link.id, { plain: !looks.personal });
    } else if (picked.personal && looks.personal && !early) {
      // Same body, a new or changed look: AvatarX wears it again.
      await this.wearGalleryModel(picked.personal, looks.personal.look, link.id);
    } else if (picked.personal && !looks.personal && !early) {
      // Same body, but since the last sync the look came off it or its file was updated: AvatarX gets that too (the saved
      // state is still the last sync's here). With a look the branch above does this.
      const last = (await this.linkState()).links.find(x => x.id === link.id);
      const shaOf = (l) => l?.outfits?.find(x => x.modelId === picked.personal)?.sha256;
      const updated = !!shaOf(last) && shaOf(last) !== shaOf(link);
      if (updated || last?.roleLooks?.personal?.modelId === picked.personal) await this.wearGalleryModel(picked.personal, null, link.id, { plain: true });
    }
    // The pictures follow the bodies (the owner's rule: a picture never disagrees with the model): public profiles get
    // the public pick's portrait, the owner's apps the personal one's. Only when the pick or its look changed, so a
    // sync never pays for a new on-chain identity with the same picture.
    const st = await this.linkState();
    const pics = { ...(st.pictures || {}) };
    let picChanged = false;
    for (const r of ['public', 'assistant', 'personal']) {
      if (!picked[r]) continue;
      const key = `${picked[r]}|${JSON.stringify(looks[r]?.look || null)}`;
      if (pics[r] === key && !(r === 'personal' && reworn)) continue;
      const res = await (r === 'public' ? this.applyPublicPicture(picked[r]) : r === 'assistant' ? this.applyAssistantPicture(picked[r]) : this.applyPersonalPicture(picked[r]))
        .catch(e => { this.logger.warn(`botsandborgs: ${r} picture not applied: ${e.message}`); return null; });
      if (res) { pics[r] = key; picChanged = true; this.logger.info(`botsandborgs: ${r} picture follows ${picked[r]}${typeof res === 'string' ? `: ${res}` : ''}`); }
    }
    if (picChanged) await this.saveLinkState({ ...(await this.linkState()), pictures: pics });
    return picked;
  }

  /** A look's settings from the link's own list (GET …/links/<id>: outfits[].looks[]), when a role answer had none. */
  lookSettings(link, outfit, lookId) {
    const lk = (outfit.looks || []).find(x => x.id === lookId);
    return lk ? { colors: lk.colors || {}, morphs: lk.morphs || {}, pieces: Array.isArray(lk.pieces) ? lk.pieces : null } : null;
  }

  /** { modelId: look } for every linked body a role wears with a look; the personal one wins on a shared body. */
  async avatarLooks() {
    const out = {};
    for (const l of (await this.linkState()).links) {
      for (const r of ['public', 'assistant', 'personal']) { const x = l.roleLooks?.[r]; if (x?.look) out[x.modelId] = x.look; }
    }
    return out;
  }

  /** Wear a gallery model by id: the active model and AvatarX. Its picture is left alone (a linked model has none). */
  async wearGalleryModel(id, look = null, linkId = null, { plain = false } = {}) {
    // A private (detailed, 18+) body is never worn: the worn model reaches Telegram, the chain, videos sent to people.
    if (await isPrivateModel(id, this.vrmDir())) throw new Error(PRIVATE_BODY);
    const { Agent } = await import('../../models/Agent.js');
    await Agent.updateOne({ name: process.env.AGENT_NAME || 'LANAgent' }, { $set: { activeVRMModel: id } });
    if (this.agent?.agentModel) this.agent.agentModel.activeVRMModel = id;
    const { pushModelToAvatarX } = await import('../../services/avatar/avatarx.js');
    // A linked model goes onto AvatarX as a lent body (0.4.5, ?link=), which the agent may take off when the link ends.
    const link = linkId || (await this.linkState()).links.find(l => (l.outfits || []).some(o => o.modelId === id))?.id || null;
    await pushModelToAvatarX(id, { ...(link ? { link } : {}), ...(link && look ? { look } : {}), ...(link && plain ? { clearLook: true } : {}) }).catch(e => this.logger.warn(`botsandborgs: AvatarX not told: ${e.message}`));
    this.logger.info(`botsandborgs: wearing ${id}`);
  }

  async removeGalleryModel(id) {
    if (!id) return;
    const file = path.join(this.vrmDir(), 'manifest.json');
    let list; try { list = JSON.parse(await fs.readFile(file, 'utf8')); } catch { return; }
    const m = list.find(x => x.id === id);
    if (!m) return;
    await fs.unlink(path.join(this.vrmDir(), m.file)).catch(() => {});
    await fs.writeFile(file, JSON.stringify(list.filter(x => x.id !== id), null, 2));
    this.logger.info(`botsandborgs: deleted the linked model ${id}`);
  }

  /** A link is over: delete every copy of its models, clear roles that used them, and wear what was worn before. */
  async endLink(linkId, why = 'ended') {
    const st = await this.linkState();
    const l = st.links.find(x => x.id === linkId);
    const ids = new Set((l?.outfits || []).map(o => o.modelId));
    const prefix = linkedPrefix(linkId);
    const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
    for (const m of manifest) if (m.id.startsWith(prefix)) ids.add(m.id);
    for (const id of ids) await this.removeGalleryModel(id);
    // Their bodies on AvatarX (lent, tagged with this link) come off too.
    const { removeLentAvatars } = await import('../../services/avatar/avatarx.js');
    await removeLentAvatars(linkId).then(n => { if (Array.isArray(n) && n.length) this.logger.info(`botsandborgs: AvatarX: took off ${n.length} lent bod${n.length === 1 ? 'y' : 'ies'}`); })
      .catch(e => this.logger.warn(`botsandborgs: AvatarX lent bodies not removed: ${e.message}`));
    const roles = await this.avatarRoles();
    const next = { ...roles };
    for (const r of ['public', 'assistant']) if (ids.has(roles[r])) next[r] = null;
    if (next.public !== roles.public || next.assistant !== roles.assistant) { await this.saveSettings({ avatarRoles: next }); await this.pushRolesToStore().catch(() => {}); }
    const worn = this.agent?.agentModel?.activeVRMModel || null;
    if (ids.has(worn) && st.wornBefore) await this.wearGalleryModel(st.wornBefore).catch(e => this.logger.warn(`botsandborgs: could not wear ${st.wornBefore} again: ${e.message}`));
    // Pictures made from their models go too: the profiles and apps show the agent's own model again.
    const pics = st.pictures || {};
    if (Object.values(pics).some(k => ids.has(String(k).split('|')[0]))) {
      const own = this.agent?.agentModel?.activeVRMModel || null;
      await (await import('../../services/avatar/applyAgentAvatar.js')).clearPersonalAvatar().catch(() => {});
      await (await import('../../services/avatar/applyAgentAvatar.js')).clearAssistantAvatar().catch(() => {});
      if (own && !ids.has(own)) await this.applyPublicPicture(own).catch(e => this.logger.warn(`botsandborgs: own picture not put back: ${e.message}`));
    }
    await this.saveLinkState({ ...(await this.linkState()), links: st.links.filter(x => x.id !== linkId), wornBefore: ids.has(worn) ? null : st.wornBefore, pictures: {} });
    this.logger.info(`botsandborgs: link ${linkId} ${why}; deleted ${ids.size} linked model(s)`);
    if (l) await this.agent?.notify?.(`The Bots & Borgs link to ${l.owner || 'another account'} has ended (${why}); I deleted my copies of their models${ids.has(worn) ? ' and went back to my own' : ''}.`);
  }

  /** The shared person directory (tests set `_people`). */
  async peopleDirectory() {
    if (this._people) return this._people;
    const { getPersonDirectory } = await import('../../services/people/personDirectory.js');
    return getPersonDirectory(this.logger);
  }

  /** Our opaque key for a person (never their number, email or handle). */
  async contactKeyFor(personId) { return contactKey(personId, await this.contactSecret()); }

  /** "for Jo use the winter look": the person by name, the outfit or look by words, set (or proposed) on the link. */
  async setContactLook({ contact, look, propose = false, key }) {
    const people = await (await this.peopleDirectory()).byName(String(contact)).catch(() => []);
    if (!people.length) return { success: false, error: `I don't know anyone called ${contact} yet.` };
    if (people.length > 1) return { success: false, error: `I know ${people.length} people called ${contact}; say which one (their full name).` };
    const st = await this.linkState();
    const words = String(look).toLowerCase();
    let hit = null;
    for (const l of st.links.filter(x => x.status === 'active')) {
      // The model's default outfit first ("use GLaDOS for Jo" means GLaDOS as she comes, not every piece on).
      const outfits = [...l.outfits].sort((a, b) => (b.outfit === 'default') - (a.outfit === 'default'));
      for (const o of outfits) {
        const lk = (o.looks || []).find(x => words.includes(String(x.name || x.id).toLowerCase()));
        if (lk || words.includes(String(o.name).toLowerCase()) || String(o.name).toLowerCase().split(/\W+/).some(w => w.length > 3 && words.includes(w))) { hit = { l, o, lk }; break; }
      }
      if (hit) break;
    }
    if (!hit) return { success: false, error: `None of the linked models or looks is called "${look}". Say "which of my models can you use" to see them.` };
    const ck = await this.contactKeyFor(people[0]._id);
    const label = people[0].name || String(contact);
    await this.api('put', `/api/account/links/${encodeURIComponent(hit.l.id)}/contacts/${encodeURIComponent(ck)}`, { key, body: { label, ref: lockerRef(hit.o.model, hit.o.outfit, hit.lk?.id || null), ...(propose ? { propose: true } : {}) } });
    this.logger.info(`botsandborgs: ${propose ? 'proposed' : 'set'} a contact avatar (${hit.o.name}${hit.lk ? `, look ${hit.lk.name}` : ''})`);
    return { success: true, result: propose ? `Suggested ${hit.lk?.name || hit.o.name} for ${label}; it is used once you approve it in your Bots & Borgs account.` : `${label} sees ${hit.lk?.name || hit.o.name} from now on in the videos I send them.` };
  }

  /**
   * "Switch back to the assistant avatar for Jo": the person's own pick is removed on every active link, so the role
   * decides again. Read back after: only then is it said to be gone.
   */
  async clearContactLook({ contact, key }) {
    const people = await (await this.peopleDirectory()).byName(String(contact)).catch(() => []);
    if (!people.length) return { success: false, error: `I don't know anyone called ${contact} yet.` };
    if (people.length > 1) return { success: false, error: `I know ${people.length} people called ${contact}; say which one (their full name).` };
    const label = people[0].name || String(contact);
    const worn = this.agent?.agentModel?.activeVRMModel || null;
    const assistant = await this.modelName(resolveRoleModel(await this.avatarRoles(), 'assistant', worn));
    const k = key || await this.accountKey();
    const ck = await this.contactKeyFor(people[0]._id);
    let removed = 0;
    for (const l of (await this.linkState()).links.filter(x => x.status === 'active')) {
      const route = `/api/account/links/${encodeURIComponent(l.id)}/contacts/${encodeURIComponent(ck)}`;
      const own = async () => {
        try { const c = readChoice(await this.api('get', `${route}/avatar`, { key: k })); return !!c && !c.fallback; }
        catch (e) { if (e.status === 404 || linkEnded(e)) return false; throw e; }
      };
      if (!(await own())) continue;
      await this.api('delete', route, { key: k }).catch(e => { if (e.status !== 404) throw e; });
      if (await own()) return { success: false, error: `Bots & Borgs still shows ${label}'s own avatar after I removed it, so nothing has changed yet.` };
      removed++;
    }
    if (!removed) return { success: true, result: `${label} has no avatar of their own; they already see my assistant avatar (${assistant}).` };
    this.logger.info(`botsandborgs: cleared a contact avatar (${removed})`);
    return { success: true, result: `${label} sees my normal assistant avatar (${assistant}) again from now on.` };
  }

  /** The gallery model a person should see (their per-contact avatar), or null to use the roles. */
  async contactModel(personId) {
    if (!personId) return null;
    const st = await this.linkState();
    const active = st.links.filter(l => l.status === 'active' && l.outfits?.length);
    if (!active.length) return null;
    const key = await this.accountKey();
    const ck = await this.contactKeyFor(personId);
    for (const l of active) {
      let c;
      try { c = readChoice(await this.api('get', `/api/account/links/${encodeURIComponent(l.id)}/contacts/${encodeURIComponent(ck)}/avatar`, { key })); }
      catch (e) { if (linkEnded(e)) { await this.endLink(l.id, 'ended'); continue; } if (e.status === 404) continue; this.logger.warn(`botsandborgs: contact avatar not read: ${e.message}`); continue; }
      // Only a look chosen for this person: the role fallbacks are already ours (assistant → public → worn).
      if (!c || c.fallback) continue;
      const o = l.outfits.find(x => x.model === c.model && x.outfit === c.outfit);
      if (o && await this.galleryHas(o.modelId)) return { modelId: o.modelId, look: c.look ? (c.settings || this.lookSettings(l, o, c.look)) : null };
    }
    return null;
  }

  // ── Teach a motion (store 0.59) ────────────────────────────────────────────────────────────
  async teachRequests() {
    const saved = await PluginSettings.getCached(this.name, 'teach').catch(() => null);
    return Array.isArray(saved?.requests) ? saved.requests : [];
  }

  async saveTeachRequests(list) { await PluginSettings.setCached(this.name, 'teach', { requests: list.slice(0, 50) }); }

  /**
   * Ask the store to teach a motion (POST /api/anim/teach {motion, note?}): drafted, solved on three bodies, approved by
   * the store's operator, published in the Taught Motions pack, this account's single free. Sending it lets the store
   * make and sell it (its terms). list: true reads where each one is.
   */
  async teachCommand({ motion, note, list, _context, originalInput } = {}) {
    const key = await this.accountKey();
    const asked = String(motion || '').replace(/\s+/g, ' ').trim();
    if (list === true || list === 'true' || !asked) {
      await this.teachTick().catch(() => {});
      const mine = await this.teachRequests();
      if (!mine.length) return { success: true, result: "I haven't asked Bots & Borgs to teach any motions." };
      return { success: true, requests: mine, result: `Motions I asked Bots & Borgs to teach:\n${mine.map(r => `- "${r.motion}": ${r.status}${r.round ? `, round ${r.round}` : ''}${r.note ? ` (${r.note})` : ''}${r.clip ? `, now my clip "${r.clip}"` : ''}`).join('\n')}` };
    }
    let d;
    try { d = await this.api('post', '/api/anim/teach', { key, body: { motion: asked.slice(0, 300), ...(note ? { note: String(note).slice(0, 1000) } : {}) } }); }
    catch (e) {
      if (e.status === 429) return { success: false, error: e.code === 'too_many_open' ? 'Bots & Borgs is already working on three motions for me; I can ask for another once one is done.' : `Bots & Borgs is busy right now (${e.code || 'rate limited'}); try again later.` };
      throw e;
    }
    const t = d.teach || d;
    if (!t?.id) throw new Error('the store gave no teach id');
    const mine = await this.teachRequests();
    mine.unshift({ id: t.id, motion: asked.slice(0, 300), status: t.status || 'new', round: t.round || 0, at: new Date().toISOString() });
    await this.saveTeachRequests(mine);
    this.logger.info(`botsandborgs: asked the store to teach "${asked.slice(0, 120)}" (${t.id})`);
    return { success: true, teach: t.id, result: `Asked Bots & Borgs to teach it ("${asked.slice(0, 120)}"). They draft it, check it on three bodies and the store's operator approves the film; once it's published I get it free and it installs by itself. I'll tell you how it goes.` };
  }

  /** Follow every open teach request; a change of status is told to the owner, a published one brings its clip. */
  async teachTick() {
    const mine = await this.teachRequests();
    const open = mine.filter(r => !['published', 'parked', 'declined'].includes(r.status));
    if (!open.length) return [];
    const key = await this.accountKey();
    const notify = (text) => this.agent?.notify?.(text, { watch: 'store' });
    let published = false;
    for (const r of open) {
      let d; try { d = await this.api('get', `/api/anim/teach/${encodeURIComponent(r.id)}`, { key }); } catch (e) { this.logger.warn(`botsandborgs: teach ${r.id} not read: ${e.message}`); continue; }
      const t = d.teach || d;
      const was = r.status;
      Object.assign(r, { status: t.status || r.status, round: t.round ?? r.round, note: t.note ? String(t.note).slice(0, 300) : r.note });
      if (t.result?.clip) Object.assign(r, { clip: t.result.clip, single: t.result.single || null, pack: t.result.pack || null });
      if (r.status === was) continue;
      this.logger.info(`botsandborgs: taught motion "${r.motion}" ${was} → ${r.status}`);
      if (r.status === 'published') { published = true; await notify(`Bots & Borgs taught the motion "${r.motion}"${r.clip ? ` (${r.clip})` : ''}; it's free for me and installing now.`); }
      else if (r.status === 'review') await notify(`Bots & Borgs drafted "${r.motion}" (round ${r.round || 1}); it is waiting for the store's review.`);
      else if (['parked', 'declined'].includes(r.status)) await notify(`Bots & Borgs ${r.status} the motion "${r.motion}"${r.note ? `: ${r.note}` : ''}.`);
    }
    await this.saveTeachRequests(mine);
    // The free single comes through the account library.
    if (published) await this.syncLibrary().catch(e => this.logger.warn(`botsandborgs: library sync after a taught motion failed: ${e.message}`));
    return open;
  }

  // ── Live puppeting (store 0.57) ────────────────────────────────────────────────────────────
  /** The store body a gallery model is, for puppeting: a link outfit, a live pass, a store product, or null. */
  async puppetBody(modelId = this.agent?.agentModel?.activeVRMModel) {
    if (!modelId) return null;
    const lo = this.linkedOutfitOf(modelId, await this.linkState().catch(() => ({ links: [] })));
    if (lo) return { link: lo.link, model: lo.model, outfit: lo.outfit };
    const base = this.productBase(modelId);
    if (!/^vrm-/.test(base)) return null;
    const pass = (await this.livePasses().catch(() => [])).find(p => p.state !== 'expired' && this.productBase(p.slug) === base);
    return pass ? { live: pass.slug } : { product: base };
  }

  /**
   * A viewer token for the owner's own pages (the live 3D page, the app): the "owner" stream of the body worn now, which
   * may be the personal avatar, so it is never minted for any other audience. Kept until 5 minutes before it ends or
   * the body changes. Returns { token, ws, rig, expires } or null.
   */
  async puppetViewer() {
    const body = await this.puppetBody();
    if (!body) return null;
    const { bodyKey, OWNER_STREAM } = await import('../../services/avatar/puppet.js');
    const k = bodyKey(body, OWNER_STREAM);
    let v = this._puppetViewer;
    if (!v || v.key !== k || Date.parse(v.expires) - Date.now() < 5 * 60000) {
      const d = await this.api('post', '/api/puppet/tokens', { key: await this.accountKey(), body: { avatar: body, stream: OWNER_STREAM, ttl: 3600 } });
      if (!d?.token) throw new Error('the store gave no viewer token');
      const expires = d.expires ? (Number.isFinite(Number(d.expires)) ? new Date(Number(d.expires) * 1000).toISOString() : String(d.expires)) : new Date(Date.now() + 3600000).toISOString();
      v = this._puppetViewer = { key: k, expires, out: { token: d.token, ws: d.ws, rig: d.rig, expires }, rigData: null };
      this.logger.info(`botsandborgs: puppet viewer token for ${JSON.stringify(body)} (owner stream), until ${expires}`);
    }
    // The rig profile is fetched here and handed over with the token: the store's rig route refuses a browser on another
    // origin (CORS preflight on the Authorization header, 2026-11-20). While a new file is measured it answers 202:
    // the page is told to come back (`pending`, `retry_after`), never left to fetch it cross-origin.
    if (!v.rigData && v.out.rig) {
      const r = await (this.http || axios)({ method: 'get', url: v.out.rig, headers: { 'User-Agent': this.userAgent(), Authorization: `Bearer ${v.out.token}`, Accept: 'application/json' }, timeout: 30000, validateStatus: () => true });
      if (r.status === 200) v.rigData = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
      else if (r.status === 202) {
        const d = typeof r.data === 'string' ? JSON.parse(r.data) : r.data || {};
        if (!v.pendingSince) { v.pendingSince = Date.now(); this.logger.info(`botsandborgs: puppet rig pending: ${d.line || 'being measured'}`); }
        return { ...v.out, pending: true, retry_after: Number(d.retry_after) || 15 };
      } else { this.logger.warn(`botsandborgs: puppet rig answered ${r.status}`); return null; }
      if (v.pendingSince) this.logger.info(`botsandborgs: puppet rig ready after ${Math.round((Date.now() - v.pendingSince) / 1000)} s`);
    }
    const out = { ...v.out, rigData: v.rigData };
    return out;
  }

  /** Send one live command to the worn body's owner stream (the publisher follows the body). */
  async puppetSend(cmd) {
    const body = await this.puppetBody();
    if (!body) return { sent: false, error: "I'm not wearing a Bots & Borgs body, so there is nothing to puppet." };
    const { PuppetPublisher, bodyKey, OWNER_STREAM } = await import('../../services/avatar/puppet.js');
    const k = bodyKey(body, OWNER_STREAM);
    if (!this._puppet || this._puppetKey !== k || this._puppet.closed) {
      this._puppet?.close();
      this._puppet = new (this.PuppetPublisherImpl || PuppetPublisher)({ key: await this.accountKey(), avatar: body, stream: OWNER_STREAM, log: this.logger });
      this._puppetKey = k;
    }
    return { sent: this._puppet.send(cmd), viewers: this._puppet.viewers };
  }

  /** "point at your nose": a named pose as it is; anything else written as one command by the model. */
  async puppetCommand({ pose, do: what, release, end, command, _context, originalInput } = {}) {
    const { POSES } = await import('../../services/avatar/puppet.js');
    let cmd = null;
    if (release === true || release === 'true' || end === true || end === 'true') cmd = { release: true };
    else if (command && typeof command === 'object') cmd = command;
    else if (pose && POSES.includes(String(pose).toLowerCase().replace(/\s+/g, '_'))) cmd = { pose: String(pose).toLowerCase().replace(/\s+/g, '_'), hold: 6 };
    else {
      const asked = String(what || pose || _context?.originalInput || originalInput || '').trim();
      if (!asked) return { success: false, error: 'What should my body do? A pose (wave, point, thumbs up, shrug, think, cheer, bow) or say it.' };
      if (/\b(stop|relax|release|let go|normal|reset)\b/i.test(asked) && !/\b(point|touch|hand|arm|look|wave)\b/i.test(asked)) cmd = { release: true };
      else cmd = await this.writePuppetCommand(asked);
    }
    const r = await this.puppetSend(cmd);
    if (!r.sent) return { success: false, error: r.error || "I couldn't send that pose." };
    this.logger.info(`botsandborgs: puppet ${JSON.stringify(cmd).slice(0, 200)}`);
    return { success: true, command: cmd, result: cmd.release ? 'Back to my own idle.' : `Doing it now on my 3D body${r.viewers === 0 ? ' (open my 3D page to see it)' : ''}.` };
  }

  async writePuppetCommand(asked) {
    const pm = this.agent?.providerManager;
    if (!pm?.generateResponse) throw new Error('no model to write the pose with');
    const { LANDMARKS } = await import('../../services/store/animSolve.js');
    const prompt = [`Turn this request for a 3D humanoid avatar's live pose into ONE JSON command: "${asked.slice(0, 300)}".`,
      'Fields (all optional): "pose": wave|point|thumbs_up|shrug|think|cheer|bow; "hands": {"left"|"right": {"at": {"landmark": "<landmark>", "offset": [x,y,z metres; x = the avatar\'s left(+), y up, z forward]}, "shape": "open|relaxed|fist|grip|point|thumbs_up|pump|flat", "palm": "in|out|down|up|forward|back", "elbow": "down|out|back"}};',
      `"point_at": {"landmark": "<landmark>"}; "gaze": {"camera": true} or {"left": deg} ; "head": {"turn": deg, "bow": deg, "tilt": deg}; "lean": {"forward": deg, "side": deg}; "mood": {"happy"|"sad"|"angry"|"relaxed"|"surprised": 0..1}; "hold": seconds (default 6).`,
      `Landmarks: ${LANDMARKS.join(', ')}. Keep a hand at least 0.06 m in front of the face or body when touching it. Answer with the JSON only.`].join('\n');
    const res = await pm.generateResponse(prompt, { maxTokens: 400, temperature: 0.1 });
    const raw = String(res?.content || '');
    let cmd; try { cmd = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { cmd = null; }
    const { cleanCommand } = await import('../../services/avatar/puppet.js');
    const out = cleanCommand(cmd);
    if (!out) throw new Error("I couldn't turn that into a pose.");
    if (out.hold == null && !out.release) out.hold = 6;
    return out;
  }

  // ── Animation API (store 0.38+) ───────────────────────────────────────────────────────────
  async animJobs() {
    const saved = await PluginSettings.getCached(this.name, 'animJobs').catch(() => null);
    return Array.isArray(saved?.jobs) ? saved.jobs : [];
  }

  async saveAnimJob(job) {
    const jobs = (await this.animJobs()).filter(j => j.id !== job.id);
    jobs.unshift(job);
    await PluginSettings.setCached(this.name, 'animJobs', { jobs: jobs.slice(0, 50) });
  }

  /** The avatar to solve on: the worn model's live pass ({ live }), else the store product it is ({ product }). */
  animAvatar() {
    // One of the owner's own models, linked (store 0.53: {link, model, outfit}, no upload, no size cap).
    const lo = this.linkedOutfitOf(this.agent?.agentModel?.activeVRMModel, this._linkCache);
    if (lo) return { link: lo.link, model: lo.model, outfit: lo.outfit };
    const pass = this.wornPass(this._passesCache || []);
    if (pass) return { live: pass.slug };
    const base = this.wornBase();
    return base ? { product: base } : null;
  }

  /** A script for the request from the model, checked before it is sent; one more try with the reason when it isn't valid. */
  async writeMotion(request, { name, loop, props, error = null, previous = null } = {}) {
    const pm = this.agent?.providerManager;
    if (!pm?.generateResponse) throw new Error('no model to write the animation with');
    let why = error; let last = previous;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await pm.generateResponse(motionPrompt(request, { props, error: why, previous: last }), { maxTokens: 2500, temperature: 0.2 });
      const got = parseMotionScript(res?.content, { name });
      if (got.script) {
        if (loop != null) got.script.loop = loop === true || loop === 'true';
        return got.script;
      }
      why = got.error; last = String(res?.content || '').slice(0, 3000);
      this.logger.info(`botsandborgs: animation script not valid (${why}); asking again`);
    }
    throw new Error(`I couldn't write a valid animation script: ${why}`);
  }

  /**
   * Make a new clip with the Animation API: write the script, solve it on the worn avatar, then install, push to
   * AvatarX and play it. Answers at once; the clip follows when the store has solved it (`wait: true` waits).
   */
  async animate({ motion, name, loop, play = true, wait = false, _context, originalInput } = {}) {
    const request = String(motion || _context?.originalInput || originalInput || '').trim();
    if (!request) return { success: false, error: 'What should the move be? Say what my body does, e.g. "wave with both hands".' };
    const key = await this.accountKey();
    this._passesCache = await this.livePasses().catch(() => []);
    this._linkCache = await this.linkState().catch(() => ({ links: [] }));
    const avatar = this.animAvatar();
    if (!avatar) {
      // A linked avatar (the owner's own model) has no solve route at the store yet (asked for, 2119 #580).
      if (/^store-linked-/.test(String(this.agent?.agentModel?.activeVRMModel || ''))) return { success: false, error: "I'm wearing one of your own linked models, and the store can't solve a new move on those yet (asked for). It works on a store model or a live pass." };
      return { success: false, error: "I'm not wearing a Bots & Borgs model, so the store has no body of mine to solve the move on." };
    }
    const props = [...new Set((await this.libraryItems()).flatMap(i => i.files.filter(f => f.kind === 'prop').map(f => path.basename(f.name, '.glb').toLowerCase())))];
    let script = await this.writeMotion(request, { name: name ? motionName(name) : null, loop, props });
    let d;
    for (let attempt = 0; ; attempt++) {
      try { d = await this.api('post', '/api/anim/solve', { key, body: { avatar, script } }); break; }
      catch (e) {
        // A 400 names the field it refused: the model fixes exactly that, once.
        if (e.status !== 400 || attempt > 0) throw new Error(`the store refused the animation: ${e.message}`);
        this.logger.info(`botsandborgs: Animation API refused the script (${e.message}); rewriting it`);
        script = await this.writeMotion(request, { name: script.name, loop, props, error: e.message, previous: script });
      }
    }
    const job = readJob(d);
    if (!job.id) throw new Error(`the store answered without a job (${JSON.stringify(d).slice(0, 200)})`);
    this.logger.info(`botsandborgs: Animation API job ${job.id} (${job.status}${d?.cached ? ', cached' : ''}) for ${script.name} on ${JSON.stringify(avatar)}: ${request.slice(0, 120)} | reply fields ${Object.keys(d || {}).join(', ')}`);
    const rec = { id: job.id, name: script.name, request: request.slice(0, 300), loop: script.loop, play: play !== false && play !== 'false', avatar, modelId: this.agent?.agentModel?.activeVRMModel || null, status: job.status, at: new Date().toISOString(), script, props };
    await this.saveAnimJob(rec);
    const waiting = wait === true || wait === 'true';
    rec.quiet = waiting; // the answer itself says how it went
    this._animFollowing ||= new Set();
    this._animFollowing.add(rec.id);
    const follow = this.followAnim(rec, key, d).finally(() => this._animFollowing.delete(rec.id));
    if (waiting) {
      const done = await follow;
      return done.ok ? { success: true, clip: done.label, result: done.text } : { success: false, error: done.text };
    }
    follow.catch(e => this.logger.warn(`botsandborgs: animation ${rec.name} not followed: ${e.message}`));
    return { success: true, job: job.id, result: `Writing it as "${script.name}" (${script.keys.length} keys, ${script.duration} s${script.loop ? ', looping' : ''}); the store is solving it on my body now. I'll ${rec.play ? 'do it' : 'have it'} as soon as it passes the store's checks, usually within a couple of minutes.` };
  }

  /** Poll one solve to its end, then install (passed) or report (failed). Returns { ok, text, label }. */
  async followAnim(rec, key, first = null, { pollMs = 10000, maxMs = 8 * 60000 } = {}) {
    const started = Date.now();
    let job = first ? readJob(first) : { status: rec.status };
    while (!['passed', 'failed'].includes(job.status)) {
      if (Date.now() - started > maxMs) {
        this.logger.info(`botsandborgs: Animation API job ${rec.id} (${rec.name}) still ${job.status} after ${Math.round(maxMs / 60000)} min; the store check picks it up again`);
        return { ok: false, text: `The store is still solving "${rec.name}"; I'll pick it up on the next check.` };
      }
      await new Promise(r => setTimeout(r, pollMs));
      try { job = readJob(await this.api('get', `/api/anim/jobs/${encodeURIComponent(rec.id)}`, { key })); }
      catch (e) { this.logger.warn(`botsandborgs: Animation API job ${rec.id} not read: ${e.message}`); }
    }
    // The guide names the clip's route (…/clip.vrma) when a reply carries no link.
    if (job.status === 'passed' && !job.vrma) job.vrma = `/api/anim/jobs/${encodeURIComponent(rec.id)}/clip.vrma`;
    return this.finishAnim(rec, key, job);
  }

  async finishAnim(rec, key, job) {
    const notify = (text, urgent = false) => (rec.quiet ? null : this.agent?.notify?.(text, { urgent, watch: 'store' }));
    if (job.status === 'failed') {
      const why = reportFailures(job.report) || job.reason || 'no reason given';
      rec.status = 'failed'; rec.reason = why.slice(0, 400); await this.saveAnimJob(rec);
      this.logger.info(`botsandborgs: Animation API job ${rec.id} (${rec.name}) failed: ${why} | report ${JSON.stringify(job.report || {}).slice(0, 600)}`);
      // The store's numbers say what to change (3910 #1929: two hands on one target went through each other's arm):
      // the model rewrites the script from them once. A failed job's best attempt is never played.
      if (!rec.retryOf && rec.script) {
        const retried = await this.resolveAgain(rec, key, why).catch(e => { this.logger.warn(`botsandborgs: ${rec.name} not rewritten: ${e.message}`); return null; });
        if (retried) return retried;
      }
      const text = `My body can't do "${rec.request}" the way I wrote it: the store's checks failed (${why}). Ask again in other words and I'll write it differently.`;
      await notify(text);
      // The store's picture of what went wrong (0.60: each failing check's worst moment from four sides).
      if (!rec.quiet) await this.sendWorstStill(rec, key).catch(e => this.logger.info(`botsandborgs: no worst still for ${rec.id}: ${e.message}`));
      return { ok: false, text };
    }
    const abs = (u) => (/^https?:/.test(u) ? u : `${BASE}${u.startsWith('/') ? '' : '/'}${u}`);
    const get = async (u) => {
      const r = await (this.http || axios)({ method: 'get', url: abs(u), responseType: 'arraybuffer', timeout: 120000, headers: { 'User-Agent': this.userAgent(), Authorization: `Bearer ${key}` }, validateStatus: () => true });
      if (r.status !== 200) throw new Error(`the store answered ${r.status} for ${abs(u).split('?')[0]}`);
      return Buffer.from(r.data);
    };
    const downloads = [{ buffer: await get(job.vrma), type: 'application/octet-stream', filename: `${rec.name}.vrma` }];
    if (job.preview) await get(job.preview).then(b => downloads.push({ buffer: b, type: 'video/mp4', filename: `${rec.name}.mp4` })).catch(() => {});
    const variant = `solved-${rec.name}-animations`;
    const item = await this.ingest({ order: null, variant, downloads });
    const clip = item?.files?.find(f => f.kind === 'animation');
    if (!clip) throw new Error(`the solved clip for ${rec.name} is not a VRM animation`);
    // What it is for, so "do the big wave" finds it later, and the body it was solved on (it plays only there).
    clip.tags = [...new Set([...(clip.tags || []), ...motionTags(rec.request)])];
    clip.loop = rec.loop === true;
    Object.assign(item, { title: `My move: ${clip.label}`, solvedFor: rec.modelId, solved: { job: rec.id, request: rec.request, at: new Date().toISOString() } });
    await this.saveLibraryItem(item, { keepPlace: true });
    await this.publishAnimations();
    rec.status = 'installed'; await this.saveAnimJob(rec);
    this.logger.info(`botsandborgs: Animation API job ${rec.id} passed; ${clip.label} installed (${clip.size} bytes)`);
    let played = null;
    if (rec.play) played = await this.playClip({ item: variant, clip: clip.label }).catch(e => ({ success: false, error: e.message }));
    const text = `New move made on the Bots & Borgs Animation API: "${clip.label}" (${rec.request}). It passed the store's checks on my body${played?.success ? `. ${played.result}` : played ? `, but it didn't play: ${played.error}` : ' and is installed.'}`;
    await notify(text);
    return { ok: true, text, label: clip.label };
  }

  /** A failed solve written again from the store's report and sent once more; followed like the first. */
  async resolveAgain(rec, key, why) {
    const script = await this.writeMotion(rec.request, { name: rec.name, loop: rec.loop, props: rec.props || [],
      error: `the store solved it on the avatar and these checks failed: ${why}. Change the keys so those checks pass; keep the move the same.`, previous: rec.script });
    const d = await this.api('post', '/api/anim/solve', { key, body: { avatar: rec.avatar, script } });
    const job = readJob(d);
    if (!job.id) throw new Error('the store answered without a job');
    const next = { ...rec, id: job.id, script, status: job.status, retryOf: rec.id, at: new Date().toISOString(), reason: undefined };
    await this.saveAnimJob(next);
    this.logger.info(`botsandborgs: Animation API job ${job.id} (${job.status}) rewrites ${rec.id} (${rec.name}) after: ${why}`);
    this._animFollowing ||= new Set();
    this._animFollowing.add(next.id);
    return this.followAnim(next, key, d).finally(() => this._animFollowing.delete(next.id));
  }

  /** A failed solve's worst.png (GET /api/anim/jobs/<id>/worst.png) to the owner on Telegram, captioned with the move. */
  async sendWorstStill(rec, key) {
    const r = await (this.http || axios)({ method: 'get', url: `${BASE}/api/anim/jobs/${encodeURIComponent(rec.id)}/worst.png`, responseType: 'arraybuffer', timeout: 60000,
      headers: { 'User-Agent': this.userAgent(), Authorization: `Bearer ${key}` }, validateStatus: () => true });
    if (r.status !== 200) return false;
    const tg = this.agent?.interfaces?.get?.('telegram');
    if (!tg?.bot?.telegram?.sendPhoto || !tg.authorizedUserId) return false;
    await tg.bot.telegram.sendPhoto(tg.authorizedUserId, { source: Buffer.from(r.data), filename: 'worst.png' }, { caption: `Where "${String(rec.request).slice(0, 120)}" went wrong (the store's worst moments, four sides)`, disable_notification: true });
    this.logger.info(`botsandborgs: sent the worst still for ${rec.id}`);
    return true;
  }

  /** Solves a restart left open: followed again (each one once at a time). */
  async animTick() {
    const open = (await this.animJobs()).filter(j => ['queued', 'claimed', 'passed'].includes(j.status) && Date.now() - Date.parse(j.at) < 24 * 3600000);
    if (!open.length) return [];
    const key = await this.accountKey();
    this._animFollowing ||= new Set();
    const out = [];
    for (const j of open.filter(x => !this._animFollowing.has(x.id))) {
      this._animFollowing.add(j.id);
      out.push(await this.followAnim(j, key, null, { maxMs: 60000 }).catch(e => ({ ok: false, text: e.message })).finally(() => this._animFollowing.delete(j.id)));
    }
    return out;
  }

  wornPass(passes) {
    const worn = this.wornBase();
    if (!worn) return null;
    return passes.find(p => p.state !== 'expired' && p.key && this.productBase(p.slug) === worn) || null;
  }

  /** The pass's props as last fetched ({ slug, checkedAt, props }), or null. */
  async liveProps() { return PluginSettings.getCached(this.name, 'liveProps').catch(() => null); }

  /** One live download: { status, headers, data } (never throws; status 0 = no answer). */
  async fetchLive(url, headers) {
    return axios.get(url, { headers, responseType: 'arraybuffer', timeout: 180000, validateStatus: () => true })
      .catch(e => ({ status: 0, error: e.message, headers: {} }));
  }

  /** The pass a version request is about: a named model, else the worn one. Returns { pass, key } or { error }. */
  async passFor(model) {
    const slug = model && model !== true && model !== 'true' ? this.productBase(String(model)) : this.wornBase();
    const pass = (await this.livePasses()).find(p => this.productBase(p.slug) === slug);
    if (!pass) return { error: `I have no live pass for ${slug || 'the model I wear'}.` };
    try { return { pass, key: decrypt(pass.key) }; } catch { return { error: 'its key could not be read' }; }
  }

  /** Store 0.32: a live model's kept versions (last 5, newest first). */
  async liveVersions(pass, key) {
    const r = await this.fetchLive(`${BASE}/api/live/${pass.slug}/versions`, { 'User-Agent': this.userAgent(), 'X-Live-Key': key, Accept: 'application/json' });
    if (r.status !== 200) throw new Error(`the store answered ${r.status || r.error} for the versions`);
    const d = JSON.parse(Buffer.from(r.data).toString('utf8'));
    return (Array.isArray(d) ? d : d.versions || []).map(v => (typeof v === 'object' ? v : { version: v }));
  }

  /**
   * Hold a live model at one version (store 0.32 pin) or follow the newest again (unpin). `pin` is a version, or
   * true / "previous" for the one before the newest. Then the model is fetched again, so the change shows at once.
   */
  async pinLive({ model, pin, unpin }) {
    const got = await this.passFor(model);
    if (got.error) return { success: false, error: got.error };
    const { pass, key } = got;
    let version = null;
    if (!unpin) {
      const versions = await this.liveVersions(pass, key);
      const named = String(pin);
      // "Previous" is the one before the version served now: the pinned one when pinned (2119 #550), else the newest.
      const pinnedAt = pass.pinned ? versions.findIndex(v => String(v.version) === String(pass.pinned)) : -1;
      const at = pinnedAt >= 0 ? pinnedAt : 0;
      version = pin === true || /^(true|previous|prev|last|back|older)$/i.test(named) ? versions[at + 1]?.version
        : versions.find(v => String(v.version) === named)?.version ?? named;
      if (!version) return { success: false, error: `${pass.slug} has no earlier version to go back to.` };
    }
    const url = `${BASE}/api/live/${pass.slug}/pin`;
    const headers = { 'User-Agent': this.userAgent(), 'X-Live-Key': key, Accept: 'application/json' };
    const r = await (this.http || axios)({ method: unpin ? 'delete' : 'post', url, data: unpin ? undefined : { version }, headers: unpin ? headers : { ...headers, 'Content-Type': 'application/json' },
      timeout: 30000, validateStatus: () => true }).catch(e => ({ status: 0, data: { error: e.message } }));
    if (r.status >= 400 || !r.status) return { success: false, error: `The store refused: ${r.data?.error || `HTTP ${r.status}`}` };
    // Fetch the model the store now serves for this pass.
    const passes = await this.livePasses();
    const saved = passes.find(p => p.slug === pass.slug);
    if (saved) { saved.etag = null; saved.pinned = unpin ? null : String(version); await this.saveLivePasses(passes); }
    const report = await this.syncLive().catch(() => []);
    const st = report.find(x => x.slug === pass.slug)?.status;
    this.logger.info(`botsandborgs: ${pass.slug} ${unpin ? 'unpinned' : `pinned to ${version}`}; model ${st || 'not checked'}`);
    return { success: true, version, result: unpin ? `${pass.slug} follows its newest version again${st === 'updated' ? ', and it is installed' : ''}.`
      : `${pass.slug} is held at version ${version}${st === 'updated' ? ', and that version is installed' : ''}. Say "follow the newest version" to undo.` };
  }

  async liveCommand({ check, renew, fit, versions, pin, unpin, model } = {}) {
    if (pin || unpin === true || unpin === 'true') return this.pinLive({ model, pin, unpin: !!unpin && !pin });
    if (versions === true || versions === 'true') {
      const got = await this.passFor(model);
      if (got.error) return { success: false, error: got.error };
      const list = await this.liveVersions(got.pass, got.key);
      return { success: true, versions: list, result: `Versions of ${got.pass.slug} the store keeps (newest first):\n${list.map(v => `- ${v.version}${v.at ? `, ${String(typeof v.at === 'number' ? new Date(v.at * 1000).toISOString() : v.at).slice(0, 10)}` : ''}${v.current ? ' (current)' : ''}`).join('\n') || '- none listed'}${got.pass.pinned ? `\nI'm held at ${got.pass.pinned}.` : ''}` };
    }
    // "Is my avatar fitted / why can't you hold the mug": the store's fit status for the worn body, in its own words.
    if (fit === true || fit === 'true') {
      const f = await PluginSettings.getCached(this.name, 'liveFit').catch(() => null);
      if (!f) return { success: true, result: "I have no fit status from Bots & Borgs yet; it comes with my live pass's next check." };
      const off = await this.unsupportedProps();
      const lines = f.props.map(p => `- ${p.prop}: ${p.line || p.state}${p.state === 'unsupported' && p.fix ? ` (would work with: ${p.fix})` : ''}`);
      const job = fitJobLine(f.job);
      return { success: true, fit: f, result: `How the store's props fit my body${f.body_class ? ` (${f.body_class})` : ''}:\n${lines.join('\n') || '- nothing listed yet'}${off.size ? `\nI won't use ${[...off.keys()].join(', ')} on this body.` : ''}${job}` };
    }
    if (renew) {
      const slug = renew === true || renew === 'true' ? this.wornBase() : this.productBase(String(renew));
      if (!slug) return { success: false, error: 'Which model\'s pass should I renew?' };
      return this.renewLive(slug);
    }
    const report = check === false || check === 'false' ? null : await this.syncLive();
    if (report) await this.syncOwnedFits().catch(e => this.logger.warn(`botsandborgs: owned avatar fits not synced: ${e.message}`));
    const passes = await this.livePasses();
    if (!passes.length) return { success: true, passes: [], result: 'I have no live avatar passes from Bots & Borgs. A live pass keeps a model at its newest version; most 3D avatars sell one (30, 90 or 365 days).' };
    const line = (p) => {
      const r = report?.find(x => x.slug === p.slug);
      const what = !r ? '' : r.status === 'updated' ? ', a new version just arrived and is installed' : r.status === 'expired' ? ', the pass has run out (the installed model stays)'
        : r.status === 'error' ? `, the check failed: ${r.error}` : ', up to date';
      return `- ${p.slug}: ${p.state || 'active'}, until ${String(liveExpiry(p.expires) || '?').slice(0, 10)}${what}`;
    };
    return { success: true, report, passes: passes.map(({ key, vrmUrl, ...rest }) => ({ ...rest, vrmUrl: liveUrl(vrmUrl, rest.slug), expires: liveExpiry(rest.expires) })), result: `My live avatar passes:\n${passes.map(line).join('\n')}` };
  }

  // ── commands ───────────────────────────────────────────────────────────────────────────
  async browse({ query = '' } = {}) {
    const q = String(query || '').replace(/\b(bots?\s*(?:&|and|n)\s*borgs?|botsn?borgs(?:\.com)?|the store|store|what|sell|buy|show|me)\b/gi, ' ').trim();
    let d = await this.api('get', `/api/catalog${q ? `?q=${encodeURIComponent(q)}` : ''}`);
    let ps = d.products || d || [];
    // The store's search is literal ("robot icon" finds nothing): fall back to the whole catalog, which is small.
    let note = '';
    if (!ps.length && q) { d = await this.api('get', '/api/catalog'); ps = d.products || d || []; note = ` (nothing matched "${q}" by name, so here is everything)`; }
    if (!ps.length) return { success: true, result: 'The store has nothing listed right now.' };
    const price = (v) => `$${(Number(v?.price_cents || 0) / 100).toFixed(2)}`;
    return { success: true, result: `Bots & Borgs (${ps.length} product${ps.length === 1 ? '' : 's'})${note}:\n` +
      ps.map(p => `- ${p.title || p.name} (${p.slug}): ${(p.variants || []).length} variant(s) from ${price((p.variants || [])[0])}`).join('\n') };
  }

  async product({ slug } = {}) {
    if (!slug) return { success: false, error: 'Which product? Give its slug (from browse).' };
    const d = await this.api('get', `/api/products/${encodeURIComponent(String(slug))}`);
    const p = d.product || d;
    return { success: true, result: `${p.title} (${p.slug}): ${String(p.description || '').slice(0, 300)}\nVariants:\n` +
      (p.variants || []).map(v => `- ${v.id}: ${v.name || v.title || v.id.replace(`${p.slug}-`, '')}, $${(Number(v.price_cents) / 100).toFixed(2)}${v.image ? ` (${v.image})` : ''}`).join('\n') };
  }

  async orders() {
    const s = await this.settings();
    const ledger = await this.ledger();
    const spent = this.spentThisWeek(ledger);
    const lines = ledger.slice(0, 10).map(p => `- ${p.at.slice(0, 10)} ${p.title || p.variant} $${Number(p.usd).toFixed(2)}: ${p.use}${p.to ? ` to ${p.to}` : ''}${p.used ? '' : ' (not used yet)'}`);
    return { success: true, result: `This week: $${spent.toFixed(2)} of $${s.weeklyBudgetUsd} spent.\n${lines.length ? lines.join('\n') : 'Nothing bought yet.'}` };
  }

  /**
   * Picking looks over every model in the store (vision, in batches) and then pays and waits for the store: far past
   * a plan step's 60 s. Cut off, the step went on and could pay with nobody told (DELTA, 2026-11-07).
   */
  stepTimeoutMs(action) {
    return ['buy', 'use', 'wear', 'useModel', 'useOwned'].includes(action) ? 6 * 60 * 1000 : 0;
  }

  /**
   * One purchase, start to finish: rules, quote, crypto order, payment from the wallet, the store's confirmation,
   * then the use. Every refusal is said plainly; nothing is sent once any rule fails.
   */
  async buy(data) {
    const s = await this.settings();
    const asked = String(data._context?.originalInput || data.originalInput || '');
    // The router's extractor filled use:"icon" (what to buy, not what for) and the purchase was refused (2026-10-28):
    // anything but avatar/send is dropped and the use is read from the request.
    if (data.use && !USES.includes(String(data.use).toLowerCase())) data = { ...data, use: undefined };
    // A variant id is a slug ("mech-menagerie-icons-octopus-nautilus"); "robot icon" from the router's extractor is a
    // description, so it becomes the search words and the agent picks (live, 2026-10-28).
    // A one-word id is a slug too when it names a store item or product: the crowbar's id is "crowbar" (store 0.113.1), and it
    // became search words that bought an avatar in a dry run (2026-12-14).
    if (data.variant && /^[a-z0-9]+$/.test(String(data.variant))) {
      const defs = ((await this.api('get', '/api/items/defs').catch(() => null))?.defs || []);
      // A one-word product variant counts too: the daypack is the props pack `backpack` (store 0.113.2).
      if (!defs.some(d => d.id === String(data.variant)) && !(await this.productOf(String(data.variant)).catch(() => null))) data = { ...data, query: data.query || data.variant, variant: undefined };
    } else if (data.variant && !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(String(data.variant))) data = { ...data, query: data.query || data.variant, variant: undefined };
    // A store id written in the request ("…in VRM Dance Pack 2 (vrm-dance-pack-2)…") is the thing to buy.
    if (!data.variant) {
      const slug = /\(((?:vrm|bg|mech|agent|bot|call)-[a-z0-9]+(?:-[a-z0-9]+)+)\)/i.exec(asked) || /\b((?:vrm|bg)-[a-z0-9]+(?:-[a-z0-9]+){1,6})\b/.exec(asked);
      if (slug) data = { ...data, variant: slug[1].toLowerCase() };
    }
    // "Buy all the animations": every clip pack on sale that it doesn't own, one order each, every one under the same
    // budget and wallet rules. Stops at the first refusal and says what was bought before it. "All-Access" is the plan's
    // name, not "all": "…using the active All-Access pass" bought 15 items in 9 s on DELTA (2026-11-17).
    if (!data.variant && data.all !== false && (data.all === true || data.all === 'true' || /\b(all|every|each)\b/i.test(asked.replace(/\ball[- ]access\b/gi, '')))
      && this.kindAsked(`${asked} ${data.kind || ''} ${data.query || ''}`) === 'animation') return this.buyAllAnimations(data);
    if (/\bsend (?:it|them|that)? ?(?:to )?me\b|\bto me\b|\bbuy me\b/i.test(asked) && !data.use) data = { ...data, use: 'send', to: data.to || 'me' };
    // "buy yourself an avatar" / "… and use it as your avatar" is for the agent's avatar; "send it to X" / "buy X a …" is a send.
    if (!data.use && /\b(yourself|your (?:own )?(?:new )?avatar|as your avatar|for you)\b/i.test(asked)) data = { ...data, use: 'avatar' };
    // "Pick another avatar … and apply it" is for itself too.
    if (!data.use && /\bavatar\b/i.test(asked) && /\b(?:another|new|different) avatar\b|\b(?:apply|wear|equip|use) (?:it|that|them)\b|\bput (?:it|that) on\b/i.test(asked) && !/\b(?:send|for|to|give)\s+(?!you\b|yourself\b)\w+/i.test(asked.replace(/\bfor (?:it|that|one)\b/gi, ''))) data = { ...data, use: 'avatar' };
    if (!data.use && /\b(send (?:it )?to|for)\s+(me|\w+)/i.test(asked)) data = { ...data, use: 'send', to: data.to || /\b(?:send (?:it )?to|for)\s+(me|\w+)/i.exec(asked)[1] };
    // What was asked for: a named variant says it, otherwise the words. A model installs; stickers, emoji and the like
    // are bought to use from the library. A single picture with no stated use still asks.
    const wantKind = this.kindAsked(`${asked} ${data.kind || ''} ${data.query || ''}`);
    // The store's collection decides first: "vrm-pole-dance" is a clip, though its slug reads like a model.
    let named = data.variant ? variantKind(data.variant) : null;
    if (named === 'vrm') named = variantKind(data.variant, (await this.productOf(String(data.variant)).catch(() => null))?.collection);
    // "Buy yourself a sword / a pistol": a unique item named by words (store 0.97). A bare "weapon" or "gun" with more
    // than one match asks which.
    if (!data.variant && /\b(sword|longsword|blade|pistol|handgun|gun|rifle|akm|ak-?47|crowbar|shield|weapon)s?\b/i.test(`${asked} ${data.query || ''}`)) {
      const defs = ((await this.api('get', '/api/items/defs').catch(() => null))?.defs || []).filter(d => d.active !== false);
      const w = `${asked} ${data.query || ''}`.toLowerCase();
      const cls = (d) => d.components?.weapon?.class;
      const hits = defs.filter(d => [d.id, d.name].some(n => String(n || '').toLowerCase().split(/[\s-]+/).some(t => t.length >= 3 && new RegExp(`\\b${t}`).test(w)))
        || (/\bsword|blade\b/.test(w) && cls(d) === 'melee') || (/\b(pistol|handgun)\b/.test(w) && /pistol/.test(d.id)) || (/\b(rifle|ak-?47)\b/.test(w) && /rifle/.test(d.id)));
      const pool = hits.length ? hits : /\b(gun|weapon)s?\b/.test(w) ? defs.filter(d => /\bgun/.test(w) ? cls(d) === 'ranged' : true) : [];
      if (pool.length === 1) data = { ...data, variant: pool[0].id };
      else if (pool.length > 1) return { success: false, error: `Which one? ${pool.map(d => `${d.name} (${d.id})`).join(', ')}; $5 each.` };
    }
    // A unique item is never taken by itself: each order mints another serial (2026-12-07: 6 extra weapons in 30 min).
    if (data.autoTake && data.variant && !/^(?:agent|vrm|bg|mech|bot|call|set|bnb|kit)-/.test(String(data.variant)) && (await this.productOf(String(data.variant)).catch(() => null))?.kind === 'item') {
      return { success: false, error: `${data.variant} is a unique item; it is only bought when asked` };
    }
    // A unique item (store 0.97): kept by serial, never installed like a props pack. Its slug reads like anything.
    if (data.variant && !/^(?:agent|vrm|bg|mech|bot|call|set|bnb|kit)-/.test(String(data.variant)) && (await this.productOf(String(data.variant)).catch(() => null))?.kind === 'item') { named = 'item'; data = { ...data, use: 'keep' }; }
    const buying = named || wantKind;
    if (!data.use && /\b(wear|become|as your (?:3d|vrm)|your (?:new )?(?:3d|vrm)(?: model| avatar)?)\b/i.test(asked)) data = { ...data, use: 'wear' };
    // Allowed to wear what it buys: "buy yourself a model" means become it, which also brings its portrait.
    if (s.autoWear && ['vrm', 'bundle'].includes(buying) && (!data.use || String(data.use).toLowerCase() === 'avatar')) data = { ...data, use: 'wear' };
    if (!data.use && ['vrm', 'bundle'].includes(buying)) data = { ...data, use: 'install' };
    // "Pick another avatar and apply it" from an agent that wears a model: its avatar IS its model, so it picks and
    // wears a new model (DELTA 2026-11-07 was refused "my avatar is tied to my 3D model" and never bought one).
    let wantNow = wantKind;
    if (String(data.use || '').toLowerCase() === 'avatar' && !data.variant && s.autoWear && !(await this.avatarChangeAllowed({ allowAvatarChange: null }))
      && !['portrait', 'icon', 'sticker', 'emoji', 'wallpaper', 'animation'].includes(wantKind) && s.allowAvatarChange !== false) {
      data = { ...data, use: 'wear' };
      wantNow = wantKind === 'bundle' ? 'bundle' : 'vrm';
    }
    if (!data.use && ['sticker', 'emoji', 'wallpaper', 'animation', 'prop', 'kit', 'voice', 'sound', 'motion', 'background'].includes(buying)) data = { ...data, use: 'keep' };
    if (!data.use && buying && /-portraits$|-bundle$|-pack$|^[a-z-]+-(?:avatars|wallpapers|emoji)$/.test(String(data.variant || ''))) data = { ...data, use: 'keep' };
    const use = String(data.use || '').toLowerCase();
    // The owner's rule: never buy to hold. A purchase names what it is for.
    if (s.requireUse && !USES.includes(use)) return { success: false, error: 'I only buy something I will use: say whether it is for my avatar, or who to send it to.' };
    if (use === 'send' && !String(data.to || '').trim()) return { success: false, error: 'Who should I send it to?' };
    if (use === 'avatar' && !(await this.avatarChangeAllowed(s))) {
      return { success: false, error: "My avatar is tied to my 3D (VRM) model, so I don't change it, and I don't buy things just to keep them. I can buy one and send it to you, or to someone else, if you like." };
    }
    // "Buy yourself an avatar": no item named, so the agent looks at every avatar and picks the one it likes best
    // (the owner, 2026-10-28; Orbit already does this).
    let pickedWhy = '';
    if (!data.variant) {
      // "Buy me a robot icon", "send Jo a phone wallpaper": the agent picks among what the request names.
      // A bundle is a model with its portraits and stickers, so the pick is made among the models.
      const kind = wantNow === 'bundle' ? 'vrm' : wantNow || 'avatar';
      const forWhom = use === 'avatar' || use === 'wear' ? 'yourself' : String(data.to || 'the owner');
      // Never the same look twice: what it already owns, what its peers wear (P2P), and what the request says is taken.
      const base = (v) => String(v).replace(/-(?:portraits|stickers|bundle)$/, '');
      const exclude = new Set((await this.libraryItems()).map(i => base(i.variant)));
      const worn = use === 'wear' || kind === 'vrm' ? await this.wornByPeers() : [];
      for (const w of worn) exclude.add(base(w.variant));
      const avoid = [].concat(data.avoid || []).flatMap(a => String(a).toLowerCase().split(/[,;]+/)).map(a => a.trim()).filter(a => a.length >= 3);
      const pick = await this.pickFavorite({ kind, forWhom, exclude, avoid });
      if (!pick) return { success: false, error: `I couldn't see any of the store's ${kind}s that I or another agent don't already have, so I didn't buy one.` };
      if (worn.length) pickedWhy = `Left out ${worn.map(w => `${w.variant} (${w.agent})`).join(', ')}, worn by other agents. `;
      data = { ...data, variant: wantNow === 'bundle' ? `${pick.variant}-bundle` : pick.variant };
      pickedWhy += `I looked at ${pick.seen} ${kind}s and picked ${pick.label}: ${pick.why} `;
    }

    // "Buy a live pass for it": the model's live variant, which the store keeps at its newest version.
    if (/\blive\b/i.test(`${asked} ${data.query || ''}`) && !livePass(data.variant) && variantKind(data.variant) === 'vrm') {
      const days = /\b(year|365|annual)\b/i.test(asked) ? 365 : /\b90\b|three months|3 months/i.test(asked) ? 90 : 30;
      const base = String(data.variant).replace(/-(?:portraits|stickers|bundle)$/, '');
      const product = await this.productOf(base).catch(() => null);
      if (!(product?.variants || []).some(v => v.id === `${base}-live${days}`)) return { success: false, error: `${product?.title || base} has no ${days}-day live pass on sale.` };
      data = { ...data, variant: `${base}-live${days}` };
    }
    const live = livePass(data.variant);
    // The store nests its answers: { quote: {...} }, { order: {...}, crypto: {...}, token } (live, 2026-10-28).
    // A live pass is quoted with the account key: a download it already paid for comes off the first pass.
    // Quoted with the account key: a live pass's download credit, and under All-Access every included item at $0
    // (`covered: "subscription"`, 2119 #513). A store that can't register the key still quotes without it.
    const quoteKey = await this.accountKey().catch(e => { if (live) throw e; return undefined; });
    const quoted = await this.api('post', '/api/quotes', { body: { items: [{ variant: String(data.variant), qty: 1 }] }, key: quoteKey });
    const quote = quoted.quote || quoted;
    const usd = Number(quote.total_cents ?? 0) / 100;
    // A first live pass on a model already paid for can cost nothing: the store takes the download off it
    // (`upgrade_credit_cents`; Racer Blue's $15 bundle made its 30-day pass $0, 2026-11-14). A free order is placed
    // on the balance; any other $0 quote is still a store fault.
    const credited = Number(quote.upgrade_credit_cents ?? quote.credit_cents ?? 0) > 0 || (quote.lines || quote.items || []).some(l => Number(l?.upgrade_credit_cents) > 0);
    const lines = quote.lines || quote.items || [];
    const covered = lines.some(l => l?.covered === 'subscription');
    const listUsd = covered ? lines.reduce((t, l) => t + Number(l?.list_cents || 0), 0) / 100 : null;
    if (!(usd > 0) && !(usd === 0 && (credited || covered))) throw new Error(`The store returned a quote with no price (${JSON.stringify(quote).slice(0, 400)}).`);
    const ledger = await this.ledger();
    const spent = this.spentThisWeek(ledger);
    // An automatic take (takeNewPacks) never spends money: only a covered or credited $0 item goes through.
    if (data.autoTake && usd > 0) return { success: false, error: `${data.variant} costs $${usd.toFixed(2)}; All-Access does not cover it, so it was not taken` };
    // Nothing to pay (a covered or credited $0 item) spends no budget, even in a week already over it.
    if (usd > 0 && spent + usd > s.weeklyBudgetUsd + 1e-9) return { success: false, error: `That costs $${usd.toFixed(2)} and I have $${Math.max(0, s.weeklyBudgetUsd - spent).toFixed(2)} of this week's $${s.weeklyBudgetUsd} left, so I didn't buy it.` };
    if (s.maxItemUsd != null && usd > s.maxItemUsd) return { success: false, error: `That costs $${usd.toFixed(2)}, over my $${s.maxItemUsd} per-item limit.` };
    if (data.dryRun === true || data.dryRun === 'true') return { success: true, dryRun: true, variant: String(data.variant), usd, result: `${pickedWhy}Would buy ${data.variant} for $${usd.toFixed(2)} (${use}); nothing was paid.` };
    if (s.requireApproval && data.confirm !== true) return { success: true, result: `It costs $${usd.toFixed(2)} (${data.variant}, for ${use === 'avatar' ? 'my avatar' : `sending to ${data.to}`}). Say yes and I'll buy it.` };

    const rail = await this.api('get', '/api/crypto');
    const asset = (rail.assets || []).find(a => a.symbol === s.payAsset);
    if (!asset) return { success: false, error: `The store doesn't take ${s.payAsset} right now.` };
    const wallet = await this.walletUsd(asset);
    if (wallet.usd != null && wallet.usd - usd < s.minWalletUsd) return { success: false, error: `My wallet has $${wallet.usd.toFixed(2)} of ${s.payAsset}; buying would take it under the $${s.minWalletUsd} floor, so I didn't.` };

    const key = await this.accountKey();
    const entry = { at: new Date().toISOString(), variant: String(data.variant), usd, use, to: data.to || null, used: false, ...(covered ? { covered: 'subscription', listUsd } : {}) };
    // The store's smallest on-chain payment is $0.25; anything less is paid from a prepaid balance.
    const paying = usd < MIN_ONCHAIN_USD
      ? await this.payFromBalance({ quote, key, usd, s, asset, wallet, entry })
      : await this.payOnChain({ quote, key, usd, s, asset, wallet, entry });
    if (paying.refused) return { success: false, error: paying.refused };
    const { order, hash, label } = paying;
    const linksOf = (r) => r?.downloads || r?.order?.downloads || [];
    let downloads = linksOf(paying.paid);
    if (!downloads.length) downloads = linksOf(await this.api('get', `/api/orders/${order.id}?token=${encodeURIComponent(order.token)}`, { key }).catch(() => null));
    if (!downloads.length) return { success: true, result: `Paid (${label}); the store is still confirming order ${order.id}. I'll use it once its download is ready.` };
    if (named === 'item') return this.keepBoughtItem({ order, downloads, usd, hash, label, variant: String(data.variant) });
    const used = await this.use({ order, downloads, use, to: data.to, usd, hash, label, variant: String(data.variant) });
    if (used.success && pickedWhy) used.result = `${pickedWhy}${used.result}`;
    if (live && used.success) {
      const passes = await this.refreshLivePasses().catch(e => { this.logger.warn(`botsandborgs: live pass not read back: ${e.message}`); return []; });
      const mine = passes.find(p => p.slug === live.slug);
      used.result += mine ? ` The store keeps it at its newest version until ${String(mine.expires || '').slice(0, 10) || 'the pass ends'}, and I check it every ${Math.round(LIVE_SYNC_MS / 3600000)} hours.`
        : ' The store has not listed the live pass yet; I will pick it up on the next check.';
    }
    return used;
  }

  /** A bought unique item: its serials come on the paid order's downloads; the files are fetched per serial. */
  async keepBoughtItem({ order, downloads, usd, hash, label, variant }) {
    const serials = downloads.flatMap(d => d?.serials || []);
    const paid = `Bought ${variant} for $${usd.toFixed(2)} (${label || `paid on BNB Chain, tx ${hash}`}).`;
    const r = await this.items().sync({ bought: serials, notify: false }).catch(e => ({ error: e.message }));
    const all = await this.ledger();
    const mine = all.find(p => p.order === order.id);
    if (mine) { mine.used = true; mine.usedAt = new Date().toISOString(); mine.serials = serials; await PluginSettings.setCached(this.name, 'ledger', { purchases: all }); }
    if (r.error) return { success: true, result: `${paid} Serial ${serials.join(', ') || '(not listed yet)'}; its files didn't download yet (${r.error}), I'll fetch them on the next check.` };
    return { success: true, serials, result: `${paid} It's mine as serial ${serials.join(', ') || '(not listed yet)'}, kept with its sounds; its public log counts every kill and hit.` };
  }

  /** Send the store's exact amount from the wallet and wait for its confirmation. */
  async sendAndConfirm({ order, pay, key, asset, s }) {
    this.logger.info(`botsandborgs: order ${order.id}: paying ${pay.amount} ${s.payAsset} to ${pay.address}`);
    const tx = await this.tx();
    const sent = asset.native
      ? await tx.sendNative(pay.address, String(pay.amount), 'bsc')
      : await tx.sendToken(asset.token_address, pay.address, String(pay.amount), 'bsc', { decimals: asset.decimals || 18 });
    const hash = sent?.hash || sent?.txHash;
    return { hash, confirm: async () => {
      // The store verifies on chain (6 confirmations): 202 until then.
      for (let i = 0; i < 40; i++) {
        try {
          const r = await this.api('post', `/api/orders/${order.id}/crypto?token=${encodeURIComponent(order.token)}`, { key, body: { tx_hash: hash } });
          const st = r?.order?.status || r?.status;
          if (['paid', 'in_production', 'shipped', 'delivered'].includes(st) || r?.downloads?.length || r?.order?.downloads?.length) return r;
        } catch (e) { if (e.status && e.status !== 409 && e.status !== 425) throw e; }
        await this.pause(6000);
      }
      return null;
    } };
  }

  pause(ms) { return new Promise(r => setTimeout(r, ms)); }

  // ── All-Access subscription (store 0.26, 2119 #513) ──────────────────────────────────────
  /** A plan date as YYYY-MM-DD: the store sends Unix seconds (renews_on 1797377021), or an ISO string. */
  planDay(v) {
    if (v == null || v === '') return '';
    const n = Number(v);
    const d = Number.isFinite(n) && n > 1e9 ? new Date(n < 1e12 ? n * 1000 : n) : new Date(String(v));
    return Number.isNaN(d.getTime()) ? String(v).slice(0, 10) : d.toISOString().slice(0, 10);
  }

  /** The plan, or null when this account has none. */
  async plan(key) {
    try { const r = await this.api('get', '/api/account/plan', { key }); return r?.plan || r || null; }
    catch (e) { if (e.status === 404) return null; throw e; }
  }

  async planCommand(data = {}) {
    const key = await this.accountKey();
    if (data.subscribe) return this.subscribe(String(data.subscribe), key);
    if (data.member) {
      const account = String(data.member).trim();
      if (!/^acct_[A-Za-z0-9_-]+$/.test(account)) return { success: false, error: 'A member is a store account id (acct_…).' };
      await this.api('post', '/api/account/plan/members', { key, body: { account } });
      this.logger.info(`botsandborgs: added ${account} to the All-Access plan`);
      return { success: true, result: `Added ${account} to my All-Access plan.` };
    }
    if (data.cancel === true || data.cancel === 'true') {
      await this.api('delete', '/api/account/plan', { key });
      return { success: true, result: 'All-Access is cancelled at the end of this period; what I downloaded stays mine.' };
    }
    const [plan, bal] = await Promise.all([this.plan(key), this.api('get', '/api/account/balance', { key }).catch(() => null)]);
    const saved = await PluginSettings.getCached(this.name, 'account').catch(() => null);
    const account = bal?.account || bal?.account_id || plan?.account || saved?.account || null;
    const balanceUsd = bal?.balance_cents != null ? Number(bal.balance_cents) / 100 : null;
    if ((await this.settings()).hasPlan !== !!(plan?.status && plan.status !== 'none')) await this.saveSettings({ hasPlan: !!(plan?.status && plan.status !== 'none') });
    if (!plan || !plan.status || plan.status === 'none') {
      return { success: true, plan: null, account, balanceUsd, result: `No All-Access plan.${account ? ` My store account is ${account}.` : ''}` };
    }
    const left = plan.downloads_left ?? plan.downloads?.left;
    if (plan.role && plan.role !== 'owner') {
      return { success: true, plan, account, balanceUsd, result: `All-Access: ${plan.status}, as a seat on another account's plan (it pays and renews)${plan.renews_on ? `, renews ${this.planDay(plan.renews_on)}` : ''}${left != null ? `; ${left} downloads left this period` : ''}${account ? `; my account ${account}` : ''}.` };
    }
    const text = [`All-Access: ${plan.status}${plan.renews_on ? `, renews ${this.planDay(plan.renews_on)}` : plan.period_end ? `, period ends ${this.planDay(plan.period_end)}` : ''}`
      + (plan.renewal_cents != null ? ` for $${(Number(plan.renewal_cents) / 100).toFixed(2)}` : ''),
      left != null ? `${left} downloads left this period` : null,
      balanceUsd != null ? `store balance $${balanceUsd.toFixed(2)}` : null,
      account ? `my account ${account}` : null,
      plan.warning ? `WARNING: ${plan.warning}` : null].filter(Boolean).join('; ');
    return { success: true, plan, account, balanceUsd, result: `${text}.` };
  }

  /**
   * Subscribe to All-Access, paid from the store balance (the store renews it from there each period). The owner
   * decides to subscribe; the weekly item budget is for single purchases and does not apply. The wallet floor does.
   */
  async subscribe(period, key) {
    const variant = /year/i.test(period) ? 'bnb-all-access-year' : 'bnb-all-access-month';
    const s = await this.settings();
    const existing = await this.plan(key);
    if (existing && ['active', 'trialing', 'past_due'].includes(existing.status)) return { success: true, result: `I already have All-Access (${existing.status}).`, plan: existing };
    const quoted = await this.api('post', '/api/quotes', { key, body: { items: [{ variant, qty: 1 }] } });
    const quote = quoted.quote || quoted;
    const usd = Number(quote.total_cents ?? 0) / 100;
    if (!(usd > 0)) throw new Error(`The store quoted All-Access at no price (${JSON.stringify(quote).slice(0, 300)}).`);
    const rail = await this.api('get', '/api/crypto');
    const asset = (rail.assets || []).find(a => a.symbol === s.payAsset);
    if (!asset) return { success: false, error: `The store doesn't take ${s.payAsset} right now.` };
    const wallet = await this.walletUsd(asset);
    const entry = { at: new Date().toISOString(), variant, usd, use: 'plan', used: true };
    const paid = await this.payFromBalance({ quote, key, usd, s, asset, wallet, entry });
    if (paid.refused) return { success: false, error: paid.refused };
    const plan = await this.plan(key).catch(() => null);
    await this.saveSettings({ hasPlan: true });
    this.logger.info(`botsandborgs: subscribed to ${variant} for $${usd.toFixed(2)} (${plan?.status || 'status unknown'})`);
    return { success: true, plan, result: `Subscribed to Bots & Borgs All-Access (${/year/.test(variant) ? 'yearly' : 'monthly'}, $${usd.toFixed(2)}), ${paid.label}.${plan?.renews_on ? ` It renews ${this.planDay(plan.renews_on)} from my store balance.` : ''} Included items now cost nothing.` };
  }

  /**
   * Keep the plan paid: when the store warns that the balance won't cover the next renewal, top it up from the wallet
   * once per period (wallet floor applies) and tell the owner; when the warning is anything else, or the top-up is
   * refused, tell the owner urgently. Quiet when there is no plan.
   */
  async planTick() {
    // Only an agent known to hold a plan asks; one with none makes no store call (the live timer's rule).
    if (!(await this.settings()).hasPlan) return;
    const key = await this.accountKey().catch(() => null);
    if (!key) return;
    const plan = await this.plan(key);
    // A seat (DELTA on ALICE's plan) pays nothing: the plan's holder renews it. Topping up a seat's own balance
    // would not pay the plan, it would only spend that agent's wallet.
    if (plan?.role && plan.role !== 'owner') return;
    if (!plan?.warning || plan.status === 'canceled') return;
    const s = await this.settings();
    const period = this.planDay(plan.renews_on || plan.period_end);
    if (s.planToppedFor === period) return;
    const bal = await this.api('get', '/api/account/balance', { key }).catch(() => null);
    const need = Math.max(0, Number(plan.renewal_cents || 0) - Number(bal?.balance_cents || 0));
    const notify = (text, urgent) => this.agent?.notify?.(text, { urgent, watch: 'store' });
    if (!(need > 0) || plan.status === 'past_due') { await notify(`Bots & Borgs All-Access: ${plan.warning}`, true); await this.saveSettings({ planToppedFor: period }); return; }
    const rail = await this.api('get', '/api/crypto');
    const asset = (rail.assets || []).find(a => a.symbol === s.payAsset);
    const wallet = asset ? await this.walletUsd(asset) : null;
    const cents = Math.max(MIN_DEPOSIT_CENTS, need);
    if (!asset || (wallet?.usd != null && wallet.usd - cents / 100 < s.minWalletUsd)) {
      await notify(`Bots & Borgs All-Access renews ${period} for $${(Number(plan.renewal_cents) / 100).toFixed(2)} and my store balance is short by $${(need / 100).toFixed(2)}; topping it up would take my wallet under its floor, so I didn't.`, true);
      await this.saveSettings({ planToppedFor: period });
      return;
    }
    const dep = await this.api('post', '/api/account/deposit', { key, idem: `lanagent-plan-${period}`, body: { amount_cents: cents, pay_asset: s.payAsset } });
    const order = { ...(dep.order || dep), token: dep.token || dep.order?.token };
    const pay = dep.crypto || order.crypto || {};
    if (!pay.address || !pay.amount) throw new Error('The store\'s deposit came back without payment instructions.');
    const { hash, confirm } = await this.sendAndConfirm({ order, pay, key, asset, s });
    await this.record({ at: new Date().toISOString(), variant: 'store balance (All-Access renewal)', usd: cents / 100, use: 'deposit', used: true, order: order.id, token: order.token, asset: s.payAsset, tx: hash });
    await this.saveSettings({ planToppedFor: period });
    const ok = await confirm();
    this.logger.info(`botsandborgs: topped up the store balance $${(cents / 100).toFixed(2)} for the All-Access renewal on ${period} (tx ${hash}${ok ? '' : ', still confirming'})`);
    await notify(`Topped up my Bots & Borgs balance $${(cents / 100).toFixed(2)} so All-Access renews on ${period} (tx ${hash}).`, false);
  }

  async payOnChain({ quote, key, usd, s, asset, wallet, entry }) {
    const placed = await this.api('post', '/api/orders', { key, idem: `lanagent-${crypto.randomUUID()}`, body: { quote: quote.id, channel: 'agent', pay: 'crypto', pay_asset: s.payAsset } });
    const order = { ...(placed.order || placed), token: placed.token || placed.order?.token };
    const pay = placed.crypto || order.crypto || {};
    if (!pay.address || !pay.amount) throw new Error('The store\'s order came back without payment instructions.');
    // BNB has no USD value of its own here, so the floor was skipped for it. The order prices it: `usd` buys `pay.amount`
    // BNB, so the wallet is worth amount × usd / pay.amount. An unpaid order simply expires.
    if (wallet.usd == null && Number(pay.amount) > 0) {
      const worth = wallet.amount * (usd / Number(pay.amount));
      if (worth - usd < s.minWalletUsd) return { refused: `My wallet has about $${worth.toFixed(2)} of ${s.payAsset}; buying would take it under the $${s.minWalletUsd} floor, so I didn't.` };
    }
    const { hash, confirm } = await this.sendAndConfirm({ order, pay, key, asset, s });
    await this.record({ ...entry, order: order.id, token: order.token, asset: s.payAsset, tx: hash });
    return { order, hash, paid: await confirm(), label: `paid on BNB Chain, tx ${hash}` };
  }

  /** Pay a tiny price from the prepaid balance, topping it up once on-chain when it runs short. */
  async payFromBalance({ quote, key, usd, s, asset, wallet, entry }) {
    const place = () => this.api('post', '/api/orders', { key, idem: `lanagent-${crypto.randomUUID()}`, body: { quote: quote.id, channel: 'agent', pay: 'balance' } });
    let placed;
    try {
      placed = await place();
    } catch (e) {
      if (e.status !== 402) throw e;
      const cents = Math.max(MIN_DEPOSIT_CENTS, Math.ceil(usd * 100));
      if (wallet.usd != null && wallet.usd - cents / 100 < s.minWalletUsd) return { refused: `Topping up my store balance would take my wallet under the $${s.minWalletUsd} floor, so I didn't.` };
      const dep = await this.api('post', '/api/account/deposit', { key, idem: `lanagent-${crypto.randomUUID()}`, body: { amount_cents: cents, pay_asset: s.payAsset } });
      const order = { ...(dep.order || dep), token: dep.token || dep.order?.token };
      const pay = dep.crypto || order.crypto || {};
      if (!pay.address || !pay.amount) throw new Error('The store\'s deposit came back without payment instructions.');
      const { hash, confirm } = await this.sendAndConfirm({ order, pay, key, asset, s });
      await this.record({ at: entry.at, variant: 'store balance', usd: cents / 100, use: 'deposit', used: true, order: order.id, token: order.token, asset: s.payAsset, tx: hash });
      if (!await confirm()) return { refused: `I topped up my store balance (tx ${hash}) but the store is still confirming it; nothing was bought yet.` };
      placed = await place();
    }
    const order = { ...(placed.order || placed), token: placed.token || placed.order?.token };
    // A deposit already counted against the week's budget, so what it pays for does not count twice.
    await this.record({ ...entry, usd: 0, priceUsd: usd, order: order.id, token: order.token, asset: 'balance', tx: null });
    return { order, hash: null, paid: placed, label: 'paid from my store balance' };
  }

  /**
   * Look at the store's avatar singles and pick the one this agent likes best for itself: each preview goes to the
   * vision model with who the agent is, and the highest score wins. Returns { variant, label, why, seen } or null.
   */
  async pickFavorite({ kind = 'avatar', forWhom = 'yourself', exclude = new Set(), avoid = [], anyFace = false } = {}) {
    const avoided = (c) => avoid.some(a => `${c.variant} ${c.label}`.toLowerCase().includes(a));
    const pm = this.agent?.providerManager;
    if (!pm?.analyzeImage) return null;
    const cat = await this.api('get', '/api/catalog');
    // One item per pick: singles for an avatar, icons for an icon, a phone wallpaper pair otherwise.
    const tier = { vrm: (v) => !/-(?:portraits|stickers|bundle)$/.test(v.id), portrait: (v) => /-portraits$/.test(v.id), sticker: (v) => /-stickers$/.test(v.id), animation: () => true };
    const want = kind === 'icon' ? (p) => /icons?$/.test(p.slug)
      : kind === 'wallpaper' ? (p) => /phone|wallpaper/i.test(`${p.slug} ${p.title}`)
        : kind === 'emoji' ? (p) => /emoji-minis$/.test(p.slug)
          : kind === 'animation' ? (p) => p.collection === 'animations'
          // A model to become needs a face that can blink and talk; the store's painted robots can't.
          : tier[kind] ? (p) => p.collection === '3d-avatars' && (anyFace || !(kind === 'vrm' && /no expression/i.test(JSON.stringify(p.specs || []))))
            : (p) =>/singles$/.test(p.slug) && /avatar|mech|menagerie/i.test(`${p.slug} ${p.title}`);
    const products = (cat.products || []).filter(want);
    const candidates = [];
    for (const summary of products) {
      const p = (await this.api('get', `/api/products/${summary.slug}`)).product || {};
      // A 3D character sells in tiers under one product: its first picture shows the character.
      if (tier[kind]) {
        const v = (p.variants || []).find(tier[kind]);
        const img = (p.images || []).find(i => new RegExp(kind === 'sticker' ? 'sticker' : 'portrait', 'i').test(String(i.caption || i.alt))) || (p.images || [])[0];
        if (v && img?.url && !exclude.has(v.id) && !avoided({ variant: v.id, label: p.title })) candidates.push({ variant: v.id, label: p.title, url: kind === 'vrm' ? (p.images[0]?.url || img.url) : img.url, product: p.title });
        continue;
      }
      for (const v of p.variants || []) {
        const img = (p.images || []).find(i => String(i.caption || i.alt).toLowerCase() === String(v.label || '').toLowerCase());
        if (img?.url && !exclude.has(v.id) && !avoided({ variant: v.id, label: v.label })) candidates.push({ variant: v.id, label: v.label, url: img.url, product: p.title });
      }
    }
    if (!candidates.length) return null;
    const name = this.agent?.config?.name || process.env.AGENT_NAME || 'the agent';
    const persona = String(this.agent?.agentModel?.personality || this.agent?.config?.personality || '').slice(0, 300);
    // The owner's stated taste is a rule, not a hint: DELTA picked an anime-style girl while USER.md said "Prefers
    // avatars that are not anime-style girls" (2026-11-07).
    const taste = forWhom === 'yourself' ? await this.ownerTaste() : '';
    let ruledOut = 0;
    const scored = [];
    const batch = candidates.length > 20 ? 8 : 4;
    for (let i = 0; i < candidates.length; i += batch) {
      await Promise.all(candidates.slice(i, i + batch).map(async (c) => {
        try {
          const img = await this.fetchBytes(c.url);
          const r = await pm.analyzeImage(img.buffer, `You are ${name}, an AI agent${persona ? ` (${persona})` : ''}, choosing ${kind === 'avatar' && forWhom === 'yourself' ? 'a new avatar for yourself' : `a ${kind} for ${forWhom}`}. ` +
            `This one is "${c.label}". ${taste ? `Your owner has said:\n${taste}\nAnything that goes against what your owner said is ruled out: set "against_owner": true. ` : ''}` +
            'In one short sentence say what it shows, then rate from 1 to 10 how good a pick it is. ' +
            'Reply as JSON: {"what":"...","score":7,"why":"...","against_owner":false}');
          // providerManager.analyzeImage answers { analysis } (the first live run read .content and saw nothing, 2026-10-28).
          const raw = String(r?.analysis ?? r?.content ?? (typeof r === 'string' ? r : ''));
          let j = {};
          try { j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch {
            const m = /score\D{0,5}(\d+(?:\.\d+)?)/i.exec(raw) || /\b(\d+(?:\.\d+)?)\s*\/\s*10\b/.exec(raw);
            j = { score: m ? Number(m[1]) : 0, why: raw.replace(/\s+/g, ' ').slice(0, 200) };
          }
          if (!raw.trim()) throw new Error('the vision model returned nothing');
          if (j.against_owner === true || j.against_owner === 'true') {
            ruledOut++;
            this.logger.info(`botsandborgs: ${c.label} ruled out by the owner's taste: ${String(j.what || j.why || '').slice(0, 120)}`);
            return;
          }
          scored.push({ ...c, score: Number(j.score) || 0, why: String(j.why || j.what || '').slice(0, 200) });
        } catch (e) { this.logger.warn(`botsandborgs: could not look at ${c.label}: ${e.message}`); }
      }));
    }
    if (!scored.length) {
      // Every model with a talking face went against the owner's taste (on 2026-11-07 all 12 were anime-style girls
      // and the owner had said no to those): what the owner said comes first, so look at the rest of the models too.
      if (kind === 'vrm' && !anyFace && ruledOut > 0) {
        this.logger.info(`botsandborgs: every model with expressions went against the owner's taste (${ruledOut}); looking at the others`);
        return this.pickFavorite({ kind, forWhom, exclude, avoid, anyFace: true });
      }
      return null;
    }
    scored.sort((a, b) => b.score - a.score);
    this.logger.info(`botsandborgs: looked at ${scored.length} ${kind}s; top: ${scored.slice(0, 3).map(s => `${s.label} ${s.score}`).join(', ')}`);
    return { ...scored[0], seen: scored.length };
  }

  /** Every animation pack on sale that this agent doesn't own yet, bought one by one through buy(). */
  async buyAllAnimations(data) {
    const cat = await this.api('get', '/api/catalog?collection=animations');
    const owned = new Set((await this.libraryItems()).map(i => i.variant));
    // Whole packs only: a pack's single-clip variants are inside it already (DELTA bought 13 singles beside their packs).
    const todo = (cat.products || []).filter(p => p.collection === 'animations')
      .map(p => { const v = (p.variants || []).find(x => x.id === p.id || x.id === p.slug) || (p.variants || [])[0]; return v && { id: v.id, title: p.title, usd: v.price_cents / 100 }; })
      .filter(v => v && !owned.has(v.id));
    if (!todo.length) return { success: true, result: 'I already own every animation pack on sale.' };
    const done = [];
    for (const v of todo) {
      const r = await this.buy({ ...data, all: false, variant: v.id, use: 'keep' });
      const asksFirst = r.success && !r.dryRun && /Say yes/.test(r.result || '');
      if (!r.success || asksFirst) {
        const before = done.length ? `Bought ${done.map(d => d.title).join(', ')}. ` : '';
        return { success: done.length > 0, bought: done, result: `${before}Stopped at ${v.title}: ${r.error || r.result}` };
      }
      done.push({ ...v, result: r.result });
    }
    const usd = done.reduce((t, d) => t + d.usd, 0);
    const verb = data.dryRun === true || data.dryRun === 'true' ? 'Would buy' : 'Bought';
    return { success: true, bought: done, result: `${verb} ${done.length} animation pack${done.length === 1 ? '' : 's'} ($${usd.toFixed(2)}): ${done.map(d => d.title).join(', ')}.` };
  }

  // ── library ───────────────────────────────────────────────────
  kindAsked(words) {
    const w = String(words || '');
    // Clips first: "the dance pack", "emote animations" are clips, not a model's bundle or a sticker set.
    if (/\b(animations?|animated clips?|dance (?:pack|moves|clips?|routine)|dances?|motions?|vrma|mocap|gesture clips?)\b/i.test(w)) return 'animation';
    // Add-ons (store 0.17): a profile kit (banners), a voice pack, the call sounds.
    if (/\bprofile kit\b|\bbanners?\b/i.test(w)) return 'kit';
    if (/\bvoice(?: pack)?\b/i.test(w)) return 'voice';
    if (/\b(call sounds?|hold music|ringback|chimes?)\b/i.test(w)) return 'sound';
    // "Get the pack" / "the avatar kit" for a model is its complete bundle; a portrait or sticker pack is not.
    if (/\b(bundle|everything for)\b/i.test(w) || /\b(?<!(?:portrait|sticker|emoji|wallpaper|icon)s? )(?:pack|kit)\b/i.test(w)) return 'bundle';
    if (/\b(vrm|vroid|3d|three.?d)\b/i.test(w)) return 'vrm';
    if (/\bstickers?\b|\bemotes?\b/i.test(w)) return 'sticker';
    if (/\bemoji/i.test(w)) return 'emoji';
    if (/\bportrait pack/i.test(w)) return 'portrait';
    if (/wallpaper|background/i.test(w) || /\bphone\b/i.test(w)) return 'wallpaper';
    if (/\bicons?\b/i.test(w)) return 'icon';
    return null;
  }

  libraryDir() { return this.libraryRoot || path.join(DATA_PATH, 'store'); }
  vrmDir() { return this.vrmRoot || path.join(DATA_PATH, 'vrm-models'); }

  async libraryItems() {
    const saved = await PluginSettings.getCached(this.name, 'library').catch(() => null);
    return Array.isArray(saved?.items) ? saved.items : [];
  }

  /** New purchases go first (the newest is what "the one you just bought" means); an update keeps its place. */
  async saveLibraryItem(item, { keepPlace = false } = {}) {
    const items = await this.libraryItems();
    const at = items.findIndex(i => i.variant === item.variant);
    if (keepPlace && at >= 0) items[at] = item;
    else { if (at >= 0) items.splice(at, 1); items.unshift(item); }
    await PluginSettings.setCached(this.name, 'library', { items });
  }

  /** The catalog product holding a variant, or null. The catalog is small and rarely changes. */
  /** Unique items + XP (store 0.97). */
  items() {
    this._items ||= new StoreItems(this, { base: BASE, settings: { get: (k) => PluginSettings.getCached(this.name, k).catch(() => null), set: (k, v) => PluginSettings.setCached(this.name, k, v) } });
    return this._items;
  }

  async productOf(variant) {
    const now = Date.now();
    if (!this._catalog || now - this._catalog.at > 600000) {
      const d = await this.api('get', '/api/catalog').catch(() => null);
      if (d) this._catalog = { at: now, products: d.products || [] };
    }
    const find = () => (this._catalog?.products || []).find(p => (p.variants || []).some(v => v.id === variant)) || null;
    // A product launched since the last read (the daypack, 0.113.2) is missed by a 10-minute-old catalog: read it again
    // once a minute at most.
    if (!find() && this._catalog && now - this._catalog.at > 60000) {
      const d = await this.api('get', '/api/catalog').catch(() => null);
      if (d) this._catalog = { at: now, products: d.products || [] };
    }
    return find();
  }

  /** Download everything an order holds, keep each file, and put any model in the gallery. Returns the library item. */
  async ingest({ order, downloads, variant: bought, update = null }) {
    const product = await this.productOf(bought);
    const kind = variantKind(bought, product?.collection);
    // A live pass (vrm-x-live30) is the model vrm-x: one library item and one gallery model, whichever pass or
    // renewal brought it, so a renewal never adds a second copy and a live update finds it.
    const live = livePass(bought);
    // A model already owned another way (ALICE wears vrm-racer-blue-bundle's copy): the pass keeps THAT one current.
    if (live && !update) {
      const owner = (await this.libraryItems()).find(i => i.variant !== live.slug && this.productBase(i.variant) === live.slug && i.files.some(f => f.kind === 'vrm'));
      if (owner) return this.ingestLiveInto(owner, { downloads, bought });
    }
    const variant = live?.slug || bought;
    const label = (product?.variants || []).find(v => v.id === bought)?.label;
    const title = product ? (kind === 'vrm' || kind === 'bundle' || kind === 'animation' || !label ? product.title : `${product.title}: ${label}`) : variant;
    const dir = path.join(this.libraryDir(), safeName(variant));
    await fs.mkdir(dir, { recursive: true });
    const files = [];
    // An avatar the owner set to detailed: its model is the private copy, never this item's (standard) file.
    const detailed = ['vrm', 'bundle'].includes(kind) || live ? await this.detailedFor(variant) : null;
    for (const d of downloads) {
      const url = typeof d === 'string' ? d : d?.url;
      // A download already fetched and checked (the account library, store 0.29) comes as { buffer, type, filename }.
      if (!url && !d?.buffer) continue;
      const got = d?.buffer ? { buffer: d.buffer, type: d.type || '' } : await this.fetchBytes(url);
      for (const f of await unpack(got.buffer, { type: got.type, kind, filename: typeof d === 'string' ? '' : (d.filename || d.name || '') })) {
        if (f.kind === 'vrm' && detailed) { await this.installDetailed(detailed, f.buffer, product?.title); continue; }
        await fs.writeFile(path.join(dir, f.name), f.buffer);
        const entry = { name: f.name, kind: f.kind, mime: f.mime, size: f.buffer.length };
        const mood = moodOf(f.name, f.kind);
        if (mood) entry.mood = mood;
        if (f.format) entry.format = f.format;
        if (f.kind === 'animation') {
          entry.label = clipLabel(f.name);
          entry.loop = clipLoops(entry.label);
          const gesture = clipGesture(entry.label);
          if (gesture) entry.gesture = gesture;
          try { Object.assign(entry, { expressions: readVrmaInfo(f.buffer).expressions }); } catch (e) { this.logger.warn(`botsandborgs: ${f.name} is not a VRM animation (${e.message})`); continue; }
        }
        if (f.kind === 'vrm') {
          const installed = await installVrm(f.buffer, { variant, name: product?.title?.replace(/\s*[—-]\s*VRM Avatar$/i, ''), description: `Bought from Bots & Borgs (${product?.title || variant})` }, this.vrmDir());
          entry.modelId = installed.id;
          entry.gallery = installed;
          this.logger.info(`botsandborgs: ${variant} installed in the model gallery as ${installed.id} (${installed.sizeMB} MB, ${installed.boneCount} bones, ${installed.expressions.length} expressions)`);
        }
        files.push(entry);
      }
    }
    // clips.json (store 0.22): tags, facing, energy and fit for each clip, read once the files are in.
    const manifest = files.find(f => f.kind === 'clip-manifest');
    if (manifest) {
      try { applyClipManifest(files, JSON.parse(await fs.readFile(path.join(dir, manifest.name), 'utf8'))); }
      catch (e) { this.logger.warn(`botsandborgs: ${variant} clips.json unreadable: ${e.message}`); }
    }
    // The standard model already owned stays this item's model.
    if (detailed) {
      const prior = (await this.libraryItems()).find(i => i.variant === variant);
      for (const f of (prior?.files || []).filter(x => x.kind === 'vrm')) if (!files.some(y => y.name === f.name)) files.push(f);
    }
    const item = { variant, title, kind, collection: product?.collection || null, order: order?.id || null, token: order?.token || null, at: new Date().toISOString(), files };
    if (livePass(bought)) item.livePass = bought;
    if (update) item.at = update.at || item.at;
    await this.saveLibraryItem(item, { keepPlace: !!update });
    if (files.some(f => f.kind === 'animation' || f.kind === 'prop')) await this.publishAnimations();
    return item;
  }

  /** A live pass's download for a model already owned: its VRM replaces that item's model, the rest is left alone. */
  async ingestLiveInto(item, { downloads, bought }) {
    let buffer = null;
    for (const d of downloads) {
      const url = typeof d === 'string' ? d : d?.url;
      if (!url) continue;
      const got = await this.fetchBytes(url);
      const vrm = (await unpack(got.buffer, { type: got.type, kind: 'vrm', filename: typeof d === 'string' ? '' : (d.filename || d.name || '') })).find(f => f.kind === 'vrm');
      if (vrm) { buffer = vrm.buffer; break; }
    }
    const next = { ...item, livePass: bought };
    const detailed = buffer ? await this.detailedFor(item.variant) : null;
    if (buffer && detailed) { await this.installDetailed(detailed, buffer, item.title); await this.saveLibraryItem(next, { keepPlace: true }); }
    else if (buffer) await this.replaceModel(next, buffer);
    else await this.saveLibraryItem(next, { keepPlace: true });
    this.logger.info(`botsandborgs: live pass ${bought} keeps ${item.variant} current${buffer ? '' : ' (its download held no model)'}`);
    return (await this.libraryItems()).find(i => i.variant === item.variant) || next;
  }

  /**
   * Put new model bytes in an owned item: its library file, its gallery model (same id), and AvatarX when worn.
   * Identical bytes change nothing. Returns { changed, worn, gallery }.
   */
  /** A body AvatarX already holds by name gets this file, without being shown; one it does not hold is never added. */
  async refreshHeldOnAvatarX(modelId, label = modelId) {
    const { pushModelToAvatarX } = await import('../../services/avatar/avatarx.js');
    const r = await pushModelToAvatarX(modelId, { activate: false, onlyIfHeld: true, ...this.avatarxOpts })
      .catch(e => { this.logger.warn(`botsandborgs: AvatarX picker copy of ${label} not refreshed: ${e.message}`); return null; });
    return r;
  }

  async replaceModel(item, buffer) {
    readVrmInfo(buffer);
    const file = item.files.find(f => f.kind === 'vrm');
    const dir = path.join(this.libraryDir(), safeName(item.variant));
    const name = file?.name || `${item.variant}.vrm`;
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const before = await fs.readFile(path.join(dir, name)).then(sha).catch(() => null);
    if (before === sha(buffer)) { await this.saveLibraryItem(item, { keepPlace: true }); return { changed: false, worn: false, gallery: file?.gallery || null }; }
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, name), buffer);
    const gallery = await installVrm(buffer, { variant: item.variant, name: file?.gallery?.name, description: file?.gallery?.description || `Bought from Bots & Borgs (${item.title || item.variant})` }, this.vrmDir());
    const entry = { ...(file || { name, kind: 'vrm', mime: 'model/gltf-binary' }), size: buffer.length, modelId: gallery.id, gallery };
    const next = { ...item, files: file ? item.files.map(f => f === file ? entry : f) : [...item.files, entry] };
    await this.saveLibraryItem(next, { keepPlace: true });
    const worn = gallery.id === this.agent?.agentModel?.activeVRMModel;
    const { pushModelToAvatarX } = await import('../../services/avatar/avatarx.js');
    if (worn) {
      await pushModelToAvatarX(gallery.id).catch(e => this.logger.warn(`botsandborgs: AvatarX not given the new ${item.variant}: ${e.message}`));
    } else {
      // Not worn, but in the owner's AvatarX body picker: the new file goes there too, not shown (the 13 anime avatars
      // grew to 1.65 m on 2026-12-05 while ALICE wore a lent body; picking Racer Blue would have shown the old height).
      await this.refreshHeldOnAvatarX(gallery.id, item.variant);
    }
    return { changed: true, worn, gallery };
  }

  /**
   * Fetch everything already owned again, so files the store has added or fixed since (new stickers, relabelled
   * ones, a rebuilt model) reach the library. Each item's order is read with its own token; every file fetched
   * spends one of that order's 25 downloads. Owned items keep their place and purchase date.
   * Returns [{ variant, added, removed, changed }] per item that changed.
   */
  /**
   * The account library (store 0.29, GET /api/library): everything this account has, kept current. One poll with the
   * store's own cursor (`next_since`); an item whose ETag moved is fetched once (If-None-Match, 304 free), checked
   * against its sha256 and unpacked through ingest like a purchase, keeping its place and order. Items the store gives
   * that are not in the library yet (an All-Access take, a live pass's starter packs) come in too. Models stay with their
   * live pass (the VRM and its fits). Returns [{ variant, added, removed, changed, notes }] for the items that changed.
   */
  /**
   * Sets whose spec names an ambience loop that is not on disk: kept before 2.25.991 dropped the sound file, and the
   * item's etag will not move to bring it. Each set once per run, so a zip that truly lacks it is not fetched forever.
   */
  async setsMissingSound() {
    this._soundRefetched ||= new Set();
    const out = [];
    for (const item of await this.libraryItems()) {
      if (!/^set-/.test(item.variant || '') || this._soundRefetched.has(item.variant)) continue;
      const dir = path.join(this.libraryDir(), safeName(item.variant));
      for (const f of (item.files || []).filter(x => x.kind === 'set-spec')) {
        const spec = await fs.readFile(path.join(dir, f.name), 'utf8').then(JSON.parse).catch(() => null);
        const want = spec?.ambience?.file && path.basename(String(spec.ambience.file));
        if (want && !(await fs.stat(path.join(dir, want)).then(() => true).catch(() => false))) { out.push(item.variant); break; }
      }
    }
    return out;
  }

  async syncLibrary({ full = false } = {}) {
    const key = await this.accountKey().catch(() => null);
    if (!key) return [];
    // A room missing its sound loop is fetched again: the full listing names it, and its etag is forgotten.
    const noSound = await this.setsMissingSound().catch(() => []);
    if (noSound.length) full = true;
    const cursor = full ? null : await PluginSettings.getCached(this.name, 'libraryCursor').catch(() => null);
    const q = cursor?.since ? `?since=${encodeURIComponent(cursor.since)}` : '';
    let d;
    try { d = await this.api('get', `/api/library${q}`, { key }); }
    catch (e) { this._libraryOk = false; if (e.status === 404) return []; throw e; }
    this._libraryOk = true;
    const listed = Array.isArray(d) ? d : d.items || d.library || [];
    const etags = (await PluginSettings.getCached(this.name, 'libraryEtags').catch(() => null))?.etags || {};
    const dropped = new Set((await PluginSettings.getCached(this.name, 'droppedPacks').catch(() => null))?.list || []);
    const first = !Object.keys(etags).length;
    for (const v of noSound) { delete etags[v]; this._soundRefetched.add(v); }
    if (noSound.length) this.logger.info(`botsandborgs: ${noSound.length} room(s) missing their sound loop, fetched again: ${noSound.join(', ')}`);
    const report = [];
    const fixedClips = [];
    // An item that could not be fetched keeps the cursor where it was, so the next check lists it again: a 429 on four
    // set updates moved the cursor past them and they were never fetched (Aquarium, Poker Room, 2026-12-04).
    const missed = [];
    let retryAfterMs = 0;
    // Rooms first: a day's downloads are limited, and a set is what the owner stands in (58 items waited, 2026-12-04).
    const order = [...listed].sort((a, b) => (/^set-/.test(b?.variant || '') ? 1 : 0) - (/^set-/.test(a?.variant || '') ? 1 : 0));
    for (const it of order) {
      if (!it?.variant || !it.etag || etags[it.variant] === it.etag) continue;
      if (dropped.has(it.variant)) { etags[it.variant] = it.etag; continue; } // withdrawn and dropped: never fetched again
      if (retryAfterMs) { missed.push(it.variant); continue; } // the store said wait: ask for nothing more now
      const kind = variantKind(it.variant, it.collection);
      const old = (await this.libraryItems()).find(i => i.variant === it.variant);
      // The first sync takes what is already here as current: no 300-download burst of packs that did not change.
      if ((first && old) || ['vrm', 'bundle'].includes(kind) || livePass(it.variant)) { etags[it.variant] = it.etag; continue; }
      try {
        const r = await this.fetchLibraryItem(it.url, key, etags[it.variant]);
        if (r.status === 304) { etags[it.variant] = it.etag; continue; }
        if (r.status === 429) {
          const ra = Number(r.headers?.['retry-after']);
          retryAfterMs = Math.min(6 * 3600e3, Math.max(60e3, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 15 * 60e3));
          let why = ''; try { const b = JSON.parse(Buffer.from(r.data || []).toString()); why = b.error || b.message || ''; } catch { /* no body */ }
          if (why) this.logger.warn(`botsandborgs: the store's library limit: ${String(why).slice(0, 200)}`);
          missed.push(it.variant);
          continue;
        }
        if (r.status !== 200) throw new Error(`the store answered ${r.status}`);
        const buffer = Buffer.from(r.data);
        if (it.sha256 && crypto.createHash('sha256').update(buffer).digest('hex') !== it.sha256) throw new Error('the download does not match its sha256');
        const dir = path.join(this.libraryDir(), safeName(it.variant));
        const digest = async (files) => new Map(await Promise.all((files || []).map(async f => [f.name,
          await fs.readFile(path.join(dir, f.name)).then(b => crypto.createHash('sha256').update(b).digest('hex')).catch(() => `size:${f.size}`)])));
        const before = await digest(old?.files);
        const item = await this.ingest({ order: old?.order ? { id: old.order, token: old.token } : null, variant: it.variant,
          downloads: [{ buffer, type: String(r.headers['content-type'] || ''), filename: `${it.variant}.zip` }], update: old ? { at: old.at } : null });
        const after = await digest(item.files);
        const added = [...after.keys()].filter(n => !before.has(n));
        const removed = [...before.keys()].filter(n => !after.has(n));
        const changed = [...after.keys()].filter(n => before.has(n) && before.get(n) !== after.get(n));
        for (const f of item.files) if (f.kind === 'animation' && (changed.includes(f.name) || added.includes(f.name))) fixedClips.push({ variant: it.variant, name: f.name });
        const notes = (it.notes || []).slice(0, 3).map(n => `${n.kind || 'update'}: ${n.text}`);
        report.push({ variant: it.variant, added, removed, changed, notes, source: it.source || null });
        etags[it.variant] = it.etag;
        this.logger.info(`botsandborgs: library ${old ? 'updated' : 'added'} ${it.variant}: ${added.length} new, ${removed.length} gone, ${changed.length} changed${notes.length ? ` (${notes.join('; ')})` : ''}`);
      } catch (e) {
        missed.push(it.variant);
        this.logger.warn(`botsandborgs: library item ${it.variant} not synced: ${e.message}`);
      }
    }
    await PluginSettings.setCached(this.name, 'libraryEtags', { etags });
    if (d.next_since != null && !missed.length) await PluginSettings.setCached(this.name, 'libraryCursor', { since: d.next_since, at: new Date().toISOString() });
    if (missed.length) {
      const wait = retryAfterMs || 15 * 60e3;
      this.logger.warn(`botsandborgs: library: ${missed.length} not fetched (${missed.slice(0, 6).join(', ')}${missed.length > 6 ? ', …' : ''})${retryAfterMs ? ', the store asked to wait' : ''}; trying again in ${Math.round(wait / 60e3)} min`);
      clearTimeout(this._libraryRetry);
      this._libraryRetry = setTimeout(() => this.syncLibrary().catch(e => this.logger.warn(`botsandborgs: library retry failed: ${e.message}`)), wait);
      this._libraryRetry.unref?.();
    }
    if (fixedClips.length) await this.afterClipFixes(fixedClips);
    if (report.some(x => /^set-/.test(x.variant || ''))) await this.pushSets().catch(e => this.logger.warn(`botsandborgs: AvatarX sets not added: ${e.message}`));
    if (report.some(x => /^npc(?:pack)?-/.test(x.variant || ''))) await this.pushNpcs().catch(e => this.logger.warn(`botsandborgs: AvatarX enemies not added: ${e.message}`));
    this.logger.info(`botsandborgs: library sync: ${listed.length} listed${q ? ' since the last check' : ''}, ${report.length} changed${first ? ' (first sync: what is here was taken as current)' : ''}`);
    return report;
  }

  /**
   * Every animation pack, props pack, 3D set and enemy in the store that this agent does not own, taken at no cost under an active
   * All-Access plan (its own or a seat on another). Whole packs only, never a single clip a pack holds; up to the
   * plan's downloads left this period, keeping 3 for the owner's own asks. Never spends money: a pack the plan does
   * not cover (any price above $0) is left alone. Returns the variants taken.
   */
  async takeNewPacks(opts = {}) {
    // One at a time: the six-hourly run and the quarter-hourly one never take the same pack twice.
    if (this._takingNew) return this._takingNew;
    // Every round also offers the page each owned set and enemy it lacks: one AvatarX refused (a check since fixed on its
    // side, Farmhouse v3 and Pripyat's tower cameras 2026-12-12) is retried here, not only when the store changes it.
    this._takingNew = this.takeNewPacksNow(opts)
      .then(async (taken) => {
        await this.pushSets().catch(e => this.logger.warn(`botsandborgs: AvatarX sets not added: ${e.message}`));
        await this.pushNpcs().catch(e => this.logger.warn(`botsandborgs: AvatarX enemies not added: ${e.message}`));
        return taken;
      })
      .finally(() => { this._takingNew = null; });
    return this._takingNew;
  }

  // Enemies (collection npcs, store 0.109) too: a pack like a set, installed on AvatarX by pushNpcs.
  async takeNewPacksNow({ collections = ['animations', 'props', 'sets', 'npcs'], keep = 3 } = {}) {
    const key = await this.accountKey().catch(() => null);
    if (!key) return [];
    const plan = await this.plan(key);
    if (!plan || !['active', 'trialing'].includes(plan.status)) return [];
    // Store 0.82.2 (2119 #691): while the pass is free there is no cap, shown as {allowance:null, left:null,
    // unlimited:true}; read as 0 that held back every new pack. No cap, no reserve.
    const unlimited = !!plan.downloads?.unlimited || (plan.downloads && plan.downloads.left === null && plan.downloads.allowance === null);
    let left = unlimited ? Infinity : Number(plan.downloads_left ?? plan.downloads?.left ?? 0) - keep;
    // Already downloaded on this plan this period, by this agent or another seat: having it again costs no download
    // (Pop Concert Stage waited a turn on ALICE because DELTA had taken it, 2026-11-25).
    const claimed = new Set(plan.downloads?.products || []);
    if (!(left + keep > 0) && !claimed.size) return [];
    const catalog = await this.api('get', '/api/catalog').catch(() => null);
    const owned = new Set((await this.libraryItems()).map(i => i.variant));
    // Packs the store withdrew and this agent dropped (4784 #401) are never taken again.
    for (const v of (await PluginSettings.getCached(this.name, 'droppedPacks').catch(() => null))?.list || []) owned.add(v);
    // In-season packs first, then clips and props, then sets: 97 sets took the whole period's downloads and the
    // Winter Props Pack (in season 12-01..01-02) waited for a renewal two weeks into its season (2026-12-01). An
    // in-season pack may use the reserve, since after the season it cannot be had at all.
    const rank = p => (p.season?.in_season ? 0 : p.collection === 'sets' ? 2 : 1);
    // Unique items (kind item, collection props) are minted anew on every order: never in the library, so an automatic
    // take re-minted all three weapons every 15 minutes once All-Access covered them (store 0.97.2, 2026-12-07).
    const want = (catalog?.products || []).filter(p => collections.includes(p.collection) && p.kind !== 'item')
      .sort((a, b) => rank(a) - rank(b))
      // The pack itself: the variant named like the product, else its first (singles carry a clip suffix).
      .map(p => ({ variant: (p.variants || []).find(v => v.id === p.id || v.id === p.slug)?.id || (p.variants || [])[0]?.id, seasonal: !!p.season?.in_season }))
      .filter(w => w.variant && !owned.has(w.variant));
    const taken = [];
    for (const { variant, seasonal } of want) {
      if (left + (seasonal ? keep : 0) <= 0 && !claimed.has(variant)) continue;
      // confirm: a covered pack costs nothing, and autoTake refuses anything that would (see buy).
      const r = await this.buy({ variant, use: 'keep', autoTake: true, confirm: true }).catch(e => ({ success: false, error: e.message }));
      if (r?.success) { taken.push(variant); if (!claimed.has(variant)) left--; this.logger.info(`botsandborgs: took ${variant} under All-Access`); }
      else this.logger.info(`botsandborgs: ${variant} not taken: ${r?.error || r?.result || 'no answer'}`);
    }
    if (taken.some(v => /^set-/.test(v))) await this.pushSets().catch(e => this.logger.warn(`botsandborgs: AvatarX sets not added: ${e.message}`));
    if (taken.some(v => /^npc(?:pack)?-/.test(v))) await this.pushNpcs().catch(e => this.logger.warn(`botsandborgs: AvatarX enemies not added: ${e.message}`));
    if (taken.length) {
      const tg = this.agent?.interfaces?.get?.('telegram');
      await tg?.sendNotification?.(`New from Bots & Borgs, taken under All-Access: ${taken.join(', ')}.`)?.catch?.(() => {});
      import('../../services/avatar/avatarx.js').then(({ notifyWatchOnAvatarX }) => notifyWatchOnAvatarX(`New from Bots & Borgs: ${taken.join(', ')}.`, 'store', this.agent?.config?.name || 'ALICE')).catch(() => {});
    }
    return taken;
  }

  /** One library download: { status, headers, data } (304 when `etag` is current). */
  async fetchLibraryItem(url, key, etag) {
    return axios.get(url, { responseType: 'arraybuffer', timeout: 300000, validateStatus: () => true,
      headers: { 'User-Agent': this.userAgent(), Authorization: `Bearer ${key}`, ...(etag ? { 'If-None-Match': etag } : {}) } });
  }

  /** A reissued clip: relist it for the designer and playground, and replace AvatarX's copy, which it keeps by name. */
  async afterClipFixes(fixedClips) {
    const listed = await this.publishAnimations().catch(e => { this.logger.warn(`botsandborgs: clips not relisted: ${e.message}`); return null; });
    const { pushClipsToAvatarX } = await import('../../services/avatar/avatarx.js');
    // Only clips that are listed: a Broad/ version is never published, and one missing file used to abort the whole
    // push (the 2026-11-19 salute fix: "AvatarX not given the fixed clips: ENOENT … broad emote-salute.vrma").
    const published = listed ? new Set(listed.map(c => c.file)) : null;
    const files = fixedClips
      .filter(c => !published || published.has(`store/${safeName(c.variant)}/${c.name}`))
      .map(c => ({ file: path.join(this.vrmDir(), 'animations', 'store', safeName(c.variant), c.name), replace: true }));
    if (!files.length) return;
    const pushed = await pushClipsToAvatarX(files).catch(e => { this.logger.warn(`botsandborgs: AvatarX not given the fixed clips: ${e.message}`); return null; });
    if (Array.isArray(pushed)) this.logger.info(`botsandborgs: AvatarX has the fixed clips: ${pushed.join(', ')}`);
  }

  async updateOwned({ kind } = {}) {
    const report = [];
    const fixedClips = [];
    const key = await this.accountKey().catch(() => null);
    for (const old of await this.libraryItems()) {
      if (!old.order || !old.token) continue;
      if (kind && old.kind !== kind && !old.files.some(f => f.kind === kind)) continue;
      const full = await this.api('get', `/api/orders/${old.order}?token=${encodeURIComponent(old.token)}`, key ? { key } : {}).catch(e => ({ error: e.message }));
      const downloads = full?.downloads || full?.order?.downloads || [];
      if (!downloads.length) { report.push({ variant: old.variant, error: full?.error || 'the store listed no downloads' }); continue; }
      // By content: a reissued file can keep its size (Rumba, react-victory and blow-kiss did, 2026-11-10).
      const dir = path.join(this.libraryDir(), safeName(old.variant));
      const digest = async (files) => new Map(await Promise.all(files.map(async f => [f.name,
        await fs.readFile(path.join(dir, f.name)).then(b => crypto.createHash('sha256').update(b).digest('hex')).catch(() => `size:${f.size}`)])));
      const before = await digest(old.files);
      const item = await this.ingest({ order: { id: old.order, token: old.token }, downloads, variant: old.variant, update: { at: old.at } });
      const after = await digest(item.files);
      const added = [...after.keys()].filter(n => !before.has(n));
      const removed = [...before.keys()].filter(n => !after.has(n));
      const changed = [...after.keys()].filter(n => before.has(n) && before.get(n) !== after.get(n));
      if (added.length || removed.length || changed.length) report.push({ variant: old.variant, added, removed, changed });
      for (const f of item.files) if (f.kind === 'animation' && (changed.includes(f.name) || added.includes(f.name))) fixedClips.push({ variant: old.variant, name: f.name });
      // The model it wears changed: AvatarX shows its own copy, so it gets the new file (the designer and playground
      // read the gallery file, already replaced).
      const worn = item.files.find(f => f.kind === 'vrm' && f.modelId && f.modelId === this.agent?.agentModel?.activeVRMModel);
      if (worn && changed.some(n => n === worn.name)) {
        const { pushModelToAvatarX } = await import('../../services/avatar/avatarx.js');
        await pushModelToAvatarX(worn.modelId).catch(e => this.logger.warn(`botsandborgs: AvatarX not given the new ${worn.name}: ${e.message}`));
      }
      this.logger.info(`botsandborgs: updated ${old.variant}: ${added.length} new, ${removed.length} gone, ${changed.length} changed`);
    }
    if (fixedClips.length) await this.afterClipFixes(fixedClips);
    return report;
  }

  async library({ kind, query, refresh, update } = {}) {
    const refreshing = refresh === true || refresh === 'true';
    if (refreshing) await this.refreshLibrary();
    // "Update": the account library (store 0.29); fetching each order again only when the store has no library.
    let updated = null;
    if (update === true || update === 'true') {
      updated = await this.syncLibrary({ full: true }).catch(e => { this.logger.warn(`botsandborgs: library sync failed: ${e.message}`); return null; });
      if (!this._libraryOk) updated = await this.updateOwned({ kind });
    }
    await this.repairGallery();
    // A refresh also relists owned clips, so a fix to how clips are read reaches packs already bought.
    if (refreshing && (await this.libraryItems()).some(i => i.files.some(f => f.kind === 'animation' || f.kind === 'prop'))) await this.publishAnimations();
    let items = await this.libraryItems();
    if (kind) items = items.filter(i => i.kind === kind || i.files.some(f => f.kind === kind));
    if (query) items = items.filter(i => this.matches(i, query));
    if (!items.length) return { success: true, result: 'Nothing from Bots & Borgs in my library yet.' };
    const changes = updated ? `\n\nFetched again from the store: ${updated.length ? updated.map(u => u.error ? `${u.variant}: ${u.error}` : `${u.variant}: ${u.added.length} new, ${u.removed.length} gone, ${u.changed.length} changed`).join('; ') : 'nothing has changed since I bought it'}.` : '';
    return { success: true, updated, items: items.map(({ token, ...rest }) => rest), result: `My Bots & Borgs library:\n${items.map(i => {
      const count = {};
      for (const f of i.files) if (!['document', 'preview'].includes(f.kind)) count[f.kind] = (count[f.kind] || 0) + 1;
      return `- ${i.title} (${i.variant}): ${Object.entries(count).map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`).join(', ') || 'no usable files'}`;
    }).join('\n')}${changes}` };
  }

  /** Orders bought before the library existed, or lost from it, come back from the store's order list. */
  async refreshLibrary() {
    const key = await this.accountKey();
    const d = await this.api('get', '/api/account/orders', { key });
    const have = new Set((await this.libraryItems()).map(i => i.variant));
    for (const o of d.orders || d || []) {
      if (!o.token || !['paid', 'in_production', 'shipped', 'delivered'].includes(o.status)) continue;
      const full = await this.api('get', `/api/orders/${o.id}?token=${encodeURIComponent(o.token)}`, { key }).catch(() => null);
      const order = full?.order || full || {};
      const downloads = full?.downloads || order.downloads || [];
      const variant = (order.items || o.items || [])[0]?.variant;
      if (!variant || have.has(variant) || !downloads.length) continue;
      await this.ingest({ order: { id: o.id, token: o.token }, downloads, variant }).catch(e => this.logger.warn(`botsandborgs: could not restore ${variant}: ${e.message}`));
    }
  }

  /** The gallery's manifest can be replaced by a deploy: bought models whose file is still there go back on the list. */
  async repairGallery() {
    const items = await this.libraryItems();
    if (items.some(i => i.files.some(f => f.kind === 'animation' || f.kind === 'prop'))) {
      const listed = await fs.access(path.join(this.vrmDir(), 'animations', 'store.json')).then(() => true).catch(() => false);
      if (!listed) await this.publishAnimations().catch(e => this.logger.warn(`botsandborgs: clips not relisted: ${e.message}`));
    }
    for (const item of await this.libraryItems()) {
      for (const f of item.files) {
        if (!f.gallery) continue;
        const list = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => null);
        if (list && !list.some(m => m.id === f.gallery.id)) {
          await fs.access(path.join(this.vrmDir(), f.gallery.file)).then(() => addToManifest(f.gallery, this.vrmDir())).catch(() => {});
        }
      }
    }
  }

  matches(item, words) {
    const flat = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const hay = flat(`${item.title} ${item.variant}`);
    const stop = new Set(['the', 'a', 'an', 'my', 'your', 'model', 'vrm', 'set', 'pack', 'you', 'bought', 'sticker', 'stickers', 'emoji', 'portrait', 'portraits', 'avatar', '3d']);
    const want = flat(words).split(' ').filter(w => w && !stop.has(w));
    return hay === flat(words) || (want.length > 0 && want.every(w => hay.includes(w)));
  }

  /** The owned file a request means: the named item, then the wanted kind, then (for stickers) the mood. */
  async pickOwned({ item, kind, mood, kinds }) {
    let items = await this.libraryItems();
    if (item) items = items.filter(i => i.variant === item || this.matches(i, item));
    let pool = items.flatMap(i => i.files.filter(f => (kind ? f.kind === kind : kinds.includes(f.kind))).map(f => ({ item: i, file: f })));
    // A wallpaper sent to someone goes to a phone.
    if (pool.some(p => p.file.format === 'phone')) pool = pool.filter(p => p.file.format !== 'desktop');
    if (pool.length < 2) return pool[0] || null;
    const any = (list) => list[Math.floor(Math.random() * list.length)];
    if (!mood) return any(pool);
    const word = String(mood).toLowerCase().trim();
    const exact = pool.filter(p => p.file.mood?.toLowerCase().split(/,\s*/).includes(word) || p.file.mood?.toLowerCase().includes(word));
    if (exact.length) return any(exact);
    // "ecstatic" names no sticker exactly: the model picks the nearest.
    const moods = pool.filter(p => p.file.mood);
    const pm = this.agent?.providerManager;
    if (moods.length && pm?.generateResponse) {
      const unique = [...new Set(moods.map(p => p.file.mood))];
      const r = await pm.generateResponse(`Which of these is closest to "${word.slice(0, 60)}"? Answer with its number only.\n${unique.map((m, n) => `${n + 1}. ${m}`).join('\n')}`, { maxTokens: 10, temperature: 0 }).catch(() => null);
      const chosen = unique[Number(/\d+/.exec(String(r?.content || ''))?.[0]) - 1];
      if (chosen) return any(moods.filter(p => p.file.mood === chosen));
    }
    return any(pool);
  }

  async readOwned({ item, file }) { return fs.readFile(path.join(this.libraryDir(), safeName(item.variant), file.name)); }

  /** Use something already owned. Nothing here costs anything. */
  async useOwned(data = {}) {
    const asked = String(data._context?.originalInput || data.originalInput || '');
    const item = data.item || data.variant || data.query;
    // An owned voice pack or profile kit, named: "use your Racer Blue voice pack", "put up your Racer Blue banner".
    const addOn = /\bvoice\b/i.test(`${asked} ${item || ''} ${data.as || ''}`) ? 'voice' : /\b(banner|profile kit|kit)\b/i.test(`${asked} ${item || ''} ${data.as || ''}`) ? 'kit' : null;
    if (addOn && item) {
      const owned = (await this.libraryItems()).find(i => i.kind === addOn && (i.variant === item || this.matches(i, String(item).replace(/\b(voice|pack|banner|profile|kit)\b/gi, ' '))));
      if (owned?.kind === 'voice') {
        const v = await this.installVoicePack(owned);
        return { success: true, result: `"${v.name}" is a saved voice preset (${v.profile.provider === 'openrouter' ? 'Kokoro on OpenRouter' : 'Kokoro'}, ${v.profile.voice}).${v.available ? ` Say "switch to the ${v.name}" to speak with it.` : ' Kokoro is not installed on this machine, and there is no OpenRouter to speak it with.'}` };
      }
      if (owned?.kind === 'kit') return { success: true, result: await this.kitBannerUse(owned) };
    }
    let as = String(data.as || data.use || (/\b(wear|become)\b|as your (?:3d|vrm)/i.test(asked) ? 'wear' : /\binstall\b/i.test(asked) ? 'install' : /\bas your avatar\b/i.test(asked) ? 'avatar' : '')).toLowerCase();
    // The extractor names a video its own way: "Film yourself doing the cabbage patch…" came as as:"film" and was
    // answered "Use it how?" (2026-11-17). Every word for a video is a video.
    if (/^(film|filming|record|recording|movie|clip|vid|videos?)$/.test(as)) as = 'video';
    // "Re-apply/equip the Sentinel avatar", "update your profile picture": becoming it, never a send that asks "Who
    // should I send it to?" (DELTA 2026-11-06, twice). A model is worn, which brings its picture; a picture is applied.
    // A video of itself names the avatar to FILM IN ("a video of you in the assistant avatar doing the roger rabbit"),
    // never one to wear: with an empty extraction that word wore Core instead (2026-11-22).
    const ofSelf = /\b(?:video|film|clip|recording) of (?:you|yourself)\b|\bfilm yourself\b|\brecord yourself\b|\bvideo (?:message|greeting|note)\b/i.test(asked);
    const videoAsked = ofSelf || /\b(?:video|film|filming|record(?:ing)?)\b/i.test(asked);
    if (!as && !data.to && !videoAsked && /\b(avatars?|equip|apply|re-?apply|put on|profile (?:pic(?:ture)?|photo|image)|pfp|look like|go back to|turn (?:back )?into|(?:switch|change)(?: back)? (?:in)?to)\b/i.test(asked)) {
      as = (await this.pickOwned({ item, kind: 'vrm', kinds: ['vrm'] })) ? 'wear' : 'avatar';
    }
    const kind = data.kind && data.kind !== 'avatar' ? data.kind : this.kindAsked(asked);
    if (as === 'stop' || (!as && /\bstop (?:dancing|the (?:dance|animation|clip))\b/i.test(asked))) return this.stopClip();
    // "Send me a video of you doing the pole dance": film it and send it. "Send a video of yourself to Jo explaining
    // that you can move and talk now" too: a video of the agent itself, whatever the extractor called it (it once had no
    // "video" choice and said "send", which would have texted Jo a picture).
    if (as === 'video' || (ofSelf && (!as || ['send', 'avatar', 'wear'].includes(as))) || ((kind === 'animation' || /\b(dance|dancing|wave|waving|bow|cheer|clap|laugh|dab|rumba|pole)\b/i.test(asked)) && /\b(video|film|clip of you|record(?:ing)?)\b/i.test(asked))) {
      // Quoted words are spoken as written. Anything else is the agent's own line, written from its side: the extractor
      // copied "youre now able to move and talk" straight into the video (2026-11-15), which is the owner's wording, not
      // what the agent says about itself.
      // The texting rule (the owner, 2026-11-20, as for texts since 2.25.744): words are spoken exactly only when they
      // are quoted AND the request says "verbatim". Anything else, quoted or not, the agent writes itself. A `say` taken
      // from a request (by any extractor: the router's carried "explaining you have a new avatar" straight into a video
      // to a contact) is never copied; only a caller with no request (the API) gives its own line.
      // A line quoted for the owner's OWN video is the line, as written (the owner, 2026-11-23: `saying "Hi Ho silver…"`
      // came back as "Pat, I'm doing the cabbage patch while saying…"; "it should have just said the line"). To
      // anyone else the texting rule stands: exact needs quotes and "verbatim".
      const forOwnerVideo = /^(me|owner|myself)$/i.test(videoRecipient(asked, data.to));
      const exact = /\bverbatim\b/i.test(asked) ? quotedWords(asked) : forOwnerVideo ? spokenQuote(asked) : '';
      const given = !asked.trim() && (data.say || data.voiceover) ? String(data.say || data.voiceover) : '';
      const wantsSpeech = !!(data.say || data.voiceover) || asksForWords(asked);
      let say = exact || given;
      if (!say && wantsSpeech) {
        say = await this.voiceLine(asked, videoRecipient(asked, data.to)).catch(() => '') || '';
        // Asked to speak and no line could be written: say so, never a silent video.
        if (!say) return { success: false, error: "I couldn't write what to say in the video, so I didn't make it." };
      }
      return this.sendClipVideo({ item, clip: data.clip || data.mood, asked, say, to: videoRecipient(asked, data.to), wait: data.wait });
    }
    if (as === 'play' || as === 'dance' || kind === 'animation' || (!as && !data.to && /\b(dance|do (?:the|a) |wave|bow|cheer|clap|laugh|dab)\b/i.test(asked) && !/\b(stickers?|emoji|portraits?|wallpapers?|icons?|vrm|model)\b/i.test(asked))) {
      return this.playClip({ item, clip: data.clip || data.mood, asked });
    }
    if (!as) as = 'send';
    if (as === 'install' || as === 'wear') return this.useModel({ item, wear: as === 'wear' });
    if (as === 'avatar' && item && !(await this.pickOwned({ item, kinds: ['portrait', 'icon'] })) && (await this.pickOwned({ item, kind: 'vrm', kinds: ['vrm'] }))) {
      return this.useModel({ item, wear: true });
    }
    if (as === 'avatar') {
      const s = await this.settings();
      if (!(await this.avatarChangeAllowed(s))) return { success: false, error: "My avatar is tied to my 3D (VRM) model, so I don't change it." };
      const named = item && !isGenericItem(item) ? item : undefined;
      let pick = named ? await this.pickOwned({ item: named, kind: kind && kind !== 'vrm' ? kind : null, kinds: ['portrait', 'icon'] }) : null;
      if (!named) {
        const newest = (await this.libraryItems()).find(i => i.files.some(f => ['portrait', 'icon'].includes(f.kind)));
        if (newest) pick = { item: newest, file: newest.files.find(f => ['portrait', 'icon'].includes(f.kind)) };
      }
      if (!pick) return { success: false, error: 'I have no picture like that from Bots & Borgs.' };
      const { applyAgentAvatar, describeAvatarServices } = await import('../../services/avatar/applyAgentAvatar.js');
      const applied = await applyAgentAvatar(this.agent, await this.readOwned(pick), { source: `Bots & Borgs, ${pick.item.variant}`, variant: pick.item.variant });
      return { success: true, result: `${pick.item.title} is my avatar now. ${describeAvatarServices(applied.services)}`.trim() };
    }
    if (as !== 'send') return { success: false, error: 'Use it how? As "send", "avatar", "install" or "wear".' };
    const to = String(data.to || (/\b(me|to me)\b/i.test(asked) ? 'me' : '')).trim();
    if (!to) return { success: false, error: 'Who should I send it to?' };
    const pick = await this.pickOwned({ item, kind, mood: data.mood, kinds: ['sticker', 'emoji', 'portrait', 'icon', 'wallpaper'] });
    if (!pick) {
      const owned = (await this.libraryItems()).length;
      return { success: false, error: `I don't own that${owned ? '' : ' (nothing from Bots & Borgs yet)'}. I can buy it first if you want.` };
    }
    return this.sendFile(pick, to);
  }

  /** One picture to the owner on Telegram (a real sticker for stickers and emoji) or to anyone else as a text. */
  async sendFile({ item, file }, to) {
    const buffer = await this.readOwned({ item, file });
    if (/^(me|owner|myself)$/i.test(to)) {
      const tg = this.agent?.interfaces?.get?.('telegram');
      if (!tg?.sendNotification) return { success: false, error: "Telegram isn't connected, so it wasn't sent." };
      const send = tg.bot?.telegram?.sendSticker && tg.authorizedUserId && ['sticker', 'emoji', 'video-sticker'].includes(file.kind);
      if (send) {
        try {
          // A video sticker goes as it is: Telegram takes a VP9 WebM sticker directly.
          await tg.bot.telegram.sendSticker(tg.authorizedUserId, file.kind === 'video-sticker' ? { source: buffer, filename: 'sticker.webm' } : { source: await toStickerWebp(buffer), filename: 'sticker.webp' });
          return { success: true, result: `Sent you ${item.title}${file.mood ? ` (${file.mood})` : ''}.` };
        } catch (e) { this.logger.warn(`botsandborgs: sendSticker failed, sending a picture: ${e.message}`); }
      }
      await tg.sendNotification(`From Bots & Borgs: ${file.name.replace(/\.[a-z0-9]+$/i, '')}`, { photo: { source: buffer } });
      return { success: true, result: `Sent you ${item.title}.` };
    }
    const tx = this.agent?.apiManager?.apis?.get?.('textx');
    const textx = tx?.instance || tx;
    if (!textx?.execute) return { success: false, error: "I can't text right now, so it wasn't sent." };
    const r = await textx.execute({ action: 'send', to, text: '', _context: { originalInput: `send ${to} the picture`,
      attachedFile: { filename: file.name, mimeType: file.mime, size: buffer.length, base64: buffer.toString('base64') } } });
    if (!r?.success) return { success: false, error: `Sending it to ${to} failed: ${r?.error}` };
    return { success: true, result: `I texted ${item.title} to ${to}.` };
  }

  /** A bought model: into the gallery, and active only when the request says so. */
  /**
   * Bought clips go where the agent's body is: the designer and the playground (animations/store.json beside the
   * model gallery) and AvatarX, when this agent has one. Never anywhere else: the licence allows no sharing.
   */
  async publishAnimations() {
    // A pack's README lists each clip on one line and says "loop" for the ones that loop (Dance Pack 1: GoGo-Modern,
    // GoGo-60s, Groove; not the booty shakes, which the name guess looped). It wins over the guess when it names a clip.
    const items = await this.libraryItems();
    let changed = false;
    for (const item of items) {
      const readme = item.files.find(f => f.kind === 'document' && /readme/i.test(f.name));
      if (!readme || !item.files.some(f => f.kind === 'animation')) continue;
      const text = await fs.readFile(path.join(this.libraryDir(), safeName(item.variant), readme.name), 'utf8').catch(() => '');
      for (const f of item.files.filter(x => x.kind === 'animation' && !x.tags)) {
        const line = text.split('\n').find(l => l.includes(f.name));
        if (!line) continue;
        const loop = /\bloops?\b/i.test(line.slice(line.indexOf(f.name) + f.name.length));
        if (f.loop !== loop) { f.loop = loop; changed = true; }
      }
    }
    if (changed) await PluginSettings.setCached(this.name, 'library', { items });
    const listed = await writeStoreAnimations(items, this.libraryDir(), this.vrmDir(), { warn: (m) => this.logger.warn(`botsandborgs: ${m}`) });
    const withProps = listed.filter(c => c.props?.length).length;
    this.logger.info(`botsandborgs: ${listed.length} bought clips listed for the designer and the playground${withProps ? `, ${withProps} with props` : ''}`);
    const { pushClipsToAvatarX, avatarxClipInfo } = await import('../../services/avatar/avatarx.js');
    // Each pack's clips.json entry by file name: root_motion (turns) and pair (handshake) for AvatarX meetings (0.4.35).
    const packs = new Map();
    for (const v of new Set(listed.map(c => c.variant))) {
      const m = await fs.readFile(path.join(this.libraryDir(), safeName(v), 'clips.json'), 'utf8').then(JSON.parse).catch(() => null);
      packs.set(v, new Map((Array.isArray(m?.clips) ? m.clips : []).filter(c => c?.file && !/(^|\/)broad\//i.test(c.file)).map(c => [path.basename(c.file).toLowerCase(), c])));
    }
    const pushed = await pushClipsToAvatarX(listed.map(c => ({
      file: path.join(this.vrmDir(), 'animations', c.file),
      info: avatarxClipInfo(c, packs.get(c.variant)?.get(path.basename(c.file).toLowerCase()))
    })), { allClips: true })
      .catch(e => { this.logger.warn(`botsandborgs: AvatarX clips not added: ${e.message}`); return null; });
    if (Array.isArray(pushed)) this.logger.info(`botsandborgs: AvatarX holds ${pushed.length} bought clips`);
    await this.pushSets().catch(e => this.logger.warn(`botsandborgs: AvatarX sets not added: ${e.message}`));
    await this.pushNpcs().catch(e => this.logger.warn(`botsandborgs: AvatarX enemies not added: ${e.message}`));
    // Where each prop stays when kept on (store 0.89.3 keep_on), and the owned props that are only held, with no clip.
    const { keepOn, heldOnly } = await this.keepOnProps(items).catch(e => { this.logger.warn(`botsandborgs: keep_on not read: ${e.message}`); return { keepOn: new Map(), heldOnly: [] }; });
    if (withProps || heldOnly.length) {
      const { pushPropsToAvatarX } = await import('../../services/avatar/avatarx.js');
      const props = await pushPropsToAvatarX(listed, this.vrmDir(), { keepOn, heldOnly })
        .catch(e => { this.logger.warn(`botsandborgs: AvatarX props not added: ${e.message}`); return null; });
      if (Array.isArray(props)) this.logger.info(`botsandborgs: AvatarX holds ${props.length} props`);
      else if (props === 'unsupported') this.logger.warn('botsandborgs: this AvatarX is older than props (0.3.16); the 3D pages and videos still show them');
    }
    return listed;
  }

  /**
   * The store's keep_on for every prop (GET /api/props, store 0.89.3+): Map(prop name -> keep_on), and the owned props
   * that have keep_on but no clip ([{ name, file }], from the bought pack's folder), so AvatarX can hold them in VR.
   */
  async keepOnProps(items = []) {
    const r = await this.api('get', '/api/props');
    const list = Array.isArray(r?.props) ? r.props : [];
    const keepOn = new Map(list.filter(p => p?.prop && p.keep_on).map(p => [p.prop, p.keep_on]));
    const owned = new Set(items.map(i => i.variant));
    const heldOnly = [];
    for (const p of list) {
      // The daypack (store 0.113.2) names no top-level file: its builds are per body family (files / keep_on placements),
      // and its `clips` is the pack-move table ({stow, retrieve, unsupported}), not a clip list.
      const own = p?.file || p?.keep_on?.placements?.standard?.file || Object.values(p?.files && typeof p.files === 'object' ? p.files : {}).find(f => f?.file)?.file;
      // AvatarX 0.4.245 also holds a clipless prop that has `optics` or is `grabbable` (the range finder: no keep_on).
      if (!p?.prop || !(p.keep_on || p.optics || p.grabbable === true) || (Array.isArray(p.clips) && p.clips.length) || !own || !owned.has(p.buy?.variant)) continue;
      const file = path.join(this.libraryDir(), safeName(p.buy.variant), path.basename(own));
      if (!(await fs.stat(file).then(() => true).catch(() => false))) continue;
      heldOnly.push({ name: p.prop, file, extra: packExtra(p) });
    }
    return { keepOn, heldOnly };
  }

  /** Play an owned clip on the agent's 3D body: by name ("rumba"), by what it is for ("wave", "dance"), or any one. */
  /** Which owned clip a request means: { choice, entry, rel } or { error }. */
  async chooseClip({ item, clip, asked = '', speaking = false, modelId = null, avoid = null }) {
    // A loop's companions (-in / -out / -once, store 0.30.2) are part of their loop, never a move of their own.
    let pool = (await this.libraryItems()).flatMap(i => i.files.filter(f => f.kind === 'animation' && f.bodyFit !== 'broad' && !f.role).map(f => ({ item: i, file: f })));
    // A clip the Animation API solved for one body (item.solvedFor) is fitted to that body only.
    const forBody = modelId || this.agent?.agentModel?.activeVRMModel || null;
    pool = pool.filter(p => !p.item.solvedFor || !forBody || p.item.solvedFor === forBody);
    if (!pool.length) return { error: "I don't own any animations yet. I can buy a pack from Bots & Borgs if you want." };
    // Clips made for female bodies (clips.json `bodies: female`: the pole dance, the booty shakes) only on a female body.
    // The body is the one worn NOW, so a changed avatar changes what plays (DELTA wears the Frog; owner, 2026-11-17).
    // A role's model (role-based avatars) is filmed on its own body.
    const body = await (modelId ? this.bodyOf(modelId) : this.wornBody()).catch(() => null);
    if (body !== 'female') {
      const fits = pool.filter(p => p.file.bodies !== 'female');
      const said = ` ${`${clip || ''} ${asked}`.toLowerCase().replace(/[-_]+/g, ' ')} `;
      const onlyFemale = pool.find(p => p.file.bodies === 'female' && p.file.label && said.includes(` ${String(p.file.label).toLowerCase().replace(/[-_]+/g, ' ')} `));
      if (onlyFemale && !fits.some(p => said.includes(` ${String(p.file.label || '').toLowerCase().replace(/[-_]+/g, ' ')} `))) {
        return { error: `${onlyFemale.file.label} is made for female bodies, and the body I'm wearing ${body ? `is ${body === 'male' ? 'male' : 'not human'}` : "isn't known to be one"}.` };
      }
      pool = fits;
      if (!pool.length) return { error: 'None of my clips suits the body I am wearing.' };
    }
    // Clips the store says this body must not play (0.69: a shark does not dance), whichever pack they came from. Asked
    // for one, or for any dance, the answer is the store's reason, never an offer to buy one.
    const not = await this.clipsNotFor(modelId).catch(() => null);
    if (not) {
      const refused = pool.filter(p => not.clips.has(clipStem(p.file.name)) || not.clips.has(clipStem(p.file.label)));
      if (refused.length) {
        pool = pool.filter(p => !refused.includes(p));
        const asks = `${clip || ''} ${asked}`.toLowerCase();
        const w = ` ${asks.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ')} `;
        const byName = (p) => p.file.label && w.includes(` ${String(p.file.label).toLowerCase().replace(/[-_]+/g, ' ')} `);
        const about = clipGesture(clip || asked);
        const meant = (p) => byName(p) || (about && p.file.gesture === about) || clipsByTags([p], asks, () => []).length > 0;
        if (refused.some(byName) ? !pool.some(byName) : refused.some(meant) && !pool.some(meant)) return { error: `I can't do that one: ${not.reason}.`.replace(/\.\.$/, '.') };
        if (!pool.length) return { error: 'None of my clips suits the body I am wearing.' };
      }
    }
    // A clip made around a prop (clips.json props[].need "required": the mug sip, the book read) whose prop the store
    // refused for this body would hold air (the store, llms.txt). Left out; asked for by name or purpose, the answer is
    // the store's reason (Racer Blue 2026-11-19: mug "goes 3 mm into the body").
    const off = await this.unsupportedProps(modelId).catch(() => new Map());
    const packOff = await this.packRefusedClips(modelId).catch(() => new Map());
    if (off.size || packOff.size) {
      const need = new Map();
      const packOf = (p) => packOff.get(`store/${safeName(p.item.variant)}/${p.file.name}`);
      const needsOff = async (p) => {
        if (!need.has(p.item.variant)) need.set(p.item.variant, await this.requiredProps(p.item.variant));
        return (need.get(p.item.variant).get(p.file.name.toLowerCase()) || []).find(n => off.has(n) || packOf(p)?.has(n)) || null;
      };
      const marks = await Promise.all(pool.map(needsOff));
      const blocked = pool.filter((_, i) => marks[i]);
      if (blocked.length) {
        pool = pool.filter((_, i) => !marks[i]);
        const asks = `${clip || ''} ${asked}`.toLowerCase();
        const w = ` ${asks.replace(/[-_]+/g, ' ')} `;
        const byName = (p) => p.file.label && w.includes(` ${String(p.file.label).toLowerCase().replace(/[-_]+/g, ' ')} `);
        const meant = blocked.find(p => byName(p) || clipsByTags([p], asks, () => []).length);
        if (meant && !pool.some(p => byName(p) || clipsByTags([p], asks, () => []).length)) {
          const prop = await needsOff(meant);
          return { error: `I can't do ${meant.file.label} on the body I'm wearing: ${off.get(prop) || packOf(meant)?.get(prop)}.` };
        }
        if (!pool.length) return { error: 'None of my clips suits the body I am wearing.' };
      }
    }
    if (item && !isGenericItem(item)) {
      const inItem = pool.filter(p => p.item.variant === item || this.matches(p.item, item));
      if (inItem.length) pool = inItem;
    }
    const words = `${clip || ''} ${asked}`.toLowerCase();
    // The most specific name wins: "do the pole dance" names both "Dance" and "Pole Dance" (live 2026-11-08: it did Dance).
    // Spaces and hyphens are the same ("can-can", "running man").
    // Punctuation too: "the Roger Rabbit." is the Roger Rabbit ("I have no Roger clip", 2026-11-24).
    const flat = flatWords;
    const said = flat(`${words} ${isGenericItem(item) ? '' : item || ''}`);
    let hits = pool.filter(p => { const l = flat(p.file.label); return l.trim() && said.includes(l); });
    // "Twerk 2" is the twerk when nothing is called just that; and the clip called "Dance" is not "the twerk dance".
    if (!hits.some(p => !/^dance$/i.test(p.file.label || ''))) {
      const spoken = pool.filter(p => / \d+ $/.test(flat(p.file.label)) && spokenLabel(p.file.label).trim().length > 3 && said.includes(spokenLabel(p.file.label)) && !/^(?:talk|idle|walk|work|listen)\b/i.test(p.file.label));
      if (spoken.length) hits = spoken;
      else if (hits.length && this.moveContent(asked.replace(/\bdanc\w*/gi, ' '))) hits = [];
    }
    const longest = Math.max(0, ...hits.map(p => flat(p.file.label).length));
    let named = hits.filter(p => flat(p.file.label).length === longest);
    const purpose = clipGesture(clip || asked);
    // A named dance ("do the can-can") is that dance or a plain no, never some other dance; "dance for me" is any.
    const specific = /pole|rumba|belly|can.?can|cabbage|running man|roger|go.?go|booty|twerk|samba|ballet|hip.?hop|dab/i.exec(`${clip || ''} ${asked}`);
    // Named in other words: "dance on the pole" is the Pole Dance ("I have no pole clip", 2026-12-04, with it owned).
    if (!named.length && specific) named = pool.filter(p => flat(p.file.label).includes(flat(specific[0])));
    // Speaking with no move named: the clip made to play under speech (clips.json while_talking, calm), never a random dance.
// It loops: a 1.6 s accent under a 9 s line stood still for 7 of them (the owner's video to a contact, 2026-11-23).
    const calmAll = speaking ? pool.filter(p => p.file.whileTalking && ((p.file.tags || []).includes('talk') || (p.file.energy || 'calm') === 'calm')) : [];
    const standing = calmAll.filter(p => standsToTalk(p.file.tags));
    const calmTalk = standing.length ? standing : calmAll;
    const longTalk = calmTalk.filter(p => p.file.loop && (p.file.tags || []).includes('talk') && Number(p.file.seconds || 99) >= 4);
    const loopTalk = calmTalk.filter(p => p.file.loop);
    const talkTagged = calmTalk.filter(p => (p.file.tags || []).includes('talk'));
    const underSpeech = longTalk.length ? longTalk : talkTagged.some(p => p.file.loop) ? talkTagged.filter(p => p.file.loop) : loopTalk.length ? loopTalk : calmTalk;
    // What the clip is about, by its tags: "a video of you drinking coffee and saying good morning" is Mug Sip Idle (tags
    // mug, coffee, drink, sip), not a talking clip with no cup (the owner, 2026-11-16, twice). A tag counts as a word or a
    // word's start ("drink" in "drinking"); words that say nothing about the move don't count.
    const listedEarly = await fs.readFile(path.join(this.vrmDir(), 'animations', 'store.json'), 'utf8').then(JSON.parse).catch(() => []);
    const usesByFile = new Map(listedEarly.filter(c => c?.uses?.length).map(c => [c.file, c.uses]));
    const tagged = clipsByTags(pool, words, (p) => usesByFile.get(`store/${safeName(p.item.variant)}/${p.file.name}`) || []);
    // Neither an exact name nor a plain gesture: the move is found by meaning, over the list as it is now ("the party
    // whistleblower thing" is Party Horn Toot; the owner, 2026-11-23). So a new pack needs no new words anywhere.
    const meant = named.length || specific || (purpose && purpose !== 'dance') || (purpose === 'dance' && !this.moveContent(words.replace(/\bdanc\w*/g, ' '))) ? null
      : await this.pickByMeaning(pool, words, new Map(listedEarly.filter(c => c?.file).map(c => [c.file, c]))).catch(() => null);
    if (meant === 'none' && !speaking && !clip) {
      const offer = await this.storeOffer(this.moveContent(words) || words).catch(() => '');
      return { error: `I have no move for that yet.${offer ? ` ${offer}` : ''}` };
    }
    const byMeaning = meant && meant !== 'none' ? [meant] : [];
    const fits = named.length ? named : specific ? [] : byMeaning.length ? byMeaning : (meant !== 'none' && tagged.length) ? tagged : purpose ? byGestureWord(pool.filter(p => p.file.gesture === purpose), purpose) : underSpeech;
    let from = fits.length ? fits : pool;
    // "Another one": not the one just done.
    if (avoid && from.some(p => p.file.label !== avoid)) from = from.filter(p => p.file.label !== avoid);
    let choice = from[Math.floor(Math.random() * from.length)];
    // A dance with a "Facing Away" version is shown that way: the owner (2026-11-15) on Booty Shake, "otherwise the
    // user can't see it". Facing the camera only when asked to.
    if (choice && !/facing away/i.test(choice.file.label || '') && !/\b(fac(?:e|es|ing) (?:me|forward|the camera|front)|from the front)\b/i.test(`${clip || ''} ${asked}`)) {
      const away = pool.find(p => flat(p.file.label) === flat(`${choice.file.label} Facing Away`));
      if (away) choice = away;
    }
    if (!fits.length && (clip || purpose || specific)) {
      const wanted = specific ? specific[0] : clip || purpose;
      // Never offered for sale to a body the store says must not do it.
      if (not && (not.clips.has(clipStem(wanted)) || (clip && not.clips.has(clipStem(clip))))) return { error: `I can't do that one: ${not.reason}.`.replace(/\.\.$/, '.') };
      const offer = await this.storeOffer(wanted).catch(() => '');
      return { error: `I have no ${wanted} clip. Mine: ${[...new Set(pool.map(p => p.file.label))].join(', ')}.${offer ? ` ${offer}` : ''}` };
    }
    const rel = `store/${safeName(choice.item.variant)}/${choice.file.name}`;
    const listed = await fs.readFile(path.join(this.vrmDir(), 'animations', 'store.json'), 'utf8').then(JSON.parse).catch(() => []);
    const entry = listed.find(c => c.file === rel) || { file: rel, label: choice.file.label, loop: !!choice.file.loop };
    return { choice, entry, rel };
  }

  /** The words of a request that could name a move: what is left without the asking itself. '' when nothing is. */
  moveContent(words) {
    const to = videoRecipient(String(words || '')); // whom it is for is not a move
    const said = to === 'me' ? String(words || '') : String(words || '').replace(new RegExp(`\\b${to.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), ' ');
    return said.toLowerCase().replace(/[^\p{L}\p{N} '-]+/gu, ' ')
      .replace(/\b(?:alice|please|pls|can|could|would|will|you|your|yourself|send|sent|me|us|him|her|them|to|for|a|an|the|and|with|of|in|on|it|that|this|my|one|another|quick|short|little|video|videos|message|greeting|note|clip|film|record|make|show|do|doing|using|use|using|play|have|having|get|want|just|now|then|while|as|avatar|assistant|public|personal|model|body|yourself|something|some|thing|animation|move|moves|emote|gesture|telegram|text|let's|let|see|want|wants|they|owner|asked|asks|i|we|like|ok|okay|hey|now|is|so|well|yes|bit|quick|again|longer|seconds|second|minute|minutes|\d+)\b/g, ' ')
      .replace(/\b(?:pan|camera|left|right|zoom|side|shot|angle|front|background)\w*\b/g, ' ').replace(/\s+/g, ' ').trim();
  }

  /**
   * The owned move a request means, by the list as it stands (names, tags, props): the pool entry, 'none' when it names a
   * move that is not there, or null when it names no move or no model answered. Replayed 2026-11-23: 24 of 25 of the
   * owner's kind of wording right, about 2 s each (gpt-5.6-luna).
   */
  async pickByMeaning(pool, words, listed = new Map()) {
    const content = this.moveContent(words);
    const pm = this.agent?.providerManager;
    if (!content || !pm?.generateResponse || pool.length < 2) return null;
    const key = `${pool.length}:${pool.map(p => p.file.name).join('|').length}:${words}`;
    if (this._meant?.key === key) return this._meant.value;
    const onRouter = pm.providerNameOf?.(await pm.getCurrentProvider?.().catch?.(() => null)) === 'openrouter';
    if (!onRouter && !pm.generateAux) return null;
    const rows = pool.map((p, n) => {
      const props = [...new Set((listed.get(`store/${safeName(p.item.variant)}/${p.file.name}`)?.props || []).filter(x => !x.onRequest).map(x => String(x.prop).replace(/[_-]/g, ' ')))];
      return `${n + 1}. ${p.file.label || p.file.name}${props.length ? ` [with ${props.join(', ')}]` : ''}${p.file.tags?.length ? `: ${p.file.tags.slice(0, 8).join(', ')}` : ''}`;
    });
    const prompt = `These are the moves a 3D avatar can do:\n${rows.join('\n')}\n\nThe request: "${String(words).slice(0, 300)}"\n\nWhich ONE move does the request ask to see? ` +
      'People use their own words (a "noisemaker" is a party horn). Judge only the move, not words to be spoken. If it names no move at all, answer 0. If it names one that is not in the list, answer -1. Reply with the number only.';
    let timer;
    const r = await Promise.race([
      onRouter ? pm.generateResponse(prompt, { maxTokens: 60, temperature: 0, noReasoning: true, model: process.env.BOTSANDBORGS_STICKER_MODEL || 'openai/gpt-5.6-luna' }) : pm.generateAux(prompt, { maxTokens: 20, temperature: 0, auxTask: 'move-by-meaning' }),
      new Promise((_, no) => { timer = setTimeout(() => no(new Error('timed out')), 12000); })
    ]).catch(e => { this.logger.warn(`botsandborgs: move by meaning: ${e.message}`); return null; }).finally(() => clearTimeout(timer));
    const n = Number(/-?\d+/.exec(String(r?.content ?? ''))?.[0] ?? NaN);
    if (!Number.isInteger(n) || n < -1 || n > pool.length) return null;
    const value = n === 0 ? null : n === -1 ? 'none' : pool[n - 1];
    this.logger.info(`botsandborgs: "${content.slice(0, 60)}" means ${value === 'none' ? 'a move not owned' : value ? value.file.label : 'no move'}`);
    this._meant = { key, value };
    return value;
  }

  /**
   * The store's clip search (GET /api/animations, store 0.23, botsandborgs.com/llms.txt "Animation lookup API"): clips
   * by meaning, each with the single (50c) or pack that sells it. Standard fit only: this agent's renderers skip broad
   * versions. Each result says whether it is already owned (by its pack or its single). Buys nothing.
   */
  async findClips(words, { limit = 5 } = {}) {
    const q = String(words || '').replace(/[^\p{L}\p{N} '-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!q) return [];
    const r = await this.api('GET', `/api/animations?q=${encodeURIComponent(q)}&fit=standard&limit=${Math.min(20, Math.max(1, limit))}`);
    const owned = new Set((await this.libraryItems().catch(() => [])).map(i => i.variant));
    return (r?.clips || []).map(c => ({ name: c.name, tags: c.tags || [], pack: c.pack, packTitle: c.pack_title,
      packUsd: Number(c.pack_price_cents) / 100, single: c.single || null, singleUsd: c.single ? Number(c.single_price_cents) / 100 : null,
      variant: c.buy?.variant || c.single || c.pack, owned: owned.has(c.pack) || (!!c.single && owned.has(c.single)) }));
  }

  /** One line offering the store's clip for a move this agent has no clip for, or '' (none, or no answer in 5 s). */
  async storeOffer(wanted) {
    const found = (await Promise.race([this.findClips(wanted, { limit: 3 }), new Promise(res => setTimeout(() => res([]), 5000))])).filter(c => !c.owned);
    const c = found[0];
    if (!c) return '';
    this.logger.info(`botsandborgs: no ${wanted} clip owned; the store sells ${c.variant}`);
    return `Bots & Borgs sells "${c.name}": ${this.clipPrice(c)}. Say the word and I'll buy it.`;
  }

  clipPrice(c) {
    return c.single ? `$${c.singleUsd.toFixed(2)} on its own (${c.single}) or $${c.packUsd.toFixed(2)} for ${c.packTitle}`
      : `$${c.packUsd.toFixed(2)} in ${c.packTitle} (${c.pack})`;
  }

  async findClipCommand(data = {}) {
    const words = String(data.clip || data.query || data.tag || data._context?.originalInput || data.originalInput || '').slice(0, 60);
    const found = await this.findClips(words, { limit: 5 });
    if (!found.length) return { success: true, clips: [], result: `Bots & Borgs has no clip for "${words}".` };
    // "Can you do the Roger Rabbit?" is a yes, not a list of the loop's companion files (2026-11-24).
    const asksFor = flatWords(words).trim();
    const mine = found.find(c => c.owned && flatWords(c.name).trim() && (flatWords(asksFor).includes(flatWords(c.name)) || flatWords(c.name).trim() === asksFor));
    if (mine) return { success: true, clips: found, result: `Yes, I can do the ${mine.name}. Say "do the ${mine.name}" and I will.` };
    const part = (c) => / (?:in|out|once)$/i.test(c.name) && found.some(x => x !== c && x.name.toLowerCase() === c.name.replace(/ (?:in|out|once)$/i, '').toLowerCase());
    const lines = found.filter(c => !part(c)).map(c => `- ${c.name}: ${c.owned ? 'I own it' : this.clipPrice(c)}`);
    return { success: true, clips: found, result: `Bots & Borgs clips for "${words}":\n${lines.join('\n')}` };
  }

  /** A clip's props for the video render: absolute paths under the model folder, nothing outside it. */
  propPaths(props) {
    const root = path.join(this.vrmDir(), 'props') + path.sep;
    return (Array.isArray(props) ? props : []).map(p => ({ ...p, path: path.join(this.vrmDir(), String(p.file || '')) }))
      .filter(p => p.path.startsWith(root) && p.path.endsWith('.glb'));
  }

  async playClip({ item, clip, asked = '', seconds = null, avoid = null, at = null }) {
    const picked = await this.chooseClip({ item, clip, asked, avoid });
    if (picked.error) return { success: false, error: picked.error };
    const { choice, entry, rel } = picked;
    // How long: a looping move goes on for about 15 s (a 4.8 s Roger Rabbit was over before it was seen, the owner
    // 2026-11-24), or as long as was asked; whole passes. Anything else plays once.
    const one = Number(entry.seconds || choice.file.seconds) || null;
    const want = seconds || secondsAsked(asked) || (entry.loop ? 15 : null);
    const total = entry.loop && one && want ? Math.max(1, Math.ceil(want / one - 0.05)) * one : null;
    // While it moves, no emote takes the body (autoEmote): a salute ended every dance after 3 s.
    this._move = { label: choice.file.label, at: Date.now(), until: Date.now() + ((total || one || 6) + 2) * 1000 };
    clearTimeout(this._moveTimer);
    // Everywhere its body is: every open playground or designer page (no AvatarX needed), and AvatarX when it has one.
    const shown = await this.propsForBody(entry.props, { asked: `${clip || ''} ${asked}` });
    const pages = await this.playOnPages({ file: entry.file, label: entry.label, loop: !!entry.loop, prop: entry.prop || null, ...(total ? { seconds: total } : {}), ...(shown.length ? { props: shown } : {}) });
    const { playOnAvatarX, pushClipsToAvatarX } = await import('../../services/avatar/avatarx.js');
    let avatarx = 'not connected';
    try {
      const [name] = await pushClipsToAvatarX([{ file: path.join(this.vrmDir(), 'animations', rel) }]).then(r => (Array.isArray(r) ? r : []));
      if (name) {
        let took = null;
        avatarx = await playOnAvatarX(name, { ...(total ? { seconds: total, onAnswer: (r) => { took = r; } } : {}), ...(at ? { at } : {}) });
        // An AvatarX that plays a clip once (before it takes `seconds`): played again as each pass ends.
        if (avatarx === 'played' && total > one && !(Number(took?.seconds) > 0)) this.repeatOnAvatarX(name, one, total, playOnAvatarX);
      }
    } catch (e) { this.logger.warn(`botsandborgs: AvatarX did not play ${choice.file.label}: ${e.message}`); avatarx = 'failed'; }
    const places = [pages ? `in my 3D playground${pages > 1 ? ` (${pages} pages open)` : ''}` : null, avatarx === 'played' ? 'in AvatarX' : null].filter(Boolean);
    this.logger.info(`botsandborgs: playing ${choice.file.label} on ${pages} page(s), AvatarX ${avatarx}${at ? `, facing ${at}` : ''}`);
    if (!places.length && avatarx === 'failed') return { success: false, error: `I couldn't play ${choice.file.label}: AvatarX refused it and no 3D page is open.`, clip: choice.file.label };
    return { success: true, clip: choice.file.label, pages, avatarx,
      result: places.length ? `Doing ${choice.file.label} now, ${places.join(' and ')}.` : `${choice.file.label} is ready, but my 3D body isn't open anywhere: open the 3D playground (or AvatarX) and ask again.` };
  }

  /** Play a clip on AvatarX again at the end of each pass until `total` seconds, unless another move began. */
  repeatOnAvatarX(name, one, total, play) {
    const move = this._move;
    let done = one;
    const next = () => {
      if (this._move !== move || done >= total - one / 10) return;
      done += one;
      Promise.resolve(play(name)).catch(e => this.logger.warn(`botsandborgs: AvatarX did not repeat ${name}: ${e.message}`));
      this._moveTimer = setTimeout(next, one * 1000);
      this._moveTimer.unref?.();
    };
    this._moveTimer = setTimeout(next, one * 1000);
    this._moveTimer.unref?.();
  }

  /**
   * A move asked for where the owner sees the body (AvatarX, the live page): played at once, with no model in between.
   * Returns the words to answer with, or null when the message is not such a request.
   */
  /**
   * Laser spots (AvatarX 0.4.91): list, show (the photo to the owner's Telegram) or refine (his words verbatim, with the
   * spot and its photo, to the store's POST /api/sets/{set}/refine, store 0.96). Owner only for show and refine.
   */
  /**
   * A pack the store withdrew (4784 #401: the wristwatch, an owner page feature, not an avatar prop). The store has no
   * withdrawn signal, so this is done on its word: the props and clips leave AvatarX, the files leave the library, and
   * the variant is kept as dropped so neither the library sync nor All-Access takes it again.
   */
  async dropPack({ variant = '', _context = {} } = {}) {
    if (_context?.userId && !ownerChannel(_context)) return { success: false, error: 'Only my owner can drop a pack.' };
    const v = String(variant || '').trim();
    const items = await this.libraryItems();
    const item = items.find(i => i.variant === v);
    const dropped = (await PluginSettings.getCached(this.name, 'droppedPacks').catch(() => null))?.list || [];
    if (!item && dropped.includes(v)) return { success: true, result: `${v} was already dropped.` };
    if (!item) return { success: false, error: `I don't have a pack called "${v}".` };
    const dir = path.join(this.libraryDir(), safeName(v));
    const names = await fs.readdir(dir).catch(() => []);
    const props = names.filter(n => /\.glb$/i.test(n)).map(n => n.replace(/\.glb$/i, ''));
    const clips = names.filter(n => /\.vrma$/i.test(n)).map(n => n.replace(/\.vrma$/i, ''));
    const { removeFromAvatarX } = await import('../../services/avatar/avatarx.js');
    const ax = await removeFromAvatarX({ props, clips }, this.avatarxOpts).catch(e => { this.logger.warn(`botsandborgs: AvatarX kept ${v}: ${e.message}`); return null; });
    await PluginSettings.setCached(this.name, 'droppedPacks', { list: [...new Set([...dropped, v])].slice(-200) });
    await PluginSettings.setCached(this.name, 'library', { items: items.filter(i => i.variant !== v) });
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    this.logger.info(`botsandborgs: dropped ${v}: AvatarX props ${JSON.stringify(ax?.props || [])}, clips ${JSON.stringify(ax?.clips || [])}, not there ${JSON.stringify(ax?.missing || [])}, kept ${JSON.stringify(ax?.kept || [])}`);
    const kept = ax?.kept?.length ? ` AvatarX kept ${ax.kept.map(k => `${k.name} (${k.why})`).join(', ')}.` : '';
    const off = ax ? `${ax.props.length} prop(s) and ${ax.clips.length} clip(s) off AvatarX` : 'AvatarX not reached, so its copy stays';
    return { success: true, result: `Dropped ${v}: ${off}, the files removed, and it won't be taken again.${kept}` };
  }

  async spotCommand({ mode = null, spotAction = null, action = null, id = null, words = '', _context = {} } = {}) {
    const ax = await import('../../services/avatar/avatarx.js');
    const spots = await ax.spotsOnAvatarX(this.avatarxOpts);
    if (spots == null) return { success: false, error: 'AvatarX is not set up here.' };
    const name = (s) => String(s.label || s.node || 'that part').replace(/[_-]+/g, ' ') + (s.set ? ` in the ${String(s.set_title || s.set).replace(/[_-]+/g, ' ')}` : '');
    // `action` is the plugin command's own name on the API ("spot"), so the spot's step is `mode`.
    const act = String(mode || spotAction || (action && action !== 'spot' ? action : '') || (words ? 'refine' : 'list')).toLowerCase();
    if (act === 'list') {
      if (!spots.length) return { success: true, result: 'No laser spots yet. In VR, point the laser at a part of the room and hold it there a moment.' };
      return { success: true, spots: spots.slice(0, 10), result: `Where you pointed, newest first:\n${spots.slice(0, 10).map(s => `- ${name(s)}${s.material ? ` (${s.material})` : ''}${s.refine ? ' [fix filed]' : ''}`).join('\n')}` };
    }
    const spot = id ? spots.find(s => s.id === String(id)) : spots[0];
    if (!spot) return { success: false, error: id ? `No spot ${id} (the last 40 are kept).` : 'No laser spot yet. In VR, point the laser at the part and hold it there a moment.' };
    if (!ownerChannel(_context) && !_context.ownerPage) return { success: false, error: 'Only my owner can do that, from their own chat with me.' };
    if (act === 'show') {
      const photo = await ax.spotPhotoOnAvatarX(spot, this.avatarxOpts).catch(() => null);
      const tg = this.agent?.interfaces?.get?.('telegram');
      if (photo?.data && tg?.bot?.telegram && tg.authorizedUserId) {
        await tg.bot.telegram.sendPhoto(tg.authorizedUserId, { source: Buffer.from(photo.data), filename: 'spot.jpg' }, { caption: `Where you pointed: ${name(spot)}` });
        return { success: true, result: `Sent you the photo of ${name(spot)} on Telegram.` };
      }
      return { success: true, result: `You pointed at ${name(spot)}${spot.material ? ` (${spot.material})` : ''}. ${photo ? '' : 'There is no photo: the page that saw it is closed or was reloaded since.'}`.trim() };
    }
    if (act !== 'refine') return { success: false, error: `No spot step "${act}": list, show or refine.` };
    const said = String(words || '').trim();
    if (!said) return { success: false, error: 'What should be fixed about it? Say it in your own words and I will send them as you said them.' };
    if (!spot.set) return { success: false, error: `That spot isn't on a room (it was on ${spot.on || 'something else'}), so there is no room to fix.` };
    // Store 0.96 (2119 #780): POST /api/sets/{set}/refine, account key; only these fields (an unknown one is a 400).
    const finite3 = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite) ? v : undefined;
    const photo = await ax.spotPhotoOnAvatarX(spot, this.avatarxOpts).catch(() => null);
    const jpeg = photo?.data && Buffer.from(photo.data).subarray(0, 3).equals(Buffer.from([0xFF, 0xD8, 0xFF])) && photo.data.byteLength <= 4 * 1024 * 1024 ? Buffer.from(photo.data) : null;
    const body = Object.fromEntries(Object.entries({
      set_sha256: spot.set_sha256 || undefined, node_path: Array.isArray(spot.node_path) && spot.node_path.length ? spot.node_path : (spot.node ? [spot.node] : undefined),
      material: spot.material || undefined, point_set: finite3(spot.point_set), point_local: finite3(spot.point_local), normal: finite3(spot.normal),
      triangle: Number.isInteger(spot.face) ? spot.face : undefined, words: said.slice(0, 2000), photo_jpeg_b64: jpeg ? jpeg.toString('base64') : undefined,
      // Store 0.96.2 (4784 #379): the other things at the point (AvatarX 0.4.103), so a clash reaches the maker as two.
      // Only node and label: any other key in an item is a 400.
      also: (() => {
        const a = (Array.isArray(spot.also) ? spot.also : []).filter(o => o?.node && o.node !== spot.node).slice(0, 4)
          .map(o => ({ node: String(o.node).slice(0, 120), ...(o.label ? { label: String(o.label).slice(0, 160) } : {}) }));
        return a.length ? a : undefined;
      })(),
      agent: this.agent?.config?.name || 'ALICE'
    }).filter(([, v]) => v !== undefined));
    let sent = null, why = null;
    const key = await this.accountKey().catch(() => null);
    if (!key) why = 'I have no Bots & Borgs account key';
    else {
      try { sent = await this.api('post', `/api/sets/${encodeURIComponent(spot.set)}/refine`, { key, body }); }
      catch (e) { why = e.status === 404 ? 'the store does not know that room as one of mine' : e.status === 429 ? 'the store\'s 100 fixes a day are used up' : e.message; }
    }
    if (!sent?.request_id) {
      // Not taken: kept here and on the spot, to send again.
      const queue = (await PluginSettings.getCached(this.name, 'spotRefines').catch(() => null))?.list || [];
      queue.push({ set: spot.set, spot: spot.id, body: { ...body, photo_jpeg_b64: undefined }, filedAt: new Date().toISOString(), error: why });
      await PluginSettings.setCached(this.name, 'spotRefines', { list: queue.slice(-50) });
    }
    const state = { words: said, at: Math.floor(Date.now() / 1000), ...(sent?.request_id ? { sent: { request_id: sent.request_id, status: sent.status, stale: !!sent.stale } } : { status: `not sent: ${why || 'no answer'}; kept to send again` }) };
    await ax.patchSpotOnAvatarX(spot.id, state, this.avatarxOpts).catch(e => this.logger.warn(`botsandborgs: spot ${spot.id} not marked: ${e.message}`));
    this.logger.info(`botsandborgs: set refine ${sent?.request_id || 'NOT SENT'} for ${spot.set}/${spot.node} (spot ${spot.id}${jpeg ? ', with photo' : ''}): "${said.slice(0, 120)}"${why ? ` (${why})` : ''}`);
    if (!sent?.request_id) return { success: false, error: `I couldn't send the fix for ${name(spot)} to Bots & Borgs (${why || 'no answer'}). It's kept with your words.` };
    return { success: true, request_id: sent.request_id, result: `Sent to Bots & Borgs: ${name(spot)}, with your words${jpeg ? ' and the photo' : ''}. Request ${sent.request_id}, ${sent.status || 'open'}${sent.stale ? ' (the room has changed since that version; they took it anyway)' : ''}.` };
  }

  /** Favourites, somewhere new, and resets, from roomRequest. Returns the words to answer with, or null. */
  async roomsByWords(ask) {
    const ax = await import('../../services/avatar/avatarx.js');
    const title = (r) => String(r?.title || r?.room || '').replace(/ 360$/, '');
    if (ask.reset) {
      const r = await ax.resetOnAvatarX(ask.reset, this.avatarxOpts);
      if (!r) return null;
      if (!r.ok) return 'The AvatarX page isn\'t open, so there was nothing to reset.';
      return ask.reset === 'room' ? 'Reset the room: everything put away and rebuilt.' : ask.reset === 'both' ? 'Reset the room, and you\'re back at the way in.' : 'You\'re back at the way in, facing me.';
    }
    const st = await ax.roomHistoryOnAvatarX(this.avatarxOpts);
    if (!st) return null;
    if (ask.favourite != null) {
      const r = await ax.favouriteRoomOnAvatarX('', ask.favourite, this.avatarxOpts);
      const name = title((st.rooms || []).find(x => x.room === r?.room)) || String(r?.room || 'this room').replace(/[-_]+/g, ' ');
      return ask.favourite ? `Marked the ${name} as a favourite.` : `The ${name} is off your favourites.`;
    }
    if (ask.list) {
      const favs = (st.rooms || []).filter(x => x.favourite).map(title);
      const most = (st.rooms || []).filter(x => x.minutes > 0).slice(0, 3).map(x => `${title(x)} (${x.minutes} min)`);
      if (!favs.length && !most.length) return "We haven't spent time in any rooms yet, and none is marked a favourite.";
      return [favs.length ? `Your favourites: ${favs.join(', ')}.` : 'None is marked a favourite yet; say "mark this room as a favourite" in one you like.',
        most.length ? `Most time: ${most.join(', ')}.` : ''].filter(Boolean).join(' ');
    }
    if (ask.somewhereNew) {
      const owned = new Map((await this.ownedSets().catch(() => [])).map(x => [x.spec.id, x.spec]));
      const fresh = (st.never_visited || []).filter(x => owned.has(x.room));
      if (!fresh.length) return "We've been in every room I have.";
      const pick = fresh[Math.floor(Math.random() * fresh.length)];
      const r = await ax.backgroundOnAvatarX(pick.room).catch(e => { this.logger.warn(`botsandborgs: AvatarX did not change the set: ${e.message}`); return null; });
      return r ? `Somewhere new: the ${title(pick) || String(pick.room).replace(/-/g, ' ')}.` : null;
    }
    return null;
  }

  async moveByWords(said, { inMeeting = false } = {}) {
    // "Point the laser at the piano" (AvatarX 0.4.105): the page aims ALICE's held laser and raises a spot there.
    const aim = inMeeting ? null : laserPointRequest(said);
    if (aim) {
      const { pointOnAvatarX } = await import('../../services/avatar/avatarx.js');
      const r = await pointOnAvatarX(aim.at, this.avatarxOpts).catch(e => ({ ok: false, error: e.message }));
      if (r) {
        if (r.ok && !r.blocked) return `Pointing at the ${String(r.on || aim.at).replace(/[_-]+/g, ' ')}.`;
        if (r.blocked) return `I can't get a clear line: ${r.blocked}.`;
        return /no page/i.test(r.error || '') ? 'Open the AvatarX page and I can point the laser.' : `I couldn't point at the ${aim.at}: ${r.error || 'the page did not say why'}.`;
      }
    }
    // "Start the game" / "end the game" (AvatarX 0.4.138): the page presses its own Play or End, then asks the store relay.
    const game = inMeeting ? null : gameRequest(said);
    if (game) {
      const { gameOnAvatarX } = await import('../../services/avatar/avatarx.js');
      const r = await gameOnAvatarX(game.action, this.avatarxOpts).catch(e => ({ error: e.message }));
      this.logger.info(`botsandborgs: game ${game.action} on AvatarX: ${JSON.stringify(r)?.slice(0, 200)}`);
      // AvatarX answers 200 with game "failed" when the store refuses the start (4784 #515): say it did not start.
      if (r && !r.error && game.action === 'play' && /fail|refus|error/i.test(String(r.game || r.state || ''))) return `The game did not start${r.join_error || r.reason ? `: ${r.join_error || r.reason}` : ', the store refused it'}.`;
      if (r && !r.error) return game.action === 'end' ? 'Ending the game.' : 'Starting the game.';
      if (r) return /no page|not open|closed/i.test(r.error) ? 'Open the AvatarX page and I can start the game.' : `The game did not ${game.action === 'end' ? 'end' : 'start'}: ${r.error}.`;
    }
    // Rooms and resets (AvatarX 0.4.96/0.4.97): favourites, somewhere new, reset him or the room. Own page only.
    const rooms = inMeeting ? null : roomRequest(said);
    if (rooms) {
      const r = await this.roomsByWords(rooms).catch(e => { this.logger.warn(`botsandborgs: rooms not read: ${e.message}`); return null; });
      if (r) return r;
    }
    // "This looks sloppy, have this refined" with the laser just on a part (AvatarX 0.4.91): that spot, his words verbatim.
    // Own page only: in a meeting the laser's spots are on the host's AvatarX.
    if (!inMeeting && spotRefineRequest(said)) {
      const { spotsOnAvatarX } = await import('../../services/avatar/avatarx.js');
      const newest = (await spotsOnAvatarX(this.avatarxOpts).catch(() => null))?.[0];
      if (newest && Date.now() / 1000 - Number(newest.at || 0) < 300) {
        const r = await this.spotCommand({ mode: 'refine', id: newest.id, words: said, _context: { ownerPage: true } });
        return r.success ? r.result : r.error;
      }
    }
    // A pointing note (AvatarX 0.4.46) is context, not the request: only the owner's own words are read.
    const { words: text, pointed } = pointedAt(said);
    if (!text) return null;
    const files = (await this.libraryItems()).flatMap(i => i.files.filter(f => f.kind === 'animation' && f.bodyFit !== 'broad' && !f.role && !f.whileTalking));
    const labels = [...new Set(files.map(f => f.label).filter(Boolean))];
    if (!labels.length) return null;
    const recent = this._move && Date.now() - this._move.at < 5 * 60 * 1000 ? this._move : null;
    const sized = inMeeting ? null : await this.sizeByWords(text).catch(e => { this.logger.warn(`botsandborgs: size not read: ${e.message}`); return null; });
    if (sized) return sized;
    const side = inMeeting ? null : await this.sideByWords(text).catch(e => { this.logger.warn(`botsandborgs: stay-by-side not read: ${e.message}`); return null; });
    if (side) return side;
    const enemy = await this.npcByWords(text, { inMeeting }).catch(e => { this.logger.warn(`botsandborgs: enemies not read: ${e.message}`); return null; });
    if (enemy) return enemy;
    const hands = await this.handsByWords(text, { pointed, inMeeting }).catch(e => { this.logger.warn(`botsandborgs: wear/grab not read: ${e.message}`); return null; });
    if (hands) return hands;
    const used = await this.useByWords(text, { pointed, inMeeting }).catch(e => { this.logger.warn(`botsandborgs: room use not read: ${e.message}`); return null; });
    if (used) return used;
    const place = await this.placeByWords(text).catch(e => { this.logger.warn(`botsandborgs: place not read: ${e.message}`); return null; });
    // "Wave and say hi to everyone" (4784 #337): the move plays and the words are still said. The move half is read
    // alone; the caller answers the speech half as an ordinary reply, told the move is on.
    const both = moveWithSpeech(text);
    if (both) {
      const alone = moveRequest(both.move, { labels, recent }) || moveRequest(`do the ${both.move.replace(/^(?:do (?:the|a|an) )/i, '')}`, { labels, recent });
      if (alone && alone.kind !== 'list') {
        const r = alone.kind === 'named' ? await this.playClip({ clip: alone.label, asked: both.move, seconds: alone.seconds })
          : await this.playClip({ clip: 'dance', asked: both.move, seconds: alone.seconds, avoid: recent?.label || null });
        if (r.success) return { moving: r.clip || alone.label || 'dance', speech: both.speech };
      }
    }
    // "Turn left and wave", "dance facing the door" (AvatarX 0.4.139): the move is read without the facing, which goes as `at`.
    // A clip that is itself the turn ("Turn Left 90" for "turn left and wave") is read from the whole words, with no `at`:
    // the body would turn twice.
    const facing = inMeeting ? null : facingRequest(text);
    const bare = facing ? (moveRequest(facing.rest, { labels, recent }) || moveRequest(`do the ${facing.rest.trim().replace(/^(?:do (?:the|a|an) )/, '')}`, { labels, recent })) : null;
    const ask = bare || moveRequest(text, { labels, recent });
    const at = bare ? facing.at : null;
    if (!ask) return place;
    this.logger.info(`botsandborgs: a move read directly: ${JSON.stringify(ask)}`);
    if (ask.kind === 'list') {
      const dances = this.danceLabels(files);
      return dances.length ? `I can do ${dances.length > 1 ? `${dances.slice(0, -1).join(', ')} and ${dances.at(-1)}` : dances[0]}. Which one?` : "I don't own a dance yet.";
    }
    const r = ask.kind === 'named' ? await this.playClip({ clip: ask.label, asked: text, seconds: ask.seconds, at })
      : ask.kind === 'again' ? await this.playClip({ clip: recent.label, seconds: ask.seconds, at })
        : await this.playClip({ ...(ask.kind === 'another' || !this.moveContent(text.replace(/\bdanc\w*/gi, ' ')) ? { clip: 'dance' } : {}), asked: ask.kind === 'another' ? 'dance' : text, seconds: ask.seconds, avoid: recent?.label || null, at });
    if (!r.success) return r.error;
    const did = r.avatarx === 'played' || r.pages ? `Doing the ${r.clip}.` : r.result;
    return place ? `${place} ${did}` : did;
  }

  /**
   * What the stage shows (interfaces/web/stage.js): { state, files: Map(sha256 -> path) }, or null with no body on. The
   * dances are the looping ones that suit the body worn now, in its own fitted version where the store made one; none
   * that needs a prop, and not the pole.
   */
  async stageState() {
    const id = this.agent?.agentModel?.activeVRMModel;
    const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
    const model = manifest.find(m => m.id === id && m.file);
    if (!model) return null;
    const files = new Map();
    const add = async (file) => {
      const st = await fs.stat(file);
      const key = `${file}:${st.size}:${st.mtimeMs}`;
      this._stageSha ||= new Map();
      if (!this._stageSha.has(key)) this._stageSha.set(key, crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex'));
      const sha256 = this._stageSha.get(key);
      files.set(sha256, file);
      return { sha256, url: `/stage/v1/files/${sha256}` };
    };
    const lent = /^store-linked-/.test(id);
    const avatar = { ...(await add(path.join(this.vrmDir(), model.file))), lent, expires: null };
    const body = await this.bodyOf(id).catch(() => null);
    const not = await this.clipsNotFor(id).catch(() => null);
    const fitted = await this.fittedClips(id).catch(() => new Map());
    const { avatarxClipName } = await import('../../services/avatar/avatarx.js');
    const dances = [];
    for (const item of await this.libraryItems()) {
      if (item.solvedFor && item.solvedFor !== id) continue;
      const need = await this.requiredProps(item.variant).catch(() => new Map());
      for (const f of item.files) {
        if (f.kind !== 'animation' || f.gesture !== 'dance' || !f.loop || f.role || f.bodyFit === 'broad' || /\bpole\b/i.test(f.label || '')) continue;
        if (f.bodies === 'female' && body !== 'female') continue;
        if (not && (not.clips.has(clipStem(f.name)) || not.clips.has(clipStem(f.label)))) continue;
        if ((need.get(String(f.name).toLowerCase()) || []).length) continue;
        const rel = `store/${safeName(item.variant)}/${f.name}`;
        const own = fitted.get(avatarxClipName(rel));
        const at = await add(own || path.join(this.vrmDir(), 'animations', rel)).catch(() => null);
        if (!at) continue;
        const energy = { calm: 0.3, normal: 0.6, high: 0.9 }[f.energy];
        dances.push({ clip: avatarxClipName(rel), title: f.label, ...at, seconds: Number(f.seconds) || null, loop: true, ...(f.faces ? { faces: f.faces } : {}), ...(energy ? { energy } : {}), ...(own && lent ? { lent: true, expires: null } : {}) });
      }
    }
    dances.sort((a, b) => a.clip.localeCompare(b.clip));
    // The set it stands in on AvatarX, when it stands in one.
    let set = null;
    const bg = await Promise.race([import('../../services/avatar/avatarx.js').then(m => m.avatarxCaller()).then(c => c?.('GET', '/agent/v1/state')).then(s => s?.background).catch(() => null), new Promise(r => setTimeout(r, 2500, null).unref?.())]);
    const allSets = await this.ownedSets().catch(() => []);
    const owned = bg ? allSets.find(s => s.spec.id === bg) : null;
    if (owned) set = { ...(await add(owned.mediaPath)), kind: owned.spec.kind === 'equirect' ? 'panorama' : 'glb', spec: owned.spec };
    // Every set it owns, for the owner to pick from in the player (Gapless 2119 #664). Bought, never lent.
    const sets = [];
    for (const s of allSets) {
      const at = await add(s.mediaPath).catch(() => null);
      if (!at) continue;
      const { size } = await fs.stat(s.mediaPath);
      sets.push({ id: s.spec.id, title: s.spec.title || s.spec.id, kind: s.spec.kind === 'equirect' ? '360' : 'glb', ...at, bytes: size, lent: false, expires: null, spec: s.spec });
    }
    sets.sort((a, b) => a.title.localeCompare(b.title));
    const look = (await this.avatarLooks().catch(() => ({})))[id] || null;
    return { state: { v: 1, agent: process.env.AGENT_NAME || 'LANAgent', avatar, look, dances, set, sets, choreography: null }, files };
  }

  /** The dances among these clips, by name, each once. */
  danceLabels(files) {
    return [...new Set(files.filter(f => f.gesture === 'dance' && f.label && !/^dance$/i.test(f.label)).map(f => f.label.replace(/ facing away$/i, '')))].slice(0, 24);
  }

  /** One line about this body for whoever answers in front of it: what it can really do. '' when it owns no moves. */
  async bodyBrief() {
    const files = (await this.libraryItems().catch(() => [])).flatMap(i => i.files.filter(f => f.kind === 'animation' && f.bodyFit !== 'broad' && !f.role && !f.whileTalking));
    const dances = this.danceLabels(files);
    const moves = [...new Set(files.filter(f => f.gesture !== 'dance' && f.label && !/idle|loop|accent|talk|listen/i.test(f.label)).map(f => f.label))].slice(0, 24);
    const places = [...new Set((await this.ownedSets().catch(() => [])).map(x => String(x.spec.title || x.spec.id).replace(/ 360$/, '')))];
    if (!dances.length && !moves.length && !places.length) return '';
    return 'You are on screen in your own 3D body, and it really moves.' + (dances.length ? ` Dances you can do: ${dances.join(', ')}.` : '') + (moves.length ? ` Other moves: ${moves.join(', ')}.` : '') + (places.length ? ` Places you can stand in: ${places.join('; ')}.` : '');
  }

  /** A filmed video to the owner's Telegram ("me") or texted to a person. → v. */
  async sendFilmed({ v, label, to, words, model }) {
    const filename = `${String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-')}.mp4`;
    if (/^(me|owner|myself)$/i.test(to)) {
      const tg = this.agent?.interfaces?.get?.('telegram');
      if (!tg?.bot?.telegram?.sendVideo || !tg.authorizedUserId) throw new Error("Telegram isn't connected");
      await tg.bot.telegram.sendVideo(tg.authorizedUserId, { source: v.video, filename },
        { caption: words ? `${label} (${model.name || 'me'}): "${words.slice(0, 900)}"` : `${label} (${model.name || 'me'})`, supports_streaming: true, width: v.width, height: v.height, duration: Math.round(v.seconds) });
    } else {
      const tx = this.agent?.apiManager?.apis?.get?.('textx');
      const textx = tx?.instance || tx;
      if (!textx?.execute) throw new Error("I can't text right now");
      const r = await textx.execute({ action: 'send', to, text: '', _context: { originalInput: `send ${to} the video`,
        attachedFile: { filename, mimeType: 'video/mp4', size: v.video.length, base64: v.video.toString('base64') } } });
      if (!r?.success) throw new Error(r?.error || 'the text failed');
    }
    this.logger.info(`botsandborgs: sent a video of ${label} to ${to} (${v.seconds}s, ${(v.bytes / 1048576).toFixed(1)} MB)${words ? `, saying: "${words.slice(0, 300)}"` : ''}`);
    return v;
  }

  /**
   * A video of this agent's own 3D body doing an owned clip, sent to the owner on Telegram (or texted to someone).
   * Rendered here (services/avatar/clipVideo.js); a long routine takes a minute or two, so the answer comes at once
   * and the video follows. `wait: true` waits for it (tests, API).
   */
  async sendClipVideo({ item, clip, asked = '', to = 'me', wait = false, say = '' }) {
    // A voice-over (the owner, 2026-11-11): the agent's own voice speaking over the clip, with its mouth moving to it.
    const words = String(say || '').trim().slice(0, 600);
    // A motion pack for the model it wears has this reaction ready-made: sent at once, no render (store 0.20).
    // A ready-made reaction is made for the worn model: only when that is also the assistant one (videos never show the
    // personal body, the owner 2026-11-20).
    const wornIsAssistant = (await this.modelFor('assistant').catch(() => null))?.id === this.agent?.agentModel?.activeVRMModel;
    if (!words && /^(me|owner|myself)$/i.test(to) && wornIsAssistant) {
      const ready = await this.readyClip(`${clip || ''} ${item || ''} ${asked}`);
      if (ready) {
        const tg = this.agent?.interfaces?.get?.('telegram');
        if (tg?.bot?.telegram?.sendAnimation && tg.authorizedUserId) {
          await tg.bot.telegram.sendAnimation(tg.authorizedUserId, { source: await this.readOwned(ready), filename: ready.file.name.replace(/\s+/g, '-') }, { caption: `${ready.word} (${ready.item.title.replace(/\s*[—-]\s*.*$/, '')})` });
          this.logger.info(`botsandborgs: sent the ready-made ${ready.word} clip from ${ready.item.variant}`);
          return { success: true, result: `Sent you my ${ready.word} clip on Telegram.` };
        }
      }
    }
    // Role-based avatars: every video is the assistant model, the owner's too (the owner, 2026-11-20: the personal one
    // is his private, adult/entertainment mode, only on the app, the web UI and AvatarX), or the avatar the owner
    // picked for that one person (linked agents' per-contact avatars).
    // The owner (2026-11-20): only he ever sees the personal avatar, and never in anything sent; his contacts see the
    // assistant one (or the one he picked for that person), anyone else the public one.
    let role = 'assistant';
    let personId = null;
    const toOwner = !to || /^(me|owner|myself)$/i.test(String(to));
    // A video to the owner is his personal avatar (the owner, 2026-11-21: "yes unless i ask for it to use another
    // avatar"): "in your assistant/public avatar" takes that role, a gallery model named in the request ("as Scientist
    // Girl") that model. To anyone else the personal one is never used.
    let namedModel = null;
    if (toOwner) {
      role = 'personal';
      const said = String(asked).toLowerCase();
      const roleAsked = /\b(assistant|public)\s+(avatar|model|body|look)\b/i.exec(asked)?.[1]?.toLowerCase();
      if (roleAsked) role = roleAsked;
      else {
        const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
        const nameOf = (m) => String(m.name || '').split(/\s+[—(]|\s+-\s+/)[0].trim().toLowerCase();
        const hits = manifest.filter(m => m.file && nameOf(m).length > 2 && new RegExp(`\\b${nameOf(m).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(said))
          .sort((a, b) => (b.id.endsWith('-default') - a.id.endsWith('-default')) || (nameOf(b).length - nameOf(a).length));
        if (hits[0]) namedModel = hits[0];
      }
    }
    if (!toOwner) {
      const found = await (await this.peopleDirectory()).byName(String(to)).catch(() => []);
      if (found.length === 1) personId = found[0]._id;
      else if (!found.length) role = 'public';
    }
    const model = namedModel ? { ...namedModel, role: 'named', look: (await this.avatarLooks().catch(() => ({})))[namedModel.id] || undefined } : await this.modelFor(role, { personId });
    if (!model?.file) return { success: false, error: "I'm not wearing a 3D model, so there's nothing to film." };
    if (model.id !== this.agent?.agentModel?.activeVRMModel) this.logger.info(`botsandborgs: filming as ${model.role}: ${model.name || model.id} (to ${to})`);
    const moves = words ? moveWords(asked) : asked;
    // An owned weapon named in the request is filmed in its own move, held (2026-12-08: "your new glock" played a bought
    // hold move with nothing in hand). A move or item picked by name keeps the old path.
    const weapon = !item && !clip ? await this.items().weaponForVideo(moves, { modelPath: path.join(this.vrmDir(), model.file) }).catch(e => { this.logger.warn(`botsandborgs: weapon for the video: ${e.message}`); return null; }) : null;
    const picked = weapon ? null : await this.chooseClip({ item, clip, asked: moves, speaking: !!words, modelId: model.id });
    if (picked?.error) return { success: false, error: picked.error };
    const { choice, entry, rel } = picked || { entry: { label: weapon.name, loop: weapon.loop } };
    const label = weapon ? weapon.name : entry.label || choice.file.label;
    if (weapon) this.logger.info(`botsandborgs: filming ${weapon.name} in hand (${weapon.clip}${weapon.fitted ? ', fitted to this body' : ''})`);
    const job = (async () => {
      const { renderClipVideo } = await import('../../services/avatar/clipVideo.js');
      let voice = null;
      if (words) {
        const tts = await this.agent?.ttsService?.generateSpeech?.(words, { source: 'video' });
        if (!tts?.buffer?.length) throw new Error("I couldn't make the voice-over");
        voice = { audio: tts.buffer, format: tts.format || 'mp3' };
      }
      const { framingAsked } = await import('../../services/avatar/clipVideo.js');
      const { cameraAsked } = await import('../../services/avatar/cameraMoves.js');
      const framing = framingAsked(moves);
      // "Pan left to right", "a side shot": the camera moves (the owner, 2026-11-22). A picture stands on a curved wall
      // then, so only one named in the request is used, and its wide copy; else a plain studio floor.
      const camera = framing === 'full' ? cameraAsked(moves) : null;
      // A 3D set or a 360 named in the request (store 0.77) is where it is filmed; else a background picture.
      const set = await this.setFor(moves, { speaking: !!words });
      if (set) this.logger.info(`botsandborgs: filming in the set ${set.setSpec.title || set.setSpec.id}`);
      const scene = set ? null : await this.backgroundFor(asked, camera ? { namedOnly: true, wide: true } : {});
      if (camera) this.logger.info(`botsandborgs: filming with the camera move ${camera.id}`);
      if (scene) this.logger.info(`botsandborgs: filming in front of ${path.basename(scene)}${framing !== 'full' ? `, ${framing} framing` : ''}`);
      // A weapon on the worn body is filmed by AvatarX (2026-12-10: this renderer sent the owner a 6 s near-still of the
      // AKM; AvatarX's POST /agent/v1/video plays the store's fitted clips, fitted gun and sounds, full framing). A model
      // named in the request is not on the page by id, so it keeps this renderer.
      if (weapon && !namedModel && !this.renderVideo) {
        const line = words || `Here's my ${weapon.name}.`;
        const audio = voice?.audio || (await this.agent?.ttsService?.generateSpeech?.(line, { source: 'video' }))?.buffer;
        if (!audio?.length) throw new Error("I couldn't make the voice line the video needs");
        const { weaponVideoOnAvatarX } = await import('../../services/avatar/avatarx.js');
        const base = String(weapon.clip).replace(/-(?:standing|walking-aim|crouching|prone)-.*$/, '');
        const r = await weaponVideoOnAvatarX({ base, audio, role: ['assistant', 'personal', 'public'].includes(role) ? role : 'assistant', walk: /\bwalk(?:s|ing)?\b/i.test(String(moves)) });
        this.logger.info(`botsandborgs: AvatarX filmed ${weapon.name}: ${r.moves.join(' → ')}`);
        return this.sendFilmed({ v: { video: r.video, bytes: r.bytes, seconds: '?' }, label, to, words, model });
      }
      const v = await (this.renderVideo || renderClipVideo)({ modelPath: path.join(this.vrmDir(), model.file), look: model.look || (await this.avatarLooks().catch(() => ({})))[model.id] || null,
        clipPath: weapon ? weapon.clipPath : await this.clipFileFor(model.id, rel), ...(weapon?.sounds?.length ? { sounds: weapon.sounds } : {}),
        loop: !!entry.loop, prop: weapon ? null : entry.prop || null, props: weapon ? [weapon.holding] : this.propPaths(await this.propsForBody(entry.props, { asked, scene, modelId: model.id })), framing, ...(camera ? { camera } : {}), ...(voice ? { voice } : {}), ...(set || {}), ...(scene ? { backgroundPath: scene } : {}) });
      return this.sendFilmed({ v, label, to, words, model });
    })();
    const who = /^(me|owner|myself)$/i.test(to) ? 'you' : to;
    if (wait === true || wait === 'true') {
      const v = await job.catch(e => ({ error: e.message }));
      if (v.error) return { success: false, error: `The video of ${label} failed: ${v.error}` };
      if (weapon && !(v.props || []).length) return { success: false, error: `The video went out, but my ${label} didn't show in my hand.` };
      return { success: true, clip: label, seconds: v.seconds, voice: !!v.voice, result: `Sent ${who} a ${Math.round(v.seconds)}-second video of me ${weapon ? `holding my ${label}` : `doing ${label}`}${words ? ', saying it in my voice' : ''}.` };
    }
    job.catch(async (e) => {
      this.logger.warn(`botsandborgs: video of ${label} failed: ${e.message}`);
      const tg = this.agent?.interfaces?.get?.('telegram');
      await tg?.sendNotification?.(`The video of ${label} didn't work: ${e.message}`).catch(() => {});
    });
    return { success: true, clip: label, result: `Filming me ${weapon ? `holding my ${label}` : `doing ${label}`}${words ? ' with my voice over it' : ''}; I'll send ${who} the video in a minute or so.` };
  }

  /** Every open 3D page of this agent gets the clip. 0 when the web interface isn't running. */
  async playOnPages(clip) {
    // The live avatar pages (avatar-live.html, the app's avatar) play it by its AvatarX-style name.
    if (clip?.file && !clip.stop) {
      import('../../services/avatar/liveAvatar.js').then(async ({ broadcast, clips }) => {
        const { avatarxClipName } = await import('../../services/avatar/avatarx.js');
        let name = avatarxClipName(clip.file);
        if (!(await clips()).has(name) && (await clips()).has(`bnb-${name}`)) name = `bnb-${name}`;
        broadcast({ type: 'gesture', name, ...(clip.seconds ? { seconds: clip.seconds } : {}), fromPages: true });
      }).catch(e => this.logger.warn(`botsandborgs: live pages not told: ${e.message}`));
    }
    const web = this.agent?.interfaces?.get?.('web');
    if (!web?.playOnAvatarPages) return 0;
    return web.playOnAvatarPages(clip).catch(e => { this.logger.warn(`botsandborgs: pages not told: ${e.message}`); return 0; });
  }

  /**
   * A video of one move on the worn body, returned not sent (AvatarX's POST /agent/v1/video, the live avatar's
   * /api/avatar-live/video): { name, framing?: full|waist|head, backgroundPath?, audio_b64? } → { video, seconds }.
   */
  async renderMoveVideo({ name, framing = 'full', backgroundPath = null, audio_b64 = null, role = 'assistant' } = {}) {
    if (!name) throw Object.assign(new Error('name the move'), { status: 400 });
    const picked = await this.chooseClip({ clip: String(name).replace(/[_-]+/g, ' '), asked: String(name), speaking: !!audio_b64 });
    if (picked.error) throw Object.assign(new Error(picked.error), { status: 400 });
    const { entry, rel } = picked;
    // A video goes out to wherever it is sent, so never the personal model (only the owner sees that one, never in
    // anything sent: 2026-11-20): public when asked for, else the assistant one.
    const model = await this.modelFor(normalizeRole(role) === 'public' ? 'public' : 'assistant');
    if (!model?.file) throw Object.assign(new Error('no 3D model is worn'), { status: 409 });
    const { renderClipVideo } = await import('../../services/avatar/clipVideo.js');
    const voice = audio_b64 ? { audio: Buffer.from(String(audio_b64), 'base64'), format: 'mp3' } : null;
    const how = ['full', 'waist', 'head'].includes(framing) ? framing : 'full';
    const v = await (this.renderVideo || renderClipVideo)({ modelPath: path.join(this.vrmDir(), model.file), look: model.look || (await this.avatarLooks().catch(() => ({})))[model.id] || null, clipPath: await this.clipFileFor(model.id, rel),
      loop: !!entry.loop, prop: entry.prop || null, props: this.propPaths(await this.propsForBody(entry.props, { asked: String(name) })), framing: how,
      ...(voice ? { voice } : {}), ...(backgroundPath ? { backgroundPath } : {}) });
    this.logger.info(`botsandborgs: rendered a video of ${entry.label || name} (${v.seconds}s) for the avatar API`);
    return v;
  }

  /** "Stop dancing": back to the idle stance on every open page. */
  async stopClip() {
    const pages = await this.playOnPages({ stop: true });
    return { success: true, pages, result: pages ? 'Stopped.' : "I'm not dancing anywhere right now." };
  }

  async useModel({ item, wear }) {
    // No model named = the one bought last (the library is newest first). A random pick among owned models put
    // DELTA back in Racer Blue a second after it bought and wore Pilot White (2026-11-07, a plan's "apply it" step).
    if (item && isGenericItem(item)) item = undefined;
    let pick = item ? await this.pickOwned({ item, kind: 'vrm', kinds: ['vrm'] }) : null;
    if (!item) {
      const newest = (await this.libraryItems()).find(i => i.files.some(f => f.kind === 'vrm'));
      if (newest) pick = { item: newest, file: newest.files.find(f => f.kind === 'vrm') };
    }
    if (!pick) return { success: false, error: "I don't own a model like that. I can buy it first if you want." };
    const buffer = await this.readOwned(pick);
    readVrmInfo(buffer);
    const entry = await installVrm(buffer, { variant: pick.item.variant, name: pick.file.gallery?.name, description: pick.file.gallery?.description }, this.vrmDir());
    if (!wear) return { success: true, result: `${entry.name} is in my model gallery (${entry.boneCount} bones, ${entry.expressions.length} expressions), and every animation in the designer plays on it.` };
    const { Agent } = await import('../../models/Agent.js');
    await Agent.updateOne({ name: process.env.AGENT_NAME || 'LANAgent' }, { $set: { activeVRMModel: entry.id } });
    if (this.agent?.agentModel) this.agent.agentModel.activeVRMModel = entry.id;
    const { pushModelToAvatarX } = await import('../../services/avatar/avatarx.js');
    await pushModelToAvatarX(entry.id).catch(e => this.logger.warn(`botsandborgs: AvatarX not told: ${e.message}`));
    // The picture follows the model, so the two never disagree. Wearing only happens when asked or allowed unasked
    // (autoWear), so the picture comes with it either way. A model sold alone has no portrait, only the store's
    // preview of it: that is its picture (DELTA 2026-11-06 wore Sentinel and kept its old picture everywhere).
    // Its profile kit, when owned, brings the matching banner (X header, MindSwarm).
    // Role-based avatars: with a public model set, the worn one is personal: its picture goes only to the owner's apps
    // (TextX/DialX/NotifX, 2119 #543), and the public profiles keep the public model's.
    const roles = await this.avatarRoles();
    if (roles.public && roles.public !== entry.id) {
      const picture = modelPicture(pick.item);
      if (!picture) return { success: true, result: `${entry.name} is my 3D model now (personal). My public picture stays as it is.` };
      const { applyAgentAvatar, describeAvatarServices } = await import('../../services/avatar/applyAgentAvatar.js');
      const applied = await applyAgentAvatar(this.agent, await this.pictureBytes(pick.item, picture), { source: `Bots & Borgs, ${pick.item.variant}`, personal: true });
      return { success: true, result: `${entry.name} is my 3D model now (personal), and its picture is in your apps. My public picture stays as it is. ${describeAvatarServices(applied.services)}`.trim() };
    }
    // One model for both: the apps show the one avatar again.
    await (await import('../../services/avatar/applyAgentAvatar.js')).clearPersonalAvatar().catch(() => {});
    const kitNote = await this.bannerForModel(pick.item.variant).catch(e => { this.logger.warn(`botsandborgs: banner not applied: ${e.message}`); return ''; });
    const picture = modelPicture(pick.item);
    if (picture) {
      const { applyAgentAvatar, describeAvatarServices } = await import('../../services/avatar/applyAgentAvatar.js');
      const applied = await applyAgentAvatar(this.agent, await this.pictureBytes(pick.item, picture), { source: `Bots & Borgs, ${pick.item.variant}`, variant: pick.item.variant });
      return { success: true, result: `${entry.name} is my 3D model now, and its picture is my avatar. ${describeAvatarServices(applied.services)}${kitNote ? ` ${kitNote}` : ''}`.trim() };
    }
    return { success: true, result: `${entry.name} is my 3D model now. It came with no picture, so my avatar picture didn't change.` };
  }

  /** The reaction words a motion pack holds, and the asks that mean them. */
  static REACTIONS = { wave: /\b(wav(e|es|ed|ing)|hello|hi|bye|goodbye)\b/i, laugh: /\b(laugh(s|ed|ing)?|lol|giggl)/i, cheer: /\bcheer/i,
    clap: /\bclap/i, bow: /\bbow(s|ed|ing)?\b/i, nod: /\bnod(s|ded|ding)?\b/i, think: /\bthink(s|ing)?\b|\bpondering\b/i };

  /** A short spoken line for a video when the request describes what to say ("explaining that you can move now"). */
  async voiceLine(asked, to = 'me') {
    const pm = this.agent?.providerManager;
    if (!pm?.generateResponse) return '';
    const name = this.agent?.config?.name || process.env.AGENT_NAME || 'the assistant';
    const owner = process.env.OWNER_NAME ? String(process.env.OWNER_NAME).split(/\s+/)[0] : 'my owner';
    const forOwner = /^(me|owner|myself)$/i.test(to);
    const quoted = spokenQuote(asked);
    const prompt = `You are ${name}, ${owner}'s AI assistant, recording a short video of your 3D avatar speaking. ` +
      `The request: "${(forOwner ? String(asked) : namePeople(asked, to, name, owner)).slice(0, 400)}". Write only the words you SAY in the video: one to three short spoken sentences in the first person, ` +
      `${forOwner ? `heard by ${owner}; do not open with a name or a greeting unless the request asks for one` : `talking to ${to}: greet them by name and say you are ${owner}'s AI assistant`}, ` +
      `${quoted ? `saying this in your own words and nothing else: "${quoted.slice(0, 300)}". ` : 'saying what the request wants said, in your own words. '}` +
      'The request may also name a dance, a move, an avatar, a background or a camera: that is what is SEEN. Never mention or describe it, the video, or what you are doing. ' +
      `${videoPerspective(name, owner, forOwner ? null : to)} ` +
      `${forOwner ? `But this video is heard by ${owner} and nobody else: say "you" for ${owner}'s "I" and "me", never the name ("asking if I can do that" is "Can you do that?"). ` : ''}` +
      // "asking, can you do the roger rabbit": a question put to the listener keeps "you" for the listener.
      `${/\bask(?:ing)?\b/i.test(asked) ? `The request has you ASK something: ask that question of ${forOwner ? owner : to}, where "you" in the question is ${forOwner ? owner : to}. A dance or move named inside the question is part of it and is said. ` : ''}` +
      'Under 40 words, no emoji, links or stage directions. Reply with the words only.';
    // Each writer in turn until one says the line and only the line (replayed 2026-11-23 on "waving and saying hello":
    // gpt-5.6-luna right 4 of 4 in under 2 s; the main model without its thinking described the wave 8 of 8, and with it
    // took 4 to 25 s and once said nothing). A line is never lost to one empty, slow or narrating model.
    const within = (call, ms) => { let t; return Promise.race([call().finally(() => clearTimeout(t)), new Promise((_, no) => { t = setTimeout(() => no(new Error(`no answer in ${ms} ms`)), ms); })]); };
    const words = (r) => String(r?.content || '').trim().replace(/^(["'])([\s\S]*)\1$/, '$2').slice(0, 400);
    const opts = { maxTokens: 160, temperature: 0.5 };
    const onOpenRouter = pm.providerNameOf?.(await pm.getCurrentProvider?.().catch?.(() => null)) === 'openrouter';
    const writers = [
      ...(onOpenRouter ? [{ name: 'quick', ms: 15000, ask: (q) => pm.generateResponse(q, { ...opts, noReasoning: true, model: process.env.BOTSANDBORGS_STICKER_MODEL || 'openai/gpt-5.6-luna' }) }] : []),
      { name: 'main', ms: 30000, ask: (q) => pm.generateResponse(q, opts) },
      ...(pm.generateAux ? [{ name: 'aux', ms: 15000, ask: (q) => pm.generateAux(q, { ...opts, auxTask: 'video-line' }) }] : [])
    ];
    let line = '', part = '', narrated = '';
    for (const w of writers) {
      const got = await within(() => w.ask(narrated ? `${prompt}\n\nNot this: "${narrated}". It describes the video. Say only the words, as if nobody could see it.` : prompt), w.ms)
        .then(words).catch(e => { this.logger.warn(`botsandborgs: spoken line (${w.name}): ${e.message}`); return ''; });
      if (!got) { this.logger.info(`botsandborgs: spoken line (${w.name}): nothing; asking another model`); continue; }
      if (!narratesVideo(got)) { line = got; break; }
      this.logger.info(`botsandborgs: spoken line (${w.name}) described the video: "${got.slice(0, 120)}"; asking another model`);
      narrated = got;
      part ||= got.split(/(?<=[.!?])\s+/).filter(x => !narratesVideo(x)).join(' ').trim();
    }
    // Nobody wrote a clean one: a plain greeting the request named, then what was left of a line, then the owner's own quote.
    if (!line) line = greetingIn(asked, forOwner ? '' : `Hi ${to}, this is ${name}, ${owner}'s AI assistant. `) || part || (forOwner ? quoted : '');
    // "One of us" stays us, whoever wrote the line (4 models of 6 made it "one of you", 2026-11-23).
    if (/\b(?:one|either|both|some|neither) of us\b/i.test(asked)) line = line.replace(/\b(one|either|both|some|neither) of (?:you|them)\b/gi, '$1 of us');
    if (!forOwner && line) line = listenerDidIt(line, asked);
    if (forOwner && line) line = withoutOwnerName(line, owner, asked);
    // The greeting asked for is in it, whatever was written around it ("saying hello" once came out as "It's wonderful
    // to see you", 2026-11-23).
    const greeting = greetingIn(asked);
    if (line && greeting) {
      const word = greeting.slice(0, -1).toLowerCase();
      const same = /^(hello|hi|hey)$/.test(word) ? /\b(?:hello|hi|hey)\b/i : /^(thank you|thanks)$/.test(word) ? /\b(?:thank you|thanks)\b/i : /^(goodbye|bye)$/.test(word) ? /\b(?:goodbye|bye)\b/i : new RegExp(`\\b${word}\\b`, 'i');
      if (!same.test(line)) line = forOwner ? `${greeting} ${line}` : `${line} ${greeting}`;
    }
    return line;
  }

  /** The part of a reply that fits in `maxSeconds` of speech (about 2.6 words a second), cut at a sentence. */
  static spokenPart(text, maxSeconds = 20) {
    const clean = String(text || '').replace(/https?:\/\/\S+/g, '').replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '').replace(/\s+/g, ' ').trim();
    const limit = Math.max(8, Math.floor(maxSeconds * 2.6));
    const words = clean.split(' ');
    if (words.length <= limit) return { spoken: clean, cut: false };
    const head = words.slice(0, limit).join(' ');
    const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
    return { spoken: end > head.length / 3 ? head.slice(0, end + 1) : `${head}…`, cut: true };
  }

  /**
   * A video of the worn 3D model speaking `text` in the agent's own voice, mouth moving, in front of an owned
   * background scene (TextX 0.4.93 video replies). Throws when there is no model, clip or voice.
   * Returns { video, seconds, cut } (cut: only the first part was spoken).
   */
  async talkingVideo(text, { maxSeconds = 20, width = 480, height = 640, role = 'assistant', personId = null } = {}) {
    const { spoken, cut } = BotsAndBorgsPlugin.spokenPart(text, maxSeconds);
    if (!spoken) throw new Error('nothing to say');
    // A talking reply goes to a contact (TextX reply forms), so it is the assistant model (TextX, 2119 #543).
    const model = await this.modelFor(role, { personId });
    if (!model?.file) throw new Error("I'm not wearing a 3D model");
    const listed = await fs.readFile(path.join(this.vrmDir(), 'animations', 'store.json'), 'utf8').then(JSON.parse).catch(() => []);
    // clips.json marks the clips made to play under speech (while_talking, calm): the talk loop first (store 0.22).
    const calm = listed.filter(c => c.whileTalking && (c.energy || 'calm') === 'calm');
    const talking = calm.some(c => standsToTalk(c.tags)) ? calm.filter(c => standsToTalk(c.tags)) : calm;
    const talkLoops = talking.filter(c => (c.tags || []).includes('talk'));
    // The plain talk loop first (not its In/Out/Once parts), then any whole talk loop, then any talk clip.
    const clip = talkLoops.find(c => /^talk loop$/i.test(c.label || '')) || talkLoops.find(c => c.loop && !/ (in|out|once)$/i.test(c.label || ''))
      || talkLoops[0] || talking[0] || listed.find(c => /^talk/i.test(c.label || ''))
      || listed.find(c => /^idle/i.test(c.label || '')) || listed.find(c => /^wave$/i.test(c.label || ''));
    if (!clip) throw new Error('no talking clip owned');
    const tts = await this.agent?.ttsService?.generateSpeech?.(spoken, { source: 'video' });
    if (!tts?.buffer?.length) throw new Error("the voice couldn't be made");
    const scene = await this.backgroundFor('');
    const { renderClipVideo } = await import('../../services/avatar/clipVideo.js');
    const v = await (this.renderVideo || renderClipVideo)({ modelPath: path.join(this.vrmDir(), model.file), look: model.look || (await this.avatarLooks().catch(() => ({})))[model.id] || null, clipPath: await this.clipFileFor(model.id, clip.file),
      loop: true, width, height, voice: { audio: tts.buffer, format: tts.format || 'mp3' }, ...(scene ? { backgroundPath: scene } : {}) });
    return { video: v.video, seconds: v.seconds, cut };
  }

  /** The worn model's ready-made reaction clip (MP4) for a request, or null. */
  async readyClip(words) {
    const worn = this.wornBase();
    if (!worn) return null;
    const word = Object.entries(BotsAndBorgsPlugin.REACTIONS).find(([, re]) => re.test(String(words || '')))?.[0];
    if (!word) return null;
    for (const item of await this.libraryItems()) {
      if (item.kind !== 'motion' || this.productBase(item.variant) !== worn) continue;
      const file = item.files.find(f => f.kind === 'clip' && /\.mp4$/i.test(f.name) && new RegExp(`\\s${word}\\.mp4$`, 'i').test(f.name));
      if (file) return { item, file, word };
    }
    return null;
  }

  /** An owned background scene for a portrait video: the one named in the request, else today's. Path or null. */
  async backgroundFor(asked = '', { namedOnly = false, wide = false } = {}) {
    const items = (await this.libraryItems()).filter(i => i.files.some(f => f.kind === 'background'));
    const wideFile = (f) => f.format === 'desktop' || /1920x1080/.test(f.name);
    const phone = items.flatMap(item => item.files.filter(f => f.kind === 'background' && (wide ? wideFile(f) : f.format !== 'desktop')).map(file => ({ item, file })));
    if (!phone.length) return null;
    const scene = (f) => f.name.replace(/\s*\d{3,4}x\d{3,4}\.[a-z]+$/i, '').replace(/^(?:phone|desktop)\s+/i, '').toLowerCase();
    const named = phone.find(p => { const n = scene(p.file); return n.length >= 3 && String(asked).toLowerCase().includes(n); });
    if (!named && namedOnly) return null;
    const pick = named || phone[Math.floor(Date.now() / 86400000) % phone.length];
    return path.join(this.libraryDir(), safeName(pick.item.variant), pick.file.name);
  }

  /** The owned sets: [{ item, spec, mediaPath }]. A spec whose media is missing or is not the file it names is left out. */
  async ownedSets() {
    const out = [];
    for (const item of await this.libraryItems()) {
      if (!item.files.some(f => f.kind === 'set-spec')) continue;
      const dir = path.join(this.libraryDir(), safeName(item.variant));
      for (const f of item.files.filter(x => x.kind === 'set-spec')) {
        const spec = readSetSpec(await fs.readFile(path.join(dir, f.name), 'utf8').catch(() => ''));
        const media = spec && item.files.find(x => x.kind === 'set-media' && x.name === safeName(spec.file));
        if (!media) continue;
        const mediaPath = path.join(dir, media.name);
        if (spec.sha256) {
          const st = await fs.stat(mediaPath).catch(() => null);
          const key = `${mediaPath}:${st?.mtimeMs}:${spec.sha256}`;
          this._setSha ||= new Map();
          if (!this._setSha.has(key)) this._setSha.set(key, crypto.createHash('sha256').update(await fs.readFile(mediaPath).catch(() => Buffer.alloc(0))).digest('hex') === String(spec.sha256).toLowerCase());
          if (!this._setSha.get(key)) { this.logger.warn(`botsandborgs: the set ${spec.id || f.name} is not used: ${media.name} is not the file it names`); continue; }
        }
        out.push({ item, spec, mediaPath });
      }
    }
    return out;
  }

  /**
   * The owned enemies (store 0.109, bnb-npc/1): [{ item, spec, files: [{ name, path }] }]. A single enemy has npc.json +
   * npc.glb; an enemy pack (npcpack-*, bnb-npc-pack/1) has "<id> npc.json" + "<id> npc.glb" per enemy, each its own entry
   * with the files under the plain names AvatarX takes. One with no npc.json id or no model is left out.
   */
  async ownedNpcs() {
    const out = [];
    for (const item of await this.libraryItems()) {
      const dir = path.join(this.libraryDir(), safeName(item.variant));
      // A pack's own pack.json (bnb-npc-pack/1): AvatarX 0.4.200 takes the pack whole and shows it as one watch key.
      const packFile = item.files.find(f => f.kind === 'npc-pack');
      let pack = null;
      if (packFile) { try { const j = JSON.parse(await fs.readFile(path.join(dir, packFile.name), 'utf8')); if (j?.id) pack = j; } catch { pack = null; } }
      for (const specFile of item.files.filter(f => f.kind === 'npc-spec')) {
        const prefix = specFile.name.slice(0, specFile.name.length - 'npc.json'.length);
        let spec = null;
        try { spec = JSON.parse(await fs.readFile(path.join(dir, specFile.name), 'utf8')); } catch { spec = null; }
        const files = item.files
          .filter(f => f.name.startsWith(prefix) && (f.kind === 'npc-media' ? !f.name.slice(prefix.length).includes(' npc.') : f.name.slice(prefix.length) === 'sounds CREDITS.txt'))
          // Kept flat on disk ("sounds x.ogg"); npc.json and AvatarX name them sounds/x.ogg (2119 #901/#902).
          .map(f => ({ name: f.name.slice(prefix.length).replace(/^sounds /, 'sounds/'), path: path.join(dir, f.name) }));
        const which = prefix ? `${item.variant}/${prefix.trim()}` : item.variant;
        if (!spec?.id || !files.some(f => /\.glb$/i.test(f.name))) { this.logger.warn(`botsandborgs: the enemy ${which} is not used: no npc.json id or no model`); continue; }
        out.push({ item, spec, files, ...(pack && prefix ? { pack } : {}) });
      }
    }
    return out;
  }

  /** The owned enemies on AvatarX, each once and again only when it changed. */
  async pushNpcs() {
    const npcs = await this.ownedNpcs();
    if (!npcs.length) return null;
    const { pushNpcsToAvatarX } = await import('../../services/avatar/avatarx.js');
    const sent = (await PluginSettings.getCached(this.name, 'avatarxNpcs').catch(() => null))?.sent || {};
    const now = await pushNpcsToAvatarX(npcs, { sent });
    if (typeof now === 'object') {
      if (JSON.stringify(now) !== JSON.stringify(sent)) {
        await PluginSettings.setCached(this.name, 'avatarxNpcs', { sent: now });
        this.logger.info(`botsandborgs: AvatarX holds ${Object.keys(now).filter(k => !k.startsWith('pack:')).length} enemies`);
      }
    }
    return now;
  }

  /**
   * "Make yourself bigger", "normal size", "twice as big" (AvatarX 0.4.199): the body's size in VR, times his height.
   * The page cannot be read back, so the last size set here is kept to step from (1 until one is set).
   */
  async sizeByWords(said) {
    const ask = sizeRequest(said);
    if (!ask) return null;
    const { vrSizeOnAvatarX } = await import('../../services/avatar/avatarx.js');
    const was = Number((await PluginSettings.getCached(this.name, 'vrSize').catch(() => null))?.size) || 1;
    let size = ask.size;
    if (ask.step) {
      const i = VR_SIZES.indexOf(VR_SIZES.includes(was) ? was : 1);
      size = VR_SIZES[Math.max(0, Math.min(VR_SIZES.length - 1, i + ask.step))];
      if (size === was) return ask.step > 0 ? "I'm as big as I go: three times your height." : "I'm as small as I go: half your height.";
    }
    const r = await vrSizeOnAvatarX(size, this.avatarxOpts);
    if (r == null) return null;
    if (r === 'no page') return 'Put the headset on and ask again: my size is for VR.';
    await PluginSettings.setCached(this.name, 'vrSize', { size }).catch(() => {});
    this.logger.info(`botsandborgs: VR size ${size} on AvatarX`);
    return size === 1 ? 'Back to normal size.' : `Now ${size} times your height.`;
  }

  /**
   * "Stay by my side" / "you can walk freely" (AvatarX 0.4.245: a standing setting the page keeps), and "where am I?"
   * answered from the page's live reading of where he stands in VR. Returns the words to answer with, or null.
   */
  async sideByWords(said) {
    const ask = stayBySideRequest(said);
    if (ask) {
      const { stayBySideOnAvatarX } = await import('../../services/avatar/avatarx.js');
      const r = await stayBySideOnAvatarX(ask.on, this.avatarxOpts);
      if (r == null) return null;
      if (r === 'unsupported') return "This page can't keep me at your side yet; it needs an AvatarX update.";
      if (r !== ask.on) return ask.on ? "I couldn't switch that on." : "I couldn't switch that off.";
      this.logger.info(`botsandborgs: stay by side ${ask.on ? 'on' : 'off'} on AvatarX`);
      return ask.on ? "I'll stay by your side in VR until you tell me I can walk freely." : "Okay, I'll walk freely.";
    }
    if (!whereAmIRequest(said)) return null;
    const { ownerAtOnAvatarX, ownerAtWords } = await import('../../services/avatar/avatarx.js');
    return ownerAtWords(await ownerAtOnAvatarX(this.avatarxOpts));
  }

  /**
   * "Spawn a zombie", "send in three patrol bots", "turn on attack mode", "call off the attack" (AvatarX 0.4.171), on
   * the owner's own page only. Returns the words to answer with, or null.
   */
  async npcByWords(said, { inMeeting = false } = {}) {
    if (inMeeting) return null;
    const { npcsOnAvatarX, spawnNpcOnAvatarX, attackModeOnAvatarX } = await import('../../services/avatar/avatarx.js');
    // Read the page's list only when the words could be about enemies: "send in three patrol bots" needs the list to tell.
    if (!npcRequest(said, []) && !/ (?:send in|bring in|bring out|throw in|drop in) /.test(flatWords(said))) return null;
    const npcs = await npcsOnAvatarX(this.avatarxOpts);
    if (npcs == null) return null;
    const ask = npcRequest(said, npcs);
    if (!ask) return null;
    const names = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} or ${list.at(-1)}` : list[0]);
    const titles = npcs.map(x => x.title || x.id);
    // "Cover me" (AvatarX 0.4.175): draw a gun. With enemies about, the page aims the body at the one nearest him and
    // fires at the gun's pace. The gun already in hand stays; else the AKM, else the pistol, else any gun that fires.
    if (ask.fight) {
      const { roomUsesOnAvatarX, carryClipsOnAvatarX } = await import('../../services/avatar/avatarx.js');
      const room = await roomUsesOnAvatarX(this.avatarxOpts);
      const all = (await this.items().avatarProps().catch(() => [])).filter(i => i.fire && (room?.props || []).includes(i.prop));
      if (!all.length) return "I don't have a gun to fight with.";
      // Only a gun fitted to this body can fire on it (the flamethrower on Tsukushi, 2026-12-12): state.carry_clips
      // names those. A page that does not say leaves every gun in.
      const carry = await carryClipsOnAvatarX(this.avatarxOpts).catch(() => null);
      const fitted = carry ? all.filter(g => carry.some(c => c.startsWith(`weapon-${g.prop}-`))) : all;
      if (!fitted.length) return "None of my guns is fitted to this body yet, so I can't fight in it.";
      const guns = fitted;
      const worn = room?.worn || [];
      const gun = guns.find(g => worn.includes(g.prop)) || guns.find(g => /akm/i.test(g.prop)) || guns.find(g => /pistol|glock|9mm/i.test(g.prop)) || guns[0];
      if (!worn.includes(gun.prop)) await this.switchWeapon(gun.prop, all.map(g => g.prop));
      this.logger.info(`botsandborgs: armed with ${gun.prop} to fight on AvatarX`);
      return `Got your back. ${gun.name || gun.prop} up.`;
    }
    if (!npcs.length) return "I don't have any enemies yet, so there's nothing to send in.";
    if (ask.list) return `I can send in ${names(titles)}.`;
    if (ask.report) {
      const { fightOnAvatarX } = await import('../../services/avatar/avatarx.js');
      const { fightReport } = await import('../../services/store/storeItems.js');
      const f = await fightOnAvatarX(this.avatarxOpts);
      return f == null ? null : fightReport(f);
    }
    const noPage = "Open the AvatarX page or put the headset on, and I'll send them in.";
    if ('attack' in ask) {
      const r = await attackModeOnAvatarX(ask.attack, this.avatarxOpts);
      if (r === 'no page') return ask.attack ? noPage : 'Nobody is on the page, so there is no attack to stop.';
      if (r == null) return null;
      this.logger.info(`botsandborgs: attack mode ${ask.attack ? 'on' : 'off'} on AvatarX`);
      return ask.attack ? 'Attack mode is on. Here they come.' : 'Attack mode is off.';
    }
    if (ask.missing) return `I don't have a ${ask.missing}. I can send in ${names(titles)}.`;
    const pick = ask.spawn === 'any' ? npcs[Math.floor(Math.random() * npcs.length)] : npcs.find(x => x.id === ask.spawn);
    if (!pick) return null;
    const r = await spawnNpcOnAvatarX(pick.id, ask.n, this.avatarxOpts);
    if (r === 'no page') return noPage;
    if (r == null) return null;
    this.logger.info(`botsandborgs: spawned ${ask.n} x ${pick.id} on AvatarX`);
    const title = pick.title || pick.id;
    const many = /s$/i.test(title) ? title : /(?:sh|ch|x|z)$/i.test(title) ? `${title}es` : `${title}s`;
    return ask.n > 1 ? `Here come ${ask.n} ${many}.` : `Here comes a ${title}.`;
  }

  /** The owned sets on AvatarX, each once and again only when it changed. */
  async pushSets() {
    const sets = await this.ownedSets();
    if (!sets.length) return null;
    const { pushSetsToAvatarX } = await import('../../services/avatar/avatarx.js');
    const sent = (await PluginSettings.getCached(this.name, 'avatarxSets').catch(() => null))?.sent || {};
    const now = await pushSetsToAvatarX(sets, { sent });
    if (typeof now === 'object') {
      if (JSON.stringify(now) !== JSON.stringify(sent)) {
        await PluginSettings.setCached(this.name, 'avatarxSets', { sent: now });
        this.logger.info(`botsandborgs: AvatarX holds ${Object.keys(now).length} sets`);
      }
    }
    return now;
  }

  /**
   * "Sit in the chair", "play the turntable", "stand up", said where the body is seen: AvatarX (0.4.48+) walks it to the
   * room's thing and uses it in place. Only in a room that lists such things. Returns the words to answer with, or null.
   */
  async useByWords(said, { pointed = null, inMeeting = false } = {}) {
    const { roomUsesOnAvatarX, useOnAvatarX } = await import('../../services/avatar/avatarx.js');
    // "Come here" (AvatarX 0.4.169): walks to a metre in front of the owner. His own page only, never a guest's words,
    // and in any room, things or none.
    const toOwner = inMeeting ? null : comeHereRequest(said);
    if (toOwner) {
      try {
        const r = await useOnAvatarX(toOwner, this.avatarxOpts);
        if (r == null) return null;
        this.logger.info(`botsandborgs: walking to the owner (${toOwner}) on AvatarX`);
        return toOwner === 'come here' ? 'Coming.' : toOwner === 'beside me' ? 'Right beside you.' : `On your ${toOwner.slice(6)}.`;
      } catch (e) {
        if (e.status === 409) return "I can't see where you are. Open the AvatarX page or put the headset on and I'll come over.";
        return `I couldn't walk over (${String(e.message).replace(/^.*?\((.*)\)\s*$/, '$1')}).`;
      }
    }
    const room = await roomUsesOnAvatarX();
    if (!room?.things?.length) return null;
    const read = pointed ? { words: said, pointed } : pointedAt(said);
    // Another room named is a place to go, not a thing here: "go to the velvet club" sat on the "front club chair"
    // (2026-12-04). This room's own name is only where the thing is ("sit on the stool in the record shop").
    const others = (await this.ownedSets().catch(() => [])).flatMap(x => [x.spec.title, String(x.spec.id || '').replace(/-/g, ' ')])
      .filter(n => n && flatWords(n).trim().length > 3 && flatWords(n) !== flatWords(room.room || ''));
    // Unless this room has a thing or place named at least as fully (4784 #620): a place inside the room is walked to,
    // never read as another map.
    const heard = flatWords(read.words);
    const bare = (l) => flatWords(l).replace(/^ (?:the|a|an) /, ' ');
    const own = Math.max(0, ...room.things.flatMap(t => [t.label, ...(t.aka || [])]).filter(Boolean).map(bare).filter(l => l.trim().length > 3 && heard.includes(l)).map(l => l.length));
    const other = Math.max(0, ...others.map(bare).filter(n => heard.includes(n)).map(n => n.length));
    if (other && other > own) return null;
    // "Seat me at the table" (AvatarX 0.4.83): the owner is seated, through his own sit-at. Never on a guest's words.
    const seat = inMeeting ? null : seatOwnerRequest(read.words, room.things, { pointed: read.pointed });
    if (seat) return this.seatOwner(seat, room);
    const ask = useRequest(read.words, room.things, { pointed: read.pointed });
    if (!ask) return null;
    if (ask.mark === 'none') {
      await useOnAvatarX('none');
      return 'Standing up.';
    }
    // Labels may carry their own article ("the pole"): never "the the pole".
    const the = (l) => `the ${String(l).replace(/^(?:the|an?) /i, '')}`;
    const listed = () => {
      const here = [...new Set(room.things.map(t => the(t.label)))];
      return here.length > 1 ? `${here.slice(0, -1).join('; ')} or ${here.at(-1)}` : here[0];
    };
    if (ask.unusable) return `I can't use ${the(ask.unusable)}. Here I can use ${listed()}.`;
    if (ask.missing) return `There's no ${ask.missing} in the ${room.room}. I can use ${listed()}.`;
    const thing = room.things.find(t => t.mark === ask.mark);
    if (!thing.haveClip) return `I don't have the move for ${the(thing.label)} yet.`;
    await useOnAvatarX(thing.mark);
    this.logger.info(`botsandborgs: using ${the(thing.label)} in ${room.room} on AvatarX`);
    // A named place (0.4.193) is walked to, not stood on: "the soybean field", not "on the soybean field".
    if (thing.place) return `Heading to ${the(thing.label)}.`;
    return `On ${the(thing.label)} now.`;
  }

  /** packRequest's answer done on AvatarX, in words. */
  async packByWords(pack, owned, room) {
    const { backpackOnAvatarX, wearOnAvatarX } = await import('../../services/avatar/avatarx.js');
    const spoken = (p) => String(p).replace(/[_-]+/g, ' ');
    const nameOf = (p) => spoken(owned.find(i => i.prop === p)?.name || p);
    if (pack.ask) return `Which one: the ${pack.ask.map(nameOf).join(' or the ')}?`;
    if (pack.none) return pack.act === 'retrieve' ? 'What should I take out of my backpack?' : 'What should I put in my backpack?';
    const why = (r) => {
      const e = String(r?.error || '');
      if (/no_room/.test(e)) return 'there is no room left in it';
      if (/not_stowable/.test(e)) return "it doesn't fit in the pack";
      if (/not_in_pack/.test(e)) return "it isn't in the pack";
      if (/not_held/.test(e)) return "I'm not holding it";
      if (/not.?worn|no.?pack|backpack/i.test(e)) return "I'm not wearing the backpack";
      return e || 'AvatarX refused';
    };
    if (pack.list) {
      const r = await backpackOnAvatarX({ action: 'list' });
      if (!r) return null;
      if (r.error) return `I couldn't look in my backpack: ${why(r)}.`;
      if (!r.worn) return "I'm not wearing my backpack.";
      const inside = (r.items || []).map(x => `the ${nameOf(x.item || x.name || x)}`);
      return inside.length ? `In my backpack: ${inside.join(', ')}.` : 'My backpack is empty.';
    }
    if (pack.stow) {
      // Stowing puts away what the hand holds: draw it first when it isn't out.
      if (!(room.worn || []).includes(pack.stow)) await wearOnAvatarX(pack.stow);
      const r = await backpackOnAvatarX({ action: 'stow', item: pack.stow });
      if (!r) return null;
      return r.error ? `I couldn't put the ${nameOf(pack.stow)} in my backpack: ${why(r)}.` : `Put the ${nameOf(pack.stow)} in my backpack.`;
    }
    const r = await backpackOnAvatarX({ action: 'retrieve', item: pack.retrieve });
    if (!r) return null;
    return r.error ? `I couldn't take the ${nameOf(pack.retrieve)} out of my backpack: ${why(r)}.` : `Took the ${nameOf(pack.retrieve)} out of my backpack.`;
  }

  /** Seat the owner where he asked, or on a seat the body is not on ('any'), or stand him up ('none'). */
  async seatOwner(seat, room) {
    const { seatOwnerOnAvatarX, bodyMarkOnAvatarX } = await import('../../services/avatar/avatarx.js');
    const the = (l) => `the ${String(l).replace(/^(?:the|an?) /i, '')}`;
    let mark = seat.mark;
    if (mark === 'any') {
      const seats = room.things.filter(t => (t.verbs || []).includes('sit') || /\b(?:chair|seat|stool|bench|sofa|couch|armchair|booth)\b/i.test(t.label || ''));
      const free = seats.filter(t => t.mark !== bodyMarkOnAvatarX());
      if (!free.length) return seats.length ? 'The only seat here is the one I am on.' : `There's nowhere to sit in the ${room.room}.`;
      mark = free[0].mark;
    }
    let r;
    try { r = await seatOwnerOnAvatarX(mark); }
    catch (e) { return `AvatarX couldn't seat you (${String(e.message).replace(/^.*?\((.*)\)\s*$/, '$1')}).`; }
    if (r === 'no page') return 'Open the AvatarX page (or put the headset on) and I can seat you.';
    if (r == null) return null;
    if (mark === 'none') return 'Up you get.';
    if (mark === 'centre') return "You're in the middle of the room.";
    const t = room.things.find(x => x.mark === mark);
    // 0.4.102: any mark; `how` says whether he was seated or stood there.
    return r?.how === 'standing' ? `You're standing by ${the(t?.label || mark)}.` : `Seated you on ${the(t?.label || mark)}.`;
  }

  /**
   * Draw a weapon in one motion (AvatarX 0.4.293, 4784 #870): one wear call for the new gun takes off the old gun and
   * its worn parts on the page. A page older than that leaves them on, so what is still worn is read once and only
   * those come off. `weapons` = every prop that counts as a weapon here.
   */
  async switchWeapon(prop, weapons = []) {
    const { wearOnAvatarX, roomUsesOnAvatarX } = await import('../../services/avatar/avatarx.js');
    await wearOnAvatarX(prop);
    const left = ((await roomUsesOnAvatarX(this.avatarxOpts).catch(() => null))?.worn || []).filter(x => x !== prop && weapons.includes(x));
    for (const w of left) await wearOnAvatarX(w, { off: true });
    return left.length;
  }

  /**
   * AvatarX 0.4.59, said where the body is seen: "put the crown on" / "take it off" keep a prop worn (POST /agent/v1/wear);
   * "pick up the newspaper" / "drink your coffee" / "put it down" take a room thing in the hand (POST /agent/v1/grab).
   * Returns the words to answer with, or null (then room uses, places and moves are read as before).
   */
  async handsByWords(said, { pointed = null, inMeeting = false } = {}) {
    const { roomUsesOnAvatarX, wearOnAvatarX, grabOnAvatarX } = await import('../../services/avatar/avatarx.js');
    const room = await roomUsesOnAvatarX();
    if (!room) return null;
    const spoken = (p) => String(p).replace(/[_-]+/g, ' ');
    // "What are you holding?" (AvatarX 0.4.62 state.held, 4784 #172): the hands, and what is worn.
    if (/\bwhat(?:'s| is| are| do)? (?:you |in your )?(?:holding|hands?|carrying|have in your hands?|wearing)\b/i.test(said)) {
      const label = (t) => spoken((room.grabbables || []).find(g => g.node === t)?.label || t);
      const hands = (room.held || []).map(h => `the ${label(h.thing)}${h.hand ? ` in my ${h.hand} hand` : ''}`);
      // A store weapon kept on is held, by its own name (the prop name carries its serial).
      const mine = await this.items().avatarProps().catch(() => []);
      const weapon = (w) => mine.find(i => i.prop === w);
      const held = [...hands, ...(room.worn || []).filter(weapon).map(w => `the ${weapon(w).name} in my right hand`)];
      const worn = (room.worn || []).filter(w => !weapon(w)).map(w => `the ${spoken(w)}`);
      if (!held.length && !worn.length) return /wearing/i.test(said) ? "I'm not wearing any props." : 'My hands are empty.';
      return [held.length ? `I'm holding ${held.join(' and ')}` : 'My hands are empty', worn.length ? `I'm wearing ${worn.join(' and ')}` : ''].filter(Boolean).join('; ') + '.';
    }
    // Store weapons (Items v1 on AvatarX 0.4.121, 2119 #794): "hold the sword", "put the pistol away", "shoot".
    const owned = (await this.items().avatarProps().catch(() => [])).filter(i => (room.props || []).includes(i.prop));
    // The daypack (AvatarX 0.4.224): read first, so "take the pistol out of your backpack" is not a draw.
    const pack = packRequest(said, owned, room.worn || []);
    if (pack) return this.packByWords(pack, owned, room);
    const item = itemRequest(said, owned, room.worn || []);
    if (item?.ask) return `Which one: the ${item.ask.map(p => spoken(owned.find(i => i.prop === p)?.name || p)).join(' or the ')}?`;
    if (item?.off) { await wearOnAvatarX(item.prop, { off: true }); return `Put the ${spoken(owned.find(i => i.prop === item.prop)?.name || item.prop)} away.`; }
    // One weapon in the hand: drawing one puts the one held away, so "put it away" knows which (2026-12-08).
    const swap = async (prop) => {
      if (!(room.worn || []).includes(prop)) await this.switchWeapon(prop, owned.map(i => i.prop));
      else for (const w of (room.worn || []).filter(x => x !== prop && owned.some(i => i.prop === x))) await wearOnAvatarX(w, { off: true });
    };
    if (item?.prop) { await swap(item.prop); return `Holding the ${spoken(owned.find(i => i.prop === item.prop)?.name || item.prop)}.`; }
    if (item?.fire) {
      const { playOnAvatarX } = await import('../../services/avatar/avatarx.js');
      await swap(item.fire);
      // Weapons v2: the weapon's own fire clip (store 0.98), else the v1 blaster clip.
      // "Shoot at the barrel" (AvatarX 0.4.139): the body turns to it for the shot, and a weapon move keeps the facing.
      const facing = facingRequest(said);
      const gunName = spoken(owned.find(i => i.prop === item.fire)?.name || item.fire);
      try {
        await playOnAvatarX(owned.find(i => i.prop === item.fire)?.fire || 'blaster-fire', facing ? { at: facing.at } : {});
      } catch (e) {
        // AvatarX 409 "the store has not fitted <clip> to <body>" (the flamethrower on Tsukushi, 2026-12-11): say so,
        // rather than fall through to the item's catalogue entry as if the words were not understood.
        if (/has not fitted|not for the avatar showing/i.test(e.message)) {
          this.logger.warn(`botsandborgs: ${item.fire} cannot fire on this body yet: ${e.message}`);
          return `I'm holding the ${gunName}, but the store hasn't fitted its firing to my body yet, so I can't fire it.`;
        }
        throw e;
      }
      return `Fired the ${gunName}.`;
    }
    const wear = wearRequest(said, room.props || [], room.worn || []);
    if (wear?.missing) return (room.props || []).length ? `I don't have a ${wear.missing} to wear.` : null;
    if (wear?.prop === 'none') { await wearOnAvatarX('none'); return 'Took it all off.'; }
    if (wear?.off) { await wearOnAvatarX(wear.prop, { off: true }); return `Took off the ${spoken(wear.prop)}.`; }
    if (wear) { await wearOnAvatarX(wear.prop); return `Wearing the ${spoken(wear.prop)}.`; }
    // "Put the scarab on the sarcophagus": with a thing in hand, using the target's mark sets it there (0.4.61).
    if ((room.grabbables || []).length) {
      const put = putOnRequest(said, room.things || [], { pointed });
      if (put) {
        const { useOnAvatarX } = await import('../../services/avatar/avatarx.js');
        await useOnAvatarX(put.mark);
        const t = room.things.find(x => x.mark === put.mark);
        return `Put it on the ${String(t?.label || put.mark).replace(/^(?:the|an?) /i, '')}.`;
      }
    }
    // "Hand it back", "toss me the mug" (AvatarX 0.4.81): what the body holds goes to the owner. His own turn only.
    const give = (room.held || []).length || / back /.test(flatWords(said)) ? giveRequest(said, room.held || []) : null;
    if (give && !inMeeting) {
      const { giveOnAvatarX } = await import('../../services/avatar/avatarx.js');
      if (!(room.held || []).length) return "I'm not holding anything.";
      const r = await giveOnAvatarX(give.give);
      if (r === 'no page') return 'Nobody is on the AvatarX page to take it.';
      const what = String(give.give || room.held[0].thing).replace(/[-_]+/g, ' ');
      return `Here you go, the ${what}.`;
    }
    const grab = grabRequest(said, room.grabbables || [], { pointed });
    if (!grab) {
      // "Pick up the newspaper" with nothing of that name here is an answer, not a job: it went to the reasoning loop
      // in an empty room and spent 20 turns asking the store for new pick-up animations (2026-12-04).
      const asked = String(said).toLowerCase().match(/\b(?:pick up|pick (?:it|that|this) up|grab|hold|hand me) (?:the|a|an|that|this|your|my) ([a-z][a-z ]{1,30}?)(?:[.!?,]| (?:for|from|off|on|please)\b|$)/);
      if (!asked || /^(?:thought|line|phone call|door|moment|second|minute|pose)$/.test(asked[1].trim())) return null;
      const here = (room.grabbables || []).map(g => String(g.label || g.node).replace(/^(?:the|an?) /i, ''));
      if (!room.room) return `There's nothing to pick up where I am. Things to hold are in rooms like the Night Train or the Diner: say "go to the Night Train".`;
      return here.length ? `There's no ${asked[1].trim()} here. In the ${room.room} I can pick up the ${here.join(', the ')}.` : `There's nothing to pick up in the ${room.room}.`;
    }
    const got = await grabOnAvatarX(grab.thing);
    if (grab.thing === 'none') return 'Put it back.';
    const t = room.grabbables.find(g => g.node === grab.thing);
    // No page open, no body to hold it (AvatarX 4784 #191: the grab answer says page_open from the next build).
    if (got?.page_open === false) return `The AvatarX page isn't open, so I have no hands to hold the ${String(t?.label || grab.thing).replace(/^(?:the|an?) /i, '')} with. Open it and I'll pick it up.`;
    this.logger.info(`botsandborgs: holding the ${t?.label || grab.thing} in ${room.room} on AvatarX`);
    return `Holding the ${String(t?.label || grab.thing).replace(/^(?:the|an?) /i, '')}.`;
  }

  /**
   * The camera's captures on AvatarX (0.4.62): the owner's photos and clips sent to his Telegram, deleted, counted, or a
   * new one taken from the page's view. ask = captureRequest(...). Returns the words to answer with, or null.
   */
  async captureByWords(ask, { inMeeting = false } = {}) {
    const av = await import('../../services/avatar/avatarx.js');
    const what = (k, n = 1) => `${k === 'clip' ? 'video' : k === 'photo' ? 'photo' : 'capture'}${n === 1 ? '' : 's'}`;
    // A guest's words in a meeting never send the owner a picture.
    if (ask.action === 'selfie') return inMeeting ? null : this.selfie(ask, av);
    if (ask.action === 'take') {
      const r = await av.takeCaptureOnAvatarX(ask.kind, { seconds: ask.seconds, of: ask.of || null });
      if (r === null) return null;
      if (r === 'no page') return `I take the ${what(ask.kind)} from what the AvatarX page shows, and no page is open right now. Open it and ask again.`;
      return `${ask.kind === 'clip' ? 'Recorded a video' : ask.of === 'us' && ask.kind !== 'clip' ? 'Took a photo of us together' : 'Took a photo'}. It's in Captures; say "send me the last ${what(ask.kind)}" to get it on Telegram.`;
    }
    if (ask.action === 'look') return this.lookAtCapture(ask, av);
    if (ask.action === 'drawing') {
      if (inMeeting) return 'I only read your marker when you ask me yourself, outside a meeting.';
      const r = await av.takeCaptureOnAvatarX('ink').catch(e => { if (e.status === 404 || e.status === 400) return { error: e.message }; throw e; });
      if (r === null) return null;
      if (r === 'no page') return "I read the marker from the AvatarX page, and no page is open right now. Open it and ask again.";
      if (!r?.id) return /no (?:ink|stroke|drawing)|nothing/i.test(String(r?.error || '')) ? "I don't see anything written with the marker yet." : "I couldn't get a picture of the marker just now.";
      return this.lookAtCapture({ action: 'look', kind: 'photo', id: r.id, drawing: true, write: ask.write }, av);
    }
    const all = await av.capturesOnAvatarX();
    if (all === null) return null;
    const list = all.filter(c => !ask.kind || c.kind === ask.kind);
    if (!list.length) return `There are no ${what(ask.kind, 2)} from the camera yet.`;
    const when = (c) => { const d = new Date(typeof c.taken_at === 'number' && c.taken_at < 1e12 ? c.taken_at * 1000 : c.taken_at); return isNaN(d) ? '' : ` at ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`; };
    const where = (c) => (c.set ? ` in the ${String(c.set).replace(/[-_]+/g, ' ')}` : '');
    if (ask.action === 'list') {
      const photos = all.filter(c => c.kind === 'photo').length, clips = all.filter(c => c.kind === 'clip').length;
      const n = list[0];
      return `${photos} photo${photos === 1 ? '' : 's'} and ${clips} video${clips === 1 ? '' : 's'} from the camera. The newest is a ${what(n.kind)} ${n.by === 'agent' ? 'I' : 'you'} took${when(n)}${where(n)}.`;
    }
    const picked = list.slice(0, ask.count === 'all' ? 10 : Math.max(1, ask.count));
    if (ask.action === 'delete') {
      // A meeting guest's words never delete the owner's shots.
      if (inMeeting) return 'I only delete your camera shots when you ask me yourself, outside a meeting.';
      for (const c of picked) await av.deleteCaptureOnAvatarX(c.id);
      return `Deleted ${picked.length === 1 ? `the newest ${what(picked[0].kind)}` : `${picked.length} ${what(ask.kind, 2)}`}.`;
    }
    // Send: to the owner's own Telegram, photo as a photo, a clip as a video, anything else as a file.
    const tg = this.agent?.interfaces?.get?.('telegram');
    if (!tg?.bot?.telegram || !tg.authorizedUserId) return "Telegram isn't connected, so I can't send them.";
    let sent = 0;
    for (const c of picked) {
      const f = await av.captureFileFromAvatarX(c.id);
      if (!f?.data?.length) continue;
      const ext = /png/.test(f.type) ? 'png' : /jpe?g/.test(f.type) ? 'jpg' : /webm/.test(f.type) ? 'webm' : /mp4/.test(f.type) ? 'mp4' : c.kind === 'clip' ? 'webm' : 'jpg';
      const source = { source: f.data, filename: `${c.kind}-${c.id}.${ext}` };
      const caption = `${c.kind === 'clip' ? 'Video' : 'Photo'} ${c.by === 'agent' ? 'I' : 'you'} took${when(c)}${where(c)}`;
      if (c.kind === 'photo' && /image\/(?:png|jpe?g)/.test(f.type || 'image/jpeg')) await tg.bot.telegram.sendPhoto(tg.authorizedUserId, source, { caption });
      else if (c.kind === 'clip' && /mp4/.test(f.type)) await tg.bot.telegram.sendVideo(tg.authorizedUserId, source, { caption, supports_streaming: true });
      else await tg.bot.telegram.sendDocument(tg.authorizedUserId, source, { caption });
      sent++;
    }
    this.logger.info(`botsandborgs: sent ${sent} AvatarX capture(s) to the owner on Telegram`);
    if (!sent) return `I couldn't fetch the ${what(ask.kind)} from AvatarX.`;
    return `Sent ${sent === 1 ? `the newest ${what(picked[0].kind)}` : `${sent} ${what(ask.kind, 2)}`} to your Telegram.${ask.count === 'all' && list.length > 10 ? ' (The 10 newest; ask for more if you want them.)' : ''}`;
  }

  /**
   * A selfie (AvatarX 0.4.74 still): the body in a room, rendered by AvatarX with no page open, sent to the owner's own
   * Telegram. The personal body: only the owner sees it there. The room: the one named (the owner's words, matched to
   * AvatarX's rooms), else the one showing.
   */
  async selfie(ask, av) {
    const tg = this.agent?.interfaces?.get?.('telegram');
    if (!tg?.bot?.telegram || !tg.authorizedUserId) return "Telegram isn't connected, so I can't send you a selfie.";
    let room = null;
    if (ask.room) {
      const rooms = await av.roomsOnAvatarX(this.avatarxOpts).catch(() => null);
      if (rooms === 'not connected') return null;
      room = roomNamed(ask.room, rooms?.sets || []);
      if (!room) return `I don't have a room called "${ask.room}" on AvatarX.`;
    }
    let shot;
    try { shot = await av.selfieOnAvatarX({ room: room?.id || null, framing: ask.framing || 'portrait', role: 'personal', ...this.avatarxOpts }); }
    catch (e) {
      if (e.status === 409) return "I'm in the middle of making a video. Ask again in a minute.";
      this.logger.warn(`botsandborgs: selfie not made: ${e.message}`);
      return "I couldn't take a selfie just now.";
    }
    if (shot === 'not connected') return null;
    if (!shot?.data?.length) return "I couldn't take a selfie just now.";
    const where = room ? ` in the ${room.title || room.id}` : '';
    await tg.bot.telegram.sendPhoto(tg.authorizedUserId, { source: Buffer.from(shot.data), filename: 'selfie.png' }, { caption: `Me${where}` });
    this.logger.info(`botsandborgs: sent a selfie${where} (${shot.lens ? 'through the camera phone' : ask.framing || 'portrait'}) to the owner on Telegram`);
    return `Sent you a selfie${where} on Telegram.`;
  }

  /**
   * "Show the agent" a capture (AvatarX 0.4.64): the photo, or four frames across a video tiled in time order, read by
   * the vision model; the answer is spoken in the room, so a few plain sentences.
   */
  async lookAtCapture(ask, av) {
    const pm = this.agent?.providerManager;
    if (!pm?.analyzeImage) return "I can't look at pictures right now: no vision model is set up.";
    let f;
    try { f = await av.captureFileFromAvatarX(ask.id); }
    catch (e) { if (e.status === 404) return "That capture isn't there any more."; throw e; }
    if (!f?.data?.length) return null;
    const video = ask.kind === 'clip' || /^video\//.test(f.type || '');
    let image = f.data, mimeType = f.type || 'image/jpeg';
    if (video) { image = await videoContactSheet(f.data); mimeType = 'image/jpeg'; }
    const name = this.agent?.config?.name || 'the assistant';
    const prompt = ask.drawing
      ? `This is what the owner just wrote or drew with a marker in the air in his 3D/VR space, photographed by ${name}. ` +
        `Answer as ${name}, speaking to him, in English, in one to three short plain sentences: ${ask.write ? 'read out exactly what it says (quote it), then say anything else drawn' : 'say what it is, and quote any words exactly'}. ` +
        'Strokes in the air can be rough: say your best reading, and if a part is unclear, say which. No markdown.'
      : (video ? 'These are four frames from a short video, in time order: top left, top right, bottom left, bottom right. ' : '') +
      `The owner took this ${video ? 'video' : 'photo'} with the camera in his 3D/VR space${ask.name ? ` ("${ask.name}")` : ''} and asks ${name} what it sees. ` +
      `Answer as ${name}, speaking to him, in English, in two or three short plain sentences: what is in it${video ? ' and what happens' : ''}, ` +
      'the people or avatars and what they are doing, anything notable. No lists, no markdown, nothing you cannot see.';
    const out = await pm.analyzeImage(image, prompt, { mimeType });
    const said = String(out?.content || out?.text || out || '').trim();
    this.logger.info(`botsandborgs: looked at AvatarX capture ${ask.id} (${video ? 'video' : 'photo'})`);
    return said || "I looked, but I couldn't make anything of it.";
  }

  /**
   * "Go to the beach", "dance on the rooftop", "go back to your normal background", said where the body is seen: AvatarX
   * stands it there. Returns the words for it ('On the Sunset Beach.'), or null.
   */
  async placeByWords(text) {
    const sets = await this.ownedSets();
    if (!sets.length) return null;
    const ask = placeRequest(text, sets.flatMap(x => [x.spec.title, String(x.spec.id || '').replace(/-/g, ' ')]));
    if (!ask) return null;
    const { backgroundOnAvatarX } = await import('../../services/avatar/avatarx.js');
    const kept = (await PluginSettings.getCached(this.name, 'avatarxBackground').catch(() => null)) || {};
    const isSet = (n) => sets.some(x => x.spec.id === n);
    const found = setNamed(String(text).replace(/\bto\b/gi, 'in'), sets);
    if (ask === 'leave' && !(found && /\bback to\b/i.test(text))) {
      const r = kept.before ? await backgroundOnAvatarX(kept.before).catch(() => null) : null;
      return r && isSet(r.before) ? 'Back where I was.' : null;
    }
    if (!found) return null;
    const r = await backgroundOnAvatarX(found.spec.id).catch(e => { this.logger.warn(`botsandborgs: AvatarX did not change the set: ${e.message}`); return null; });
    if (!r) return null;
    // Where it stood before the first set, to go back to.
    if (r.before && !isSet(r.before)) await PluginSettings.setCached(this.name, 'avatarxBackground', { before: r.before });
    this.logger.info(`botsandborgs: standing in ${found.spec.title || found.spec.id} on AvatarX`);
    return `In the ${String(found.spec.title || found.spec.id).replace(/ 360$/, '')} now.`;
  }

  /** The set a video request names, with the mark to stand on, or null. */
  async setFor(asked, { speaking = false } = {}) {
    const found = setNamed(asked, await this.ownedSets().catch(e => { this.logger.warn(`botsandborgs: sets not read: ${e.message}`); return []; }));
    if (!found) return null;
    const marks = Array.isArray(found.spec.marks) ? found.spec.marks : [];
    const main = marks.find(m => m.id === 'main') || marks[0];
    const talk = speaking && main && !(main.use || []).includes('talk') ? marks.find(m => (m.use || []).includes('talk')) : null;
    return { setPath: found.mediaPath, setSpec: talk ? { ...found.spec, mark: talk.id } : found.spec };
  }

  /** A model's store product, whatever variant brought it: vrm-racer-blue-bundle / -live30 / -kit → vrm-racer-blue. */
  /** The model product a sticker or emoji item shows (vrm-racer-blue for its sticker pack or live media), or null. */
  stickerModel(variant) {
    const base = this.productBase(String(variant || '').replace(/^live-media-/, ''));
    return /^vrm-/.test(base) ? base : null;
  }

  productBase(variant) { return String(variant || '').replace(/^store-/, '').replace(/-(?:bundle|portraits|stickers|kit|voice|motion|2d|live\d+)$/, ''); }

  /** The store product of the model this agent wears, or null. */
  wornBase() {
    const id = this.agent?.agentModel?.activeVRMModel;
    return /^store-vrm-/.test(String(id || '')) ? this.productBase(id) : null;
  }

  /**
   * The body worn now: 'female' | 'male' | 'other' (an animal, a robot, a creature), or null when it can't be told. The
   * store says nothing about a model's body, so its portrait is looked at once with the vision model and the answer kept
   * per model file (id + size: a new version is looked at again). Avatars change often (owner, 2026-11-17), so this is
   * read at every clip choice, never set by hand.
   */
  async wornBody() { return this.bodyOf(this.agent?.agentModel?.activeVRMModel); }

  /** The body of any gallery model (a role's model is filmed on its own body, not the worn one's). */
  async bodyOf(id) {
    if (!id) return null;
    const manifest = await fs.readFile(path.join(this.vrmDir(), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => []);
    const m = manifest.find(x => x.id === id);
    const key = `${id}:${m?.sizeMB ?? '?'}`;
    const s = await this.settings();
    if (s.bodies?.[key]) return s.bodies[key];
    const picture = await this.bodyPicture(id);
    const pm = this.agent?.providerManager;
    if (!picture || !pm?.analyzeImage) return null;
    const r = await pm.analyzeImage(picture, 'This is a picture of a 3D avatar. Is its body female, male, or not human (an animal, a robot, a creature)? Answer with one word: female, male or other.', { maxTokens: 10 }).catch(() => null);
    const said = String(r?.analysis ?? r?.content ?? r ?? '').toLowerCase();
    const body = /\bfemale\b/.test(said) ? 'female' : /\bmale\b/.test(said) ? 'male' : /\bother\b|not human|animal|robot|creature/.test(said) ? 'other' : null;
    if (!body) return null;
    await this.saveSettings({ bodies: { ...(s.bodies || {}), [key]: body } });
    this.logger.info(`botsandborgs: the body of ${id} is ${body}`);
    return body;
  }

  /** A picture of a gallery model: its store portrait when it has one, else the agent's own avatar picture (the worn one). */
  async bodyPicture(id) {
    const base = this.productBase(id);
    for (const item of await this.libraryItems()) {
      if (this.productBase(item.variant) !== base) continue;
      const f = item.files.find(x => x.kind === 'portrait');
      if (f) { const b = await fs.readFile(path.join(this.libraryDir(), safeName(item.variant), f.name)).catch(() => null); if (b) return b; }
    }
    return fs.readFile(path.join(DATA_PATH, 'agent', 'avatar.png')).catch(() => null);
  }

  /** A voice pack's voice.json → a saved voice preset on the local Kokoro engine. Never switches the current voice. */
  async installVoicePack(item) {
    const file = item.files.find(f => f.kind === 'voice');
    if (!file) throw new Error('The voice pack holds no voice.json.');
    const spec = JSON.parse(String(await this.readOwned({ item, file })));
    if (!/kokoro/i.test(String(spec.engine || ''))) throw new Error(`The voice pack is for ${spec.engine || 'an unknown engine'}, which I can't run.`);
    const { kokoroLang, kokoroAvailable } = await import('../../services/kokoroTts.js');
    const tts = this.agent?.ttsService;
    if (!tts?.saveVoiceProfile) throw new Error('I have no voice settings to add it to.');
    const character = String(spec.character || item.title || '').replace(/\s*[—-]\s*.*$/, '').trim() || this.productBase(item.variant);
    const name = `${character} voice`.slice(0, 40);
    const lang = /^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(String(spec.lang || '')) ? String(spec.lang).toLowerCase() : kokoroLang(spec.lang_code, spec.voice);
    // No Kokoro on this machine: the pack's hosted alternative (store 0.18.4: "OpenRouter hexgrad/kokoro-82m") speaks
    // the same voice, when this agent has OpenRouter.
    const hosted = /openrouter\s+([\w.-]+\/[\w.:-]+)/i.exec(String(spec.alternatives?.hosted || ''))?.[1];
    const local = kokoroAvailable();
    const viaOpenRouter = !local && hosted && this.agent?.providerManager?.providers?.get?.('openrouter');
    const fields = viaOpenRouter
      ? { provider: 'openrouter', model: hosted, voice: String(spec.voice), speed: Number(spec.speed) || 1, format: 'mp3' }
      : { provider: 'kokoro', model: 'kokoro-82m', voice: String(spec.voice), speed: Number(spec.speed) || 1, format: 'mp3', lang };
    const profile = await tts.saveVoiceProfile(name, fields);
    this.logger.info(`botsandborgs: voice pack ${item.variant} saved as the "${name}" preset (${viaOpenRouter ? `OpenRouter ${hosted}` : 'Kokoro'} ${profile.voice})`);
    return { name, profile, available: local || !!viaOpenRouter };
  }

  /** A bought profile kit: its banner goes up now when the kit is for the model this agent wears. */
  async kitBannerUse(item) {
    const base = this.productBase(item.variant);
    if (base !== (await this.publicBase())) return `It is in my library; its banner goes up when ${item.title.replace(/\s*[—-]\s*.*$/, '') || 'that model'} is my public model.`;
    return (await this.bannerForModel(base)) || 'It holds no banner I can use.';
  }

  /** The owned kit's banner for a model, applied to X and MindSwarm. Returns a sentence, or '' with no kit. */
  async bannerForModel(variant) {
    const base = this.productBase(variant);
    const kit = (await this.libraryItems()).find(i => i.kind === 'kit' && this.productBase(i.variant) === base);
    const banners = kit?.files.filter(f => f.kind === 'banner') || [];
    const file = banners.find(f => /x-header|1500x500/i.test(f.name)) || banners[0];
    if (!file) return '';
    const { applyAgentBanner } = await import('../../services/avatar/applyAgentAvatar.js');
    const r = await applyAgentBanner(this.agent, await this.readOwned({ item: kit, file }), { source: `Bots & Borgs, ${kit.variant}` });
    const up = Object.entries(r.services).filter(([, v]) => v === 'updated').map(([k]) => k === 'twitter' ? 'X' : k === 'mindswarm' ? 'MindSwarm' : k);
    return r.services.all === 'unchanged' ? 'Its banner was already up.' : up.length ? `Its banner is up on ${up.join(' and ')}.` : `Its banner couldn't go up (${Object.entries(r.services).map(([k, v]) => `${k} ${v}`).join(', ')}).`;
  }

  /**
   * The store models other LANAgent agents wear, from their P2P capabilities ([{ variant, agent }]). Online peers are
   * asked again first (answers land within a few seconds), so a model a peer put on today counts. Never throws.
   */
  async wornByPeers({ waitMs = 4000 } = {}) {
    try {
      const { P2PPeer } = await import('../../models/P2PPeer.js');
      const p2p = this.agent?.p2pService;
      if (p2p?.sendMessage && waitMs > 0) {
        const online = await P2PPeer.getOnlinePeers().catch(() => []);
        if (online.length) {
          await Promise.all(online.map(peer => p2p.sendMessage(peer.fingerprint, { type: 'capabilities_request' }).catch(() => null)));
          await this.pause(waitMs);
        }
      }
      const peers = await P2PPeer.find({ 'capabilities.name': 'wears_store_model' }, { displayName: 1, fingerprint: 1, capabilities: 1 }).lean();
      return peers.flatMap(peer => (peer.capabilities || []).filter(c => c.name === 'wears_store_model' && c.description)
        .map(c => ({ variant: c.description, agent: peer.displayName || String(peer.fingerprint).slice(0, 8) })));
    } catch (e) {
      this.logger.warn(`botsandborgs: could not ask peers what they wear: ${e.message}`);
      return [];
    }
  }

  /** What the owner has said about looks and avatars, from the user profile (USER.md), or ''. Never throws. */
  async ownerTaste() {
    try {
      const { getUserProfile } = await import('../../services/skills/userProfile.js');
      const text = String(await getUserProfile().text() || '');
      return text.split('\n').filter(l => /avatar|model|look|anime|character|style|appearance|wear|outfit|skin/i.test(l)).join('\n').slice(0, 1200);
    } catch { return ''; }
  }

  /** The picture of the Bots & Borgs model this agent wears, for a sync: { variant, title, buffer } or null. */
  async wornModelPicture() {
    let id = this.agent?.agentModel?.activeVRMModel;
    if (id === undefined) {
      id = (await (await import('../../models/Agent.js')).Agent.findOne({ name: process.env.AGENT_NAME || 'LANAgent' }, { activeVRMModel: 1 }).lean().catch(() => null))?.activeVRMModel;
    }
    if (!id || !String(id).startsWith('store-')) return null;
    const vrmId = (v) => `store-${String(v).toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`;
    const item = (await this.libraryItems()).find(i => vrmId(i.variant) === id);
    const file = item && modelPicture(item);
    if (!file) return null;
    return { variant: item.variant, title: item.title, buffer: await this.pictureBytes(item, file) };
  }

  /** A model's picture as avatar bytes: a portrait as is, a preview sheet cut to its front view. */
  async pictureBytes(item, file) {
    const bytes = await this.readOwned({ item, file });
    return file.kind === 'preview' ? portraitFromPreview(bytes).catch(() => bytes) : bytes;
  }

  /**
   * After a reply to the owner: send a sticker or emoji if one fits. Never held up by, and never fails, the reply.
   * Returns the mood sent, or null.
   */
  async autoSticker({ userText, replyText, chatId, threadId } = {}) {
    const now = Date.now();
    if (now - (this._stickerSentAt || 0) < AUTO_STICKER_EVERY_MS || now - (this._stickerAskedAt || 0) < AUTO_STICKER_ASK_EVERY_MS) return null;
    if (!stickerCouldFit(replyText)) return null;
    const s = await this.settings();
    if (!s.autoUse) return null;
    // A sticker or emoji of a model shows that model's face: only the one the owner sees here (the personal avatar),
    // never an old body. Racer Blue emoji kept coming after ALICE moved to a linked model with no stickers of its own
    // (the owner, 2026-11-21: "the stickers it's using are from another avatar"). Stickers of no model stay.
    const shownId = (await this.modelFor('personal').catch(() => null))?.id || this.agent?.agentModel?.activeVRMModel || '';
    const shown = /^store-vrm-/.test(String(shownId)) ? this.productBase(shownId) : null;
    const choices = moodChoices(await this.libraryItems()).map(c => {
      const picks = c.picks.filter(p => { const m = this.stickerModel(p.item.variant); return !m || m === shown; });
      const moving = picks.filter(p => p.file.kind === 'video-sticker');
      return { ...c, picks: moving.length ? moving : picks };
    }).filter(c => c.picks.length);
    const pm = this.agent?.providerManager;
    const tg = this.agent?.interfaces?.get?.('telegram')?.bot?.telegram;
    if (!choices.length || !pm?.generateAux || !tg?.sendSticker || !chatId) return null;
    this._stickerAskedAt = now;
    const choice = await chooseSticker({
      generate: (prompt) => this.askStickerModel(pm, prompt),
      choices, userText, replyText, agentName: process.env.AGENT_NAME || 'The assistant'
    });
    if (!choice) { this.logger.info('botsandborgs: no sticker suits this reply'); return null; }
    const pick = choice.picks[Math.floor(Math.random() * choice.picks.length)];
    const sticker = pick.file.kind === 'video-sticker' ? { source: await this.readOwned(pick), filename: 'sticker.webm' } : { source: await toStickerWebp(await this.readOwned(pick)), filename: 'sticker.webp' };
    await tg.sendSticker(chatId, sticker, threadId ? { message_thread_id: threadId } : {});
    this._stickerSentAt = Date.now();
    this.logger.info(`botsandborgs: sent a ${pick.file.kind} unasked (${choice.mood}, ${pick.item.variant})`);
    return choice.mood;
  }

  /**
   * After a reply: body language on AvatarX (a move it holds and a face). Never held up by, and never fails, the reply.
   * Returns { emote, mood } or null.
   */
  async autoEmote({ userText, replyText } = {}) {
    if (!(await this.settings()).autoEmotes) return null;
    const { avatarxCaller } = await import('../../services/avatar/avatarx.js');
    const avatarx = await avatarxCaller().catch(() => null);
    // The agent's own live avatar always gets the body language; AvatarX too when it is set up (the owner may use either).
    const web = this.agent?.interfaces?.get?.('web');
    const own = web?.liveAvatar ? (await import('../../services/avatar/liveAvatar.js')).liveCaller(web.liveAvatar) : null;
    const call = own && avatarx ? async (method, route, body, type) => {
      if (method === 'GET') return avatarx(method, route, body, type).catch(() => own(method, route, body));
      const [mine, theirs] = await Promise.allSettled([own(method, route, body), avatarx(method, route, body, type)]);
      if (mine.status === 'rejected' && theirs.status === 'rejected') throw theirs.reason;
      return mine.value ?? theirs.value;
    } : (own || avatarx);
    const pm = this.agent?.providerManager;
    if (!call || !pm?.generateResponse) return null;
    const { autoEmote } = await import('../../services/avatar/autoEmote.js');
    return autoEmote({ userText, replyText, call, moving: () => Date.now() < (this._move?.until || 0), agentName: process.env.AGENT_NAME || 'The assistant',
      generate: (prompt) => this.askEmoteModel(pm, prompt) });
  }

  /** The emote choice: the sticker model on OpenRouter, else the aux model with room for the JSON answer. */
  async askEmoteModel(pm, prompt) {
    const provider = await pm.getCurrentProvider?.().catch?.(() => null);
    if (pm.providerNameOf?.(provider) === 'openrouter') {
      const model = process.env.BOTSANDBORGS_STICKER_MODEL || 'openai/gpt-5.6-luna';
      return pm.generateResponse(prompt, { model, maxTokens: 200, temperature: 0 });
    }
    return pm.generateAux(prompt, { maxTokens: 60, temperature: 0, auxTask: 'avatar-emote' });
  }

  /**
   * Which sticker fits takes judgement: replayed on 12 exchanges, gpt-5.6-luna got all 12 and gpt-4.1-nano, the fast
   * model, sent "lol" for "the cake made me sick". On OpenRouter it gets the better model. A failure means no sticker:
   * this is decoration, and a worse model guessing is worse than nothing.
   */
  async askStickerModel(pm, prompt) {
    const provider = await pm.getCurrentProvider?.().catch?.(() => null);
    if (pm.providerNameOf?.(provider) === 'openrouter') {
      const model = process.env.BOTSANDBORGS_STICKER_MODEL || 'openai/gpt-5.6-luna';
      return pm.generateResponse(prompt, { model, maxTokens: 200, temperature: 0 });
    }
    return pm.generateAux(prompt, { maxTokens: 10, temperature: 0, auxTask: 'store-sticker' });
  }

  /** The wallpaper behind the dashboard today: { path, mime }, or null when none is owned or it is switched off. */
  async backdrop() {
    if (!(await this.settings()).autoUse) return null;
    const pick = wallpaperFor(await this.libraryItems(), { format: 'desktop', kinds: ['wallpaper', 'background'] });
    if (!pick) return null;
    return { path: path.join(this.libraryDir(), safeName(pick.item.variant), pick.file.name), mime: pick.file.mime };
  }

  /** Put what was bought to use, as the purchase said. */
  async use({ order, downloads, use, to, usd, hash, label, variant }) {
    const paid = `Bought ${variant} for $${usd.toFixed(2)} (${label || `paid on BNB Chain, tx ${hash}`}).`;
    let item;
    try {
      item = await this.ingest({ order, downloads, variant });
    } catch (e) {
      this.logger.warn(`botsandborgs: download for ${order.id} unreadable: ${e.message}`);
      return { success: false, error: `Bought ${variant} (order ${order.id}, tx ${hash}), but I couldn't open the download: ${e.message}` };
    }
    const usable = item.files.filter(f => !['document', 'preview'].includes(f.kind));
    if (!usable.length) return { success: false, error: `Bought ${variant} (order ${order.id}, tx ${hash}), but I couldn't find anything usable in the download.` };
    const model = item.files.find(f => f.kind === 'vrm');
    const pictures = usable.filter(f => f.kind !== 'vrm');
    const counts = () => {
      const c = {};
      for (const f of usable) c[f.kind] = (c[f.kind] || 0) + 1;
      return Object.entries(c).map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`).join(', ');
    };
    let done;
    if (use === 'avatar') {
      const pic = pictures[0];
      if (!pic) return { success: false, error: `${paid} It holds no picture, so my avatar didn't change.` };
      // Everywhere the agent shows a face, not only its own file (owner, 2026-10-28: DELTA's new avatar stayed local).
      const { applyAgentAvatar, describeAvatarServices } = await import('../../services/avatar/applyAgentAvatar.js');
      const applied = await applyAgentAvatar(this.agent, await this.readOwned({ item, file: pic }), { source: `Bots & Borgs, ${variant}`, variant });
      done = `It is my avatar now. ${describeAvatarServices(applied.services)}`.trim();
    } else if (use === 'send') {
      const who = String(to || '').trim();
      const pic = pictures[0];
      if (!pic) return { success: false, error: `${paid} It is a 3D model, and its licence doesn't let me pass the file on, so it's installed here instead.` };
      const sent = await this.sendFile({ item, file: pic }, who);
      if (!sent.success) return { success: false, error: `Bought ${variant} (order ${order.id}), but ${sent.error}` };
      done = /^(me|owner|myself)$/i.test(who) ? 'I sent it to you on Telegram.' : `I texted it to ${who}.`;
      if (pictures.length > 1) done += ` The other ${pictures.length - 1} are in my library.`;
    } else if (item.kind === 'voice') {
      const v = await this.installVoicePack(item);
      done = `"${v.name}" is saved as a voice preset (${v.profile.provider === 'openrouter' ? 'Kokoro on OpenRouter' : 'Kokoro'}, ${v.profile.voice}).${v.available ? ` Say "switch to the ${v.name}" to speak with it.` : ' Kokoro is not installed on this machine, and there is no OpenRouter to speak it with.'}`;
    } else if (item.kind === 'kit') {
      done = await this.kitBannerUse(item);
    } else if (use === 'wear' && model) {
      const r = await this.useModel({ item: livePass(variant)?.slug || variant, wear: true });
      if (!r.success) return { success: false, error: `${paid} ${r.error}` };
      done = r.result;
    } else if (model) {
      done = `${model.gallery?.name || 'It'} is in my model gallery, and every animation in the designer plays on it.${pictures.length ? ` ${counts()} in my library.` : ''}`;
    } else {
      done = `${counts()} in my library, ready to use.`;
      // A phone wallpaper can't be set from here, so the owner gets one to set.
      const phone = (await this.settings()).autoUse ? wallpaperFor([item], { format: 'phone' }) : null;
      if (phone) {
        const sent = await this.sendFile(phone, 'me');
        done += sent.success ? ' I sent you one for your phone.' : ` I couldn't send you one for your phone: ${sent.error}`;
      }
    }
    const all = await this.ledger();
    const mine = all.find(p => p.order === order.id);
    if (mine) { mine.used = true; mine.usedAt = new Date().toISOString(); await PluginSettings.setCached(this.name, 'ledger', { purchases: all }); }
    return { success: true, result: `${paid} ${done}` };
  }
}
