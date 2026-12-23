import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as cheerio from 'cheerio';
import { BasePlugin } from '../core/basePlugin.js';
import { extractParams, asksToWatch } from '../../services/webtools/extractParams.js';
import WebWatch from '../../models/WebWatch.js';
import { readFeed, discoverFeeds } from '../../services/webtools/feedReader.js';
import { getWebWatchService, ensureWatchJob } from '../../services/webtools/webWatchService.js';
import { findWatch, upsertWatch, describe, interval, toList } from '../../services/webtools/watchCommands.js';
import { fetchPublic } from '../../services/webtools/fetchPublic.js';
import { assertPublicUrl } from '../../utils/publicUrl.js';

/**
 * RSS/Atom feeds: read one, find a site's feeds, and watch feeds for new posts (blogs,
 * release notes, competitors' news) with a Telegram alert for each batch of new items.
 */
export default class FeedsPlugin extends BasePlugin {
  constructor(agent) {
    super(agent);
    this.name = 'feeds';
    this.version = '1.0.0';
    this.description = 'Read RSS/Atom feeds, find a website\'s feeds, and watch feeds or blogs for new posts';
    this.commands = [
      { command: 'read', description: 'Read the latest items of an RSS or Atom feed (or of a website, by finding its feed). Optionally keep only items whose title (and summary, with filterDescription: true) contains one of the keywords.',
        usage: 'read({ url: "https://example.com/feed", limit: 10, filter: "keyword" })  // filter can be a string or array of keywords; optionally add filterDescription: true',
        examples: ['read the rss feed at https://blog.example.com/feed', 'what are the latest posts on the nodejs blog feed with filter "release"', 'show me the newest items containing security in this rss feed'] },
      { command: 'discover', description: 'Find the RSS/Atom feeds a website publishes',
        usage: 'discover({ url: "https://example.com" })',
        examples: ['find the rss feed for example.com', 'does this site have an rss feed', 'what feeds does this blog publish'] },
      { command: 'watch', description: 'Watch a feed or blog and send an alert when it posts something new; optional keywords only alert on matching posts',
        usage: 'watch({ url: "https://example.com/feed", name: "Example blog", keywords: ["release"], interval: 60 })',
        examples: ['watch this blog for new posts', 'alert me when this rss feed has a new item', 'monitor the competitor news feed for posts about pricing', 'follow this feed and tell me about new releases'] },
      { command: 'unwatch', description: 'Stop watching a feed',
        usage: 'unwatch({ name: "<the watched feed\'s name>" })  // or url / id',
        examples: ['stop watching that feed', 'unfollow the example blog feed'] },
      { command: 'pause', description: 'Pause checking a feed watch temporarily without deleting it',
        usage: 'pause({ name: "<watch name>" })  // or url / id',
        examples: ['pause watching that feed', 'temporarily stop checking the blog feed'] },
      { command: 'resume', description: 'Resume checking a paused feed watch',
        usage: 'resume({ name: "<watch name>", interval: "2h" })  // or url / id; interval optional',
        examples: ['resume watching that feed', 'start checking the blog feed again'] },
      { command: 'list', description: 'List the feeds being watched',
        usage: 'list', examples: ['what feeds am I watching', 'list my rss watches'] },
      { command: 'check', description: 'Check watched feeds now instead of waiting for the schedule (one, or all of them)',
        usage: 'check({ url: "https://example.com/feed" })  // no url = every feed watch',
        examples: ['check my feeds now', 'any new posts on the feeds I watch'] },
      { command: 'exportOpml', description: 'Export the watched feeds as an OPML file, to use in another feed reader or keep as a backup',
        usage: 'exportOpml()',
        examples: ['export my feeds as opml', 'backup my feed subscriptions'] },
      { command: 'importOpml', description: 'Watch every feed listed in an OPML file (exported from another feed reader), from its address or pasted text',
        usage: 'importOpml({ url: "https://example.com/feeds.opml" })',
        examples: ['import feeds from this opml', 'restore my feed subscriptions from this url'] }
    ];
    this.watcher = getWebWatchService(this);
  }

  async defineSchedulerJobs() {
    await ensureWatchJob(this.agent, this.watcher);
  }

  async execute(params = {}) {
    const { action, ...p } = await extractParams(this, params.action, params);
    try {
      switch (action) {
        case 'read': return asksToWatch(p.originalInput || p._context?.originalInput) && p.url ? await this.watch(p) : await this.read(p);
        case 'discover': return await this.discover(p);
        case 'watch': return await this.watch(p);
        case 'unwatch': return await this.unwatch(p);
        case 'pause': return await this.pause(p);
        case 'resume': return await this.resume(p);
        case 'list': return await this.list();
        case 'check': return await this.check(p);
        case 'exportOpml': return await this.exportOpml();
        case 'importOpml': return await this.importOpml(p);
        default: return { success: false, error: `Unknown action '${action}'. Use: read, discover, watch, unwatch, pause, resume, list, check, exportOpml, importOpml` };
      }
    } catch (error) {
      this.logger.warn(`feeds ${action} failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  /** A page URL rather than a feed URL is resolved to the page's first feed. */
  async resolveFeed(url) {
    if (!url) throw new Error('a feed or website url is required');
    try {
      return await readFeed(url, { limit: 50 });
    } catch (err) {
      if (!/not a (readable )?feed/.test(err.message)) throw err;
      const found = await discoverFeeds(url);
      if (!found.length) throw new Error(`${url} is not a feed and advertises none`);
      return await readFeed(found[0].url, { limit: 50 });
    }
  }

  async read({ url, limit = 10, filter, filterDescription = false }) {
    const feed = await this.resolveFeed(url);
    // A string may carry several keywords ("release, security"); the extractor may also send
    // a number or an array. Items are normalised by feedReader to { title, summary, ... }.
    const keywords = (Array.isArray(filter) ? filter : filter === undefined || filter === null ? [] : String(filter).split(','))
      .map(k => String(k).trim().toLowerCase()).filter(Boolean);
    const inSummary = filterDescription === true || /^(true|yes|on|1)$/i.test(String(filterDescription));

    let items = feed.items;
    if (keywords.length) {
      items = items.filter(item => {
        const title = String(item.title || '').toLowerCase();
        const summary = inSummary ? String(item.summary || '').toLowerCase() : '';
        return keywords.some(k => title.includes(k) || (inSummary && summary.includes(k)));
      });
    }

    items = items.slice(0, Math.max(1, Math.min(Number(limit) || 10, 50)));
    if (keywords.length && !items.length) {
      return { success: true, feed: { title: feed.title, url: feed.url, format: feed.format }, items, result: `${feed.title || feed.url}\nNo items ${inSummary ? 'mention' : 'have a title containing'} ${keywords.map(k => `"${k}"`).join(' or ')} (of the latest ${feed.items.length}).` };
    }
    const result = items.map((i, n) => `${n + 1}. ${i.title}${i.published ? ` (${i.published.slice(0, 10)})` : ''}\n   ${i.link}`).join('\n');
    return { success: true, feed: { title: feed.title, url: feed.url, format: feed.format }, items, result: `${feed.title || feed.url}\n${result}` };
  }

  async discover({ url }) {
    if (!url) throw new Error('a website url is required');
    const feeds = await discoverFeeds(url);
    return { success: true, feeds, result: feeds.length ? feeds.map(f => `${f.title || '(untitled)'} — ${f.url}`).join('\n') : `No feeds found on ${url}` };
  }

  async watch({ url, name, keywords, interval: every }) {
    const feed = await this.resolveFeed(url);
    const { watch, created } = await upsertWatch('feed', feed.url, {
      name: name || feed.title || undefined, keywords: toList(keywords), intervalMin: interval(every)
    });
    // Record what is already there now, so the first scheduled check reports only newer posts.
    const first = await this.watcher.checkOne(watch.toObject());
    return { success: true, created, watch: describe(await WebWatch.findById(watch._id)),
      result: `${created ? 'Watching' : 'Updated watch on'} "${watch.name || feed.url}" every ${watch.intervalMin} min${watch.keywords?.length ? ` for: ${watch.keywords.join(', ')}` : ''}. ${first.seeded ? `${first.seeded} existing items noted; I'll report new ones.` : ''}`.trim() };
  }

  async unwatch(p) {
    const w = await findWatch('feed', p);
    await WebWatch.deleteOne({ _id: w._id });
    return { success: true, result: `Stopped watching ${w.name || w.url}` };
  }

  /**
   * Pause a feed watch without deleting it: the scheduled check only reads active watches
   * (WebWatchService.checkDue), so active=false stops it while keeping its seen items, keywords
   * and interval. An explicit check of that one feed still works. Same contract as priceWatch.
   */
  async pause(p) {
    const w = await findWatch('feed', p);
    const label = w.name || w.url;
    if (w.active === false) return { success: true, watch: describe(w), result: `${label} is already paused.` };
    w.active = false;
    await w.save();
    return { success: true, watch: describe(w), result: `Paused ${label}. It will not be checked again until resumed.` };
  }

  /** Resume a paused feed watch, keeping its interval unless a new one is given. */
  async resume(p) {
    const w = await findWatch('feed', p);
    const every = interval(p.interval);
    if (every !== undefined) w.intervalMin = every;
    w.active = true;
    await w.save();
    return { success: true, watch: describe(w), result: `Resumed ${w.name || w.url}, checking every ${w.intervalMin} min.` };
  }

  async list() {
    const all = await WebWatch.find({ kind: 'feed' }).sort({ createdAt: 1 });
    return { success: true, watches: all.map(describe),
      result: all.length ? all.map(w => `• ${w.name || w.url} — every ${w.intervalMin} min${w.active === false ? ' — paused' : ''}${w.lastError ? ` (last error: ${w.lastError})` : ''}\n  ${w.url}`).join('\n') : 'No feeds are being watched.' };
  }

  async check(p) {
    if (p.url || p.name || p.id) {
      const w = await findWatch('feed', p);
      const r = await this.watcher.checkOne(w.toObject());
      return { success: true, ...r, result: r.newItems ? `${r.newItems} new item(s) — sent as an alert` : `Nothing new on ${w.name || w.url}` };
    }
    const r = await this.watcher.checkDue(new Date(), { force: true, kind: 'feed' });
    return { success: true, ...r, result: `Checked ${r.checked || 0} feed(s)${r.failed ? `, ${r.failed} failed` : ''}; anything new was sent as an alert.` };
  }

  /** Every watched feed as an OPML 2.0 file, the format other feed readers import. */
  async exportOpml() {
    const watches = await WebWatch.find({ kind: 'feed' }).sort({ createdAt: 1 });
    if (!watches.length) return { success: true, count: 0, result: 'No feeds are being watched, so there is nothing to export.' };
    const opml = toOpml(watches, process.env.AGENT_NAME);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'feeds-opml-'));
    const filename = `feeds-${new Date().toISOString().slice(0, 10)}.opml`;
    const file = path.join(dir, filename);
    await fs.writeFile(file, opml);
    setTimeout(() => fs.rm(dir, { recursive: true, force: true }).catch(() => {}), 10 * 60000).unref?.();
    return { success: true, count: watches.length, opml, file: { path: file, filename },
      result: `Your ${watches.length} watched feed${watches.length === 1 ? '' : 's'}, as an OPML file any feed reader can import.` };
  }

  /**
   * Watch every feed listed in an OPML file. A feed already watched is left as it is (its name,
   * keywords and pause included). New ones are noted silently on their first check, like any new watch.
   */
  async importOpml({ opml, url, originalInput, _context }) {
    // Pasted OPML is taken from the message itself: an extracted copy may be cut short.
    const said = String(originalInput || _context?.originalInput || '');
    const at = said.search(/<\?xml|<opml[\s>]/i);
    let text = at >= 0 ? said.slice(at) : opml;
    if (!text && url) {
      const res = await fetchPublic(url, { maxBytes: 2 * 1024 * 1024 });
      if (res.status !== 200) throw new Error(`${url} answered HTTP ${res.status}`);
      text = res.data;
    }
    if (!text) throw new Error('give the OPML text, or the address of an OPML file');
    const { feeds, isOpml } = parseOpml(text);
    if (!isOpml) throw new Error('that is not an OPML file');
    if (!feeds.length) return { success: true, imported: 0, already: 0, failed: [], result: 'That OPML file lists no feeds.' };

    const batch = feeds.slice(0, MAX_IMPORT);
    const watched = new Set((await WebWatch.find({ kind: 'feed' })).map(w => w.url));
    let imported = 0;
    let already = 0;
    const failed = [];
    for (const feed of batch) {
      try {
        const clean = await assertPublicUrl(feed.url);
        if (watched.has(clean)) { already++; continue; }
        await upsertWatch('feed', clean, { name: feed.title || undefined });
        watched.add(clean);
        imported++;
      } catch (err) {
        failed.push({ url: feed.url, error: err.message });
      }
    }
    const notes = [
      already ? `${already} already watched` : '',
      failed.length ? `${failed.length} could not be added:\n${failed.slice(0, 10).map(f => `- ${f.url}: ${f.error}`).join('\n')}` : '',
      feeds.length > batch.length ? `only the first ${MAX_IMPORT} of ${feeds.length} were read` : ''
    ].filter(Boolean);
    return { success: imported + already > 0, imported, already, failed,
      ...(imported + already ? {} : { error: `none of the ${batch.length} feeds could be added: ${failed[0]?.error}` }),
      result: `Now watching ${imported} more feed${imported === 1 ? '' : 's'}; I'll report new posts.${notes.length ? ` ${notes.join('; ')}` : ''}` };
  }
}

const MAX_IMPORT = 200;
const xml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

/** Watches → OPML 2.0. */
export function toOpml(watches, owner) {
  const lines = watches.map(w => `    <outline type="rss" text="${xml(w.name || w.url)}" title="${xml(w.name || w.url)}" xmlUrl="${xml(w.url)}"/>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head>\n    <title>${xml(`${owner || 'LANAgent'} feed subscriptions`)}</title>\n  </head>\n  <body>\n${lines.join('\n')}\n  </body>\n</opml>\n`;
}

/** The feeds an OPML text lists, folders included, each address once. */
export function parseOpml(text) {
  const $ = cheerio.load(String(text || ''), { xmlMode: true });
  const feeds = new Map();
  $('outline').each((_, el) => {
    const attrs = Object.fromEntries(Object.entries(el.attribs || {}).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
    if (attrs.xmlurl && !feeds.has(attrs.xmlurl)) feeds.set(attrs.xmlurl, { url: attrs.xmlurl, title: (attrs.title || attrs.text || '').slice(0, 200) });
  });
  return { isOpml: $('opml').length > 0, feeds: [...feeds.values()] };
}
