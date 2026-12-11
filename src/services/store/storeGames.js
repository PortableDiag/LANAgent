/**
 * Store games (Bots & Borgs 0.101, Scrapyard Holdout) relayed for the AvatarX page (AvatarX 0.4.131, 2119 #816).
 *
 * The owner plays on the AvatarX page beside the agent. The page holds no store key, so the agent carries the game:
 *   - start: the page queues {kind: start, game, loadout}; the agent opens the store session with its account key (the
 *     guns are the agent's, so the agent is shooter s1) and answers the page with the store's whole answer;
 *   - while live: the page's events (one seq stream, every shooter's) go to the store as they are, a batch a second, and
 *     the store's answer (accepted seq, rejected, strikes, score, game over) goes back to the page as an ack;
 *   - end: the remaining events first, then the store's end; its result (score, kill log, XP) goes back to the page.
 * The store is the authority (it scores, validates and awards); nothing here changes an event. A re-sent seq is answered
 * as before at the store and never applied twice, so a restart mid-game carries on from the page's cursor.
 */

export const GAME_EVERY_MS = 3000;
export const EVENTS_EVERY_MS = 1000;
// `ammo` (store 0.106.0, 2119 #826): the store's own round count per gun { shooter, magazine, loaded, reserve,
// reload_until_ms }; the page shows rounds left from it, never from its own tally.
/** Only the named fields the page actually set. */
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o?.[k] != null && o[k] !== '').map(k => [k, o[k]]));

const ACK_KEYS = ['last_accepted_seq', 'rejected', 'strikes', 'max_strikes', 'status', 'score', 'waves_cleared', 'game_over', 'ammo'];
const short = (e) => String(e?.message || e).slice(0, 400);

export class StoreGames {
  /**
   * @param {object} o
   * @param {() => Promise<Function|null>} o.caller  AvatarX agent-API caller (method, route, jsonString) or null
   * @param {(method: string, route: string, opts: object) => Promise<object>} o.api  the store API (throws with .status)
   * @param {() => Promise<string>} o.key  the agent's store account key
   * @param {object} [o.logger]
   * @param {(ms: number) => Promise<void>} [o.sleep]
   */
  /** @param {() => Promise<string|null>} [o.ownerLink]  this agent's active link id to its owner (as agent), or null */
  constructor({ caller, api, key, ownerLink = null, logger = console, sleep = (ms) => new Promise(r => setTimeout(r, ms)) }) {
    Object.assign(this, { caller, api, key, ownerLink, logger, sleep });
    this.busy = false;
    this.stopped = false;
    this.joined = new Set();
  }

  async store(method, route, body) {
    return this.api(method, route, { key: await this.key(), ...(body ? { body } : {}) });
  }

  /** Open the session the page asked for (or join one: kind 'join' with its sid); tell the page the session, or the store's refusal. → sid or ''. */
  async start(call, req) {
    const game = req.game || 'scrapyard-holdout';
    const joining = req.kind === 'join';
    // A join is answered once: the page keeps its request up while the game runs.
    if (joining && req.id) {
      if (this.joined.has(req.id)) return String(req.sid || '');
      this.joined.add(req.id);
    }
    let r;
    try {
      // The page's own choices pass as asked: avatar (whose body plays), for_link (an agent starting for its owner: the
      // session is the owner's) and as_owner (with for_link: plays AS the owner's shooter, the owner's guns, kills and XP
      // to the owner). The store enforces who may (403 without item scope, 400 as_owner without for_link).
      const body = { loadout: req.loadout || [], ...pick(req, ['avatar', 'for_link', 'as_owner']), ...(joining ? {} : { client: 'AvatarX' }) };
      // The page holds no link ids (4784 #487): `for_link: true`, or `as_owner` without one, means this agent's own active
      // link to its owner, which the relay fills in. No such link: the page is told why, nothing is sent.
      if (body.for_link === true || body.for_link === 'true' || (body.as_owner && !body.for_link)) {
        const link = await (this.ownerLink?.() ?? null);
        if (!link) throw new Error('no link to the owner at Bots & Borgs: the owner links this agent first (account page, Linked agents)');
        body.for_link = link;
      }
      if (joining && !req.sid) throw new Error('join needs the session id');
      r = joining
        ? await this.store('post', `/api/games/sessions/${encodeURIComponent(req.sid)}/join`, body)
        : await this.store('post', `/api/games/${encodeURIComponent(game)}/sessions`, body);
    } catch (e) {
      await call('POST', '/agent/v1/game', JSON.stringify({ request: req.id, error: short(e) }));
      this.logger.warn(`Store game: ${game} not started: ${short(e)}`);
      return '';
    }
    const sid = r?.session?.id || (joining ? String(req.sid) : '');
    if (!sid) {
      await call('POST', '/agent/v1/game', JSON.stringify({ request: req.id, error: 'the store answered without a session' }));
      return '';
    }
    const me = r.session.shooter || 's1';
    await call('POST', '/agent/v1/game', JSON.stringify({ request: req.id, session: r, shooters: { owner: me, agent: me } }));
    this.logger.info(`Store game: ${game} session ${sid} ${joining ? `joined as ${me}` : 'started'} (${(req.loadout || []).length} guns${req.as_owner ? ', as the owner' : ''})`);
    return sid;
  }

  /** The page's events after `cursor` to the store, its answers back to the page. → { cursor, open }. */
  async flush(call, sid, cursor) {
    for (;;) {
      const got = await call('GET', `/agent/v1/game/events?after=${cursor}`);
      const evs = Array.isArray(got?.events) ? got.events : [];
      if (!evs.length) return { cursor, open: true };
      let r;
      try {
        r = await this.store('post', `/api/games/sessions/${encodeURIComponent(sid)}/events`, { events: evs });
      } catch (e) {
        await call('POST', '/agent/v1/game/acks', JSON.stringify({ error: short(e) }));
        // A closed session (409) or one that is gone (404) takes nothing more; anything else is tried again next second.
        return { cursor, open: e?.status !== 409 && e?.status !== 404 };
      }
      cursor = Math.max(cursor, ...evs.map(e => Number(e?.seq) || 0));
      await call('POST', '/agent/v1/game/acks', JSON.stringify(Object.fromEntries(ACK_KEYS.map(k => [k, r?.[k] ?? null]))));
      if (r?.status && r.status !== 'open') return { cursor, open: false };
    }
  }

  /** The store's end; its result (or why not) to the page. */
  async end(call, req, sid) {
    let r;
    try {
      if (!sid) throw new Error('no session');
      r = await this.store('post', `/api/games/sessions/${encodeURIComponent(sid)}/end`);
    } catch (e) {
      await call('POST', '/agent/v1/game', JSON.stringify({ request: req.id, error: short(e) }));
      this.logger.warn(`Store game: session ${sid || '-'} not ended: ${short(e)}`);
      return null;
    }
    const result = r?.result || r;
    await call('POST', '/agent/v1/game', JSON.stringify({ request: req.id, result }));
    this.logger.info(`Store game: session ${sid} ended: score ${result?.score ?? '?'}, waves ${result?.waves_cleared ?? '?'}${result?.won ? ', won' : ''}`);
    return result;
  }

  /** While a game runs: events each second, and its end when the page asks. Returns when the game is over or replaced. */
  async play(call, sid, cursor = 0) {
    let open = true;
    while (!this.stopped) {
      if (open) ({ cursor, open } = await this.flush(call, sid, cursor));
      const g = await call('GET', '/agent/v1/game');
      const req = g?.request || {};
      if (req.kind === 'end') {
        if (open) ({ cursor, open } = await this.flush(call, sid, cursor));
        await this.end(call, req, sid);
        return;
      }
      if (req.kind === 'start' || !g?.live) return; // a new game replaced this one, or the page went away
      // AvatarX 0.4.136 (4784 #489): once a game is live the page may ask to join the owner's player to it (s2, the
      // owner's guns). Each join request is answered once; the same session keeps playing in this loop.
      if (req.kind === 'join' && !this.joined.has(req.id)) await this.start(call, { ...req, sid: req.sid || sid });
      await this.sleep(EVENTS_EVERY_MS);
    }
  }

  /** One look at the page: start what it asks, or carry on a game already running (this agent restarted mid-game). */
  async round() {
    if (this.busy || this.stopped) return;
    const call = await this.caller();
    if (!call) return;
    this.busy = true;
    try {
      let g = await call('GET', '/agent/v1/game');
      if (!this.seen) { this.seen = true; this.logger.info(`Store game: watching the AvatarX page for games (${g?.live ? `game ${g.sid} live` : 'none live'})`); }
      let req = g?.request || {};
      if (req.kind === 'start' || req.kind === 'join') {
        while ((req.kind === 'start' || req.kind === 'join') && !this.stopped) {
          const sid = await this.start(call, req);
          if (!sid) return;
          await this.play(call, sid);
          g = await call('GET', '/agent/v1/game');
          req = g?.request || {};
        }
        return;
      }
      if (g?.live && g?.sid) {
        const st = await this.store('get', `/api/games/sessions/${encodeURIComponent(g.sid)}`).catch(() => null);
        if (st?.status === 'open') await this.play(call, g.sid, 0);
        else if (req.kind === 'end') await this.end(call, req, g.sid);
      } else if (req.kind === 'end' && g?.sid) {
        await this.end(call, req, g.sid);
      }
    } finally {
      this.busy = false;
    }
  }

  /** Look every few seconds until stop(). AvatarX down or restarting is not an error: try again next time. */
  begin() {
    const loop = async () => {
      if (this.stopped) return;
      await this.round().catch(e => this.logger.debug?.(`Store game: round: ${short(e)}`));
      if (!this.stopped) { this.timer = setTimeout(loop, GAME_EVERY_MS); this.timer.unref?.(); }
    };
    this.timer = setTimeout(loop, GAME_EVERY_MS);
    this.timer.unref?.();
  }

  stop() { this.stopped = true; clearTimeout(this.timer); }
}
