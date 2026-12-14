import { Router } from 'express';
import { hybridAuth } from '../middleware/hybridAuth.js';
import { creditAuth } from '../middleware/creditAuth.js';
import { logger } from '../../../utils/logger.js';
import { retryOperation, isRetryableError } from '../../../utils/retryUtils.js';
import { isFlareSolverrAvailable } from '../../../utils/flareSolverr.js';
import ExternalCreditBalance from '../../../models/ExternalCreditBalance.js';
import ScrapeBlockStats, { recordBlockEvent } from '../../../models/ScrapeBlockStats.js';
import { adminKeyAuth } from '../middleware/adminKeyAuth.js';
import NodeCache from 'node-cache';
import { assertPublicUrl, publicUrlErrorBody } from '../../../utils/publicUrl.js';

const router = Router();
const scrapeCache = new NodeCache({ stdTTL: 600, checkperiod: 120 });

// Metered paywalls that historically let declared crawlers through for SEO
// or social-preview rendering. On these hosts, a 200 response with a tiny
// body is almost certainly the paywall stub rather than the article — worth
// retrying with a Twitterbot UA before giving up. Twitter card previews tend
// to be more permissively whitelisted than Googlebot (which some sites now
// verify via reverse DNS).
const CRAWLER_FRIENDLY_PAYWALL_HOSTS = new Set([
  'nytimes.com',
  'washingtonpost.com',
  'wsj.com',
  'ft.com',
  'theatlantic.com',
  'bloomberg.com',
  'nymag.com',
  'newyorker.com',
  'foreignpolicy.com',
  'foreignaffairs.com',
  'economist.com',
  'harpers.org',
  'thecut.com',
  'vulture.com'
]);

function hostnameOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// v2.25.86: After Puppeteer escalation, a DataDome / Cloudflare challenge page
// often surfaces as a small but non-empty "successful" result — the captcha JS
// payload itself gets extracted as the page's text. Length-only stub detection
// then incorrectly accepts it. Sniff for known challenge fingerprints so we can
// force the bypass chain to keep going.
//
// Patterns we look for (all case-insensitive):
//   - DataDome:      "datadome", "geo.captcha-delivery.com"
//   - Cloudflare:    "cf-challenge", "attention required", "checking your browser",
//                    "cf-mitigated", "ray id" + "challenge"
//   - Imperva/PX:    "incapsula", "_imperva_", "perimeterx"
//   - Generic:       extracted text is mostly captcha-ish JS variable names
const CHALLENGE_FINGERPRINTS = [
  /datadome/i,
  /geo\.captcha-delivery\.com/i,
  /cf-challenge|cf-mitigated/i,
  /attention required|checking your browser/i,
  /incapsula|_imperva_|perimeterx/i,
  // v2.25.87: catch Cloudflare's classic CAPTCHA challenge page (the one
  // archive.ph leans on). Pattern: "One more step / Please complete the
  // security check to access" + "Why do I have to complete a CAPTCHA?"
  /please complete the security check|completing the captcha proves you/i,
  // Generic human-verification wording used by several anti-bot vendors. "human" is required:
  // the old alternation matched a bare "verify you are", so a live nysenate.gov bill page
  // ("…you agree to the Terms of Participation and verify you are over 13") was reported as a
  // challenge to a link checker (2026-10-04).
  /human verification|verify (that )?you('re| are) (a )?human/i,
  // federalregister.gov / eCFR.gov rolled out an explicit anti-scraping wall
  // ("Request Access — Due to aggressive automated scraping … programmatic
  // access to these sites …") that returns 200 with ~13KB of block text. It's
  // not a standard CAPTCHA, so treat the wording itself as the fingerprint so
  // the result is flagged unusable and the archive fallback kicks in.
  /due to aggressive automated scraping|programmatic access to these sites|request access[\s\S]{0,160}automated scraping/i
];
function looksLikeChallengePage(result) {
  if (!result?.content) return false;
  const haystack = `${result.content.title || ''}\n${result.content.text || ''}\n${result.content.description || ''}`;
  if (!haystack.trim()) return false;
  // Short text that's mostly captcha-shaped JS object literals (cid/hsh/host/cookie fields)
  const text = String(result.content.text || '');
  if (text.length < 1000 && /['"](cid|hsh|host|cookie)['"]\s*:/.test(text)) return true;
  // Cloudflare Turnstile interstitial ("Checking your connection … to prevent automated abuse"),
  // which FlareSolverr cannot solve (phys.org). Only on a short page: the words alone are not a block.
  if (text.length < 3000 && /checking your connection[\s\S]{0,200}automated abuse/i.test(haystack)) return true;
  // PerimeterX / HUMAN block page ("Access to this page has been denied … Press & Hold to confirm
  // you are a human"). It reached a link checker as a 200 with 1.8 KB of text from thehill.com,
  // so a blocked page was scored live (2026-10-04).
  if (text.length < 3000 && /access to this page has been denied|press (&|and) hold to confirm you are a human/i.test(haystack)) return true;
  // CloudFront's own error page ("ERROR: The request could not be satisfied … Generated by cloudfront
  // (CloudFront)"). TMZ's 403 reached a link checker as a success on the full tier (2026-10-09).
  if (text.length < 3000 && /the request could not be satisfied|generated by cloudfront \(cloudfront\)/i.test(haystack)) return true;
  return CHALLENGE_FINGERPRINTS.some(re => re.test(haystack));
}

// v2.25.87: removepaywalls.com serves a thin wrapper page whose body is
// the consent banner + four "Search Option N" buttons; the actual article
// loads in an iframe pointing at periscope.corsfix.com. Scrapers that
// don't drill into iframes see only the wrapper text, not the article.
// Detect that case so we don't surface a falsely-successful response.
function isRemovepaywallsWrapper(result) {
  if (!result?.content) return false;
  const title = String(result.content.title || '').toLowerCase();
  const text = String(result.content.text || '').toLowerCase();
  if (title.includes('removepaywall') || title === 'view this full article!') return true;
  // Telltale fragments of the wrapper's UI text
  if (/search\s+x\s+option\s+\d/i.test(text)) return true;
  if (text.includes('removepaywall asks for your consent')) return true;
  return false;
}

// A JavaScript app-shell: the server hands a non-JS client a chunk of HTML
// (script tags + an empty mount node) but almost no real text — the content only
// exists after a client-side render. This is the federalregister.gov failure mode:
// a 10.5KB shell that the old length gate (htmlLen < 8000) let through as a
// "successful full" snapshot. Signature: substantial _rawHtml but tiny extracted
// text, or explicit app-shell / "enable JavaScript" markers.
//
// This guard used to be unreachable. It requires _rawHtml, and the note here said
// the cheerio path populated it — it did not: only FlareSolverr ever set it, so
// `if (!html) return false` bailed on every cheerio result and the SPA case this
// was written for could not be detected by the check meant to catch it. Cheerio
// now returns the bytes it parsed and Puppeteer returns its rendered DOM, so the
// check finally does what it says. Puppeteer output reaching here is a rendered
// DOM rather than a shell, which fails the markers on its own merits.
const APP_SHELL_MARKERS = /<div id=["'](root|app|__next|__nuxt|svelte|gatsby-focus-wrapper)["'][^>]*>\s*<\/div>|you (need to )?enable javascript|please enable javascript|enable js to|<noscript>[^<]*(javascript|enable)/i;
function looksLikeJsShell(result) {
  const html = typeof result?._rawHtml === 'string' ? result._rawHtml : '';
  if (!html) return false;
  const text = String(result?.content?.text || '');
  // Lots of markup/scripts, almost no rendered text → an unrendered shell.
  if (html.length > 4000 && text.length < 600) return true;
  // Explicit shell / needs-JS markers with little real text.
  if (text.length < 1500 && APP_SHELL_MARKERS.test(html)) return true;
  return false;
}

// Single source of truth for "this result is unusable, try the next fallback".
// Used by the Puppeteer-escalation, Twitterbot, Wayback, and archive.ph gates.
export function isUnusableResult(result) {
  if (!result?.success) return true;
  // A parsed PDF is the file itself, with no HTML to measure; a short one is not a stub.
  if (result.contentType === 'application/pdf') return false;
  const htmlLen = typeof result._rawHtml === 'string' ? result._rawHtml.length : 0;
  const textLen = typeof result.content?.text === 'string' ? result.content.text.length : 0;
  // textLen is primary. htmlLen is a belt-and-suspenders gate; every tier now
  // surfaces raw HTML, so it is no longer permanently zero outside FlareSolverr.
  // htmlLen === 0 still counts as stub-shaped, so a tier that genuinely returns
  // no HTML is not given a free pass just because the second half cannot measure.
  //
  // A SMALL PAGE IS NOT A STUB. The raw length test alone reported live pages as
  // blocked: example.com is a complete 200 (559B HTML / 142B text) and tripped
  // `textLen < 500 && htmlLen < 8000`, so every bypass layer ran against a page
  // that was never blocked — 25s on basic, 112s on stealth — and the caller was
  // told 422 "all bypass layers returned stub-shaped content" for a live URL.
  // That is the worst possible answer for a link checker, and each false positive
  // also burns an agent slot for the length of the whole ladder.
  //
  // A husk or interstitial is markup with almost no text in it; a genuinely small
  // document has text proportionate to its markup. Measured densities
  // (text/HTML): example.com 0.254, iana.org 0.196, a Wikipedia article 0.122 —
  // complete documents sit at 0.12+, while shells and challenge pages sit far
  // below. Shells and challenge pages are still caught on their own merits by the
  // two guards below, including the 4000B/600B app-shell case that overlaps this
  // size range, so this only spares documents that are small AND dense.
  const density = htmlLen > 0 ? textLen / htmlLen : 0;
  const completeButSmall = htmlLen > 0 && textLen >= 50 && density >= 0.08;
  const lengthLooksStub = !completeButSmall && textLen < 500 && (htmlLen === 0 || htmlLen < 8000);
  return lengthLooksStub || looksLikeChallengePage(result) || looksLikeJsShell(result);
}

// Why a result was judged unusable, reported to the caller alongside the verdict.
//
// A consumer (SuperWeaponNews, 2026-09-01) asked the right question: a 422 reads
// as an authoritative statement about the page, so a gate regression silently
// turns live URLs into dead ones in their link scoring and they have no way to
// know to ask us. That is not hypothetical — it is exactly what v2.25.261 fixed.
//
// So the verdict now ships its evidence. The distinction that matters is WHICH
// detector fired: a challenge marker or an app-shell signature is positive
// evidence of a block, whereas the size/density gate is an INFERENCE from shape
// alone and is the one that has produced false positives on live pages. A caller
// can treat `confidence: 'low'` as provisional (re-check, or record UNVERIFIED
// rather than dead) and `'high'` as a real block.
export function stubEvidence(result) {
  const htmlBytes = typeof result?._rawHtml === 'string' ? result._rawHtml.length : 0;
  const textBytes = typeof result?.content?.text === 'string' ? result.content.text.length : 0;
  const challenge = looksLikeChallengePage(result);
  const jsShell = looksLikeJsShell(result);
  return {
    htmlBytes,
    textBytes,
    density: htmlBytes > 0 ? Number((textBytes / htmlBytes).toFixed(3)) : 0,
    detector: challenge ? 'challenge-marker' : (jsShell ? 'js-app-shell' : 'size-and-density'),
    confidence: (challenge || jsShell) ? 'high' : 'low'
  };
}

// Whether to reach for an archive (Wayback / archive.ph). Two cases:
//   (a) a "successful" but stub/shell/challenge result, OR
//   (b) a hard BLOCK-like failure (403/Akamai/Cloudflare/etc.) — this is the
//       congress.gov case the old gates missed, because they required
//       success === true. Archives were captured when the page was openly
//       crawlable, so they bypass live bot-blocks. We do NOT chase archives for
//       dead hosts (nxdomain), connection resets, or plain timeouts — those
//       won't have a useful snapshot and shouldn't pay the lookup cost.
function shouldTryArchiveFallback(result) {
  if (result?.success) return isUnusableResult(result);
  const err = String(result?.error || '');
  return /\b(403|406|429|503)\b|forbidden|blocked|cloudflare|akamai|access denied|attention required|just a moment|challenge|rate limit|too many requests/i.test(err);
}

// Classify a scrape error so we can (a) skip pointless tier escalation when
// the URL is genuinely unreachable, (b) return a meaningful HTTP status to the
// client instead of generic 500, and (c) pick the right failure-cache TTL —
// DNS misses stay cached longer than transient timeouts.
function classifyScrapeError(errMsg) {
  const m = String(errMsg || '').toLowerCase();
  // Transient resolver failures: EAI_AGAIN ("try again") and chromium's
  // ERR_NAME_NOT_RESOLVED are how a VPN-tunnel DNS flap surfaces on this host for
  // perfectly valid domains. Must NOT be cached as a permanent miss — one flap
  // would otherwise blackhole a good URL for the whole TTL. This was the gov-site
  // snapshot regression: a 24h-cached nxdomain on congress.gov / federalregister.gov
  // / presidency.ucsb.edu / trumpwhitehouse.archives.gov — domains that resolve
  // fine (and scrape to 200/real content via FlareSolverr) seconds later. Short
  // TTL, and deliberately NOT in the escalation-skip set below so the same request
  // still runs the FlareSolverr/retry chain.
  if (/eai_again|err_name_not_resolved|err_name_resolution_failed/i.test(errMsg))
    return { kind: 'dns_temp', status: 503, message: 'DNS resolution temporarily failed (transient)', cacheTtl: 30 };
  // Genuine "this host does not exist" — the resolver gave a definitive answer.
  // 1h (not 24h) so a flap-induced ENOTFOUND on a valid host still self-heals.
  // A binary file (zip, image) is not a page on any tier: no browser, archive or
  // VPN exit turns it into one, so it is final and never escalates.
  if (/unsupported content: /i.test(errMsg))
    return { kind: 'unsupported_content', status: 415, message: 'URL is a binary file, not a web page or PDF', cacheTtl: 3600 };
  if (/enotfound|nxdomain/i.test(errMsg))
    return { kind: 'nxdomain', status: 400, message: 'Invalid host — DNS resolution failed', cacheTtl: 3600 };
  if (/err_connection_closed|econnreset|socket hang up|err_connection_refused|econnrefused/i.test(errMsg))
    return { kind: 'tcp_reset', status: 502, message: 'Target site refused the connection', cacheTtl: 300 };
  if (/err_connection_timed_out|err_timed_out|navigation timeout|etimedout|timeout of \d+ms exceeded/i.test(errMsg))
    return { kind: 'timeout', status: 504, message: 'Target took too long to respond', cacheTtl: 120 };
  if (/\b(403|406|429|503)\b|forbidden|blocked|cloudflare|just a moment|attention required|access denied|rate limit|too many requests|challenge/i.test(m))
    return { kind: 'blocked', status: 502, message: 'Target has anti-bot protection we could not bypass', cacheTtl: 60 };
  return { kind: 'other', status: 500, message: errMsg || 'Scraping failed', cacheTtl: 60 };
}

// Stash a failure result in the same cache the success path uses, with a TTL
// tuned to how recoverable that failure class is. Cached failures short-circuit
// the next identical request — that's how we stop a client retry loop from
// burning 7 × full 4-tier chains in 3 minutes on the same dead URL.
function cacheFailure(cacheKey, errMsg, extra = null) {
  const cls = classifyScrapeError(errMsg);
  const failureRecord = {
    success: false,
    error: errMsg ? String(errMsg) : cls.message,
    errorKind: cls.kind,
    httpStatus: cls.status,
    cached: true,
    targetError: true,
    // Structured evidence for the verdict, when the caller can act on it. The
    // gateway spreads the agent body into its own response, so this reaches the
    // customer unchanged.
    ...(extra || {})
  };
  scrapeCache.set(cacheKey, failureRecord, cls.cacheTtl);
  return failureRecord;
}

// Failure kinds that describe a condition which can clear on its own. `nxdomain`
// is the one definitive negative — the resolver gave a real answer — so it is the
// only kind a caller should treat as settled.
const RETRYABLE_FAILURE_KINDS = new Set(['dns_temp', 'tcp_reset', 'timeout', 'blocked', 'other']);

// A cached FAILURE replayed to a later caller is not a fresh verdict about the
// page, and served bare it is indistinguishable from one: same body, same error
// string, just returned in ~0ms instead of after a real attempt.
//
// That is what a customer (SuperWeaponNews, 2026-09-01) hit — an unpaced batch
// came back 9 OK / 9 FAIL in 322-464ms per failure, and the same URLs succeeded
// when probed individually minutes later, once the cached failures had aged out.
// Their link checker could not tell "we just tried and this page is unreachable"
// from "we are replaying a 40-second-old transient", so a retryable condition
// scored links dead.
//
// The replay now says what it is and when it expires, so a caller can back off
// for exactly the remaining TTL instead of guessing or treating it as settled.
// Same principle as blockEvidence: never present an inference or a stale reading
// as a fresh measurement.
export function markReplayedFailure(cached, remainingMs) {
  return {
    ...cached,
    cached: true,
    cachedFailureReplay: true,
    retryAfterSeconds: remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 1,
    retryable: RETRYABLE_FAILURE_KINDS.has(cached.errorKind)
  };
}

function replayedFailure(cacheKey, cached) {
  const expiresAt = scrapeCache.getTtl(cacheKey);
  return markReplayedFailure(cached, expiresAt ? Math.max(0, expiresAt - Date.now()) : 0);
}

// Credit costs per tier (v2.25.25: render dropped from 5 → 3 to match `full` —
// FlareSolverr cost-to-serve is ~$0.001/call, so the 5cr sticker was almost
// entirely margin and reading expensive next to ScraperAPI/ScrapeGraphAI per-call
// rates. New scheme keeps `render` distinct from `full` semantically (FS-backed)
// but aligned in price; opens 5cr slot for a future premium tier.)
const TIER_COSTS = {
  basic: 1,
  stealth: 2,
  full: 3,
  render: 3
};

// VPN rotation pool — broad geographic + ASN distribution used when a paid
// scrape is blocked by the upstream. Codes are ExpressVPN canonical region IDs
// from `expressvpnctl get regions`.
//
// Pool size + random selection (below) matter for Cloudflare-protected URLs:
// the old 10-region pool combined with `.find()` (which always returned the
// FIRST non-current entry) meant rotation only ever exercised 2-3 regions in
// practice — once those were Cloudflare-banned for a domain, recovery
// dropped to zero. 30 regions × random pick lets us survive much longer
// before saturating the available ASN diversity.
// US-ONLY rotation pool. The paid scrape workload is overwhelmingly US gov /
// global-CDN content, and non-US exits make US sites (congress, federalregister,
// trumpwhitehouse) serve a *harder* Cloudflare/Akamai challenge that FlareSolverr
// can't solve — so a rotation that landed on canada/sweden/hong-kong used to leave
// the whole box on a bad exit and break every subsequent gov scrape. Rotating only
// among US exits still gives a fresh IP for rate-limit walls (federalregister)
// while keeping FS able to clear the challenge. The scraper is the primary VPN
// user (other services ride the dns-pin daemon through flaps), so optimising the
// exit set for scraping is the right tradeoff. Set SCRAPE_VPN_POOL to override.
const VPN_ROTATION_POOL = (process.env.SCRAPE_VPN_POOL
  ? process.env.SCRAPE_VPN_POOL.split(',').map(s => s.trim()).filter(Boolean)
  : [
    // US East
    'usa-new-york', 'usa-new-jersey-1', 'usa-new-jersey-2', 'usa-new-jersey-3',
    'usa-washington-dc', 'usa-boston', 'usa-miami',
    // US Central / South
    'usa-chicago', 'usa-dallas', 'usa-atlanta', 'usa-denver',
    // US West
    'usa-los-angeles-1', 'usa-los-angeles-3', 'usa-san-francisco', 'usa-seattle',
  ]);

const MAX_VPN_ROTATIONS = 2;

// One exit switch at a time, at most one per SCRAPE_VPN_ROTATION_MIN_GAP_MS (default 60 s). A switch
// drops ALL of the host's egress for ~6-10 s under Network Lock (Trellis, RPC, mail), and two tiers
// of one blocked scrape each switched: four switches in 90 s on 2026-10-07 12:49-12:50. A scrape
// blocked while a switch is under way joins it; one blocked on an exit that has since been replaced
// retries on the new exit; one blocked on the newest exit inside the gap stops rotating.
const VPN_ROTATION_MIN_GAP_MS = Number(process.env.SCRAPE_VPN_ROTATION_MIN_GAP_MS) || 60000;
let vpnRotationInFlight = null;
let lastVpnRotation = { at: 0, location: null };
// Breaker: a failed exit switch leaves the tunnel down until the watchdog restores it (~60-80 s),
// and the next blocked scrape switched again. On 2026-10-15 nearly every switch failed for an
// evening, so rotation kept ALICE's tunnel down. After VPN_ROTATION_FAIL_LIMIT failures in a row,
// stop rotating for VPN_ROTATION_COOLDOWN_MS; any successful switch resets the count.
const VPN_ROTATION_FAIL_LIMIT = Number(process.env.SCRAPE_VPN_ROTATION_FAIL_LIMIT) || 3;
const VPN_ROTATION_COOLDOWN_MS = Number(process.env.SCRAPE_VPN_ROTATION_COOLDOWN_MS) || 30 * 60 * 1000;
let vpnRotationFailures = { count: 0, openUntil: 0 };
export async function rotateVpnShared(vpn, from, next, { now = Date.now } = {}) {
  if (vpnRotationInFlight) return { ...(await vpnRotationInFlight), shared: true };
  if (now() < vpnRotationFailures.openUntil) {
    return { success: false, suspended: true, waitMs: vpnRotationFailures.openUntil - now() };
  }
  const since = now() - lastVpnRotation.at;
  if (since < VPN_ROTATION_MIN_GAP_MS) {
    if (lastVpnRotation.location && lastVpnRotation.location !== from) return { success: true, location: lastVpnRotation.location, shared: true, reused: true };
    return { success: false, throttled: true, waitMs: VPN_ROTATION_MIN_GAP_MS - since };
  }
  vpnRotationInFlight = (async () => {
    const failed = () => {
      vpnRotationFailures.count++;
      if (vpnRotationFailures.count >= VPN_ROTATION_FAIL_LIMIT) {
        vpnRotationFailures.openUntil = now() + VPN_ROTATION_COOLDOWN_MS;
        logger.warn(`[ExternalScrape] ${vpnRotationFailures.count} VPN exit switches failed in a row — suspending rotation for ${Math.round(VPN_ROTATION_COOLDOWN_MS / 60000)} min`);
        vpnRotationFailures.count = 0;
      }
    };
    try {
      const sw = await vpn.connect({ location: next });
      if (sw && sw.success !== false) {
        lastVpnRotation = { at: now(), location: sw.location || next };
        vpnRotationFailures.count = 0;
      } else if (!sw?.autoConnect) {
        failed();
      }
      return sw || { success: false, error: 'no result' };
    } catch (e) {
      failed();
      throw e;
    } finally {
      vpnRotationInFlight = null;
    }
  })();
  return vpnRotationInFlight;
}
export function _resetVpnRotationForTests() { vpnRotationInFlight = null; lastVpnRotation = { at: 0, location: null }; vpnRotationFailures = { count: 0, openUntil: 0 }; }

// Overall best-effort wall-clock budget for a single scrape request. The agent
// has historically run the full fallback ladder + every VPN rotation to
// completion (observed 350s on hard gov sites), long past the gateway's deadline
// — so the caller already gave up and the work is wasted. This budget makes the
// agent stop *escalating* once it's spent and return the best result it has so
// far. Set below the gateway's SCRAPE_DEADLINE_MS (gateway 180s → agent 165s)
// so the response still makes it back in time. Tunable via SCRAPE_BUDGET_MS.
const SCRAPE_BUDGET_MS = Number(process.env.SCRAPE_BUDGET_MS) || 165000;

// Detect whether a failed scrape result looks like an IP-level block / rate limit
// vs an unrelated error (404, malformed URL, etc.). Only block-like failures justify
// the latency cost of a VPN rotation.
function isLikelyBlocked(result) {
  if (!result || result.success) return false;
  const err = String(result.error || '').toLowerCase();
  return /\b(403|406|429|503)\b|forbidden|blocked|cloudflare|just a moment|attention required|access denied|rate limit|too many requests|challenge/i.test(err);
}

/**
 * Which tiers escalate to FlareSolverr when a scrape comes back hard-blocked.
 *
 * `render` is excluded here only because it runs FlareSolverr *first* — it does
 * not need the on-block escalation.
 *
 * `stealth` was excluded until v2.25.202 on the theory that render/full pay for
 * FS-grade recovery and stealth does not. In practice a blocked stealth scrape
 * returns a 502 and the customer is refunded, so the exclusion never protected
 * the price — it turned revenue into a failure. Measured on 2026-08-03
 * (nssf.org): stealth exhausted every bypass layer and 502'd at 09:44:49; the
 * identical URL returned 268 KB of real content through FlareSolverr three
 * seconds later. FS costs ~$0.001/call and only fires when we are already
 * failing, so the downside is a tenth of a cent against a delivered scrape.
 *
 * `basic` stays out: it is the cheap cheerio path, and escalating it would put
 * an FS call behind the highest-volume, lowest-priced tier.
 */
/** A caller's waitSelector, or null: a CSS selector string, at most 200 characters. */
export function cleanWaitSelector(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t && t.length <= 200 && !/[\u0000-\u001f]/.test(t) ? t : null;
}

export function fsOnBlockForTier(tier) {
  return tier === 'full' || tier === 'stealth';
}

/**
 * Health check endpoint to verify service availability.
 */
router.get('/health', (req, res) => {
  res.json({ success: true, message: 'Service is healthy' });
});

/**
 * Block/rotation counters, so the cost of the auto-connect exit pin can be read
 * as a rate instead of grepped out of logs with incomparable retention spans.
 *
 * GET /block-stats?days=30
 */
// adminKeyAuth, not hybridAuth/creditAuth. Those authenticate *customers*, so
// gating on them would both lock the operator out (the agent key is not a
// portal `lsk_` key) and let any paying customer read our block and recovery
// rates. Note hybridAuth is additionally a factory returning a middleware
// array — passing it bare hangs the request forever, since Express receives an
// array instead of a next() call.
router.get('/block-stats', adminKeyAuth, async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const rows = await ScrapeBlockStats.find({ day: { $gte: since } }).sort({ day: 1 }).lean();

    const totals = rows.reduce((acc, r) => {
      for (const k of ['blocksDetected', 'rotationRefusedAutoConnect', 'rotationAttempted',
        'rotationRecovered', 'vpnUnavailable', 'rotationBudgetExhausted', 'rotationPoolExhausted']) {
        acc[k] = (acc[k] || 0) + (r[k] || 0);
      }
      return acc;
    }, {});

    // Guard the divisions — an empty window must report null, not NaN or a
    // fabricated 0%, which would read as "the pin costs nothing".
    const pct = (n, d) => (d > 0 ? Number(((n / d) * 100).toFixed(1)) : null);

    res.json({
      success: true,
      windowDays: days,
      since,
      // Only counts days that actually recorded something — dividing by `days`
      // would understate the rate whenever the window predates this counter.
      daysWithData: new Set(rows.map(r => r.day)).size,
      totals,
      rates: {
        blocksRefusedByAutoConnectPct: pct(totals.rotationRefusedAutoConnect, totals.blocksDetected),
        rotationRecoveryPct: pct(totals.rotationRecovered, totals.rotationAttempted)
      },
      byTier: rows.reduce((acc, r) => {
        acc[r.tier] = acc[r.tier] || {};
        for (const k of ['blocksDetected', 'rotationRefusedAutoConnect', 'rotationAttempted', 'rotationRecovered', 'rotationThrottled', 'rotationSuspended']) {
          acc[r.tier][k] = (acc[r.tier][k] || 0) + (r[k] || 0);
        }
        return acc;
      }, {}),
      daily: rows.map(r => ({
        day: r.day,
        tier: r.tier,
        blocksDetected: r.blocksDetected,
        rotationRefusedAutoConnect: r.rotationRefusedAutoConnect,
        rotationAttempted: r.rotationAttempted,
        rotationRecovered: r.rotationRecovered,
        rotationThrottled: r.rotationThrottled || 0,
        rotationSuspended: r.rotationSuspended || 0
      }))
    });
  } catch (error) {
    logger.error(`[ExternalScrape] block-stats failed: ${error.message}`);
    res.status(500).json({ success: false, error: 'Failed to read block stats' });
  }
});

/**
 * The same counters aggregated in the database, with a first-half/second-half trend
 * and an optional tier filter.
 *
 * GET /block-stats/aggregated?days=30&tier=render
 *
 * Distinct from /block-stats above, which returns the full daily series for a caller
 * to reduce itself. This one answers "is it getting worse" without shipping every row.
 *
 * adminKeyAuth for the same reasons spelled out on /block-stats: these are our own
 * block and recovery rates, not customer data, and hybridAuth is a factory whose bare
 * form hangs the request.
 */
router.get('/block-stats/aggregated', adminKeyAuth, async (req, res) => {
  try {
    // parseInt(...) || 30 would turn an explicit days=0 into 30; the clamp below
    // handles the out-of-range case honestly instead.
    const parsedDays = Number.parseInt(req.query.days, 10);
    const days = Math.min(Math.max(Number.isFinite(parsedDays) ? parsedDays : 30, 1), 365);
    const tier = typeof req.query.tier === 'string' && req.query.tier.trim()
      ? req.query.tier.trim()
      : null;

    const stats = await ScrapeBlockStats.getAggregatedStats({ days, tier });
    res.json({ success: true, ...stats });
  } catch (error) {
    logger.error(`[ExternalScrape] block-stats/aggregated failed: ${error.message}`);
    res.status(500).json({ success: false, error: 'Failed to aggregate block stats' });
  }
});

/**
 * Execute a single scrape operation.
 *
 * tier semantics for fallback chain:
 *   - basic / full / extract: cheerio → puppeteer (on block) → flaresolverr (on managed-challenge block, render tier only)
 *   - stealth: puppeteer
 *   - render: flaresolverr → puppeteer (if FS unreachable)
 *
 * Render-tier callers pass renderTier=true so a CF managed-challenge block
 * escalates to FlareSolverr instead of returning 500.
 */

// FlareSolverr with retry on a transient tunnel flap. On this shared-VPN box a
// concurrent basic/stealth-tier scrape's VPN rotation briefly drops DNS/the
// tunnel; an FS call caught in that window throws EAI_AGAIN / ECONNRESET /
// timeout even though FS bypasses the site fine seconds later. Retry up to 3×
// with a short backoff so a render-tier scrape survives someone else's rotation
// instead of collapsing to a thin Wayback stub. Only THROWN transient errors are
// retried — a returned !success (genuine block/empty) is passed straight back to
// the normal fallback chain. Respects the overall budget (won't retry past it).
const FS_TRANSIENT = /eai_again|enotfound|econnreset|econnrefused|etimedout|socket hang up|network error|timeout|tunnel|status code 50[234]/i;
async function flareSolverrWithRetry(scraper, { action, url, options }, label = '', deadline = 0) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await scraper.execute({ action, url, options: { ...options, useFlareSolverr: true } });
    } catch (e) {
      lastErr = e;
      const msg = e?.message || String(e);
      const budgetLeft = deadline > 0 ? deadline - Date.now() : Infinity;
      if (attempt < 2 && FS_TRANSIENT.test(msg) && budgetLeft > 20000) {
        const backoff = 2500;
        logger.warn(`[ExternalScrape] FlareSolverr transient failure for ${label || url} (attempt ${attempt}/3): ${msg.slice(0, 80)} — retrying in ${backoff}ms`);
        await new Promise(r => setTimeout(r, backoff));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

// ── X / Twitter syndication fast-path ──────────────────────────────────────
// x.com / twitter.com tweet pages are a client-side React SPA behind a login
// wall: a logged-out fetch (cheerio, Puppeteer, or FlareSolverr) gets the
// ~110KB JS shell with only ~130 bytes of text, so every bypass layer marks it
// "stub-shaped → block", the VPN can't rotate (auto-connect pinned), and the
// whole cascade burns ~30s before returning a 422. Twitter's own syndication
// endpoint (cdn.syndication.twimg.com — the one the official embed widget uses)
// returns the tweet as JSON with no auth. Detect /status/<id> URLs, pull the
// id, and fetch that directly: real content in one call instead of a doomed
// 30s browser cascade. fxtwitter is a public-JSON fallback.
const TWEET_URL_RE = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter|fixupx|fxtwitter|vxtwitter|nitter)\.com\/(?:[^/]+)\/status(?:es)?\/(\d+)/i;

function tweetIdFromUrl(url) {
  const m = typeof url === 'string' ? url.match(TWEET_URL_RE) : null;
  return m ? m[1] : null;
}

// react-tweet's token derivation for the syndication endpoint.
function syndicationToken(id) {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

function normalizeSyndicationTweet(d) {
  const user = d.user || {};
  const images = [];
  for (const m of (Array.isArray(d.mediaDetails) ? d.mediaDetails : [])) {
    const src = m.media_url_https || m.media_url;
    if (src) images.push({ src: String(src), alt: String(m.ext_alt_text || '') });
  }
  if (images.length === 0) {
    for (const p of (Array.isArray(d.photos) ? d.photos : [])) {
      if (p.url) images.push({ src: String(p.url), alt: '' });
    }
  }
  let text = String(d.text || '');
  if (d.quoted_tweet && typeof d.quoted_tweet.text === 'string') {
    text += `\n\n↳ Quoting @${d.quoted_tweet.user?.screen_name || ''}: ${d.quoted_tweet.text}`;
  }
  const links = (d.entities?.urls || [])
    .map(u => ({ href: String(u.expanded_url || u.url || ''), text: String(u.display_url || '') }))
    .filter(l => l.href);
  const ogImage = images[0]?.src || String(d.video?.poster || user.profile_image_url_https || '');
  return {
    title: `${user.name || user.screen_name || 'Tweet'} (@${user.screen_name || ''}) on X`,
    description: text.slice(0, 200),
    ogImage, text, links, images,
    method: 'twitter-syndication'
  };
}

function normalizeFxTweet(t) {
  const author = t.author || {};
  const images = [];
  for (const p of (t.media?.photos || [])) if (p.url) images.push({ src: String(p.url), alt: String(p.altText || '') });
  for (const v of (t.media?.videos || [])) if (v.thumbnail_url) images.push({ src: String(v.thumbnail_url), alt: 'video' });
  let text = String(t.text || '');
  if (t.quote && typeof t.quote.text === 'string') {
    text += `\n\n↳ Quoting @${t.quote.author?.screen_name || ''}: ${t.quote.text}`;
  }
  const ogImage = images[0]?.src || String(author.avatar_url || '');
  return {
    title: `${author.name || author.screen_name || 'Tweet'} (@${author.screen_name || ''}) on X`,
    description: text.slice(0, 200),
    ogImage, text, links: [], images,
    method: 'twitter-fxtwitter'
  };
}

async function fetchTweetJson(id) {
  const axios = (await import('axios')).default;
  const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', 'Accept': 'application/json' };
  // 1) Twitter's own syndication endpoint (authoritative, no third party).
  try {
    const token = syndicationToken(id);
    const r = await axios.get(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${token}&lang=en`, { timeout: 12000, headers });
    const d = r.data;
    if (d && typeof d === 'object' && typeof d.text === 'string' && (d.__typename === 'Tweet' || d.user)) {
      return normalizeSyndicationTweet(d);
    }
  } catch (e) {
    logger.warn(`[ExternalScrape] Twitter syndication failed for tweet ${id}: ${String(e.message).slice(0, 80)}`);
  }
  // 2) fxtwitter public-JSON mirror as a fallback.
  try {
    const r = await axios.get(`https://api.fxtwitter.com/status/${id}`, { timeout: 12000, headers });
    const t = r.data?.tweet;
    if (r.data?.code === 200 && t && typeof t.text === 'string') {
      return normalizeFxTweet(t);
    }
  } catch (e) {
    logger.warn(`[ExternalScrape] fxtwitter failed for tweet ${id}: ${String(e.message).slice(0, 80)}`);
  }
  return null;
}

async function executeScrape(req, { url, selectors, extractType = 'text', userAgent, usePuppeteer = false, renderTier = false, fsOnBlock = false, fullPage = false, viewport = null, waitSelector = null, _deadline = 0 }) {
  // Best-effort budget: once spent, stop reaching for slower fallback layers and
  // return whatever we have. _deadline is an absolute epoch-ms set once by the
  // top-level orchestrator so it spans the initial attempt + every VPN rotation.
  const outOfBudget = () => _deadline > 0 && Date.now() >= _deadline;
  // If the budget is already spent (e.g. a prior VPN-rotation re-scrape ate it),
  // don't start another full attempt — bail immediately so the orchestrator
  // returns the best result it already has instead of running past the deadline.
  if (outOfBudget()) {
    return { success: false, error: 'scrape budget exceeded before attempt', targetError: true, httpStatus: 504 };
  }
  const scraperEntry = req.app.locals.agent?.apiManager?.apis?.get('scraper');
  const scraper = scraperEntry?.instance || scraperEntry;
  if (!scraper?.execute) {
    return { success: false, error: 'Scraping service not available', targetError: true };
  }

  const action = extractType === 'structured' ? 'extract' : 'scrape';
  // publicOnly: a paid caller's scrape never reaches the agent's LAN, including by redirect.
  const options = { bypassCache: true, publicOnly: true };
  if (userAgent) options.userAgent = userAgent;
  if (selectors) options.selector = selectors;
  if (usePuppeteer) options.usePuppeteer = true;
  // waitSelector (ScrapeCache card 5319): the browser waits for it before reading the page.
  // FlareSolverr cannot wait for an element, so a render-tier call that names one is read by
  // the browser instead of FlareSolverr-first. Basic and full fetch without a browser: unused.
  const waitFor = (usePuppeteer || renderTier) ? cleanWaitSelector(waitSelector) : null;
  if (waitFor) { options.waitForSelector = waitFor; options.usePuppeteer = true; }

  // Check cache
  const cacheKey = `${action}:${url}:${JSON.stringify(selectors || '')}:render=${renderTier}:fp=${!!fullPage}${waitFor ? `:wait=${waitFor}` : ''}`;
  const cached = scrapeCache.get(cacheKey);
  if (cached) return cached.success === false ? replayedFailure(cacheKey, cached) : cached;

  // X/Twitter tweet fast-path (see fetchTweetJson): pull /status/<id> URLs as
  // JSON instead of running the browser cascade that only ever gets the login
  // wall. Skipped when custom selectors or structured extraction are requested
  // (those need the real DOM). No screenshot is produced — a logged-out tweet
  // page is just a login wall, so real text beats a useless render.
  const tweetId = (!selectors && extractType !== 'structured') ? tweetIdFromUrl(url) : null;
  if (tweetId) {
    const tw = await fetchTweetJson(tweetId);
    if (tw) {
      logger.info(`[ExternalScrape] ${tw.method} served tweet ${tweetId} for ${url} (text=${tw.text.length}B)`);
      const response = {
        success: true,
        url,
        data: {
          title: tw.title,
          description: tw.description,
          ogImage: tw.ogImage,
          text: tw.text,
          links: tw.links,
          images: tw.images,
          structuredData: [],
          microdata: []
        },
        method: tw.method
      };
      scrapeCache.set(cacheKey, response);
      return response;
    }
    logger.info(`[ExternalScrape] Tweet JSON path returned nothing for ${url} — falling through to normal scrape`);
  }

  let result;
  try {
    let rawResult;
    let cheerioError = null;
    // True when the http fast-path below forced a direct fetch on a tier that
    // actually wanted the browser (stealth = usePuppeteer). If that cheap probe
    // doesn't yield usable content we must still run the browser attempt the
    // tier asked for — otherwise we'd skip straight to archive/FS and fail a
    // site Puppeteer could have rendered.
    let httpFastPathDirect = false;

    // Render tier: try FlareSolverr first (most likely to bypass Cloudflare).
    // Skip FS-first for plain-http targets — FlareSolverr's Chrome flaps on http
    // over the VPN exit (slow chrome-error), so go straight to the direct fetch
    // below; the FS escalation later still covers a genuine http block.
    if (renderTier && !waitFor && !/^http:\/\//i.test(url) && await isFlareSolverrAvailable()) {
      try {
        logger.info(`[ExternalScrape] Render tier: trying FlareSolverr for ${url}`);
        rawResult = await flareSolverrWithRetry(scraper, { action, url, options }, url, _deadline);
        if (rawResult?.success) {
          logger.info(`[ExternalScrape] FlareSolverr succeeded for ${url}`);
        }
      } catch (fsErr) {
        logger.warn(`[ExternalScrape] FlareSolverr failed for ${url}: ${fsErr.message}, falling back`);
        rawResult = null;
      }
    }

    // Try cheerio first (fast) — only if FS path didn't already produce a result
    if (!rawResult || !rawResult.success) {
      try {
        // http fast-path: the headless browser (Puppeteer/FlareSolverr) flaps on
        // plain-http targets over the VPN exit and wastes ~20s landing on a
        // chrome-error page before the fallback rescues it. For http URLs on a
        // browser tier, do the FIRST attempt as a direct fetch — it's what
        // succeeds anyway, ~20x faster. (https keeps the browser-first path; if
        // the direct fetch is blocked/thin, the escalation paths below still run.)
        httpFastPathDirect = /^http:\/\//i.test(url) && options.usePuppeteer === true;
        const firstOpts = (/^http:\/\//i.test(url) && (options.usePuppeteer || renderTier))
          ? { ...options, usePuppeteer: false }
          : options;
        const cheerioResult = await scraper.execute({ action, url, options: firstOpts });
        // Don't overwrite a successful FS result with a cheerio failure
        if (cheerioResult?.success || !rawResult) {
          rawResult = cheerioResult;
        }
      } catch (err) {
        cheerioError = err.message || String(err);
        if (!rawResult) rawResult = { success: false, error: cheerioError };
      }
    }

    // A binary file is final: skip Puppeteer, FlareSolverr and the archives.
    const firstError = rawResult?.success ? '' : (cheerioError || rawResult?.error || '');
    if (classifyScrapeError(firstError).kind === 'unsupported_content') {
      logger.info(`[ExternalScrape] ${url} is a binary file, not a page; no further tiers`);
      return cacheFailure(cacheKey, firstError);
    }

    // Detect Cloudflare/bot challenge pages that return 200 but aren't real content
    const challengeTitles = ['Just a moment', 'Checking your browser', 'Attention Required', 'Access denied', 'Please Wait'];
    const gotChallengePage = rawResult.success && rawResult.content?.title &&
      challengeTitles.some(t => rawResult.content.title.includes(t));

    // A cheerio result that's a JS app-shell or stub also warrants a render retry:
    // Puppeteer executes the page's JS, turning the shell into real content. This
    // is what rescues federalregister.gov (and any SPA) instead of storing the shell.
    const cheerioLooksUnusable = rawResult.success && rawResult.method !== 'flaresolverr' && isUnusableResult(rawResult);

    // If cheerio failed, got blocked, got a challenge page, or returned a shell/stub, auto-retry with Puppeteer.
    // httpFastPathDirect also opens the retry gate: on a usePuppeteer tier whose
    // first attempt we downgraded to a direct fetch, an unusable/failed probe must
    // still escalate to the browser the tier originally asked for.
    const shouldRetryWithPuppeteer = (!options.usePuppeteer || httpFastPathDirect) && rawResult.method !== 'flaresolverr' && (
      !rawResult.success ||
      !rawResult.content?.title ||
      gotChallengePage ||
      cheerioLooksUnusable
    );

    if (shouldRetryWithPuppeteer) {
      const errMsg = rawResult.error || cheerioError || (gotChallengePage ? 'Cloudflare challenge page' : '');
      // When the http fast-path probe came up empty/unusable, always run the
      // browser — the whole point was to try cheap-first, not to replace it.
      const isBlocked = httpFastPathDirect || gotChallengePage || cheerioLooksUnusable || errMsg.includes('403') || errMsg.includes('406') || errMsg.includes('503')
        || errMsg.includes('Forbidden') || errMsg.includes('blocked') || errMsg.includes('Failed to scrape');

      if (isBlocked) {
        logger.info(`[ExternalScrape] Cheerio failed for ${url} (${errMsg.slice(0, 60)}), retrying with Puppeteer...`);
        try {
          rawResult = await scraper.execute({ action, url, options: { ...options, usePuppeteer: true } });
          if (rawResult.success) {
            logger.info(`[ExternalScrape] Puppeteer succeeded for ${url}`);
          }
        } catch (puppeteerErr) {
          logger.warn(`[ExternalScrape] Puppeteer also failed for ${url}: ${puppeteerErr.message}`);
          // Keep the original cheerio error
          rawResult = { success: false, error: cheerioError || puppeteerErr.message };
        }
      }
    }

    // Browser-tier → direct-fetch (cheerio) fallback for "couldn't reach" failures.
    // The browser (Puppeteer or FlareSolverr's Chrome) can land on Chromium's
    // chrome-error page for a target it can't reach over the VPN exit even when a
    // plain HTTP fetch sails through — seen on plain http:// sites, where the
    // browser flaps but axios doesn't. The `stealth` tier is Puppeteer-ONLY (cheerio
    // is never in its path), so without this it hard-errors on those sites. If the
    // browser couldn't reach it, try a direct fetch before giving up — it recovers
    // the content. cheerio can't defeat a real bot-wall, so a genuinely-blocked site
    // still fails here (as intended); this only rescues reachability, not blocks.
    if (!rawResult.success && (options.usePuppeteer || renderTier) && !outOfBudget()) {
      const browserErr = String(rawResult.error || '');
      const couldNotReach = /net::ERR_|ERR_BLOCKED_BY_CLIENT|could not reach site/i.test(browserErr);
      if (couldNotReach) {
        logger.info(`[ExternalScrape] Browser tier couldn't reach ${url} (${browserErr.slice(0, 70)}) — falling back to direct fetch`);
        try {
          const direct = await scraper.execute({ action, url, options: { ...options, usePuppeteer: false } });
          if (direct?.success) {
            logger.info(`[ExternalScrape] Direct-fetch fallback recovered ${url}`);
            direct._browserFallback = true;
            rawResult = direct;
          }
        } catch (e) {
          logger.warn(`[ExternalScrape] Direct-fetch fallback also failed for ${url}: ${e.message}`);
        }
      }
    }

    // Bail before further tier escalation if the failure is intrinsically
    // unrecoverable. No upstream proxy or browser can make a non-existent
    // domain resolve (nxdomain), an actively-resetting server accept us
    // (tcp_reset), or a server that isn't responding wake up (timeout — if
    // Cheerio AND Puppeteer both hit ERR_TIMED_OUT, FlareSolverr will too).
    // Skipping the escalation saves 3-30s per dead URL and stops the gateway
    // axios from hitting its own 60s ceiling on these.
    if (!rawResult.success) {
      const cls = classifyScrapeError(rawResult.error);
      if (cls.kind === 'nxdomain' || cls.kind === 'tcp_reset' || cls.kind === 'timeout') {
        const failure = cacheFailure(cacheKey, rawResult.error);
        return failure;
      }
    }

    // FlareSolverr escalation on a hard block. Render tier always allows this;
    // `full` tier opts in via fsOnBlock so heavily bot-protected sources
    // (congress.gov / federalregister.gov / presidency.ucsb.edu /
    // trumpwhitehouse.archives.gov — Akamai/Cloudflare managed challenges that
    // Puppeteer can't clear because cf_clearance is bound to FS's fingerprint)
    // get a real frozen copy instead of falling through to a thin Wayback stub.
    // FS cost-to-serve is ~$0.001/call and only fires when we're actually blocked.
    // Catches !success, an explicit CF flag, AND a stub/challenge "success".
    const fsBlocked = !rawResult.success || rawResult.cloudflareBlocked
      || (rawResult.success && isUnusableResult(rawResult));
    if ((renderTier || fsOnBlock) && fsBlocked && rawResult.method !== 'flaresolverr') {
      if (await isFlareSolverrAvailable()) {
        logger.info(`[ExternalScrape] Escalating to FlareSolverr after block on ${url} (renderTier=${renderTier}, fsOnBlock=${fsOnBlock})`);
        try {
          const fsResult = await flareSolverrWithRetry(scraper, { action, url, options }, url, _deadline);
          if (fsResult?.success) {
            logger.info(`[ExternalScrape] FlareSolverr succeeded after Puppeteer fallback for ${url}`);
            rawResult = fsResult;
          }
        } catch (fsErr) {
          logger.warn(`[ExternalScrape] FlareSolverr escalation failed for ${url}: ${fsErr.message}`);
        }
      }
    }

    // Crawler-UA retry for known metered paywalls. NYT, WaPo and similar
    // typically return ~1-2KB of paywall stub when fetched as a normal user
    // (FlareSolverr or otherwise). If the host is on our crawler-friendly
    // list AND we got back a tiny body AND we haven't already retried with
    // a crawler UA, try once more with Twitterbot — many of these sites
    // allow Twitter card previews through where they'd block Googlebot
    // verification.
    if (rawResult.success && !options._crawlerUARetried && !outOfBudget()) {
      const hostname = hostnameOf(url);
      if (hostname && CRAWLER_FRIENDLY_PAYWALL_HOSTS.has(hostname)) {
        const htmlLen = typeof rawResult._rawHtml === 'string' ? rawResult._rawHtml.length : 0;
        const textLen = typeof rawResult.content?.text === 'string' ? rawResult.content.text.length : 0;
        // v2.25.86: Mirror the v2.25.84 Wayback-gate fix here — at the time,
        // Puppeteer did not populate _rawHtml (it surfaced extracted content
        // only), so the old `htmlLen > 0` requirement made this gate impossible
        // to satisfy after v2.25.83 routed Twitterbot retry through Puppeteer.
        // Puppeteer now returns its rendered DOM, so htmlLen is real here; the
        // `htmlLen === 0` branch is kept for tiers that still surface none.
        // textLen is the primary signal; htmlLen is a belt-and-suspenders
        // gate when raw HTML IS available. Also short-circuits on captcha
        // pages even when they're longer than 500B of inert JS.
        const lengthLooksStub = textLen < 500 && (htmlLen === 0 || htmlLen < 8000);
        const challengeDetected = looksLikeChallengePage(rawResult);
        const looksLikePaywallStub = lengthLooksStub || challengeDetected;
        if (looksLikePaywallStub) {
          if (challengeDetected) {
            logger.info(`[ExternalScrape] Challenge page detected for ${url} — triggering Twitterbot retry regardless of length`);
          }
          logger.info(`[ExternalScrape] Paywall stub suspected for ${url} (html=${htmlLen}B, text=${textLen}B), retrying with Twitterbot UA`);
          try {
            const retryResult = await scraper.execute({
              action,
              url,
              // Puppeteer (not FlareSolverr): modern FS hardcodes the User-Agent
              // to match the embedded browser's fingerprint and silently ignores
              // any userAgent override. Puppeteer's page.setUserAgent does take
              // effect at the network layer.
              options: { ...options, useFlareSolverr: false, usePuppeteer: true, userAgent: 'twitterbot', _crawlerUARetried: true }
            });
            if (retryResult?.success) {
              const newHtmlLen = typeof retryResult._rawHtml === 'string' ? retryResult._rawHtml.length : 0;
              const newTextLen = typeof retryResult.content?.text === 'string' ? retryResult.content.text.length : 0;
              const retryIsChallenge = looksLikeChallengePage(retryResult);
              // Only adopt the retry result if it's *meaningfully* bigger
              // AND not itself a challenge page. Some paywall pages serve
              // the same stub regardless of UA; some DataDome challenges
              // even grow when re-fetched (more captcha JS).
              if (!retryIsChallenge && (newHtmlLen > htmlLen * 2 || newTextLen >= 500)) {
                logger.info(`[ExternalScrape] Twitterbot UA bypassed paywall for ${url} (html=${newHtmlLen}B, text=${newTextLen}B)`);
                rawResult = retryResult;
              } else {
                const why = retryIsChallenge ? 'still a challenge page' : `still html=${newHtmlLen}B text=${newTextLen}B`;
                logger.info(`[ExternalScrape] Twitterbot UA did not bypass paywall for ${url} (${why})`);
              }
            }
          } catch (err) {
            logger.warn(`[ExternalScrape] Twitterbot retry failed for ${url}: ${err.message}`);
          }
        }
      }
    }

    // Wayback Machine fallback: if we STILL have a paywall-stub-shaped
    // result (after Twitterbot retry OR for hosts not on the crawler-
    // friendly list — DataDome/PerimeterX bot blocks, hard paywalls,
    // dead pages), try the most recent archive.org snapshot. Snapshots
    // were captured when the page was openly crawlable, so they bypass
    // contemporary auth walls and bot blocks. Free, no auth, broad
    // coverage on major news sites. Cost: ~2s availability check plus
    // ~3s snapshot fetch when triggered.
    if (!options._waybackRetried && shouldTryArchiveFallback(rawResult) && !outOfBudget()) {
      const htmlLen = typeof rawResult._rawHtml === 'string' ? rawResult._rawHtml.length : 0;
      const textLen = typeof rawResult.content?.text === 'string' ? rawResult.content.text.length : 0;
      logger.info(`[ExternalScrape] Still stub-shaped after retries for ${url} (html=${htmlLen}B, text=${textLen}B), trying Wayback Machine`);
      try {
        const axiosMod = (await import('axios')).default;
        const waybackInfo = await axiosMod.get(
          `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`,
          { timeout: 5000 }
        );
        const snapshot = waybackInfo.data?.archived_snapshots?.closest;
        if (snapshot?.available && snapshot.url) {
          logger.info(`[ExternalScrape] Wayback snapshot found for ${url}: ${snapshot.timestamp}`);
          try {
            const waybackResult = await scraper.execute({
              action,
              url: snapshot.url,
              options: { ...options, _waybackRetried: true, useFlareSolverr: false, usePuppeteer: false }
            });
            if (waybackResult?.success && !isUnusableResult(waybackResult)) {
              const wbHtmlLen = typeof waybackResult._rawHtml === 'string' ? waybackResult._rawHtml.length : 0;
              const wbTextLen = typeof waybackResult.content?.text === 'string' ? waybackResult.content.text.length : 0;
              logger.info(`[ExternalScrape] Wayback bypassed for ${url} (snapshot ${snapshot.timestamp}: html=${wbHtmlLen}B, text=${wbTextLen}B)`);
              rawResult = waybackResult;
              rawResult._waybackSnapshot = snapshot.timestamp;
              rawResult._waybackUrl = snapshot.url;
              // Keep the original URL in the response so the caller
              // sees what they asked for, not the archive.org URL.
              rawResult.url = url;
            } else {
              logger.info(`[ExternalScrape] Wayback snapshot was also stub-shaped or unusable for ${url} — keeping original`);
            }
          } catch (wbErr) {
            logger.warn(`[ExternalScrape] Wayback snapshot fetch failed for ${url}: ${wbErr.message}`);
          }
        } else {
          logger.info(`[ExternalScrape] No Wayback snapshot available for ${url}`);
        }
      } catch (apiErr) {
        logger.warn(`[ExternalScrape] Wayback availability check failed for ${url}: ${apiErr.message}`);
      }
    }

    // v2.25.86: archive.ph (a.k.a. archive.today) fallback. Aggregates manual
    // paywall saves and frequently has fresh content Wayback misses — Wayback's
    // automated crawler hits the same paywall walls our scraper does; archive.ph
    // accumulates URLs people submit by hand, so high-traffic recent paywalled
    // articles often land here before Wayback. Cost: ~6-8s (Cloudflare-protected,
    // needs Puppeteer). Only fires when we're still stub-shaped after Wayback.
    if (!options._archivePhRetried && shouldTryArchiveFallback(rawResult) && !outOfBudget()) {
      const archivePhUrl = `https://archive.ph/newest/${url}`;
      logger.info(`[ExternalScrape] Still stub-shaped after Wayback for ${url}, trying archive.ph (${archivePhUrl})`);
      try {
        const archiveResult = await scraper.execute({
          action,
          url: archivePhUrl,
          // archive.ph is Cloudflare-protected → Puppeteer is the only one that
          // negotiates the challenge cleanly. Long timeout because the snapshot
          // page itself may include the original article's full-page JS.
          options: { ...options, _archivePhRetried: true, useFlareSolverr: false, usePuppeteer: true }
        });
        if (archiveResult?.success && !isUnusableResult(archiveResult)) {
          const apHtmlLen = typeof archiveResult._rawHtml === 'string' ? archiveResult._rawHtml.length : 0;
          const apTextLen = typeof archiveResult.content?.text === 'string' ? archiveResult.content.text.length : 0;
          logger.info(`[ExternalScrape] archive.ph bypassed for ${url} (html=${apHtmlLen}B, text=${apTextLen}B)`);
          rawResult = archiveResult;
          rawResult._archivePhUrl = archivePhUrl;
          rawResult.url = url;
        } else {
          logger.info(`[ExternalScrape] archive.ph also stub-shaped or unusable for ${url} — keeping original`);
        }
      } catch (apErr) {
        logger.warn(`[ExternalScrape] archive.ph fetch failed for ${url}: ${apErr.message}`);
      }
    }

    // v2.25.87: removepaywalls.com last-resort fallback. Third-party service
    // that wraps the target URL in an iframe pointing at periscope.corsfix.com
    // (a CORS-bypass proxy) which re-fetches NYT-style paywalled content from
    // its own pool. Works on metered paywalls Wayback/archive.ph miss, but
    // (a) it's a single third-party dep, (b) the content sits behind an iframe
    // and our scraper extracts the outer page text, so even when the proxy
    // succeeds we may only see the wrapper UI ("View this full article!" +
    // consent banner). For DataDome-heavy hosts like nytimes.com this rarely
    // returns the actual body — kept last in the chain as a long-tail bet.
    // Set REMOVEPAYWALL_ENABLED=false in env to disable.
    const removepaywallEnabled = process.env.REMOVEPAYWALL_ENABLED !== 'false';
    // removepaywalls.com is a METERED-PAYWALL bypass — only useful on the known
    // paywall hosts. Firing it for other blocks (e.g. federalregister.gov's
    // "Request Access" rate-limit wall) just burns ~10s on a useless lookup
    // before the VPN-rotation + FS-retry that actually recovers those. Host-gate it.
    if (rawResult.success && removepaywallEnabled && !options._removepaywallRetried && !outOfBudget()
        && isUnusableResult(rawResult) && CRAWLER_FRIENDLY_PAYWALL_HOSTS.has(hostnameOf(url))) {
      const rpwUrl = `https://removepaywalls.com/${url}`;
      logger.info(`[ExternalScrape] Still stub-shaped after archive.ph for ${url}, trying removepaywalls.com (${rpwUrl})`);
      try {
        const rpwResult = await scraper.execute({
          action,
          url: rpwUrl,
          // Long timeout — the wrapper page loads an iframe that pulls the
          // actual article from periscope.corsfix.com client-side.
          options: { ...options, _removepaywallRetried: true, useFlareSolverr: false, usePuppeteer: true }
        });
        if (rpwResult?.success && !isUnusableResult(rpwResult) && !isRemovepaywallsWrapper(rpwResult)) {
          const rpwHtmlLen = typeof rpwResult._rawHtml === 'string' ? rpwResult._rawHtml.length : 0;
          const rpwTextLen = typeof rpwResult.content?.text === 'string' ? rpwResult.content.text.length : 0;
          logger.info(`[ExternalScrape] removepaywalls.com bypassed for ${url} (html=${rpwHtmlLen}B, text=${rpwTextLen}B)`);
          rawResult = rpwResult;
          rawResult._removepaywallUrl = rpwUrl;
          rawResult.url = url;
        } else {
          const why = isRemovepaywallsWrapper(rpwResult) ? 'returned wrapper UI only (iframe content not extracted)' : 'stub-shaped or unusable';
          logger.info(`[ExternalScrape] removepaywalls.com ${why} for ${url} — keeping original`);
        }
      } catch (rpwErr) {
        logger.warn(`[ExternalScrape] removepaywalls.com fetch failed for ${url}: ${rpwErr.message}`);
      }
    }

    // v2.25.88: If we've exhausted every bypass layer and the result is STILL
    // unusable (DataDome / hard paywall / dead page), surface that as a real
    // failure instead of returning success with 400-byte captcha JS as the
    // article body. Without this, downstream auto-posters (Twitter, MindSwarm,
    // anything pulling data.text and publishing it) will happily post the
    // captcha payload as if it were the article — that's the failure mode the
    // user flagged with "embarrassingly failed miserably" on the NYT URL.
    if (rawResult.success && isUnusableResult(rawResult)) {
      const reason = looksLikeChallengePage(rawResult)
        ? 'all bypass layers blocked (challenge page after Twitterbot/Wayback/archive.ph/removepaywalls)'
        : 'all bypass layers returned stub-shaped content';
      const evidence = stubEvidence(rawResult);
      logger.warn(`[ExternalScrape] Marking ${url} as failure — ${reason} `
        + `(detector=${evidence.detector} confidence=${evidence.confidence} `
        + `html=${evidence.htmlBytes}B text=${evidence.textBytes}B density=${evidence.density})`);
      return cacheFailure(cacheKey, `Scrape blocked: ${reason}`, { blockEvidence: evidence });
    }

    // Quality-based escalation: if result looks suspicious, retry with Puppeteer.
    // Skip when the content came from FlareSolverr — FS returns the real rendered
    // page, so a "corrupted-looking" title (e.g. trumpwhitehouse.archives.gov's
    // repeated-text <title>) is the genuine page, not a scrape artifact. Without
    // this, a good 86KB FS result was thrown away to re-scrape with Puppeteer for
    // 5+ minutes, blowing the budget entirely. Also gated on the overall budget.
    // A parsed PDF's title is its metadata, and Puppeteer would only show Chrome's viewer.
    if (rawResult.success && !options.usePuppeteer && rawResult.method !== 'flaresolverr'
        && rawResult.contentType !== 'application/pdf' && !outOfBudget() && rawResult.content) {
      const title = rawResult.content.title || '';
      const ogImage = rawResult.content.ogImage || '';
      const images = rawResult.content.images || [];

      // Detect polluted title (contains repeated logo/brand text patterns)
      const titleLooksCorrupted = /(.{3,})\1{2,}/.test(title) || // same text repeated 3+ times
        (title.length > 200); // unreasonably long title

      // Detect tracking pixel as primary image
      const adPatterns = [/ads\.rmbl\.ws/i, /doubleclick\.net/i, /googlesyndication/i, /\/t\?a=/i, /\/pixel\?/i, /\/beacon\?/i];
      const ogImageIsTracker = ogImage && adPatterns.some(p => p.test(ogImage));
      const onlyAdImages = images.length > 0 && images.length <= 3 &&
        images.every(img => adPatterns.some(p => p.test(img.src)));

      const qualityIsSuspicious = titleLooksCorrupted || ogImageIsTracker || onlyAdImages;

      if (qualityIsSuspicious) {
        logger.info(`[ExternalScrape] Suspicious quality for ${url} (title_corrupted=${titleLooksCorrupted}, og_tracker=${ogImageIsTracker}, only_ads=${onlyAdImages}), retrying with Puppeteer...`);
        try {
          const retryResult = await scraper.execute({ action, url, options: { ...options, usePuppeteer: true } });
          if (retryResult.success) {
            logger.info(`[ExternalScrape] Quality escalation to Puppeteer succeeded for ${url}`);
            rawResult = retryResult;
          }
        } catch (err) {
          logger.warn(`[ExternalScrape] Quality escalation Puppeteer failed for ${url}: ${err.message}`);
          // Keep the original result — it's better than nothing
        }
      }
    }

    // Force-sanitize: rebuild result from scratch using only primitive/plain values
    result = {
      success: !!rawResult.success,
      url: rawResult.url || url,
      content: rawResult.content ? {
        title: String(rawResult.content.title || ''),
        description: String(rawResult.content.description || ''),
        ogImage: String(rawResult.content.ogImage || ''),
        text: String(rawResult.content.text || ''),
        links: (rawResult.content.links || []).map(l => ({ href: String(l.href || ''), text: String(l.text || '') })),
        images: (rawResult.content.images || []).map(i => ({ src: String(i.src || ''), alt: String(i.alt || '') })),
        jsonld: rawResult.content.jsonld || [],
        microdata: rawResult.content.microdata || [],
        pages: Number.isInteger(rawResult.content.pages) ? rawResult.content.pages : undefined
      } : null,
      method: String(rawResult.method || 'unknown'),
      // Dropping this sent every parsed PDF down the HTML re-fetch below.
      contentType: rawResult.contentType === 'application/pdf' ? rawResult.contentType : undefined,
      error: rawResult.error ? String(rawResult.error) : undefined,
      // Preserve raw HTML and cookies from FlareSolverr so we can attach
      // HTML to render-tier responses without a redundant fetch and so the
      // screenshot pass can navigate past Cloudflare with the same cookies.
      _rawHtml: typeof rawResult._rawHtml === 'string' ? rawResult._rawHtml : undefined,
      _cookies: Array.isArray(rawResult._cookies) ? rawResult._cookies : undefined,
      _userAgent: typeof rawResult._userAgent === 'string' ? rawResult._userAgent : undefined,
      _waybackSnapshot: typeof rawResult._waybackSnapshot === 'string' ? rawResult._waybackSnapshot : undefined,
      _waybackUrl: typeof rawResult._waybackUrl === 'string' ? rawResult._waybackUrl : undefined,
      _archivePhUrl: typeof rawResult._archivePhUrl === 'string' ? rawResult._archivePhUrl : undefined,
      _removepaywallUrl: typeof rawResult._removepaywallUrl === 'string' ? rawResult._removepaywallUrl : undefined
    };
  } catch (err) {
    const msg = typeof err?.message === 'string' ? err.message : 'Scraping failed';
    // Don't propagate circular error messages — clean them up
    const cleanMsg = msg.includes('circular') ? 'Scraping service internal error' : msg;
    return cacheFailure(cacheKey, cleanMsg);
  }

  if (!result || !result.success) {
    return cacheFailure(cacheKey, result?.error || 'Scraping failed');
  }

  // Filter images: remove ad/tracker pixels
  let filteredImages = result.content?.images || [];
  let ogImage = result.content?.ogImage || '';
  if (scraper.filterImages) {
    filteredImages = scraper.filterImages(filteredImages);
  }
  // Validate og:image and find best image
  let bestImage = '';
  if (scraper.getBestImage) {
    try {
      bestImage = await scraper.getBestImage(ogImage, result.content?.images || []);
    } catch { bestImage = ogImage; }
  } else {
    bestImage = ogImage;
  }

  // Return only serializable fields (avoid leaking axios internals)
  const response = {
    success: true,
    url: result.url || url,
    data: {
      title: result.content?.title || '',
      description: result.content?.description || '',
      ogImage: bestImage,
      text: result.content?.text || '',
      links: result.content?.links || [],
      images: filteredImages,
      structuredData: result.content?.jsonld || [],
      microdata: result.content?.microdata || [],
      ...(result.content?.pages ? { pages: result.content.pages } : {})
    },
    method: result.method
  };

  // Surface Wayback Machine provenance when the response came from a
  // snapshot. Callers can check response.waybackSnapshot to know the
  // article body is from an archive rather than a live fetch.
  if (result._waybackSnapshot) {
    response.waybackSnapshot = result._waybackSnapshot;
    response.waybackUrl = result._waybackUrl;
  }
  // v2.25.86: Same for archive.ph fallback. archive.ph snapshots don't
  // expose a timestamp in the URL the way Wayback does, so we just surface
  // the archive URL itself.
  if (result._archivePhUrl) {
    response.archivePhUrl = result._archivePhUrl;
  }
  // v2.25.87: removepaywall.com provenance.
  if (result._removepaywallUrl) {
    response.removepaywallUrl = result._removepaywallUrl;
  }

  // Prefer the HTML the scrape itself produced. Every tier surfaces it now —
  // FlareSolverr's response, cheerio's parsed bytes, Puppeteer's rendered DOM —
  // so `html` and `text` describe the same fetch of the same page.
  //
  // The re-fetch below is a genuine last resort and carries a real caveat: it is a
  // separate plain request with no cookies, no VPN exit and no bypass, so on a
  // protected page it can return a challenge or paywall stub while `text` holds
  // the content the scrape worked to get. It used to run on nearly every
  // non-FlareSolverr result, which is how `html` and `text` could disagree.
  if (typeof result._rawHtml === 'string' && result._rawHtml.length > 0) {
    response._rawHtml = result._rawHtml;
  } else if (result.contentType === 'application/pdf') {
    // A PDF has no HTML; a re-fetch would put its binary in the html field.
    response.contentType = result.contentType;
  } else {
    logger.info(`[ExternalScrape] No HTML from the ${result.method || 'unknown'} path for ${url} — falling back to a direct re-fetch (no cookies/VPN/bypass)`);
    try {
      const axios = (await import('axios')).default;
      const htmlRes = await axios.get(url, { timeout: 15000, maxContentLength: 5 * 1024 * 1024, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } });
      if (typeof htmlRes.data === 'string') {
        response._rawHtml = htmlRes.data;
        response._htmlFromRefetch = true;
      }
    } catch (htmlErr) {
      // Silently omitting `html` after charging for a tier that promises it is
      // exactly the sort of gap a caller cannot debug from the outside.
      logger.warn(`[ExternalScrape] HTML re-fetch failed for ${url}: ${htmlErr.message} — the response will carry no html field`);
    }
  }

  // Capture screenshot for render tier via separate screenshot action.
  // For FlareSolverr-solved pages, pass the CF-clearance cookies so puppeteer
  // can navigate past the challenge.
  // A PDF renders as Chrome's empty viewer: nothing worth a screenshot.
  const wantScreenshot = (usePuppeteer || renderTier) && result.contentType !== 'application/pdf';
  if (wantScreenshot && scraper.execute) {
    try {
      // v2.25.88: Honor the caller's fullPage flag. Was hardcoded to false,
      // which silently swallowed render-tier customers who asked for
      // fullPage:true and got a viewport-sized PNG back. Default stays false
      // for backward compat with callers that don't set it.
      const ssOptions = { fullPage: !!fullPage, publicOnly: true };
      if (viewport && typeof viewport === 'object') ssOptions.viewport = viewport;
      if (Array.isArray(result._cookies) && result._cookies.length > 0) {
        ssOptions.cookies = result._cookies;
      }
      if (result._userAgent) ssOptions.userAgent = result._userAgent;
      // Pass the already-rendered HTML so the screenshot can be taken from it
      // (setContent) instead of re-navigating the live bot-block — this is what
      // gets thumbnails on the hardest CF/Akamai pages (e.g. congress.gov) where
      // re-navigating would re-trigger the challenge and skip the screenshot.
      if (typeof result._rawHtml === 'string' && result._rawHtml.length > 100) {
        ssOptions.html = result._rawHtml;
      }
      // Hard-cap the screenshot so it can NEVER hang the content response. The
      // page content is already captured above; the screenshot is a bonus. A
      // render that hits a slow navigation or an unresolved bot-check
      // interstitial used to block the whole request on its 30s+ internal waits
      // (federalregister/presidency/congress all timed the client out at 130s
      // even though FlareSolverr had already returned the content). Bound it and
      // return the content without a screenshot on overrun.
      // Bound the screenshot to its own budget AND the remaining overall budget —
      // it's a bonus, so it must never push the response past the deadline. Skip
      // entirely if under 2s of budget is left (the content already returned).
      const ssMax = Number(process.env.RENDER_SCREENSHOT_BUDGET_MS) || 45000;
      const ssRemaining = _deadline > 0 ? (_deadline - Date.now() - 1500) : ssMax;
      const SCREENSHOT_BUDGET_MS = Math.min(ssMax, ssRemaining);
      if (SCREENSHOT_BUDGET_MS < 2000) {
        logger.info(`[ExternalScrape] Skipping screenshot for ${url} — only ${Math.max(0, ssRemaining)}ms of budget left`);
      } else {
        const ssResult = await Promise.race([
          scraper.execute({ action: 'screenshot', url, options: ssOptions }),
          new Promise((resolve) => setTimeout(() => resolve({ success: false, _timedOut: true }), SCREENSHOT_BUDGET_MS))
        ]);
        if (ssResult?._timedOut) {
          logger.warn(`[ExternalScrape] Screenshot exceeded ${SCREENSHOT_BUDGET_MS}ms budget for ${url} — returning content without screenshot`);
        } else if (ssResult?.success && ssResult.screenshot) {
          response._screenshot = ssResult.screenshot;
        }
      }
    } catch { /* screenshot optional, don't fail the scrape */ }
  }

  // Final safety: ensure response is serializable before returning
  try {
    JSON.stringify(response);
  } catch {
    // Strip any remaining circular refs
    const safe = {
      success: !!response.success,
      url: String(response.url || url),
      data: response.data || null,
      method: String(response.method || 'unknown'),
      _rawHtml: typeof response._rawHtml === 'string' ? response._rawHtml : undefined,
      _screenshot: typeof response._screenshot === 'string' ? response._screenshot : undefined
    };
    scrapeCache.set(cacheKey, safe);
    return safe;
  }

  scrapeCache.set(cacheKey, response);
  return response;
}

/**
 * POST /api/external/scrape
 * Single URL scrape — supports both credit and legacy payment
 * Tier: basic (1 credit), stealth (2 credits, forces Puppeteer), full (3 credits, +HTML), render (3 credits, +HTML+screenshot+FlareSolverr)
 */
/**
 * Wrap executeScrape with VPN rotation on block-like failures.
 *
 * Skipped for tier='basic' (cheerio fetches are fast and frequent — rotation
 * latency would dominate). For stealth/full/render, on a block-like failure we
 * switch the agent's ExpressVPN exit to a different region from the curated
 * pool and retry, up to MAX_VPN_ROTATIONS times.
 *
 * Test hook: { _testBlock: 'always' | 'once' } in the request body simulates a
 * block result on first attempt(s) so the rotation path is exercisable end-to-end
 * without needing a real blocked target.
 */
async function executeScrapeWithVpnRotation(req, params, tier) {
  // Stamp the overall budget once so it spans the initial attempt AND every VPN
  // rotation/fallback below — not per-executeScrape-call.
  if (!params._deadline) params._deadline = Date.now() + SCRAPE_BUDGET_MS;
  let result = await executeScrape(req, params);

  // Test hook — simulate a block on the first call (always or once).
  const testBlock = req.body?._testBlock;
  if (testBlock && result.success) {
    logger.info(`[ExternalScrape] _testBlock=${testBlock}: simulating initial block for rotation test`);
    result = { success: false, error: '403 Forbidden (simulated block — _testBlock hook)', targetError: true };
  }

  // Render tier rotates as a last resort (after FS-first + cheerio + puppeteer all
  // failed) — now SAFE because the pool is US-only, so a rotation gives a fresh US
  // IP that still lets FlareSolverr clear the challenge, instead of stranding the
  // box on a non-US exit. This is what recovers a rate-limit wall like
  // federalregister.gov. flareSolverrWithRetry absorbs the brief flap for any
  // concurrent render scrape; the budget + hard cap bound the total time.
  if (tier === 'basic' || result.success || !isLikelyBlocked(result)) return result;

  // Denominator for every rotation-outcome counter below.
  recordBlockEvent('blocksDetected', tier);

  const vpnEntry = req.app.locals.agent?.apiManager?.apis?.get('vpn');
  const vpn = vpnEntry?.instance || vpnEntry;
  if (!vpn?.connect || !vpn?.getVPNStatus) {
    logger.warn('[ExternalScrape] Block detected but VPN plugin not available — cannot rotate');
    recordBlockEvent('vpnUnavailable', tier);
    return result;
  }

  // Rotation means CONNECTING the VPN to another exit. An instance that runs with its VPN
  // disconnected on purpose was having the scraper try to turn it on for every blocked page,
  // 30 s per timed-out attempt (2026-10-04). Rotate only a VPN that is already up;
  // SCRAPE_VPN_ROTATION=false turns rotation off entirely.
  if (String(process.env.SCRAPE_VPN_ROTATION || '').toLowerCase() === 'false') {
    recordBlockEvent('vpnUnavailable', tier);
    return result;
  }
  let currentLocation = '';
  try {
    const status = await vpn.getVPNStatus();
    if (status?.connected === false) {
      logger.info(`[ExternalScrape] Block on tier=${tier} for ${params.url}, but the VPN is disconnected on this host — not rotating`);
      recordBlockEvent('vpnUnavailable', tier);
      return result;
    }
    currentLocation = status?.location || status?.smartLocation || '';
  } catch { /* unknown — proceed with rotation */ }

  const tried = new Set();
  const cacheKey = `${params.extractType === 'structured' ? 'extract' : 'scrape'}:${params.url}:${JSON.stringify(params.selectors || '')}:render=${params.renderTier}:fp=${!!params.fullPage}`;

  for (let i = 0; i < MAX_VPN_ROTATIONS; i++) {
    // Stop rotating if the overall budget is spent — return the best result so
    // far rather than spending another rotation + re-scrape past the gateway's
    // deadline (where the caller has already given up).
    if (params._deadline && Date.now() >= params._deadline) {
      logger.info(`[ExternalScrape] Budget spent (${SCRAPE_BUDGET_MS}ms) — stopping VPN rotation for ${params.url}, returning best result`);
      recordBlockEvent('rotationBudgetExhausted', tier);
      break;
    }
    // Random pick from the unused pool. `.find()` always picked the FIRST
    // non-current/non-tried entry, which meant we ping-ponged between the
    // first 2-3 regions and never exercised the rest — once Cloudflare burned
    // those, recovery dropped to zero even with a 30-region pool. Random
    // selection per request spreads load evenly across all entries.
    const candidates = VPN_ROTATION_POOL.filter(loc => loc !== currentLocation && !tried.has(loc));
    if (candidates.length === 0) {
      recordBlockEvent('rotationPoolExhausted', tier);
      break;
    }
    const next = candidates[Math.floor(Math.random() * candidates.length)];
    tried.add(next);

    logger.info(`[ExternalScrape] Block detected on tier=${tier} url=${params.url} — rotating VPN ${currentLocation || '?'} → ${next} (attempt ${i + 1}/${MAX_VPN_ROTATIONS})`);
    try {
      const sw = await rotateVpnShared(vpn, currentLocation, next);
      if (sw?.suspended) {
        logger.info(`[ExternalScrape] VPN rotation suspended (recent exit switches failed) for another ${Math.round(sw.waitMs / 60000)} min — not rotating for ${params.url}; returning the best result`);
        recordBlockEvent('rotationSuspended', tier);
        break;
      }
      if (sw?.throttled) {
        logger.info(`[ExternalScrape] Still blocked on ${currentLocation || '?'} for ${params.url} (tier=${tier}), and the exit changed ${Math.round((VPN_ROTATION_MIN_GAP_MS - sw.waitMs) / 1000)}s ago — not switching again; returning the best result`);
        recordBlockEvent('rotationThrottled', tier);
        break;
      }
      if (sw?.shared) logger.info(`[ExternalScrape] ${sw.reused ? 'Exit already changed' : 'Joined the exit switch under way'} → ${sw.location || '?'}; re-scraping ${params.url} there instead of switching again`);
      // Exit-switching is impossible while the box is auto-connect pinned (the
      // common case on the production box). Don't burn the remaining rotations
      // re-scraping the same exit — stop and return the block honestly.
      if (sw && sw.success === false && sw.autoConnect) {
        // WARN, not INFO: this is a caller-visible block that the product had a
        // recovery path for and declined to use. Counted so the standing cost of
        // the auto-connect hardening is measurable rather than argued about.
        // Since v2.25.203 the switch no longer needs a disconnect, so this
        // branch should be unreachable — if it fires, the guard has come back.
        logger.warn(`[ExternalScrape] VPN exit pinned by auto-connect — cannot rotate for ${params.url} (tier=${tier}); returning block`);
        recordBlockEvent('rotationRefusedAutoConnect', tier);
        break;
      }
      if (!sw || sw.success === false) {
        // The switch genuinely failed. Don't re-scrape — we are still on the
        // previous exit, so the result would be identical to the block we
        // already have. Try the next candidate instead.
        logger.warn(`[ExternalScrape] VPN exit switch to ${next} failed (${sw?.error || 'unknown'}) — trying next candidate`);
        continue;
      }
      // connect() already polled until the daemon reported the requested exit,
      // so the tunnel is up. The measured switch has a ~6-10s window with no
      // connectivity; a short settle here covers DNS re-establishing behind it.
      // (The old 2500ms predated that measurement and could re-scrape while the
      // box still had no route.)
      if (!sw.reused) await new Promise(r => setTimeout(r, 4000));
      currentLocation = sw.location || next;
      recordBlockEvent('rotationAttempted', tier);
    } catch (e) {
      logger.warn(`[ExternalScrape] VPN switch to ${next} failed: ${e.message}`);
      continue;
    }

    scrapeCache.del(cacheKey);
    result = await executeScrape(req, params);

    // Test hook 'once' lets the second attempt succeed; 'always' keeps blocking.
    if (testBlock === 'always' && result.success) {
      result = { success: false, error: `403 Forbidden (simulated block — attempt ${i + 2})`, targetError: true };
    }

    if (result.success) {
      logger.info(`[ExternalScrape] Recovery via VPN ${next} succeeded for ${params.url} after ${i + 1} rotation(s)`);
      recordBlockEvent('rotationRecovered', tier);
      result._vpnRotated = true;
      result._vpnLocation = next;
      result._vpnRotations = i + 1;
      return result;
    }
    if (!isLikelyBlocked(result)) break; // Non-block error: stop rotating
  }

  // Exhausted rotations — return last result with rotation metadata for visibility
  result._vpnRotationsAttempted = tried.size;
  result._vpnRotationsExhausted = true;
  return result;
}

router.post('/',
  creditAuth(false), // Try credit auth but don't block legacy
  async (req, res) => {
    const { url, tier = 'basic', selectors, extractType = 'text', userAgent, fullPage = false, viewport = null } = req.body;
    const waitSelector = req.body?.waitSelector ?? req.body?.waitForSelector ?? null;
    const creditCost = TIER_COSTS[tier] || TIER_COSTS.basic;

    if (!url || typeof url !== 'string') {
      return res.status(400).json({ success: false, error: 'url required' });
    }
    if (!/^https?:\/\//i.test(url)) {
      return res.status(400).json({ success: false, error: 'url must start with http:// or https://' });
    }
    // The agent runs on a home LAN: a paid caller asking for http://192.168.0.1/ would be reading
    // it. Refused before any credit is taken (router-threat plan #401, item D3, 2026-10-06).
    try { await assertPublicUrl(url); } catch (e) {
      const body = publicUrlErrorBody(e);
      return res.status(body.httpStatus).json(body);
    }

    // Credit-based payment
    if (req.wallet) {
      const account = await ExternalCreditBalance.findByWallet(req.wallet);
      if (!account || account.credits < creditCost) {
        return res.status(402).json({ success: false, error: 'Insufficient credits', required: creditCost, balance: account?.credits || 0, tier });
      }
      await ExternalCreditBalance.debitCredits(req.wallet, creditCost);

      try {
        const usePuppeteer = tier === 'stealth';
        const renderTier = tier === 'render';
        const fsOnBlock = fsOnBlockForTier(tier);
        // Hard wall-clock cap. The internal SCRAPE_BUDGET_MS guards make the
        // orchestrator return best-effort between escalations, but a single
        // in-flight op (a slow FS call, a VPN reconnect, a Puppeteer nav) can
        // still overshoot. This race guarantees the route returns under the
        // gateway's SCRAPE_DEADLINE_MS (180s) regardless — the abandoned work
        // finishes harmlessly in the background (bounded by the same guards).
        const HARD_CAP_MS = SCRAPE_BUDGET_MS + 10000; // 175s
        const result = await Promise.race([
          executeScrapeWithVpnRotation(req, { url, selectors, extractType, userAgent, usePuppeteer, renderTier, fsOnBlock, fullPage, viewport, waitSelector }, tier),
          new Promise((resolve) => setTimeout(() => resolve({
            success: false, error: 'Scrape exceeded time budget — all bypass layers too slow', targetError: true, httpStatus: 504, _hardCap: true
          }), HARD_CAP_MS).unref())
        ]);

        if (!result.success) {
          // Refund on target failure
          await ExternalCreditBalance.refundCredits(req.wallet, creditCost);
          const acc = await ExternalCreditBalance.findByWallet(req.wallet);
          // Use the classified HTTP status (400 for NXDOMAIN, 502 for TCP-reset
          // or anti-bot, 504 for timeout) so clients can write smart retry
          // logic — e.g. don't retry 400s, exponential backoff for 502s.
          const status = result.httpStatus || 500;
          return res.status(status).json({ ...result, credited: true, creditsRefunded: creditCost, creditsRemaining: acc?.credits || 0 });
        }

        // Add HTML for full/render tiers
        if ((tier === 'full' || tier === 'render') && result._rawHtml) {
          result.data.html = result._rawHtml;
          // True when the html did NOT come from the scrape itself but from a
          // plain re-fetch with no cookies, VPN exit or bypass. On a protected
          // page that html can disagree with the text beside it, and a caller
          // has no way to tell from the outside unless we say so.
          if (result._htmlFromRefetch) result.data.htmlFromRefetch = true;
        }
        // Sizes are reported so a caller never has to measure a field to find out
        // whether they received all of it. Extracted text is returned whole — the
        // 5000-character clip that used to apply here is gone — and these make
        // that verifiable rather than something to take on trust.
        if (result.data && typeof result.data === 'object') {
          if (typeof result.data.text === 'string') result.data.textLength = result.data.text.length;
          if (typeof result.data.html === 'string') result.data.htmlLength = result.data.html.length;
        }
        // Add screenshot for render tier
        if (tier === 'render' && result._screenshot) {
          result.data.screenshot = result._screenshot;
        }
        delete result._rawHtml;
        delete result._screenshot;

        const acc = await ExternalCreditBalance.findByWallet(req.wallet);
        result.creditsRemaining = acc?.credits || 0;
        result.tier = tier;
        result.creditsCharged = creditCost;
        // Surface rotation metadata for client visibility (and test verification)
        if (result._vpnRotated) {
          result.vpnRotation = { location: result._vpnLocation, rotations: result._vpnRotations };
        }
        delete result._vpnRotated;
        delete result._vpnLocation;
        delete result._vpnRotations;
        delete result._vpnRotationsAttempted;
        delete result._vpnRotationsExhausted;
        return res.json(result);
      } catch (error) {
        await ExternalCreditBalance.refundCredits(req.wallet, creditCost);
        const acc = await ExternalCreditBalance.findByWallet(req.wallet);
        logger.error('Scraping failed:', error.message);
        return res.status(500).json({ success: false, error: 'Scraping failed', targetError: true, credited: true, creditsRefunded: creditCost, creditsRemaining: acc?.credits || 0 });
      }
    }

    // Legacy payment fallback
    const { externalAuthMiddleware } = await import('../middleware/externalAuth.js');
    const { paymentMiddleware } = await import('../middleware/payment.js');
    externalAuthMiddleware(req, res, (err) => {
      if (err) return res.status(401).json({ success: false, error: err.message });
      paymentMiddleware('web-scraping')(req, res, async () => {
        try {
          const result = await executeScrape(req, { url, selectors, extractType, userAgent });
          if (!result.success) return res.status(500).json(result);
          res.json(result);
        } catch (error) {
          logger.error('Scraping failed:', error.message);
          res.status(500).json({ success: false, error: 'Scraping failed', targetError: true });
        }
      });
    });
  }
);

/**
 * POST /api/external/scrape/batch
 * Batch URL scrape — credit auth required (no legacy payment for batch)
 */
router.post('/batch',
  creditAuth(true),
  async (req, res) => {
    const { urls, tier = 'basic', selectors, extractType = 'text', userAgent } = req.body;

    if (!Array.isArray(urls) || urls.length === 0) {
      return res.status(400).json({ success: false, error: 'urls array is required' });
    }

    if (urls.length > 100) {
      return res.status(400).json({ success: false, error: 'Maximum 100 URLs per batch' });
    }

    for (const u of urls) {
      try { await assertPublicUrl(u); } catch (e) {
        const body = publicUrlErrorBody(e, `${String(u).slice(0, 200)}: ${e.message}`);
        return res.status(body.httpStatus).json(body);
      }
    }

    const creditCost = TIER_COSTS[tier] || TIER_COSTS.basic;
    const totalCost = creditCost * urls.length;

    // Check and reserve all credits upfront
    const account = await ExternalCreditBalance.findByWallet(req.wallet);
    if (!account || account.credits < totalCost) {
      return res.status(402).json({
        success: false,
        error: 'Insufficient credits',
        required: totalCost,
        balance: account?.credits || 0,
        perUrl: creditCost,
        urlCount: urls.length
      });
    }

    // Debit all credits upfront
    const debited = await ExternalCreditBalance.debitCredits(req.wallet, totalCost);
    if (!debited) {
      return res.status(402).json({
        success: false,
        error: 'Insufficient credits (race condition)',
        required: totalCost
      });
    }

    // Validate URLs
    const validUrls = urls.filter(u => typeof u === 'string' && /^https?:\/\//i.test(u));
    const invalidCount = urls.length - validUrls.length;

    // Execute scrapes
    const results = [];
    let successCount = 0;
    let failCount = 0;
    let refundTotal = 0;

    // Process in batches of 10 for controlled concurrency
    const CONCURRENCY = 10;
    for (let i = 0; i < validUrls.length; i += CONCURRENCY) {
      const batch = validUrls.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.allSettled(
        batch.map(url => executeScrape(req, { url, selectors, extractType, userAgent }))
      );

      for (let j = 0; j < batchResults.length; j++) {
        const url = batch[j];
        const result = batchResults[j];

        if (result.status === 'fulfilled' && result.value.success) {
          successCount++;
          results.push({ url, success: true, data: result.value, credited: false });
        } else {
          failCount++;
          refundTotal += creditCost;
          const error = result.status === 'rejected'
            ? result.reason?.message || 'Scrape failed'
            : result.value?.error || 'Scrape failed';
          results.push({ url, success: false, error, credited: true });
        }
      }
    }

    // Refund credits for failed scrapes
    if (refundTotal > 0) {
      await ExternalCreditBalance.refundCredits(req.wallet, refundTotal);
    }

    // Also refund for invalid URLs (they were never attempted but credits were reserved)
    if (invalidCount > 0) {
      const invalidRefund = invalidCount * creditCost;
      await ExternalCreditBalance.refundCredits(req.wallet, invalidRefund);
      refundTotal += invalidRefund;
    }

    const updatedAccount = await ExternalCreditBalance.findByWallet(req.wallet);

    res.json({
      success: true,
      results,
      totalUrls: urls.length,
      successful: successCount,
      failed: failCount + invalidCount,
      creditsCharged: totalCost - refundTotal,
      creditsRefunded: refundTotal,
      remainingCredits: updatedAccount?.credits || 0
    });
  }
);

export default router;
