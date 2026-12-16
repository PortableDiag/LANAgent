/**
 * Page faults and 'Report a problem' from the AvatarX page, carried to the store (AvatarX 0.4.243, store 0.115.1,
 * 2119 #848-#850, 3910 #9278/#9280).
 *
 * The page holds no store key, so the agent carries both, with its own account key:
 *   - faults: once a minute POST /agent/v1/diag/take {} on the sidecar. It answers {app, version, device, events, left}
 *     or {events: [], wait_s}. Taking empties the sidecar's queue, so the batch goes to the store's POST /api/diag once,
 *     as given, and is never sent again, whatever the store answers.
 *   - reports: every few seconds GET /agent/v1/reports. Each one goes to the store's POST /api/reports as given, then
 *     the sidecar is told: POST /agent/v1/reports/done {id, ok: true, store_id} or {id, ok: false, error}. Every report
 *     taken is answered, or it waits on the page and blocks new ones after five.
 * The steady reports poll is also how the page knows somebody can carry a report (none in 45 s = "cannot send").
 *
 * What leaves the machine is what the page composed (error lines, its own log lines, one picture of the view): never
 * chat, speech or typed text. The store's answer to a report carries a token in `page` / `status_url`: neither is
 * logged or passed on. STORE_DIAG=0 turns all of it off (nothing is polled, so the page stops offering).
 */

export const REPORTS_EVERY_MS = 5000;
export const DIAG_EVERY_MS = 60 * 1000;
/** An AvatarX without these routes (before 0.4.243) is asked again this often, not every five seconds. */
export const OLD_SIDECAR_RETRY_MS = 10 * 60 * 1000;

const short = (e, n = 200) => String(e?.message || e || '').replace(/\s+/g, ' ').trim().slice(0, n);

export const storeDiagOff = (env = process.env) => /^(0|off|false|no)$/i.test(String(env.STORE_DIAG ?? '').trim());

export class StoreDiag {
  /**
   * @param {object} o
   * @param {() => Promise<Function|null>} o.caller  AvatarX agent-API caller (method, route, jsonString) or null
   * @param {(method: string, route: string, opts: object) => Promise<object>} o.api  the store API (throws with .status)
   * @param {() => Promise<string>} o.key  the agent's store account key
   * @param {object} [o.logger]
   * @param {() => number} [o.now]
   */
  constructor({ caller, api, key, logger = console, now = () => Date.now() }) {
    Object.assign(this, { caller, api, key, logger, now });
    this.stopped = false;
    this.busy = false;
    this.nextDiagAt = 0;
    this.pausedUntil = 0;
    this.quietAbout = new Set();
  }

  /** One store call, never repeated (the store asks for that: a dropped batch stays dropped). */
  async store(route, body) {
    return this.api('post', route, { key: await this.key(), body, once: true });
  }

  /** Say a failure once until it changes or clears, so a store that is down does not fill the log. */
  warnOnce(what, e) {
    const line = `${what}: ${short(e)}`;
    if (this.quietAbout.has(line)) return;
    this.quietAbout.add(line);
    this.logger.warn(`botsandborgs: ${line}`);
  }

  /** The page's waiting faults, to the store. → number of events sent. */
  async diagRound(call) {
    const got = await call('POST', '/agent/v1/diag/take', '{}');
    const events = Array.isArray(got?.events) ? got.events : [];
    const wait = Number(got?.wait_s);
    this.nextDiagAt = this.now() + (Number.isFinite(wait) && wait > 0 ? Math.min(wait, 600) * 1000 : DIAG_EVERY_MS);
    if (!events.length) return 0;
    try {
      const r = await this.store('/api/diag', { app: got.app, version: got.version, device: got.device, events });
      this.logger.info(`botsandborgs: ${events.length} page fault line(s) sent to the store (accepted ${r?.accepted ?? '?'}, dropped ${r?.dropped ?? '?'})`);
    } catch (e) {
      // Taken is taken: these lines are gone from the sidecar and are not sent again.
      this.warnOnce(`${events.length} page fault line(s) not accepted by the store`, e);
    }
    return events.length;
  }

  /** The page's waiting problem reports, to the store; each one answered to the page. → number handled. */
  async reportsRound(call) {
    const got = await call('GET', '/agent/v1/reports');
    const reports = Array.isArray(got?.reports) ? got.reports : [];
    for (const rep of reports) {
      if (!rep?.id) continue;
      let done;
      try {
        const r = await this.store('/api/reports', {
          summary: rep.summary, kind: rep.kind, context: rep.context,
          ...(Array.isArray(rep.images) && rep.images.length ? { images: rep.images } : {})
        });
        const storeId = r?.report?.id;
        if (!storeId) throw new Error('the store answered without a report id');
        done = { id: rep.id, ok: true, store_id: String(storeId) };
        this.logger.info(`botsandborgs: the page's problem report reached the store as ${storeId}`);
      } catch (e) {
        done = { id: rep.id, ok: false, error: short(e) || 'the store did not take the report' };
        this.logger.warn(`botsandborgs: the page's problem report was not taken by the store: ${done.error}`);
      }
      // A done for an id the sidecar no longer holds (404) needs no second try.
      await call('POST', '/agent/v1/reports/done', JSON.stringify(done))
        .catch(e => this.logger.warn(`botsandborgs: AvatarX was not told about report ${rep.id}: ${short(e)}`));
    }
    return reports.length;
  }

  /** One look: reports every time, faults when a minute has passed. Never throws. */
  async tick() {
    if (this.busy || this.stopped || this.now() < this.pausedUntil) return;
    this.busy = true;
    try {
      const call = await this.caller();
      if (!call) return;
      await this.reportsRound(call);
      if (this.now() >= this.nextDiagAt) await this.diagRound(call);
      this.quietAbout.clear();
    } catch (e) {
      if (e?.status === 404) {
        // No such route: an AvatarX older than 0.4.243. Ask again later, not every five seconds.
        this.pausedUntil = this.now() + OLD_SIDECAR_RETRY_MS;
        this.warnOnce('AvatarX has no fault or report queue yet (needs 0.4.243)', e);
      } else {
        // AvatarX down or restarting is not an error: the next look tries again.
        this.warnOnce('page faults and reports not carried', e);
      }
    } finally { this.busy = false; }
  }

  begin() {
    const loop = async () => {
      await this.tick();
      if (!this.stopped) { this.timer = setTimeout(loop, REPORTS_EVERY_MS); this.timer.unref?.(); }
    };
    this.timer = setTimeout(loop, REPORTS_EVERY_MS);
    this.timer.unref?.();
  }

  stop() { this.stopped = true; clearTimeout(this.timer); }
}
