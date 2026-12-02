/**
 * Provider-agnostic web search.
 *
 * Picks the first configured backend, falls through to the next on failure, and
 * caches identical queries briefly so a retry loop or several agents asking the
 * same thing do not each burn a quota unit (Brave's free tier is ~2k/month, so
 * a duplicate query is real money once it is exhausted).
 *
 * None of this involves a model, so the AI provider lock does not apply — that
 * is the whole point. See searchProviders.js for the per-backend contracts.
 *
 * Order is configurable via WEB_SEARCH_PROVIDER_ORDER (comma-separated), so a
 * backend can be preferred or disabled without a code change.
 */
import NodeCache from 'node-cache';
import { BraveSearchProvider, YandexSearchProvider, SearxngSearchProvider, DuckDuckGoSearchProvider } from './searchProviders.js';
import { logger } from '../../utils/logger.js';

// Keyed APIs first (ranked, stable), then a self-hosted SearXNG, then keyless DuckDuckGo so an
// install with no search key still has search. DUCKDUCKGO_SEARCH=off removes the last one.
const DEFAULT_ORDER = ['brave', 'yandex', 'searxng', 'duckduckgo'];

class WebSearchService {
  constructor(env = process.env) {
    this.env = env;
    // 10 minutes: long enough to absorb a retry storm, short enough that "news"
    // style queries are not served stale.
    this.cache = new NodeCache({ stdTTL: 600, maxKeys: 500 });
    this.providers = [new BraveSearchProvider(env), new YandexSearchProvider(env),
      new SearxngSearchProvider(env), new DuckDuckGoSearchProvider(env)];
    // WEB_SEARCH_DISABLED_PROVIDERS=duckduckgo,… takes a backend out without removing its key.
    this.disabledProviders = new Set((env.WEB_SEARCH_DISABLED_PROVIDERS || '')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
    // WEB_SEARCH_EXCLUDE_DOMAINS=pinterest.com,… drops those sites (and their subdomains) from
    // every result list unless a request passes its own excludeDomains. There is deliberately no
    // instance-wide include list: it would silently empty most searches.
    this.defaultExcludeDomains = WebSearchService.normalizeDomains((env.WEB_SEARCH_EXCLUDE_DOMAINS || '').split(','));
  }

  /**
   * Backends with credentials present, in configured preference order.
   * tier 'keyed' = configured backends only, 'keyless' = the no-key fallback only, 'all' = both.
   */
  configuredProviders(tier = 'all') {
    const order = (this.env.WEB_SEARCH_PROVIDER_ORDER || DEFAULT_ORDER.join(','))
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const byName = new Map(this.providers.map(p => [p.name, p]));
    return order.map(n => byName.get(n)).filter(p => p && p.isConfigured() && !this.disabledProviders.has(p.name) &&
      (tier === 'all' || (tier === 'keyless') === Boolean(p.keyless)));
  }

  isAvailable(tier = 'all') {
    return this.configuredProviders(tier).length > 0;
  }

  /**
   * Why search is unavailable, in words a caller can act on. Distinguishes
   * "no key configured" from "the key is wrong", which the failure text alone
   * does not — Brave answers 422 for both a missing and an invalid token.
   */
  unavailableReason() {
    const names = this.providers.map(p => p.name).join(', ');
    const off = [...this.disabledProviders].filter(n => this.providers.some(p => p.name === n && p.isConfigured()));
    if (off.length) return `every configured search backend is disabled by WEB_SEARCH_DISABLED_PROVIDERS (${off.join(', ')})`;
    return `no search backend is configured (set BRAVE_SEARCH_API_KEY, YANDEX_SEARCH_API_KEY + YANDEX_SEARCH_FOLDER_ID or SEARXNG_URL, or leave DUCKDUCKGO_SEARCH on; available backends: ${names})`;
  }

  /** Lower-cased bare domains: no scheme, path, leading dot or www. */
  static normalizeDomains(list) {
    return (Array.isArray(list) ? list : [])
      .map(d => String(d || '').trim().toLowerCase()
        .replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').replace(/^\.+/, '').replace(/^www\./, ''))
      .filter(Boolean);
  }

  /**
   * Check whether a hostname matches a domain (exact or subdomain).
   * @param {string} hostname - lowercased hostname from URL
   * @param {string} domain - lowercased domain to match against
   * @returns {boolean}
   */
  _matchesDomain(hostname, domain) {
    return hostname === domain || hostname.endsWith('.' + domain);
  }

  /**
   * Filter results by include/exclude domain lists.
   * @param {Array} results - array of result objects with a `url` property
   * @param {string[]} includeDomains - only keep results matching these domains (if non-empty)
   * @param {string[]} excludeDomains - drop results matching these domains
   * @returns {Array} filtered results
   */
  _filterByDomains(results, includeDomains, excludeDomains) {
    if (!results || !results.length) return results;
    if (!includeDomains.length && !excludeDomains.length) return results;

    return results.filter(result => {
      let url;
      try {
        url = new URL(result.url);
      } catch {
        // No parseable host: nothing to exclude it by, and it cannot satisfy an include list.
        return !includeDomains.length;
      }
      const hostname = url.hostname.toLowerCase();

      // Exclude takes precedence: if any exclude domain matches, drop the result.
      if (excludeDomains.length) {
        if (excludeDomains.some(domain => this._matchesDomain(hostname, domain))) {
          return false;
        }
      }

      // If include list is provided, only keep results that match at least one domain.
      if (includeDomains.length) {
        return includeDomains.some(domain => this._matchesDomain(hostname, domain));
      }

      return true;
    });
  }

  /**
   * @param {string} query
   * @param {{count?:number, timeoutMs?:number, noCache?:boolean, tier?:'all'|'keyed'|'keyless', includeDomains?:string[], excludeDomains?:string[], retryDelayMs?:number}} [opts]
   * @returns {Promise<{success:boolean, provider?:string, results?:Array, error?:string, cached?:boolean, tookMs?:number}>}
   */
  async search(query, opts = {}) {
    const q = String(query ?? '').trim();
    if (!q) return { success: false, error: 'Search query is required' };

    const tier = opts.tier || 'all';
    const available = this.configuredProviders(tier);
    if (available.length === 0) {
      return { success: false, error: `Web search unavailable: ${this.unavailableReason()}` };
    }

    const count = Math.min(Math.max(parseInt(opts.count, 10) || 10, 1), 20);

    // Domain filters apply to the results a backend returned, so a filtered search can come
    // back with fewer than `count`. A request's own excludeDomains replaces the env default.
    const includeDomains = WebSearchService.normalizeDomains(opts.includeDomains);
    const excludeDomains = opts.excludeDomains?.length
      ? WebSearchService.normalizeDomains(opts.excludeDomains)
      : this.defaultExcludeDomains;

    // Build a cache key that includes domain filters so filtered results are not
    // served for an unfiltered request and vice versa.
    const domainKey = [
      includeDomains.length ? `inc:${[...includeDomains].sort().join(',')}` : '',
      excludeDomains.length ? `exc:${[...excludeDomains].sort().join(',')}` : '',
    ].filter(Boolean).join('|');
    const cacheKey = `${q}::${count}::${tier}${domainKey ? `::${domainKey}` : ''}`;

    if (!opts.noCache) {
      const hit = this.cache.get(cacheKey);
      if (hit) return { ...hit, cached: true };
    }

    // DuckDuckGo's front ends refuse a connection now and then (ECONNREFUSED on one of its
    // addresses, 11 times on 2026-10-04); a paying caller got a 500 each time although a
    // second try a moment later reaches another address. One retry, on network errors only.
    const transient = (err) => /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(`${err?.code || ''} ${err?.message || ''}`);
    const searchOnce = async (provider) => {
      try {
        return await provider.search(q, { ...opts, count });
      } catch (err) {
        if (!transient(err)) throw err;
        logger.info(`Web search backend ${provider.name}: ${err.message}; retrying once`);
        await new Promise(r => setTimeout(r, opts.retryDelayMs ?? 1000));
        return provider.search(q, { ...opts, count });
      }
    };

    const failures = [];
    for (const provider of available) {
      try {
        const { results, tookMs } = await searchOnce(provider);
        // Apply domain filtering before caching / returning.
        const filtered = this._filterByDomains(results, includeDomains, excludeDomains);
        // An empty result set is a legitimate answer, not a failure — do not
        // fall through to the next backend and spend its quota on it.
        const payload = { success: true, provider: provider.name, results: filtered, tookMs, cached: false };
        if (!opts.noCache) {
          // maxKeys makes set() throw once the cache is full; a full cache must
          // never fail the search that filled it.
          try { this.cache.set(cacheKey, payload); } catch { this.cache.flushAll(); }
        }
        logger.info(`Web search "${q}" → ${filtered.length} result(s) via ${provider.name} (${tookMs}ms)${domainKey ? ` [domain filter active]` : ''}`);
        return payload;
      } catch (err) {
        failures.push(`${provider.name}: ${err.message}`);
        logger.warn(`Web search backend ${provider.name} failed: ${err.message}`);
      }
    }

    return { success: false, error: `Web search failed on all backends — ${failures.join('; ')}` };
  }
}

// One shared instance: the cache and quota are process-wide concerns.
const webSearchService = new WebSearchService();

export { WebSearchService, webSearchService };
export default webSearchService;
