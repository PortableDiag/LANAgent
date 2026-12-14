import { BasePlugin } from '../core/basePlugin.js';
import { launchBrowser } from '../../utils/stealthBrowser.js';
import { fsRequestGet, isFlareSolverrAvailable } from '../../utils/flareSolverr.js';
import { logger } from '../../utils/logger.js';
import { safeJsonStringify } from '../../utils/jsonUtils.js';
import ScrapeCookieJar from '../../models/ScrapeCookieJar.js';
import { ConcurrencyLimiter } from '../../utils/concurrencyLimiter.js';
import axios from 'axios';
import * as cheerio from 'cheerio';
import http from 'http';
import https from 'https';
import jsonld from 'jsonld';
import dns from 'dns';
import net from 'net';
import { isPrivateAddress, assertPublicUrl } from '../../utils/publicUrl.js';

// Title fragments seen on JS interstitials we want to wait out before doing
// anything user-visible (HTML extraction, screenshot, PDF). Cloudflare's
// "Just a moment" / "Checking your browser", Akamai's "Access denied",
// wp.com / Jetpack's "Checking your browser", etc.
const CHALLENGE_TITLES = ['Just a moment', 'Checking your browser', 'Checking', 'Attention Required', 'Access denied', 'Please Wait'];

// v2.25.89: pull the hostname's persistent anti-bot cookie jar (datadome,
// cf_clearance, _abck, etc.) into the Puppeteer page BEFORE goto(). Once
// we've gotten past a host's challenge even once, the datadome cookie persists
// for ~1y and subsequent visits sail through without the captcha. Safe to call
// before every Puppeteer launch — returns 0 if no jar exists for the host.
async function primePageWithSavedCookies(page, url) {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    const saved = await ScrapeCookieJar.getCookiesForHostname(hostname);
    if (saved.length === 0) return 0;
    // Puppeteer setCookie rejects entries without name+value; pre-filter.
    const safe = saved.filter(c => c.name && c.value != null).map(c => ({
      ...c, value: String(c.value)
    }));
    if (safe.length === 0) return 0;
    await page.setCookie(...safe);
    // Freshness is reported, not acted on. The half-life behind it is an
    // estimate (see ScrapeCookieJar), and the only way to calibrate it is to
    // pair a jar's score with whether the page that used it actually cleared the
    // challenge. Folding the number into the line that already fires on every
    // prime starts that record without adding a log line or a decision.
    let freshness = null;
    try {
      freshness = await ScrapeCookieJar.getCookieFreshnessScore(hostname);
    } catch (scoreErr) {
      logger.debug(`[CookieJar] Freshness score unavailable for ${hostname}: ${scoreErr.message}`);
    }
    const freshnessNote = Number.isFinite(freshness) ? `, freshness ${freshness}/100` : '';
    logger.info(`[CookieJar] Primed ${safe.length} saved cookie(s) for ${hostname} (incl. ${safe.map(c => c.name).join(', ')}${freshnessNote})`);
    return safe.length;
  } catch (err) {
    logger.debug(`[CookieJar] Prime failed for ${url}: ${err.message}`);
    return 0;
  }
}

// v2.25.89: harvest anti-bot cookies from the page after a successful navigation.
// Only persists the cookies that ScrapeCookieJar.shouldPersist() recognizes —
// analytics/session-id cookies are noise and risk cross-session tracking
// artifacts.
async function harvestPageCookies(page, url) {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    const cookies = await page.cookies();
    const saved = await ScrapeCookieJar.saveCookiesForHostname(hostname, cookies);
    if (saved) {
      const persistableNames = cookies.filter(c => ScrapeCookieJar.shouldPersist(c.name)).map(c => c.name);
      logger.info(`[CookieJar] Harvested ${persistableNames.length} anti-bot cookie(s) from ${hostname}: ${persistableNames.join(', ')}`);
    }
    return saved;
  } catch (err) {
    logger.debug(`[CookieJar] Harvest failed for ${url}: ${err.message}`);
    return false;
  }
}

// Block until the page title no longer matches one of CHALLENGE_TITLES, then
// give the post-challenge page a beat to render. Returns true if we ended up
// on a non-challenge title (real content), false if the challenge is still
// up after `timeoutMs`. The caller decides what to do with `false`.
//
// This is the same pattern that was previously inlined inside
// scrapeWithPuppeteer; extracted because the screenshot path needs it too —
// before this, takeScreenshot() did goto+screenshot with no wait, so
// networkidle2 could fire before a JS bot-check resolved and we'd ship a
// screenshot of the interstitial back to the caller while the HTML pass
// (which DID wait) correctly returned the real article. wp.com / Jetpack
// articles hit this every time on 2026-06-08.
async function waitForChallengeResolution(page, { url = '', timeoutMs = 30000 } = {}) {
  const pageTitle = await page.title();
  const isChallenged = CHALLENGE_TITLES.some(t => pageTitle.includes(t));
  if (!isChallenged) return true;

  logger.info(`Challenge interstitial detected for ${url} (title: "${pageTitle}"), waiting up to ${timeoutMs}ms`);
  try {
    await page.waitForFunction(
      (titles) => !titles.some(t => document.title.includes(t)),
      { timeout: timeoutMs },
      CHALLENGE_TITLES
    );
    // Post-challenge: real content has started rendering but JS may still be
    // wiring up. 3s is what the inline version used; keep parity.
    await new Promise(r => setTimeout(r, 3000));
    logger.info(`Challenge resolved for ${url}, title: "${await page.title()}"`);
  } catch {
    logger.warn(`Challenge did not resolve within ${timeoutMs}ms for ${url}`);
  }

  const postTitle = await page.title();
  return !CHALLENGE_TITLES.some(t => postTitle.includes(t));
}

// After the challenge title clears, poll the DOM for actual article content
// before declaring the page safe to capture. Title-only resolution isn't
// enough on some Jetpack-protected WP sites: the title flips to the real
// article (so waitForChallengeResolution returns true), but a SECONDARY JS
// verification then replaces the body with "Error; please refresh to try
// again." before networkidle settles. Title says ✓, body says ✗,
// screenshot captures the error overlay.
//
// Strategy: poll for one of the standard article containers to have a real
// painted size + a minimum amount of innerText, with a body-text fallback
// for SPA / minimal-template layouts. Returns true once content is real,
// false on timeout — caller bails on the screenshot/PDF rather than
// shipping the error overlay.
async function waitForRealContent(page, { url = '', timeoutMs = 10000 } = {}) {
  try {
    await page.waitForFunction(
      () => {
        const ARTICLE_SELECTORS = [
          'article', '.entry-content', 'main', '[role="main"]',
          '.post-content', '#content', '#main', '.article-body'
        ];
        for (const sel of ARTICLE_SELECTORS) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const rect = el.getBoundingClientRect();
          // A bot-check overlay or empty container is small; real article
          // containers paint at least a couple hundred pixels in each dim.
          if (rect.width < 200 || rect.height < 200) continue;
          if ((el.innerText || '').trim().length >= 200) return true;
        }
        // Fallback for SPAs / minimal layouts that don't use any of the
        // common article container conventions: body has substantial text.
        // Threshold is higher than the per-selector check because we're
        // counting nav/footer noise too.
        const bodyText = (document.body?.innerText || '').trim();
        if (bodyText.length >= 800) return true;
        return false;
      },
      { timeout: timeoutMs, polling: 250 }
    );
    return true;
  } catch {
    logger.warn(`Content render check did not pass within ${timeoutMs}ms for ${url}`);
    return false;
  }
}

// Chromium net-error codes that mean "the browser could not reach the site".
const CHROME_NET_ERROR_RE = /\b(ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_FAILED|ERR_CONNECTION_TIMED_OUT|ERR_ADDRESS_UNREACHABLE|ERR_NETWORK_CHANGED|ERR_TIMED_OUT|ERR_EMPTY_RESPONSE|ERR_SSL_PROTOCOL_ERROR|ERR_SSL_VERSION_OR_CIPHER_MISMATCH|ERR_CERT_[A-Z_]+|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED|DNS_PROBE_FINISHED_NXDOMAIN|DNS_PROBE_FINISHED_NO_INTERNET|ERR_HTTP2_PROTOCOL_ERROR|ERR_QUIC_PROTOCOL_ERROR)\b/;

/**
 * Detect Chromium's "This site can't be reached" net-error interstitial in a
 * blob of HTML (e.g. FlareSolverr's rendered output). When the browser can't
 * reach a site mid-navigation — common during a VPN exit flap — Chromium renders
 * its OWN error page. Capturing that as content and returning success ships a
 * real-looking error page to the caller as if it were the real site. Returns the
 * specific ERR_ code (so the caller's error classifier can map it to the right
 * status + retry) or null. Requires a STRUCTURAL marker so a genuine article that
 * merely mentions an ERR_ code in prose is never misclassified.
 */
/**
 * The page's main text: the first main/article/#content/.content element, unless that element
 * holds only a sliver of the page. congress.gov (59 KB of text) and 4plebs (94 KB) were cut
 * to 1.3 KB and 464 B by a small first match, judged "app shell" and reported blocked to a
 * link checker (2026-10-04). Below 15% of the body, or under 500 characters when the body
 * has three times as much, the body is the better reading.
 */
export function pickMainText(mainText, bodyText) {
  const main = String(mainText || '');
  const body = String(bodyText || '');
  if (!main) return body;
  if (body.length > 2000 && main.length < body.length * 0.15) return body;
  if (main.length < 500 && body.length > main.length * 3) return body;
  return main;
}

// A page's article as its embedded data carries it, '' when there is none. Next.js sites ship
// the article in __NEXT_DATA__ while the page shows only what a metered reader may see:
// eviemagazine.com showed 278 characters rendered, with 9 KB of article in the data, and was
// refused on every tier as a JS shell (ScrapeCache 2020, LANAgent card 5319). Read from the
// headless-CMS rich-text trees (DatoCMS dast, Contentful, Sanity portable text) and JSON-LD
// articleBody; the longest single article wins, so related posts are not stitched in.
const RICH_BLOCKS = new Set(['paragraph', 'heading', 'blockquote', 'list-item', 'listItem', 'block', 'code',
  'heading-1', 'heading-2', 'heading-3', 'heading-4', 'heading-5', 'heading-6', 'quote']);
function richTextOf(root) {
  const out = [];
  let buf = '';
  const walk = (n, depth) => {
    if (depth > 60 || n == null) return;
    if (Array.isArray(n)) { for (const x of n) walk(x, depth + 1); return; }
    if (typeof n !== 'object') return;
    const kind = n.type || n.nodeType || n._type;
    if ((kind === 'span' && typeof (n.value ?? n.text) === 'string') || (kind === 'text' && typeof n.value === 'string')) {
      buf += n.value ?? n.text;
      return;
    }
    for (const k of ['children', 'content']) if (Array.isArray(n[k])) walk(n[k], depth + 1);
    if (RICH_BLOCKS.has(kind) && buf.trim()) { out.push(buf.trim()); buf = ''; }
  };
  walk(root, 0);
  if (buf.trim()) out.push(buf.trim());
  return out.join('\n\n');
}
export function embeddedArticleText(html) {
  if (typeof html !== 'string' || html.length > 8 * 1024 * 1024) return '';
  const found = [];
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = (o, d) => {
        if (!o || typeof o !== 'object' || d > 8) return;
        if (Array.isArray(o)) return o.forEach(x => walk(x, d + 1));
        if (typeof o.articleBody === 'string') found.push(o.articleBody.trim());
        for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, d + 1);
      };
      walk(JSON.parse(m[1]), 0);
    } catch { /* not JSON */ }
  }
  const nd = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (nd) {
    try {
      const roots = [];
      const seek = (o, d) => {
        if (!o || typeof o !== 'object' || d > 40) return;
        if (Array.isArray(o)) {
          if (o.length && o.every(x => x && x._type === 'block')) { roots.push(o); return; }
          return o.forEach(x => seek(x, d + 1));
        }
        if ((o.type === 'root' && Array.isArray(o.children)) || (o.nodeType === 'document' && Array.isArray(o.content))) { roots.push(o); return; }
        for (const v of Object.values(o)) if (v && typeof v === 'object') seek(v, d + 1);
      };
      const data = JSON.parse(nd[1]);
      seek(data?.props?.pageProps ?? data, 0);
      for (const r of roots) found.push(richTextOf(r));
    } catch { /* not JSON */ }
  }
  return found.reduce((a, b) => (b.length > a.length ? b : a), '');
}

/** The page's text, or its embedded article when that is real and much longer (see above). */
export function withEmbeddedText(result) {
  const html = result?._rawHtml;
  const text = String(result?.content?.text || '');
  if (!result?.success || !html || !result.content) return result;
  const article = embeddedArticleText(html);
  if (article.length < 500 || article.length < text.length * 2) return result;
  return { ...result, content: { ...result.content, text: article, textSource: 'embedded-article' } };
}

// Chrome's built-in PDF viewer: an empty page holding one <embed type="application/pdf">.
export function isChromePdfViewer(html) {
  if (!html || typeof html !== 'string' || html.length > 2000) return false;
  return /<embed\b[^>]*\btype=["']application\/pdf["']/i.test(html);
}

// A response body that is a binary file, not text. The magic numbers catch the few
// binary formats that might not have a NUL near the start. Content-Type is not
// trusted: servers send octet-stream for .txt. A NUL alone does not make a file
// binary: Federal Register full-text documents carry a dozen stray NULs in 7 KB
// and were refused as "not a web page" (2026-11-03). Binary and compressed data
// run 3–80% control bytes; that document ran 0.17%.
const BINARY_MAGIC = [
  [0x50, 0x4b, 0x03, 0x04], // zip, docx, xlsx, jar
  [0x1f, 0x8b],             // gzip
  [0x89, 0x50, 0x4e, 0x47], // png
  [0xff, 0xd8, 0xff],       // jpeg
  [0x47, 0x49, 0x46, 0x38], // gif
  [0x52, 0x61, 0x72, 0x21], // rar
  [0x37, 0x7a, 0xbc, 0xaf], // 7z
  [0x67, 0x6c, 0x54, 0x46], // glTF binary (.glb, .vrm): a JSON header, then buffers
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x00, 0x61, 0x73, 0x6d], // wasm
  [0x1a, 0x45, 0xdf, 0xa3], // webm, mkv
  [0x4f, 0x67, 0x67, 0x53], // ogg
  [0x52, 0x49, 0x46, 0x46], // RIFF: wav, webp, avi
  [0x49, 0x44, 0x33],       // mp3 with ID3
  [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66] // SQLite format 3
];
export function isBinaryBody(buf) {
  if (!buf || buf.length === 0) return false;
  if (BINARY_MAGIC.some(m => m.every((b, i) => buf[i] === b))) return true;
  if (buf.length >= 8 && buf.subarray(4, 8).toString('latin1') === 'ftyp') return true; // mp4, mov, m4a
  // The start and the middle: a container can open with a text header.
  const mid = buf.length > 16384 ? Math.floor(buf.length / 2) : -1;
  const samples = [buf.subarray(0, 8192)];
  if (mid > 0) samples.push(buf.subarray(mid, mid + 8192));
  if (!samples.some(s => s.includes(0))) return false;
  return samples.some(s => {
    let control = 0;
    for (const b of s) {
      if (b < 9 || b === 11 || (b > 13 && b < 32) || b === 127) control++;
    }
    return control / s.length > 0.005;
  });
}

function detectChromeErrorPage(html) {
  if (!html || typeof html !== 'string' || html.length > 200000) return null;
  const structural = /id=["']main-frame-error["']/i.test(html)
    || /chrome-error:\/\//i.test(html)
    || /jscontent=["']?errorCode/i.test(html);
  const headline = /This site can.{0,3}t be reached|took too long to respond|refused to connect|server (?:IP address|DNS address) could not be found|Your internet access is blocked|This page isn.{0,3}t working|No internet/i.test(html);
  const code = html.match(CHROME_NET_ERROR_RE);
  if ((structural && (headline || code)) || (headline && code)) {
    return code ? code[1] : 'ERR_FAILED';
  }
  return null;
}

/**
 * After a Puppeteer navigation, detect whether the page is sitting on Chromium's
 * internal error page (chrome-error://chromewebdata/). page.goto usually throws
 * on an unreachable site, but not always — during a tunnel flap the error can
 * commit after the navigation resolves, leaving us on the interstitial. Returns
 * the ERR_ code string, or null if the page is a real document.
 */
async function detectPageNetError(page) {
  try {
    const navUrl = page.url() || '';
    if (!navUrl.startsWith('chrome-error://')) return null;
    const txt = await page.evaluate(() => {
      const el = document.querySelector('#main-frame-error, #sub-frame-error-details, .error-code');
      return (el && el.textContent) || (document.body && document.body.innerText) || '';
    }).catch(() => '');
    const m = String(txt).match(/ERR_[A-Z0-9_]+|DNS_PROBE_[A-Z_]+/);
    return m ? m[0] : 'ERR_FAILED';
  } catch {
    return null;
  }
}

export default class ScraperPlugin extends BasePlugin {
  constructor(agent) {
    super(agent);
    this.name = 'scraper';
    this.version = '1.2.0';
    this.description = 'Web page scraping and content extraction with JSON-LD and Microdata support';
    this.commands = [
      {
        command: 'scrape',
        description: 'Scrape content from a webpage with optional user agent and 1-hour cache',
        usage: 'scrape({ url: "https://example.com", options: { userAgent: "chrome", bypassCache: false } })',
        offerAsService: true
      },
      {
        command: 'screenshot',
        description: 'Take a screenshot of a webpage',
        usage: 'screenshot({ url: "https://example.com", options: { fullPage: true, format: "png" } })',
        offerAsService: true
      },
      {
        command: 'pdf',
        description: 'Generate PDF from a webpage with 1-hour cache',
        usage: 'pdf({ url: "https://example.com", options: { format: "A4", userAgent: "chrome", bypassCache: false } })',
        offerAsService: true
      },
      {
        command: 'extract',
        description: 'Extract structured data (JSON-LD, Microdata) from a webpage',
        usage: 'extract({ url: "https://example.com", options: { type: "jsonld" } })',
        offerAsService: true
      },
      {
        command: 'bulk',
        description: 'Scrape multiple URLs in batch',
        usage: 'bulk({ urls: ["https://example.com", "https://example.org"], options: { userAgent: "chrome" } })',
        offerAsService: true
      }
    ];
    this.browser = null;

    // Dedicated screenshot browser + concurrency limiter (v2.25.107).
    // Render-tier screenshots were timing out at the 45s budget ~87% of the time
    // (1019 timeouts vs 147 captures over 2 days, 2026-06-16) — even on unblocked
    // control sites (wikipedia, example.com), so it was NOT the gov bot-wall but
    // load-induced contention: the JS-enabled setContent→raster screenshot was
    // starved by 20+ live scrape pages sharing the single browser singleton. The
    // code path is fast when not contended (a cold 3.2MB fandom shot took 707ms).
    // Two levers: (1) an ISOLATED browser process so screenshot renderers don't
    // fight the scrape page pool, and (2) a small concurrency cap so a burst of
    // heavy rasters can't all starve each other past the budget. Both bounded by
    // env; the queue sheds (QUEUE_FULL → content returned without a screenshot)
    // rather than buffering unbounded waiters that would just blow the budget.
    this.ssBrowser = null;
    // Serialize screenshots (maxConcurrent 1). The dedicated browser renders
    // headless/software-raster (fast: ~0.4s/shot even for a 34k-px page), but
    // two concurrent heavy renders crash the headless renderer ("Target
    // closed"). Serializing keeps it both fast AND crash-free; each shot is only
    // ~4s end-to-end, so even a queued burst still clears the screenshot budget.
    // Queue overflow sheds (content returned without a screenshot), never blocks.
    this.ssLimiter = new ConcurrencyLimiter({
      maxConcurrent: Number(process.env.RENDER_SCREENSHOT_CONCURRENCY) || 1,
      maxQueue: Number(process.env.RENDER_SCREENSHOT_QUEUE) || 6
    });

    // Initialize caching with 1 hour TTL
    this.cache = new Map();
    this.cacheTimeout = 3600000; // 1 hour (60 * 60 * 1000 milliseconds)
    this.cacheCleanupInterval = null;
    // Upper bound on a page body held for conditional-request revalidation. Bodies
    // above this are not cached, and their validators are dropped with them.
    this.maxCachedBodyChars = 2000000;
    
    // Default user agents
    this.defaultUserAgents = {
      chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      firefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0',
      safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15',
      mobile: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      bot: 'LANAgent/1.0 (+https://github.com/alicelanagent/lanagent)',
      googlebot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      // Twitterbot is the canonical UA Twitter/X uses to fetch URLs for card
      // previews. Many metered paywalls (NYT, WaPo, etc.) historically allow
      // it through for social-preview rendering, which incidentally lets us
      // read the article body when we'd otherwise hit a paywall stub.
      twitterbot: 'Twitterbot/1.0'
    };
    
    // Initialize axios with connection pooling
    this.axiosInstance = axios.create({
      timeout: 30000,
      httpAgent: new http.Agent({ keepAlive: true }),
      httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: false }),
      maxRedirects: 5
    });
    // For paid callers (options.publicOnly): every connection, including each redirect, must
    // resolve to a public address, so a public page that redirects to the LAN is refused too.
    const publicLookup = (hostname, opts, cb) => dns.lookup(hostname, { ...opts, all: true }, (err, addrs) => {
      if (err) return cb(err);
      if (addrs.some(a => isPrivateAddress(a.address))) return cb(new Error(`${hostname} is a private or local address`));
      return opts && opts.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family);
    });
    this.publicAxiosInstance = axios.create({
      timeout: 30000,
      httpAgent: new http.Agent({ keepAlive: true, lookup: publicLookup }),
      httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: false, lookup: publicLookup }),
      maxRedirects: 5,
      // An IP-literal host never goes through lookup.
      beforeRedirect: (o) => {
        const h = String(o.hostname || '').replace(/^\[|\]$/g, '');
        if (net.isIP(h) && isPrivateAddress(h)) throw new Error(`redirect to a private or local address (${h}) refused`);
      }
    });
  }

  getCachedData(key) {
    if (this.cache.has(key)) {
      const cached = this.cache.get(key);
      if (Date.now() - cached.timestamp < this.cacheTimeout) {
        return cached.data;
      } else {
        this.cache.delete(key);
      }
    }
    return null;
  }

  setCachedData(key, data) {
    this.cache.set(key, {
      data,
      timestamp: Date.now()
    });
  }

  generateCacheKey(url, options) {
    return `${url}_${safeJsonStringify(options)}`;
  }

  async initialize() {
    logger.info('Scraper plugin initialized');
    
    // Start cache cleanup interval - run every 30 minutes
    this.cacheCleanupInterval = setInterval(() => {
      this.cleanupCache();
    }, 1800000); // 30 minutes
  }
  
  cleanupCache() {
    const now = Date.now();
    let removed = 0;
    
    for (const [key, value] of this.cache.entries()) {
      if (now - value.timestamp > this.cacheTimeout) {
        this.cache.delete(key);
        removed++;
      }
    }
    
    if (removed > 0) {
      logger.info(`Scraper cache cleanup: removed ${removed} expired entries`);
    }
  }
  
  /**
   * Known ad/tracker domains and URL patterns to filter from image results
   */
  static AD_TRACKER_PATTERNS = [
    // Domain-based patterns
    /ads\.rmbl\.ws/i,
    /doubleclick\.net/i,
    /googlesyndication\.com/i,
    /googleadservices\.com/i,
    /adservice\.google\./i,
    /facebook\.com\/tr/i,
    /pixel\.facebook\.com/i,
    /analytics\.twitter\.com/i,
    /bat\.bing\.com/i,
    /amazon-adsystem\.com/i,
    /adnxs\.com/i,
    /criteo\.com/i,
    /taboola\.com/i,
    /outbrain\.com/i,
    /pubmatic\.com/i,
    /rubiconproject\.com/i,
    /scorecardresearch\.com/i,
    /quantserve\.com/i,
    // URL path patterns (tracking pixels/beacons)
    /\/t\?a=/i,
    /\/pixel\?/i,
    /\/beacon\?/i,
    /\/track\?/i,
    /1x1\./i,
    /transparent\./i,
    /spacer\./i
  ];

  /**
   * Check if a URL matches known ad/tracker patterns
   */
  isAdOrTracker(url) {
    if (!url) return true;
    return ScraperPlugin.AD_TRACKER_PATTERNS.some(pattern => pattern.test(url));
  }

  /**
   * Filter images array: remove ad/tracker URLs and tiny tracking pixels
   */
  filterImages(images) {
    return images.filter(img => !this.isAdOrTracker(img.src));
  }

  /**
   * Validate an image URL with a HEAD request — returns true if it responds 2xx with content-type image/*
   */
  async validateImageUrl(url) {
    if (!url) return false;
    try {
      const response = await axios.head(url, {
        timeout: 5000,
        maxRedirects: 3,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });
      const contentType = response.headers['content-type'] || '';
      return response.status >= 200 && response.status < 300 && contentType.startsWith('image/');
    } catch {
      return false;
    }
  }

  /**
   * Get the best image from scrape results: prefer validated og:image, then first valid non-ad image
   */
  async getBestImage(ogImage, images) {
    // Try og:image first (if it passes ad filter and validation)
    if (ogImage && !this.isAdOrTracker(ogImage)) {
      const valid = await this.validateImageUrl(ogImage);
      if (valid) return ogImage;
    }

    // Fall back to first non-ad image from the page that validates
    const filtered = this.filterImages(images);
    for (const img of filtered.slice(0, 5)) { // check up to 5 candidates
      const valid = await this.validateImageUrl(img.src);
      if (valid) return img.src;
    }

    return ogImage || ''; // last resort: return unvalidated og:image or empty
  }

  async cleanup() {
    // Clear the cleanup interval when plugin is unloaded
    if (this.cacheCleanupInterval) {
      clearInterval(this.cacheCleanupInterval);
      this.cacheCleanupInterval = null;
    }
    
    // Close browser if open
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
    if (this.ssBrowser) {
      try { await this.ssBrowser.close(); } catch { /* already dead */ }
      this.ssBrowser = null;
    }
  }

  async execute(params) {
    const { action, url, options = {} } = params;
    
    // For bulk processing, validate differently
    if (action === 'bulk') {
      this.validateParams(params, {
        action: { required: true, type: 'string' },
        urls: { required: true, type: 'array' }
      });
    } else {
      this.validateParams(params, {
        action: { 
          required: true, 
          type: 'string',
          enum: ['scrape', 'screenshot', 'pdf', 'extract', 'bulk']
        },
        url: { required: true, type: 'string' },
        options: { required: false, type: 'object' }
      });
    }
    
    const cacheKey = this.generateCacheKey(url, { action, ...options });
    
    if ((action === 'scrape' || action === 'extract') && !options.bypassCache) {
      const cachedResult = this.getCachedData(cacheKey);
      if (cachedResult) {
        logger.info(`Returning cached result for ${url}`);
        return cachedResult;
      }
    }
    
    let result;
    switch (action) {
      case 'scrape':
        result = await this.scrapePage(url, options);
        break;
      case 'screenshot':
        result = await this.takeScreenshot(url, options);
        break;
      case 'pdf':
        result = await this.generatePDF(url, options);
        break;
      case 'extract':
        result = await this.extractContent(url, options);
        break;
      case 'bulk':
        result = await this.processBulk(params.urls, options);
        break;
      default:
        throw new Error(`Unknown action: ${action}`);
    }
    
    if ((action === 'scrape' || action === 'extract') && result.success) {
      this.setCachedData(cacheKey, result);
    }
    
    return result;
  }

  async scrapePage(url, options) {
    const { usePuppeteer = false, useFlareSolverr = false, selector, waitForSelector, bypassCache = false } = options;

    // Check cache first unless explicitly bypassed
    if (!bypassCache) {
      const cacheKey = this.generateCacheKey(url, { usePuppeteer, useFlareSolverr, selector, waitForSelector, userAgent: options.userAgent });
      const cachedData = this.getCachedData(cacheKey);

      if (cachedData) {
        logger.info(`Returning cached data for ${url} (cache hit)`);
        return {
          ...cachedData,
          cached: true,
          cacheAge: Date.now() - (this.cache.get(cacheKey)?.timestamp || 0)
        };
      }
    }

    try {
      let result;
      if (useFlareSolverr) {
        result = await this.scrapeWithFlareSolverr(url, options);
      } else if (usePuppeteer) {
        result = await this.scrapeWithPuppeteer(url, options);
      } else {
        result = await this.scrapeWithCheerio(url, options);
      }
      // A page whose article sits in its data, not its markup (card 5319). Not with a selector:
      // that asks for one element's text.
      if (!selector) result = withEmbeddedText(result);

      // Cache the successful result
      if (!bypassCache && result) {
        const cacheKey = this.generateCacheKey(url, { usePuppeteer, useFlareSolverr, selector, waitForSelector, userAgent: options.userAgent });
        this.setCachedData(cacheKey, result);
        logger.info(`Cached scraping result for ${url}`);
      }

      return result;
    } catch (error) {
      logger.error(`Scraping error for ${url}:`, error.message);
      throw new Error(`Failed to scrape ${url}: ${error.message}`);
    }
  }

  /**
   * Parse HTML with cheerio and extract the same content shape as scrapeWithCheerio.
   * Shared between scrapeWithCheerio (after axios fetch) and scrapeWithFlareSolverr.
   */
  parseHtmlContent(html, url, selector) {
    const $ = cheerio.load(html);

    const content = {
      title: $('meta[property="og:title"]').first().attr('content') || $('title').text() || $('h1').first().text(),
      description: $('meta[property="og:description"]').first().attr('content') ||
                   $('meta[name="description"]').attr('content') || '',
      ogImage: $('meta[property="og:image"]').first().attr('content') || '',
      text: '',
      links: [],
      images: [],
      jsonld: [],
      microdata: []
    };

    if (selector) {
      content.text = $(selector).text().trim();
    } else {
      // Clone before stripping scripts/styles so we don't mutate the source
      $('script, style').remove();
      const mainSelectors = ['main', 'article', '[role="main"]', '#content', '.content'];
      let mainContent = '';
      for (const sel of mainSelectors) {
        if ($(sel).length) {
          mainContent = $(sel).text().trim();
          break;
        }
      }
      content.text = pickMainText(mainContent, $('body').text().trim());
    }

    $('a[href]').each((i, elem) => {
      const href = $(elem).attr('href');
      const text = $(elem).text().trim();
      if (href && text) content.links.push({ href, text });
    });

    $('img[src]').each((i, elem) => {
      const src = $(elem).attr('src');
      const alt = $(elem).attr('alt') || '';
      if (src) content.images.push({ src, alt });
    });

    content.text = content.text.replace(/\s+/g, ' ').trim();

    return { content, $ };
  }

  // NOTE ON LENGTH: extracted text is returned WHOLE and is never truncated here.
  //
  // Three sites used to clip it to 5000 characters and append an ellipsis. That
  // limit arrived with the original plugin in Dec 2025, when this existed only to
  // pull a pasted URL's text into the assistant's prompt, and 5000 characters was
  // a reasonable prompt budget. The paid scrape API was built later on top of the
  // same plugin and silently inherited it — customers paid for a page and got the
  // first 5000 characters of it, with no flag and no original length to tell them
  // so. How much of a page a caller wants is the caller's decision.
  //
  // The prompt budget that motivated the cap still exists, but it now lives at the
  // consumer that needs it (agent.interpretCommandOutput), which is the only place
  // that knows a payload is about to become an LLM prompt.

  /**
   * Scrape via FlareSolverr — bypasses Cloudflare Turnstile / managed challenges.
   * Returns the same shape as scrapeWithCheerio/scrapeWithPuppeteer plus a
   * `_rawHtml` field so callers (render tier) can attach the raw HTML cheaply.
   */
  async scrapeWithFlareSolverr(url, options = {}) {
    const { selector, userAgent } = options;

    const fsOptions = { maxTimeout: 60000 };
    if (userAgent && this.defaultUserAgents[userAgent]) {
      fsOptions.userAgent = this.defaultUserAgents[userAgent];
    } else if (typeof userAgent === 'string' && userAgent.length > 0) {
      fsOptions.userAgent = userAgent;
    }

    const solution = await fsRequestGet(url, fsOptions);
    // A file Chrome downloads (a .txt sent as an attachment, a .zip) never replaces the
    // blank tab, so FlareSolverr returns Chrome's own New Tab page. That is not a
    // redirect: fetch the file itself, as the PDF case below does. Logged until
    // 2026-11-02 as "redirected off the public internet" (84 times).
    const finalUrl = String(solution.url || '');
    if (/^(chrome:\/\/new-tab-page|chrome:\/\/newtab|about:blank)/i.test(finalUrl)) {
      logger.info(`[Scraper] FlareSolverr's Chrome downloaded ${url} instead of showing it; fetching the file directly`);
      return this.scrapeWithCheerio(url, { ...options, bypassCache: true });
    }
    // FlareSolverr's own browser follows redirects where no guard can see them: for a paid
    // caller, a final address on the agent's network is discarded, never returned.
    // chrome-error:// is Chrome's net-error page; detectChromeErrorPage below reports it.
    if (options.publicOnly === true && finalUrl && finalUrl !== url && !/^chrome-error:/i.test(finalUrl)) {
      await assertPublicUrl(solution.url, 'redirect target').catch(err => {
        throw new Error(`FlareSolverr was redirected off the public internet; result discarded (${err.message})`);
      });
    }
    const html = solution.response || '';
    const httpStatus = solution.status;

    if (httpStatus >= 400) {
      throw new Error(`FlareSolverr fetched ${url} but target returned HTTP ${httpStatus}`);
    }

    // FlareSolverr's own Chrome can fail to reach the target (DNS/connection
    // error during a VPN flap) yet still return status 200 with the rendered
    // "This site can't be reached" interstitial as the body. Parsing that ships
    // a Chromium error page to the caller as success — detect + fail instead.
    const fsNetErr = detectChromeErrorPage(html) || (/^chrome-error:/i.test(finalUrl) ? 'ERR_FAILED' : null);
    if (fsNetErr) {
      throw new Error(`net::${fsNetErr} for ${url} (FlareSolverr could not reach site)`);
    }

    // A PDF opens in Chrome's viewer, and FlareSolverr returns only the viewer's
    // ~344-byte <embed> shell. Read as a page it is a stub, so the render tier ran
    // Wayback and archive.ph and failed every PDF (98 of 125 paid failures,
    // 2026-10-24). Fetch the file itself on the plain-HTTP path, which parses PDFs.
    if (isChromePdfViewer(html)) {
      logger.info(`[Scraper] FlareSolverr opened ${url} in the PDF viewer; fetching the file directly`);
      return this.scrapeWithCheerio(solution.url || url, { ...options, bypassCache: true });
    }

    const { content, $ } = this.parseHtmlContent(html, url, selector);
    content.jsonld = await this.extractJsonLd($);
    content.microdata = this.extractMicrodata($);

    return {
      success: true,
      url: solution.url || url,
      content,
      method: 'flaresolverr',
      _rawHtml: html,
      _cookies: solution.cookies || [],
      _userAgent: solution.userAgent || ''
    };
  }

  async scrapeWithCheerio(url, options) {
    const { selector, userAgent, bypassCache = false } = options;

    const cacheKey = `headers_${url}`;
    const bodyCacheKey = `content_${url}`;
    // bypassCache callers are asking for a fresh body, and a 304 cannot give them
    // one — so send no validators at all in that case rather than inviting a
    // revalidation we would have to answer from cache.
    const cachedHeaders = bypassCache ? {} : (this.getCachedData(cacheKey) || {});
    
    // Select user agent
    let agent;
    if (userAgent) {
      agent = this.defaultUserAgents[userAgent] || userAgent;
    } else {
      agent = this.defaultUserAgents.chrome;
    }
    
    const headers = {
      'User-Agent': agent
    };
    
    if (cachedHeaders.etag) {
      headers['If-None-Match'] = cachedHeaders.etag;
    }
    
    if (cachedHeaders.lastModified) {
      headers['If-Modified-Since'] = cachedHeaders.lastModified;
    }
    
    try {
      const html = await this._fetchHtml(url, headers, cacheKey, bodyCacheKey, options.publicOnly === true);
      if (Buffer.isBuffer(html)) return await this._pdfResult(url, html);

      const $ = cheerio.load(html);
      
      let content = {
        title: $('meta[property="og:title"]').first().attr('content') || $('title').text() || $('h1').first().text(),
        description: $('meta[property="og:description"]').first().attr('content') ||
                     $('meta[name="description"]').attr('content') || '',
        ogImage: $('meta[property="og:image"]').first().attr('content') || '',
        text: '',
        links: [],
        images: [],
        jsonld: [],
        microdata: []
      };
      
      if (selector) {
        content.text = $(selector).text().trim();
      } else {
        $('script, style').remove();
        
        const mainSelectors = ['main', 'article', '[role="main"]', '#content', '.content'];
        let mainContent = '';
        
        for (const sel of mainSelectors) {
          if ($(sel).length) {
            mainContent = $(sel).text().trim();
            break;
          }
        }
        
        content.text = pickMainText(mainContent, $('body').text().trim());
      }
      
      $('a[href]').each((i, elem) => {
        const href = $(elem).attr('href');
        const text = $(elem).text().trim();
        if (href && text) {
          content.links.push({ href, text });
        }
      });
      
      $('img[src]').each((i, elem) => {
        const src = $(elem).attr('src');
        const alt = $(elem).attr('alt') || '';
        if (src) {
          content.images.push({ src, alt });
        }
      });
      
      content.text = content.text.replace(/\s+/g, ' ').trim();
      
      content.jsonld = await this.extractJsonLd($);
      content.microdata = this.extractMicrodata($);
      
      return {
        success: true,
        url,
        content,
        method: 'cheerio',
        // The HTML this result was actually parsed from. Previously only
        // FlareSolverr surfaced _rawHtml, so the paid API's `html` field fell
        // through to an independent re-fetch — a second request with no cookies,
        // no VPN exit and no bypass, which on a protected page could return a
        // challenge or paywall stub while `text` held the real content. This is
        // the same bytes cheerio parsed, so `text` and `html` now describe one
        // fetch of one page.
        _rawHtml: typeof html === 'string' ? html : undefined
      };
    } catch (error) {
      // Sanitize axios errors — they contain circular refs (TLSSocket)
      const status = error.response?.status;
      const statusText = error.response?.statusText || '';
      const msg = status
        ? `HTTP ${status} ${statusText} from ${url}`
        : `${error.code || error.message || 'Request failed'} for ${url}`;
      throw new Error(msg);
    }
  }

  // A PDF fetched on the plain-HTTP path, as the same result shape the HTML tiers
  // return. The title is never empty: the paid route sends a result with no title
  // to Puppeteer, which only shows Chrome's PDF viewer. contentType tells the
  // route there is no HTML to re-fetch.
  async _pdfResult(url, buffer) {
    const pdfParse = (await import('pdf-parse')).default;
    // A fresh copy: a small Buffer sits at an offset inside Node's shared pool,
    // and the pdf.js in pdf-parse reads the whole underlying ArrayBuffer ("bad
    // XRef entry" on any PDF under 4KB).
    const data = await pdfParse(new Uint8Array(buffer));
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || url;
    return {
      success: true,
      url,
      content: {
        title: String(data.info?.Title || '').trim() || name,
        description: String(data.info?.Subject || '').trim(),
        ogImage: '',
        text: String(data.text || '').replace(/\s+/g, ' ').trim(),
        links: [],
        images: [],
        jsonld: [],
        microdata: [],
        pages: data.numpages
      },
      method: 'cheerio',
      contentType: 'application/pdf'
    };
  }

  // Fetch a page body, honouring conditional requests: returns HTML from the
  // response, or on 304 the cached body those validators refer to.
  //
  // The body and its ETag/Last-Modified must be stored together. Caching a validator
  // without the body it describes turns every later revalidation into a hard failure —
  // the server answers 304 and there is nothing to serve. That was the live bug: the
  // validators were cached, the body never was, and `content_<url>` had no writer at
  // all, so any re-scrape of an ETag-serving site threw outright.
  async _fetchHtml(url, headers, headerCacheKey, bodyCacheKey, publicOnly = false) {
    try {
      // Bytes, not text: a PDF decoded as a string is lost, and parsed as HTML its
      // binary nests deep enough that cheerio's .text() overflows the stack
      // ("Maximum call stack size exceeded" on every PDF a paid caller sent).
      // A PDF comes back as its Buffer; everything else is decoded exactly as
      // axios's default text path did (UTF-8).
      const response = await (publicOnly ? this.publicAxiosInstance : this.axiosInstance).get(url, { headers, responseType: 'arraybuffer' });
      const body = Buffer.from(response.data);
      if (/application\/pdf/i.test(response.headers['content-type'] || '') || body.subarray(0, 5).toString('latin1') === '%PDF-') {
        return body;
      }
      // Any other binary file (zip, image, archive) is not a page. Parsed as HTML it
      // overflowed the stack the same way PDFs did, and the route then ran every
      // tier on it: GSS_stata.zip took 19 s and five tiers to fail (2026-11-01).
      if (isBinaryBody(body)) {
        const type = String(response.headers['content-type'] || 'unknown type').split(';')[0].trim();
        throw new Error(`Unsupported content: ${type} file (${body.length} bytes) is not a web page or PDF`);
      }
      // Stray NULs in a text body (see isBinaryBody) are dropped, not passed to the parser.
      const html = body.toString('utf8').replace(/\0/g, '');

      const newHeaders = {};
      if (response.headers.etag) {
        newHeaders.etag = response.headers.etag;
      }
      if (response.headers['last-modified']) {
        newHeaders.lastModified = response.headers['last-modified'];
      }

      // Only remember validators for a body we can actually replay.
      const cacheable = typeof html === 'string' && html.length <= this.maxCachedBodyChars;
      if (cacheable && Object.keys(newHeaders).length > 0) {
        this.setCachedData(bodyCacheKey, html);
        this.setCachedData(headerCacheKey, newHeaders);
      } else {
        this.cache.delete(headerCacheKey);
        this.cache.delete(bodyCacheKey);
      }

      return html;
    } catch (error) {
      if (error.response && error.response.status === 304) {
        const cachedBody = this.getCachedData(bodyCacheKey);
        if (cachedBody) {
          return cachedBody;
        }
        // Validators outlived their body — drop them so the next attempt is
        // unconditional instead of failing the same way again.
        this.cache.delete(headerCacheKey);
        throw new Error('Content not modified but no cached content available');
      }
      throw error;
    }
  }

  // Return a live shared browser, relaunching if the previous one disconnected.
  // A bare `if (!this.browser)` guard is insufficient: when Chromium crashes or is
  // killed (heavy Cloudflare/Akamai challenge pages, OOM), `this.browser` stays a
  // non-null but dead handle, so every subsequent `newPage()` throws "Protocol
  // error: Connection closed" until the process restarts — which is what wedged
  // the gov-site scrapes (all four failing in the same second). Check liveness,
  // not just null, and recycle a dead handle.
  //
  // Single-flight: concurrent scrapes that all find no live browser share ONE
  // launch. Each used to launch its own Chromium on the same profile dir; the
  // second collided on the profile lock and the scrape failed with "Failed to
  // launch the browser process!" (paid scrapes, 2026-08-21 → 2026-09-25).
  async _ensureBrowser() {
    const alive = this.browser && (this.browser.connected ?? this.browser.isConnected?.());
    if (alive) return this.browser;
    if (!this._browserLaunch) {
      this._browserLaunch = (async () => {
        if (this.browser) { try { await this.browser.close(); } catch { /* already dead */ } }
        this.browser = await launchBrowser();
        return this.browser;
      })().finally(() => { this._browserLaunch = null; });
    }
    return this._browserLaunch;
  }

  // Live ISOLATED browser reserved for screenshots, separate from the scrape
  // singleton above (v2.25.107). Keeping screenshot renderers in their own
  // browser process means a scrape-heavy moment (20+ pages, the occasional
  // Chromium crash on a hard CF/Akamai page) can't starve or kill the screenshot
  // render, which is what blew the 45s budget under load. Same liveness-recycle
  // contract as _ensureBrowser — a non-null-but-dead handle gets relaunched.
  async _ensureScreenshotBrowser() {
    const alive = this.ssBrowser && (this.ssBrowser.connected ?? this.ssBrowser.isConnected?.());
    if (alive) return this.ssBrowser;
    // Single-flight, as _ensureBrowser.
    if (!this._ssBrowserLaunch) {
      this._ssBrowserLaunch = this._launchScreenshotBrowser()
        .finally(() => { this._ssBrowserLaunch = null; });
    }
    return this._ssBrowserLaunch;
  }

  async _launchScreenshotBrowser() {
    if (this.ssBrowser) { try { await this.ssBrowser.close(); } catch { /* already dead */ } }
    // headless:'new' — render off-display. The default non-headless-on-Xvfb
    // path (for live-nav anti-detection) puts every browser on the single :99
    // X display, so concurrent rasters serialize on one compositor (a tall
    // screenshot ballooned to 175s under load). This browser only rasters
    // pre-fetched setContent HTML — no live bot wall — so true headless is both
    // safe and far faster. Distinct profile dir — two Chromium processes can't
    // share one user-data-dir.
    this.ssBrowser = await launchBrowser({
      // DISK-backed (/var/tmp), not the /tmp RAM tmpfs — the profile cache grows
      // unbounded and a full tmpfs takes the box down (see stealthBrowser.js).
      headless: 'new',
      userDataDir: process.env.RENDER_SCREENSHOT_PROFILE_DIR || '/var/tmp/puppeteer-profile-ss'
    });
    return this.ssBrowser;
  }

  // Race a page operation against a Node-side timer so a hung page main thread
  // (e.g. a setContent'd page whose origin JS pins the CPU) can never stall the
  // screenshot past its budget. CDP-level page.evaluate timeouts run IN the page
  // thread, so they don't fire when that thread is blocked — this one does.
  _nodeTimeout(promise, ms, fallback) {
    return Promise.race([
      Promise.resolve(promise).catch(() => fallback),
      new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
    ]);
  }

  /**
   * For a paid caller (options.publicOnly): the browser aborts every request (the page, its
   * redirects, frames, images) whose host resolves to a private or local address, so a public
   * page that redirects or embeds a LAN address cannot read or picture the agent's network.
   *
   * ONE plain (non-cooperative) handler per page. Cooperative interception (priorities +
   * enqueueInterceptAction) never ran its queued action under puppeteer-extra on
   * rebrowser-puppeteer-core 23.10, so every request hung (2.25.493, reverted). A second plain
   * handler would race this one and win while the DNS lookup runs, so a path that needs its own
   * blocking adds resource types through page._publicOnly.blockTypes instead.
   */
  async _guardPublicOnly(page) {
    const verdicts = new Map();
    const allowed = (u) => {
      if (!/^https?:/i.test(u)) return Promise.resolve(true);    // data:, blob:, about:
      let host;
      try { host = new URL(u).hostname.replace(/^\[|\]$/g, ''); } catch { return Promise.resolve(false); }
      if (!verdicts.has(host)) {
        verdicts.set(host, (async () => {
          const addrs = net.isIP(host) ? [host] : (await dns.promises.lookup(host, { all: true }).catch(() => [])).map(a => a.address);
          return !addrs.some(a => isPrivateAddress(a));
        })());
      }
      return verdicts.get(host);
    };
    page._publicOnly = { blockTypes: new Set() };
    await page.setRequestInterception(true);
    page.on('request', async (req) => {
      try {
        if (page._publicOnly.blockTypes.has(req.resourceType())) return await req.abort('aborted');
        if (await allowed(req.url())) return await req.continue();
        logger.warn(`[scraper] public-only: refused ${req.resourceType()} request to ${String(req.url()).slice(0, 120)}`);
        return await req.abort('blockedbyclient');
      } catch { /* already handled (page closing) */ }
    });
  }

  async scrapeWithPuppeteer(url, options) {
    const { selector, waitForSelector, viewport, userAgent } = options;

    await this._ensureBrowser();

    const page = await this.browser.newPage();
    if (options.publicOnly === true) await this._guardPublicOnly(page);

    try {
      // v2.25.89: stealth plugin (puppeteer-extra-plugin-stealth) handles
      // navigator.webdriver, window.chrome, permissions.query, plugins,
      // languages, and WebGL vendor/renderer spoofing via 17 individual
      // evasions, all maintained as a moving target against the latest
      // detection scripts. The hand-rolled overrides that used to live here
      // were both narrower (e.g., hardcoded "Intel Iris" WebGL even when the
      // real iGPU was AMD Radeon — that mismatch was itself a fingerprint
      // tell) and out of date. Letting the plugin do the work avoids the
      // double-patching and lets the real iGPU's WebGL vendor string come
      // through (which now matches normal consumer-hardware fingerprints).

      // Set realistic headers
      await page.setExtraHTTPHeaders({
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1'
      });

      // Set custom user agent if provided
      if (userAgent) {
        const agent = this.defaultUserAgents[userAgent] || userAgent;
        await page.setUserAgent(agent);
        logger.info(`Using user agent: ${agent.substring(0, 50)}...`);
      } else {
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
      }

      await page.setViewport(viewport || { width: 1920, height: 1080, deviceScaleFactor: 1 });

      // v2.25.89: replay saved anti-bot cookies for this hostname BEFORE
      // navigation. Once we've solved a DataDome/Cloudflare challenge once
      // (manually, or via a P2P real-browser agent), the resulting datadome
      // cookie persists and lets us through on subsequent visits.
      await primePageWithSavedCookies(page, url);

      // A PDF opens in Chrome's viewer, whose DOM holds no text, and Chrome hands
      // even the navigation response over as the viewer's wrapper HTML. So when the
      // main frame lands on a PDF, fetch the file again from inside the page: same
      // origin, cookies and TLS fingerprint, which is the only way past hosts that
      // refuse a plain fetch (Akamai on media.defense.gov).
      let pdfUrl = null;
      page.on('response', (res) => {
        if (pdfUrl || res.frame() !== page.mainFrame() || !res.request().isNavigationRequest()) return;
        if (/application\/pdf/i.test(res.headers()['content-type'] || '')) pdfUrl = res.url();
      });

      try {
        await page.goto(url, {
          waitUntil: 'networkidle2',
          timeout: 45000
        });
      } catch (err) {
        if (!pdfUrl) throw err;
      }
      if (pdfUrl) {
        const b64 = await page.evaluate(async (u, max) => {
          const res = await fetch(u, { credentials: 'include' });
          if (!res.ok) return null;
          const buf = new Uint8Array(await res.arrayBuffer());
          if (buf.length > max) return null;
          let s = '';
          for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
          return btoa(s);
        }, pdfUrl, 50 * 1024 * 1024).catch(() => null);
        const pdf = b64 ? Buffer.from(b64, 'base64') : null;
        if (pdf && pdf.subarray(0, 5).toString('latin1') === '%PDF-') {
          logger.info(`[Scraper] Puppeteer read ${url} as a PDF (${pdf.length} bytes)`);
          return await this._pdfResult(url, pdf);
        }
        logger.warn(`[Scraper] ${url} opened as a PDF but the file could not be read from the page`);
      }

      // The site was unreachable and Chromium committed its own error page
      // (chrome-error://). goto doesn't always throw on this — during a VPN exit
      // flap it can resolve onto the interstitial — and the "extract anyway"
      // fallback below would then ship "This site can't be reached" as success.
      // Fail with the net error code so the caller classifies + retries it.
      const navErr = await detectPageNetError(page);
      if (navErr) {
        throw new Error(`net::${navErr} for ${url} (browser could not reach site)`);
      }

      // v2.25.89: harvest any anti-bot cookies the host issued during this
      // navigation. Fire-and-forget — failure here shouldn't block the scrape.
      harvestPageCookies(page, url).catch(() => {});

      // Wait out any JS bot-check interstitial before extracting content.
      const resolved = await waitForChallengeResolution(page, { url, timeoutMs: 30000 });
      if (!resolved) {
        logger.error(`Cloudflare Turnstile/managed challenge could not be bypassed for ${url}`);
        return {
          success: false,
          url,
          error: `Cloudflare protection active — managed challenge could not be bypassed for this site`,
          method: 'puppeteer',
          cloudflareBlocked: true
        };
      }

      // Title cleared but the body may still be settling — or a second-stage
      // JS verification may be about to replace it with an error overlay.
      // Wait for actual article content to be present before extracting.
      const contentReady = await waitForRealContent(page, { url, timeoutMs: 10000 });
      if (!contentReady) {
        logger.warn(`Scrape ${url}: content did not paint after challenge — extracting anyway from current DOM`);
        // Don't fail outright — we can still read meta tags + whatever text is
        // there. The HTML pass returning empty article text is preferable to
        // returning success=false on edge-case sites.
      }

      if (waitForSelector) {
        // A selector that never appears (or is not valid CSS) reads the page as it stands, like a
        // slow page above: a caller's guess at the markup must not turn a live page into a failure.
        await page.waitForSelector(waitForSelector, { timeout: 10000 })
          .catch(e => logger.info(`Scrape of ${url}: waitSelector "${waitForSelector}" not seen (${e.message.split('\n')[0]}); reading the page as it is`));
      }
      
      const content = await page.evaluate((selector) => {
        const getTextContent = (element) => {
          return element ? element.innerText || element.textContent : '';
        };
        
        const result = {
          title: document.querySelector('meta[property="og:title"]')?.content || document.title,
          description: document.querySelector('meta[property="og:description"]')?.content ||
                       document.querySelector('meta[name="description"]')?.content || '',
          ogImage: document.querySelector('meta[property="og:image"]')?.content || '',
          text: '',
          links: [],
          images: [],
          jsonld: [],
          microdata: []
        };
        
        if (selector) {
          const element = document.querySelector(selector);
          result.text = getTextContent(element);
        } else {
          // Same rule as pickMainText (this runs in the page, so it is restated here).
          const mainContent = document.querySelector('main, article, [role="main"], #content, .content');
          const bodyText = getTextContent(document.body);
          const mainText = mainContent ? getTextContent(mainContent) : '';
          result.text = !mainText || (bodyText.length > 2000 && mainText.length < bodyText.length * 0.15) ||
            (mainText.length < 500 && bodyText.length > mainText.length * 3) ? bodyText : mainText;
        }
        
        document.querySelectorAll('a[href]').forEach(link => {
          result.links.push({
            href: link.href,
            text: link.innerText.trim()
          });
        });
        
        document.querySelectorAll('img[src]').forEach(img => {
          result.images.push({
            src: img.src,
            alt: img.alt || ''
          });
        });
        
        return result;
      }, selector);
      
      content.text = content.text.replace(/\s+/g, ' ').trim();
      
      content.jsonld = await this.extractJsonLdFromPage(page);
      content.microdata = await this.extractMicrodataFromPage(page);

      // The rendered DOM, which for a JS page is the only HTML that matches the
      // extracted text — the server's original response would not contain it.
      // Captured here so the paid API's `html` field stops falling back to a
      // plain re-fetch that cannot execute the page's scripts.
      let renderedHtml;
      try {
        renderedHtml = await page.content();
      } catch (htmlErr) {
        logger.debug(`Could not capture rendered HTML for ${url}: ${htmlErr.message}`);
      }

      return {
        success: true,
        url,
        content,
        method: 'puppeteer',
        _rawHtml: typeof renderedHtml === 'string' ? renderedHtml : undefined
      };
      
    } finally {
      await page.close();
    }
  }

  async takeScreenshot(url, options) {
    // v2.25.107: run through the screenshot limiter on the isolated screenshot
    // browser so a burst of heavy rasters can't starve each other past the budget
    // (the load-contention failure that dropped ~87% of render screenshots). The
    // limiter sheds with QUEUE_FULL when saturated — surfaced as a non-fatal
    // result so the caller still returns content, never an unbounded wait.
    try {
      // A paying caller (publicOnly) goes ahead of the agent's own screenshots in
      // the queue; it is still shed like anyone else when the queue is full.
      return await this.ssLimiter.run(() => this._captureScreenshot(url, options), {
        priority: options?.publicOnly ? 1 : 0
      });
    } catch (err) {
      if (err && err.code === 'QUEUE_FULL') {
        logger.info(`[Screenshot] shed for ${url} — limiter saturated (${JSON.stringify(this.ssLimiter.stats())})`);
        return { success: false, url, error: 'screenshot_busy', queueFull: true };
      }
      throw err;
    }
  }

  async _captureScreenshot(url, options) {
    const { fullPage = false, viewport, userAgent, cookies, html } = options;

    await this._ensureScreenshotBrowser();

    const page = await this.ssBrowser.newPage();
    if (options.publicOnly === true) await this._guardPublicOnly(page);

    try {
      // v2.25.89: stealth plugin owns webdriver/chrome/etc. evasions globally;
      // the hand-rolled in-page overrides that used to be here were redundant.

      await page.setExtraHTTPHeaders({
        'Accept-Language': 'en-US,en;q=0.9',
        'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"'
      });

      if (userAgent) {
        const agent = this.defaultUserAgents[userAgent] || userAgent;
        await page.setUserAgent(agent);
      } else {
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
      }

      // Inject cookies (used by render tier to carry CF clearance from FlareSolverr)
      if (Array.isArray(cookies) && cookies.length > 0) {
        try {
          await page.setCookie(...cookies.map(c => ({
            name: c.name,
            value: String(c.value),
            domain: c.domain,
            path: c.path || '/',
            expires: typeof c.expires === 'number' ? c.expires : undefined,
            httpOnly: !!c.httpOnly,
            secure: !!c.secure,
            sameSite: c.sameSite
          })).filter(c => c.name && c.domain));
        } catch (err) {
          logger.warn(`Failed to inject cookies for screenshot: ${err.message}`);
        }
      }

      await page.setViewport(viewport || { width: 1920, height: 1080, deviceScaleFactor: 1 });

      if (html && typeof html === 'string' && html.length > 100) {
        // Screenshot from pre-rendered HTML (e.g. FlareSolverr's output for a
        // render-tier scrape) instead of re-navigating the live site. The live
        // page is behind a bot-block that issued cf_clearance to FlareSolverr's
        // browser fingerprint; puppeteer presenting the same cookie re-challenges,
        // so the screenshot used to be skipped on exactly the hardest pages (e.g.
        // congress.gov). Rendering the already-fetched HTML sidesteps the block.
        // <base> makes relative CSS/img resolve against the origin so it paints.

        // v2.25.107: block live-origin JS/XHR/fonts/media — keep only document,
        // CSS and images. FlareSolverr already rendered the DOM into this HTML, so
        // re-running the page's scripts adds NOTHING visual but does real harm: the
        // origin's scripts execute and thrash the page's main thread, which made
        // every subsequent page.evaluate() (image-wait, blank-guard, dims) HANG —
        // their in-page setTimeout never fires on a blocked thread — until the 45s
        // budget killed the whole capture. That was the residual screenshot-loss
        // after the viewport fix (wikipedia/congress timed out; federalregister,
        // script-light, captured in 417ms). CSS+images still paint a faithful shot.
        const SS_BLOCKED = ['script', 'xhr', 'fetch', 'websocket', 'eventsource', 'media', 'font', 'manifest'];
        try {
          if (page._publicOnly) {
            // The public-only guard owns interception on this page; a second handler would race it.
            SS_BLOCKED.forEach(t => page._publicOnly.blockTypes.add(t));
          } else {
            await page.setRequestInterception(true);
            page.on('request', (req) => {
              if (SS_BLOCKED.includes(req.resourceType())) req.abort().catch(() => {});
              else req.continue().catch(() => {});
            });
          }
        } catch { /* interception best-effort */ }

        const baseTag = `<base href="${url}">`;
        const htmlWithBase = /<head[^>]*>/i.test(html)
          ? html.replace(/<head[^>]*>/i, m => `${m}${baseTag}`)
          : `${baseTag}${html}`;
        // domcontentloaded (not 'load'): 'load' waits for EVERY asset to fetch
        // from the live origin, which on asset-heavy pages (e.g. presidency.ucsb.edu)
        // ran the full timeout every time and blew the screenshot budget → no
        // thumbnail. Set the DOM fast, then give images a bounded beat to paint.
        // Node-level timeout wrapper (not the in-page one) so a hung page thread
        // can never stall us past the budget.
        await this._nodeTimeout(
          page.setContent(htmlWithBase, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {}),
          11000
        );
        // Let above-the-fold images/CSS paint, but cap it so we never approach the budget.
        await this._nodeTimeout(
          page.evaluate(() => Promise.race([
            Promise.all([...document.images].filter(i => !i.complete).map(i => new Promise(r => { i.onload = i.onerror = r; }))),
            new Promise(r => setTimeout(r, 3000))
          ])).catch(() => {}),
          4000
        );
        // No challenge wait — we never navigated to the live bot-block.
      } else {
        // v2.25.89: prime with persistent anti-bot cookies (datadome, cf_clearance, etc.)
        await primePageWithSavedCookies(page, url);

        // domcontentloaded (not networkidle2): tracker/ad-heavy pages never go
        // network-idle, so networkidle2 burned the full timeout on every capture.
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

        // v2.25.89: harvest anti-bot cookies the host set during this navigation.
        harvestPageCookies(page, url).catch(() => {});

        // Wait out any JS bot-check interstitial (wp.com Jetpack, Cloudflare,
        // Akamai, etc.) before capturing. Without this we'd ship a screenshot of
        // "Checking your browser..." while the HTML pass returns the real article.
        const resolved = await waitForChallengeResolution(page, { url, timeoutMs: 30000 });
        if (!resolved) {
          logger.warn(`Screenshot skipped for ${url}: bot-check interstitial did not resolve`);
          return {
            success: false,
            url,
            error: 'Challenge interstitial did not resolve — not screenshotting the interstitial',
            challengeUnresolved: true
          };
        }

        // Wait for real article content (not just title-clear). Some
        // Jetpack-protected WP sites do a SECOND verification after the main
        // interstitial that briefly replaces the body with "Error; please
        // refresh to try again." Title is already the real one by then, so
        // the title-only check is fooled.
        const contentReady = await waitForRealContent(page, { url, timeoutMs: 10000 });
        if (!contentReady) {
          logger.warn(`Screenshot skipped for ${url}: post-challenge content did not paint (likely secondary JS verification overlay)`);
          return {
            success: false,
            url,
            error: 'Page content did not render after challenge resolution — likely a second-stage verification or JS error overlay',
            contentUnresolved: true
          };
        }
      }

      // Blank-content guard (v2.25.107): the setContent path trusts the HTML
      // handed in by the caller (FlareSolverr's output). When FS intermittently
      // returns an empty/garbage body we'd render and ship a pure-white PNG — a
      // present-but-blank preview is WORSE than an absent one (it reads as "we
      // have a thumbnail"). Those showed up as ~11KB captures. Measure the
      // painted surface cheaply in-page (no sharp on the hot path): if there's
      // essentially no text AND no images, treat it as blank and bail so the
      // caller returns content without a misleading thumbnail.
      const paint = await this._nodeTimeout(page.evaluate(() => {
        const txt = (document.body && document.body.innerText || '').trim().length;
        const imgs = document.images ? [...document.images].filter(i => i.naturalWidth > 2 && i.naturalHeight > 2).length : 0;
        return { txt, imgs };
      }).catch(() => ({ txt: -1, imgs: -1 })), 4000, { txt: -1, imgs: -1 });
      if (paint.txt >= 0 && paint.txt < 30 && paint.imgs === 0) {
        logger.warn(`[Screenshot] blank render for ${url} (text=${paint.txt} imgs=${paint.imgs}) — not shipping a white thumbnail`);
        return { success: false, url, error: 'blank_render', blank: true };
      }

      // fullPage capture, the fast way (v2.25.107). The previous {fullPage:true}
      // / clip-beyond-viewport approach forced Chromium's captureBeyondViewport,
      // which lays out and rasters the ENTIRE document. On a tall page (a
      // ~34k-px congress/wikipedia bill) that single call ran 15s+ even
      // uncontended and blew the 45s budget under any concurrency — the real
      // cause of the ~87% render-screenshot loss (NOT the bot-wall; unblocked
      // wikipedia/example.com failed too). Instead, size the VIEWPORT to a
      // bounded cap and capture the viewport only — captureBeyondViewport stays
      // off, so we never lay out the full surface. Same tall top-of-page
      // thumbnail, ~60x faster (measured: 14.6s -> ~0.2s on a 34k-px page).
      const MAX_SS_HEIGHT = Number(process.env.RENDER_SCREENSHOT_MAX_HEIGHT) || 3000;
      let capNote = '';
      if (fullPage) {
        const ssW = (viewport && viewport.width) || 1920;
        const docH = await this._nodeTimeout(page.evaluate(() =>
          Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0, 1080)
        ).catch(() => 1080), 3000, 1080);
        const capH = Math.min(docH, MAX_SS_HEIGHT);
        await page.setViewport({ width: ssW, height: capH, deviceScaleFactor: 1 }).catch(() => {});
        // Let the resized viewport reflow + paint the now-visible region.
        await new Promise(r => setTimeout(r, 300));
        if (docH > MAX_SS_HEIGHT) capNote = ` (capped ${docH}->${MAX_SS_HEIGHT}px)`;
      }
      const _ssStart = Date.now();
      // Viewport-only capture — no fullPage, no beyond-viewport clip.
      const screenshot = await page.screenshot({ encoding: 'base64' });
      logger.info(`[Screenshot] captured ${Math.round(screenshot.length / 1024)}KB in ${Date.now() - _ssStart}ms${capNote} for ${url}`);

      return {
        success: true,
        url,
        screenshot: `data:image/png;base64,${screenshot}`,
        format: 'base64'
      };

    } finally {
      await page.close().catch(() => {});
    }
  }

  async generatePDF(url, options) {
    const { format = 'A4', userAgent, bypassCache = false } = options;
    
    // Check cache first unless explicitly bypassed
    if (!bypassCache) {
      const cacheKey = this.generateCacheKey(url, { format, userAgent, type: 'pdf' });
      const cachedData = this.getCachedData(cacheKey);
      
      if (cachedData) {
        logger.info(`Returning cached PDF for ${url} (cache hit)`);
        return {
          ...cachedData,
          cached: true,
          cacheAge: Date.now() - (this.cache.get(cacheKey)?.timestamp || 0)
        };
      }
    }
    
    await this._ensureBrowser();

    const page = await this.browser.newPage();
    if (options?.publicOnly === true) await this._guardPublicOnly(page);
    
    try {
      // Set custom user agent if provided
      if (userAgent) {
        const agent = this.defaultUserAgents[userAgent] || userAgent;
        await page.setUserAgent(agent);
      } else {
        await page.setUserAgent(this.defaultUserAgents.chrome);
      }
      
      await page.goto(url, {
        waitUntil: 'domcontentloaded', // Use faster load strategy for slow sites
        timeout: 120000 // 120 seconds for PDF generation for slow sites like bestbuy
      });

      // Wait out any JS bot-check interstitial before rendering the PDF.
      // Without this, a wp.com / Cloudflare "Checking your browser" interstitial
      // ends up in the rendered PDF.
      const resolved = await waitForChallengeResolution(page, { url, timeoutMs: 30000 });
      if (!resolved) {
        logger.warn(`PDF skipped for ${url}: bot-check interstitial did not resolve`);
        return {
          success: false,
          url,
          error: 'Challenge interstitial did not resolve — not generating a PDF of the interstitial',
          challengeUnresolved: true
        };
      }

      // Wait for real article content. Same secondary-verification issue
      // as takeScreenshot — title clears but body briefly becomes an error
      // overlay on some Jetpack-protected sites.
      const contentReady = await waitForRealContent(page, { url, timeoutMs: 10000 });
      if (!contentReady) {
        logger.warn(`PDF skipped for ${url}: post-challenge content did not paint`);
        return {
          success: false,
          url,
          error: 'Page content did not render after challenge resolution — likely a second-stage verification or JS error overlay',
          contentUnresolved: true
        };
      }

      const pdfBuffer = await page.pdf({
        format,
        printBackground: true
      });
      
      // Extract filename from URL or use default
      const urlParts = new URL(url);
      const hostname = urlParts.hostname.replace(/\./g, '_');
      const filename = `${hostname}_${Date.now()}.pdf`;
      
      const result = {
        success: true,
        url,
        pdf: pdfBuffer,
        filename,
        format: 'buffer',
        base64: pdfBuffer.toString('base64')
      };
      
      // Cache the successful result
      if (!bypassCache) {
        const cacheKey = this.generateCacheKey(url, { format, userAgent, type: 'pdf' });
        this.setCachedData(cacheKey, result);
        logger.info(`Cached PDF generation result for ${url}`);
      }
      
      return result;
      
    } finally {
      await page.close();
    }
  }

  async extractContent(url, options) {
    try {
      const result = await this.scrapeWithCheerio(url, options);
      
      if (result.content.text.length < 100) {
        logger.info('Content too short, trying Puppeteer...');
        return await this.scrapeWithPuppeteer(url, options);
      }
      
      return result;
    } catch (error) {
      logger.warn('Cheerio failed, falling back to Puppeteer:', error.message);
      return await this.scrapeWithPuppeteer(url, options);
    }
  }

  async cleanup() {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
    if (this.ssBrowser) {
      // Let an in-flight screenshot (about 4s each) finish before its browser is
      // closed under it; bounded so an unload or shutdown never waits long.
      try { await this.ssLimiter?.drain({ timeoutMs: 3000 }); } catch { /* DRAIN_TIMEOUT: close anyway */ }
      try { await this.ssBrowser.close(); } catch { /* already dead */ }
      this.ssBrowser = null;
    }

    this.cache.clear();
  }

  async scrapeUrl(url) {
    return await this.extractContent(url, {});
  }

  /**
   * Extract JSON-LD data from a Cheerio-loaded HTML document
   * @param {CheerioStatic} $ - Cheerio instance
   * @returns {Promise<Array>} - Extracted JSON-LD data
   */
  async extractJsonLd($) {
    const jsonldScripts = $('script[type="application/ld+json"]');
    const jsonldData = [];
    
    jsonldScripts.each((i, elem) => {
      try {
        const jsonData = JSON.parse($(elem).html());
        jsonldData.push(jsonData);
      } catch (error) {
        logger.warn('Failed to parse JSON-LD:', error.message);
      }
    });
    
    return jsonldData;
  }

  /**
   * Extract Microdata from a Cheerio-loaded HTML document
   * @param {CheerioStatic} $ - Cheerio instance
   * @returns {Array} - Extracted Microdata
   */
  extractMicrodata($) {
    const microdataItems = [];
    
    $('[itemscope]').each((i, elem) => {
      const item = {};
      item['@type'] = $(elem).attr('itemtype') || '';
      
      $(elem).find('[itemprop]').each((j, propElem) => {
        const propName = $(propElem).attr('itemprop');
        const propValue = $(propElem).attr('content') || $(propElem).text().trim();
        item[propName] = propValue;
      });
      
      microdataItems.push(item);
    });
    
    return microdataItems;
  }

  /**
   * Extract JSON-LD data from a Puppeteer page
   * @param {Page} page - Puppeteer page instance
   * @returns {Promise<Array>} - Extracted JSON-LD data
   */
  async extractJsonLdFromPage(page) {
    return await page.evaluate(() => {
      const jsonldScripts = document.querySelectorAll('script[type="application/ld+json"]');
      const jsonldData = [];
      
      jsonldScripts.forEach(script => {
        try {
          const jsonData = JSON.parse(script.innerText);
          jsonldData.push(jsonData);
        } catch (error) {
          this.logger.warn('Failed to parse JSON-LD:', error.message);
        }
      });
      
      return jsonldData;
    });
  }

  /**
   * Extract Microdata from a Puppeteer page
   * @param {Page} page - Puppeteer page instance
   * @returns {Promise<Array>} - Extracted Microdata
   */
  async extractMicrodataFromPage(page) {
    return await page.evaluate(() => {
      const microdataItems = [];
      
      document.querySelectorAll('[itemscope]').forEach(itemScope => {
        const item = {};
        item['@type'] = itemScope.getAttribute('itemtype') || '';
        
        itemScope.querySelectorAll('[itemprop]').forEach(propElem => {
          const propName = propElem.getAttribute('itemprop');
          const propValue = propElem.getAttribute('content') || propElem.innerText.trim();
          item[propName] = propValue;
        });
        
        microdataItems.push(item);
      });
      
      return microdataItems;
    });
  }

  /**
   * Bulk processing capability
   * @param {Array} urls - List of URLs to process
   * @param {Object} options - Options for processing
   * @returns {Promise<Array>} - Results of processing
   */
  async processBulk(urls, options = {}) {
    const results = [];
    const batchSize = options.batchSize || 10;
    const includeScreenshots = options.includeScreenshots || false;
    const outputFormat = options.outputFormat || 'text';
    
    logger.info(`Starting bulk processing of ${urls.length} URLs in batches of ${batchSize}`);
    
    for (let i = 0; i < urls.length; i += batchSize) {
      const batch = urls.slice(i, i + batchSize);
      logger.info(`Processing batch ${Math.floor(i / batchSize) + 1} of ${Math.ceil(urls.length / batchSize)}`);
      
      const batchResults = await Promise.all(
        batch.map(url => 
          this.scrapeUrl(url, { includeScreenshots, outputFormat })
            .catch(error => ({
              success: false,
              url,
              error: error.message
            }))
        )
      );
      
      results.push(...batchResults);
    }
    
    logger.info(`Bulk processing completed. Processed ${results.length} URLs`);
    return {
      success: true,
      totalProcessed: results.length,
      successful: results.filter(r => r.success).length,
      failed: results.filter(r => !r.success).length,
      results
    };
  }
}