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
  return [...out.values()];
}

/** How to hold an item until the store serves per-body fits (3910 #8510 #2). */
export function holdHint(def) {
  const w = def?.components?.weapon || {};
  const ranged = w.class === 'ranged';
  return { origin: def?.sockets?.grip_main || 'grip_main', forward: ranged ? '+Z' : '+Y', up: ranged ? '+Y' : null, hand: 'right',
    twoHanded: !!def?.sockets?.grip_off && ranged, source: 'sockets (no store fit yet)' };
}

/** One line for an owned or public item view. */
export function itemLine(v) {
  const name = v?.custom_name || v?.def?.name || v?.def?.id || 'item';
  const c = v?.counters || {};
  const tally = [c.kills ? `${c.kills} kill${c.kills === 1 ? '' : 's'}` : null, c.assists ? `${c.assists} assists` : null, c.hits ? `${c.hits} hits` : null].filter(Boolean).join(', ');
  return `${name}${v?.custom_name && v?.def?.name ? ` (${v.def.name})` : ''} ${v?.edition || ''}, serial ${v?.serial}${tally ? `: ${tally}` : ''}`.replace(/\s+/g, ' ').trim();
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

export class StoreItems {
  /** @param p the botsandborgs plugin (api, accountKey, libraryDir, logger, agent, name) */
  constructor(p, { settings, base = 'https://botsandborgs.com' } = {}) {
    this.p = p;
    this.base = base;
    this.settings = settings; // { get(key), set(key, value) }
  }

  dir(serial) { return path.join(this.p.libraryDir(), 'items', safe(serial)); }

  async key() { return this.p.accountKey(); }

  async owned() {
    const d = await this.p.api('get', '/api/account/items', { key: await this.key() });
    return Array.isArray(d?.items) ? d.items : [];
  }

  /** Words or a serial -> the owned item meant: exact serial, then custom name, then definition name/id. */
  async find(words) {
    const items = await this.owned();
    const w = String(words || '').toLowerCase().trim();
    if (!w) return items.length === 1 ? items[0] : null;
    return items.find(i => String(i.serial).toLowerCase() === w)
      || items.find(i => i.custom_name && w.includes(String(i.custom_name).toLowerCase()))
      || items.find(i => [i.def?.name, i.def?.id, String(i.def?.id || '').replace(/-/g, ' ')].some(n => n && (w.includes(String(n).toLowerCase()) || String(n).toLowerCase().includes(w))))
      || items.find(i => { const n = String(i.def?.name || '').toLowerCase(); return n.split(/\s+/).some(t => t.length >= 4 && w.includes(t)); })
      || null;
  }

  /** Download one serial's GLB and named assets that are missing or wrong. Returns { serial, fetched, kept }. */
  async keep(view) {
    const key = await this.key();
    const dir = this.dir(view.serial);
    await fs.mkdir(dir, { recursive: true });
    const def = view.def || {};
    let fetched = 0, kept = 0;
    const want = [{ route: `/api/account/items/${encodeURIComponent(view.serial)}/download`, file: def.glb_file || `${safe(def.id) || 'item'}.glb`, sha256: HEX.test(String(def.sha256 || '')) ? def.sha256 : null }]
      .concat(defAssets(def).map(a => ({ route: `/api/account/items/${encodeURIComponent(view.serial)}/assets/${encodeURIComponent(a.file)}`, ...a })));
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
  async sync({ bought = [], notify = true } = {}) {
    const items = await this.owned();
    const state = (await this.settings.get('items')) || {};
    const known = new Set(state.serials || []);
    const now = new Set(items.map(i => i.serial));
    const first = !state.serials;
    const arrived = items.filter(i => !known.has(i.serial));
    const left = [...known].filter(s => !now.has(s));
    for (const v of items) await this.keep(v).catch(e => this.p.logger.warn(`botsandborgs: item ${v.serial} not kept: ${e.message}`));
    for (const s of left) await fs.rm(this.dir(s), { recursive: true, force: true }).catch(() => {});
    let offers = [];
    const t = await this.p.api('get', '/api/account/items/trades', { key: await this.key() }).catch(() => null);
    const seenOffers = new Set(state.offers || []);
    if (t) offers = (t.incoming || []).filter(o => !seenOffers.has(o.id));
    const say = (text, urgent = false) => (notify ? this.p.agent?.notify?.(text, { urgent, watch: 'store' }) : null);
    if (!first) {
      for (const v of arrived.filter(v => !bought.includes(v.serial))) await say(`I received a Bots & Borgs item: ${itemLine(v)}. It's kept with its sounds.`);
      for (const s of left) await say(`My Bots & Borgs item ${s} is no longer mine (given or traded away); I deleted my copy.`);
      for (const o of offers) await say(`${o.proposer || 'Someone'} offers a trade at Bots & Borgs: their ${o.offered?.name || o.offered?.serial} ${o.offered?.edition || ''} for my ${o.requested?.name || o.requested?.serial} ${o.requested?.edition || ''}. I haven't answered; say "accept the trade" or "cancel the trade" (offer ${o.id}).`, true);
    }
    await this.settings.set('items', { serials: [...now], offers: [...seenOffers, ...offers.map(o => o.id)].slice(-200), at: new Date().toISOString() });
    if (arrived.length || left.length || offers.length) this.p.logger.info(`botsandborgs: items: ${items.length} owned, ${arrived.length} arrived, ${left.length} left, ${offers.length} new offer${offers.length === 1 ? '' : 's'}`);
    return { items: items.length, arrived: arrived.map(v => v.serial), left, offers: offers.map(o => o.id) };
  }

  // ── commands ────────────────────────────────────────────────────────────────────────
  async command(data = {}) {
    const words = data.item || data.serial || data.query || '';
    const confirmed = data.confirm === true || data.confirm === 'true';
    const mode = String(data.mode || (data.defs || data.shop ? 'defs' : data.sync ? 'sync' : data.trades ? 'trades' : data.offer ? 'offer'
      : data.accept ? 'accept' : data.cancel ? 'cancel' : data.give || data.to ? 'give' : data.rename != null ? 'rename' : data.note != null ? 'note'
        : data.log ? 'log' : words ? 'show' : 'list')).toLowerCase();

    if (mode === 'defs') {
      const d = await this.p.api('get', '/api/items/defs');
      const defs = (d?.defs || []).filter(x => x.active !== false);
      if (!defs.length) return { success: true, result: 'Bots & Borgs has no items on sale right now.' };
      return { success: true, defs: defs.map(x => x.id), result: `Unique items at Bots & Borgs ($5 each, not part of All-Access; each copy has its own serial and public log):\n${defs.map(x => `- ${x.name} (${x.id}): ${statsLine(x)}${x.edition_cap ? `, only ${x.edition_cap} made` : ''}`).join('\n')}` };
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

    // The rest act on one owned item (or show a public one by serial).
    const mine = await this.find(words);
    if (!mine && /^[A-Za-z0-9_-]{8,}$/.test(String(words)) && ['show', 'log'].includes(mode)) {
      const v = await this.p.api('get', `/api/items/${encodeURIComponent(words)}`);
      return mode === 'log' ? this.log(v, data) : { success: true, result: this.describe(v) };
    }
    if (!mine) return { success: false, error: words ? `I don't own an item like "${words}".` : 'Which item? Name it or give its serial.' };
    if (mode === 'show') return { success: true, serial: mine.serial, result: this.describe(mine) };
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

  describe(v) {
    const d = v.def || {};
    const c = v.counters || {};
    const chain = (v.owners || []).map(o => `${o.display_name} (${o.how})`).join(' → ');
    const tally = [`${c.kills || 0} kills`, `${c.assists || 0} assists`, `${c.hits || 0} hits`, `${c.deaths || 0} deaths`,
      c.longest_distance_m ? `longest ${c.longest_distance_m} m` : null, c.streak_max ? `best streak ${c.streak_max}` : null].filter(Boolean).join(', ');
    return `${itemLine(v)}. ${d.name}: ${statsLine(d)}. Owner ${v.owner}${chain ? `; history: ${chain}` : ''}. Record: ${tally}.${v.custom_desc ? ` Note: ${v.custom_desc}` : ''} Public log: https://botsandborgs.com/api/items/${v.serial}/log`;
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
