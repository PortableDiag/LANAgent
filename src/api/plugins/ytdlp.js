import { BasePlugin } from '../core/basePlugin.js';
import { logger } from '../../utils/logger.js';
import { fsRequestGet, isFlareSolverrAvailable, fsEnsureSession, fsDestroySession } from '../../utils/flareSolverr.js';
import {
  STORED_COOKIES_DIR,
  STORED_COOKIE_HOSTS,
  FLARESOLVERR_HOSTS,
  hostMatches,
  extractHost
} from '../../utils/ytdlpCookieJar.js';
import { exec } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import dns from 'dns';

const execAsync = promisify(exec);

// A channel/feed/playlist URL handed to the single-video path makes yt-dlp
// enumerate every item behind it — a bare "https://youtube.com" expands to the
// entire homepage feed and will download until the disk is full.
const BULK_URL_PATTERNS = [
  /^\/?$/,                                  // bare domain — the homepage feed
  /^\/@[^/]+\/?$/,                          // /@handle (channel root, not /@handle/video/123)
  /^\/(channel|c|user)\/[^/]+\/?$/,         // /channel/ID, /c/name, /user/name
  /^\/feed\//,                              // /feed/subscriptions, /feed/trending
  /^\/playlist\/?$/,                        // /playlist?list=...
  /^\/results\/?$/,                         // search results page
  /\/(videos|streams|shorts|playlists)\/?$/ // channel tab listings
];

// Cap for `playlist` when the caller doesn't specify one. maxItems used to
// default to 0, and the limit was only applied when maxItems > 0 — so the
// default call was unbounded and a channel URL would download indefinitely.
const DEFAULT_PLAYLIST_MAX_ITEMS = 50;

// True when the URL points at a collection rather than one media item.
function isBulkUrl(url) {
  let pathname;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return false; // not parseable — let yt-dlp reject it
  }
  return BULK_URL_PATTERNS.some((re) => re.test(pathname));
}

// Every download is named "<title> [<id>].<ext>". Named by title alone, two different videos with
// the same title shared one file: redgifs titles are tag lists ("Amateur Asian …" on 2026-09-30),
// so a second request was served the first video, or the file was swapped under a pending
// download link — possibly another customer's video. The id makes each file the video's own.
// `.150B` caps the title by bytes, so long titles stay under filesystem name limits.
const MEDIA_TEMPLATE = '%(title).150B [%(id)s].%(ext)s';

/**
 * What a failed download says to a person: the site's own reason in a line. The raw text is the whole yt-dlp
 * command with its cookie path, and the owner got that on Telegram when Rumble refused a video (2026-12-23).
 */
export function downloadErrorText(error, url) {
  const detail = `${error?.stderr || ''}\n${error?.message || ''}`;
  const site = extractHost(url) || 'the site';
  const line = (detail.match(/^ERROR: .+$/gm) || []).pop();
  if (/HTTP Error 403/i.test(detail)) return `${site} refused the download (403). It may work again later.`;
  if (line) {
    return line.replace(/^ERROR:\s*/, '').replace(/^\[[^\]]+\]\s*/, '').replace(/\s*\(caused by .*$/, '').slice(0, 300);
  }
  if (/^Command failed/i.test(error?.message || '')) return `the download from ${site} stopped before it finished`;
  return String(error?.message || 'unknown error').split('\n')[0].slice(0, 300);
}

/** The embed id a Rumble watch page plays, or null. */
export function rumbleEmbedId(url, html = '') {
  const own = String(url).match(/rumble\.com\/embed\/(?:[^./?#]+\.)?(v[a-z0-9]+)/i);
  if (own) return own[1];
  const m = String(html).match(/"embedUrl"\s*:\s*"https?:\\?\/\\?\/rumble\.com\\?\/embed\\?\/(v[a-z0-9]+)/i)
    || String(html).match(/Rumble\(\s*"play"\s*,\s*\{[^}]*?"video"\s*:\s*"(v[a-z0-9]+)"/i);
  return m ? m[1] : null;
}

/** Rumble's video details as the browser shows them → { id, title, stream } | { live: true } | null. */
export function rumbleStream(body, embedId, url = '') {
  const pre = String(body || '').match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
  const text = pre
    ? pre[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    : String(body || '');
  let info;
  try { info = JSON.parse(text); } catch { return null; }
  if (!info || typeof info !== 'object') return null;
  // Never another video than the one asked for
  const pageId = (u) => (String(u || '').match(/\/(v[a-z0-9]+)-/i) || [])[1];
  if (pageId(url) && pageId(info.l) && pageId(url) !== pageId(info.l)) return null;
  if (Number(info.live) > 0) return { live: true };
  const stream = info.ua?.hls?.auto?.url || info.u?.hls?.url;
  // This goes into a shell command: only a plain address on Rumble's own hosts
  if (!/^https:\/\/([\w-]+\.)*rumble\.(com|cloud)\/[\w./?=&%~-]+$/i.test(stream || '')) return null;
  const title = String(info.title || '').replace(/&#0?39;/g, "'").replace(/&quot;/g, '').replace(/&amp;/g, '&')
    .replace(/[\u0000-\u001f"`$\\!%/]/g, ' ').replace(/\s+/g, ' ').trim();
  return { id: embedId, title: Buffer.from(title).subarray(0, 150).toString('utf8').replace(/\uFFFD+$/, '') || 'Rumble video', stream };
}

/** "<title> [<id>].<ext>" → { title, id }; a name without an id gives { title: base, id: null }. */
export function splitMediaName(filePath) {
  if (!filePath) return { title: null, id: null };
  const base = path.basename(filePath, path.extname(filePath));
  const m = base.match(/^(.*) \[([^\[\]]+)\]$/);
  return m ? { title: m[1].trim() || null, id: m[2] } : { title: base, id: null };
}

// Sites where a link to a profile or feed (not one video) still downloads "something": its
// first item. Name those so the user knows they got the profile's video, not the one they saw.
const PROFILE_LINK_HOSTS = /(^|\.)(redgifs\.com|tiktok\.com|instagram\.com|x\.com|twitter\.com|youtube\.com)$/i;

/** A note when the downloaded video is not the one the link names (a profile/feed link). */
export function profileLinkNote(url, mediaId) {
  if (!mediaId) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!PROFILE_LINK_HOSTS.test(u.hostname)) return null;
  if (decodeURIComponent(u.href).toLowerCase().includes(String(mediaId).toLowerCase())) return null;
  return 'This link is a profile or page, not a single video, so its first video was downloaded. ' +
    'To get a specific video, open that video and copy its own link.';
}

export default class YtDlpPlugin extends BasePlugin {
  constructor(agent) {
    super(agent);
    this.name = 'ytdlp';
    this.version = '1.0.0';
    this.description = 'Download videos and audio from YouTube and other platforms using yt-dlp';
    // Base yt-dlp command with JS runtime for YouTube extraction
    this.ytdlpBase = 'yt-dlp --js-runtimes node';
    // YouTube player clients, tried in order. YouTube periodically breaks
    // whichever client serves non-token-gated media: `web_safari` worked
    // mid-2026, then began returning storyboard-only responses ("Only images
    // are available"); as of 2026-07 the plain `default` client returns the
    // full high-res formats and downloads cleanly (verified with a real 629 MB
    // pull on ALICE). We try them in order and fall back to the next on a
    // format/extraction failure, so a future YouTube flip self-heals without a
    // code change. Override via YTDLP_YOUTUBE_CLIENTS (comma-separated).
    this.youtubeClients = (process.env.YTDLP_YOUTUBE_CLIENTS || 'default,tv,web_safari,mweb')
      .split(',').map(s => s.trim()).filter(Boolean);
    // Browser fingerprints for --impersonate, tried in order on a 403. Cloudflare's acceptance
    // of a fingerprint drifts: chrome-131 was the one Rumble took, and on 2026-10-04 it was
    // refused about half the time (the same URL failed at 10:05 and worked at 10:08) while
    // chrome-133, chrome-136 and the curl-cffi default all passed. Pinning one target broke the
    // Telegram bot's automatic downloads whenever it drifted.
    this.impersonateTargets = (process.env.YTDLP_IMPERSONATE_TARGETS || 'chrome-136,chrome-133,chrome,chrome-131')
      .split(',').map(s => s.trim()).filter(Boolean);
    // Cloudflare also refuses at random: with one cookie, the same fingerprint passed and then
    // 403'd a second later. A refusal costs ~1 s, so the list is run up to this many times, with
    // a freshly solved cookie before each repeat.
    this.impersonatePasses = Math.max(1, Number(process.env.YTDLP_IMPERSONATE_PASSES) || 3);
    this.commands = [
      {
        command: 'download',
        description: 'Download video from YouTube or other URL — for saving video files, NOT for reading lyrics text',
        usage: 'download [url] [options]',
        offerAsService: true,
        examples: [
          'download this youtube video',
          'download video from youtube',
          'save this video as mp4',
          'download the music video for Bohemian Rhapsody',
          'grab this video and save it'
        ]
      },
      {
        command: 'info',
        description: 'Get video information without downloading',
        usage: 'info [url]',
        offerAsService: true
      },
      {
        command: 'search',
        description: 'Search YouTube for videos or songs by name — for FINDING and LOCATING songs or videos to watch or download, NOT for reading lyrics text',
        usage: 'search [query] [limit]',
        offerAsService: true,
        params: { query: 'The search query (song name, video title, keywords)', limit: 'Number of results to return (default 5)' },
        examples: [
          'find me the song Bohemian Rhapsody by Queen',
          'search youtube for Never Gonna Give You Up',
          'find a song called Hotel California',
          'search for the song Stairway to Heaven',
          'look up Somebody to Love by Jefferson Airplane',
          'find a music video for Blinding Lights',
          'search for a video about cooking',
          'youtube search for Rick Astley',
          'can you find me the song Shape of You',
          'look for the song Imagine by John Lennon'
        ]
      },
      {
        command: 'audio',
        description: 'Download audio/MP3 from YouTube — for DOWNLOADING and SENDING a song as an audio file, NOT for reading lyrics text',
        usage: 'audio [url or query]',
        offerAsService: true,
        examples: [
          'download mp3 from youtube',
          'download the song Bohemian Rhapsody as mp3',
          'send me the mp3 of Never Gonna Give You Up',
          'download Stairway to Heaven and send me the mp3',
          'get me the audio for Hotel California',
          'find the song Shape of You and send me the mp3',
          'grab the song and send it as mp3',
          'youtube to mp3',
          'download as mp3',
          'just the audio please'
        ]
      },
      {
        command: 'playlist',
        description: 'Download entire playlist',
        usage: 'playlist [url] [options]',
        offerAsService: true
      },
      {
        command: 'formats',
        description: 'List available formats for a video',
        usage: 'formats [url]',
        offerAsService: false
      },
      {
        command: 'transcribe',
        description: 'Get transcript/subtitles from a video URL',
        usage: 'transcribe [url] [options]',
        offerAsService: true,
        examples: [
          'transcribe this YouTube video',
          'get the transcript from this video',
          'what does this video say',
          'extract subtitles from YouTube',
          'transcribe https://youtube.com/watch?v=...',
          'get captions from this video',
          'video transcript please',
          'show me what they say in this video'
        ]
      },
      {
        command: 'update',
        description: 'Update yt-dlp to the latest version',
        usage: 'update',
        offerAsService: false,
        examples: [
          'update yt-dlp',
          'upgrade yt-dlp',
          'get the latest version of yt-dlp'
        ]
      },
      {
        command: 'version',
        description: 'Show current yt-dlp version',
        usage: 'version',
        offerAsService: false
      },
      {
        command: 'storage',
        description: 'Report downloads-directory disk usage vs the retention cap; pass prune=true to trim now',
        usage: 'storage [prune]',
        offerAsService: false,
        examples: [
          'how much disk are downloads using',
          'check downloads storage',
          'trim the downloads folder now'
        ]
      }
    ];
    
    // VPN/proxy support: when useVpn is true, routes traffic through ExpressVPN's SOCKS proxy
    // or a custom proxy URL. Set via config or per-request.
    this.config = {
      useVpn: false,          // When true, connect ExpressVPN before downloads
      proxy: null,            // Custom proxy URL (e.g., 'socks5://127.0.0.1:1080')
    };

    this.downloadDir = path.join(process.cwd(), 'downloads');
    this.ensureDownloadDirectory();

    // Download-directory retention. Without this the downloads dir grows
    // unbounded (8-12 GB videos, never cleaned) and eventually fills the disk —
    // which on the production box took mongod down for ~20h (it could no longer
    // write its log). We cap total size and optionally age, and trim
    // oldest-first. All env-driven; 0 disables a given limit.
    // Cap is a PERCENTAGE of the filesystem holding the downloads dir (drive
    // size differs per install, so an absolute GB cap doesn't port). The
    // absolute GB var remains as an optional override for instances that want a
    // fixed ceiling; when set (>0) it wins over the percentage.
    this.retention = {
      maxPct: Math.min(100, Math.max(0, parseFloat(process.env.YTDLP_MAX_DOWNLOAD_PCT ?? '15'))),
      maxBytesAbs: Math.max(0, parseFloat(process.env.YTDLP_MAX_DOWNLOAD_GB ?? '0')) * 1024 ** 3,
      maxAgeMs: Math.max(0, parseFloat(process.env.YTDLP_DOWNLOAD_RETENTION_DAYS ?? '0')) * 86400_000,
      intervalMs: Math.max(0, parseFloat(process.env.YTDLP_PRUNE_INTERVAL_HOURS ?? '6')) * 3600_000,
      // Never touch files modified within this grace window — protects
      // in-progress downloads and their .part files from the trim.
      graceMs: 15 * 60_000,
      // Trim down to this fraction of maxBytes so we don't re-trim on every
      // small download once we cross the cap (hysteresis).
      lowWaterFrac: 0.9,
    };
    this._pruneTimer = null;
    this._pruning = false;

    // In-flight de-dup: two concurrent requests for the same URL+format would
    // otherwise race yt-dlp on the same .part file and the second would fail
    // in 4-5 seconds with a 500. We coalesce them onto a single promise.
    this._inflight = new Map();
  }

  /**
   * Plugin lifecycle: schedule the periodic downloads-dir trim. The first sweep
   * is deferred (not run at construction/boot) so it never blocks the agent's boot
   * chain, and the interval is unref'd so it can't keep the process alive.
   */
  async initialize() {
    try {
      if (this.retention.intervalMs > 0 && !this._pruneTimer) {
        // First sweep a couple minutes after boot, then on the interval.
        setTimeout(() => this.pruneDownloads().catch(() => {}), 120_000).unref?.();
        this._pruneTimer = setInterval(
          () => this.pruneDownloads().catch(() => {}),
          this.retention.intervalMs
        );
        this._pruneTimer.unref?.();
        const cap = await this._effectiveMaxBytes().catch(() => 0);
        const how = this.retention.maxBytesAbs > 0
          ? `${(this.retention.maxBytesAbs / 1024 ** 3).toFixed(0)}GB (absolute)`
          : `${this.retention.maxPct}% of disk`;
        logger.info(
          `[ytdlp] downloads retention active: cap=${how}` +
          `${cap ? ` ≈ ${(cap / 1024 ** 3).toFixed(0)}GB` : ''}` +
          `${this.retention.maxAgeMs ? `, maxAge=${(this.retention.maxAgeMs / 86400_000).toFixed(0)}d` : ''}` +
          `, sweep every ${(this.retention.intervalMs / 3600_000).toFixed(0)}h`
        );
      }
    } catch (e) {
      logger.error('[ytdlp] failed to schedule downloads retention:', e?.message || e);
    }
  }

  /**
   * Resolve the effective downloads-size cap in bytes. Percentage of the
   * filesystem total by default (ports across installs with different drive
   * sizes); an explicit YTDLP_MAX_DOWNLOAD_GB overrides it. Returns 0 (no cap)
   * if neither is configured or the disk size can't be read.
   */
  async _effectiveMaxBytes() {
    if (this.retention.maxBytesAbs > 0) return this.retention.maxBytesAbs;
    if (this.retention.maxPct > 0) {
      try {
        const st = await fs.statfs(this.downloadDir);
        const total = st.blocks * st.bsize;
        if (total > 0) return total * (this.retention.maxPct / 100);
      } catch (e) {
        logger.warn('[ytdlp] statfs failed, downloads size cap disabled this run:', e?.message || e);
      }
    }
    return 0;
  }

  async cleanup() {
    if (this._pruneTimer) {
      clearInterval(this._pruneTimer);
      this._pruneTimer = null;
    }
  }

  /**
   * Recursively list regular files under the downloads dir with size + mtime.
   * Skips the yt-dlp download archive (small, must persist for de-dup).
   */
  async _collectDownloadFiles() {
    const out = [];
    const walk = async (dir) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          await walk(full);
        } else if (ent.isFile()) {
          if (ent.name === 'archive.txt') continue;
          try {
            const st = await fs.stat(full);
            out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
          } catch { /* file vanished mid-walk; ignore */ }
        }
      }
    };
    await walk(this.downloadDir);
    return out;
  }

  /**
   * Trim the downloads directory back under its size/age caps, oldest-first.
   * Safe to call concurrently (guards with _pruning) and never throws.
   * @returns {Promise<{freedBytes:number, removed:number, totalBytes:number}>}
   */
  async pruneDownloads() {
    if (this._pruning) return { freedBytes: 0, removed: 0, totalBytes: 0, skipped: 'in-progress' };
    this._pruning = true;
    let freedBytes = 0, removed = 0;
    try {
      const { maxAgeMs, graceMs, lowWaterFrac } = this.retention;
      const maxBytes = await this._effectiveMaxBytes();
      const now = Date.now();
      let files = await this._collectDownloadFiles();
      let totalBytes = files.reduce((s, f) => s + f.size, 0);
      const startBytes = totalBytes;

      const remove = async (f) => {
        try {
          await fs.unlink(f.path);
          freedBytes += f.size;
          totalBytes -= f.size;
          removed++;
        } catch { /* already gone */ }
      };

      // Files inside the grace window are off-limits (in-progress downloads).
      const eligible = files.filter((f) => now - f.mtimeMs > graceMs);

      // 1) Age cap: drop anything older than maxAge.
      if (maxAgeMs > 0) {
        for (const f of eligible) {
          if (now - f.mtimeMs > maxAgeMs) await remove(f);
        }
      }

      // 2) Size cap: if still over, delete oldest-first down to the low-water mark.
      if (maxBytes > 0 && totalBytes > maxBytes) {
        const target = maxBytes * lowWaterFrac;
        const remaining = eligible
          .filter((f) => f.size > 0)
          .sort((a, b) => a.mtimeMs - b.mtimeMs); // oldest first
        for (const f of remaining) {
          if (totalBytes <= target) break;
          await remove(f);
        }
      }

      // Remove directories left empty by the trim (keep the root).
      await this._removeEmptyDirs(this.downloadDir);

      if (removed > 0) {
        logger.info(
          `[ytdlp] downloads trim: removed ${removed} file(s), freed ` +
          `${(freedBytes / 1024 ** 3).toFixed(1)}GB ` +
          `(${(startBytes / 1024 ** 3).toFixed(1)}GB → ${(totalBytes / 1024 ** 3).toFixed(1)}GB)`
        );
      }
      return { freedBytes, removed, totalBytes };
    } catch (e) {
      logger.error('[ytdlp] downloads trim failed:', e?.message || e);
      return { freedBytes, removed, totalBytes: 0, error: e?.message || String(e) };
    } finally {
      this._pruning = false;
    }
  }

  async _removeEmptyDirs(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        const sub = path.join(dir, ent.name);
        await this._removeEmptyDirs(sub);
        try {
          const rest = await fs.readdir(sub);
          if (rest.length === 0) await fs.rmdir(sub);
        } catch { /* ignore */ }
      }
    }
  }

  /**
   * Report downloads-dir usage vs the configured cap. With prune=true, runs a
   * trim first and reports what was freed.
   */
  async getStorageStatus(data = {}) {
    try {
      const wantPrune = data.prune === true || data.prune === 'true' || data.action === 'prune';
      let pruneResult = null;
      if (wantPrune) pruneResult = await this.pruneDownloads();

      const files = await this._collectDownloadFiles();
      const totalBytes = files.reduce((s, f) => s + f.size, 0);
      const { maxPct, maxBytesAbs, maxAgeMs, intervalMs } = this.retention;
      const maxBytes = await this._effectiveMaxBytes();
      const gb = (b) => +(b / 1024 ** 3).toFixed(2);
      return {
        success: true,
        storage: {
          path: this.downloadDir,
          usedGB: gb(totalBytes),
          capGB: maxBytes ? gb(maxBytes) : null,
          capMode: maxBytesAbs > 0 ? 'absolute' : (maxPct > 0 ? `${maxPct}% of disk` : 'none'),
          percentOfCap: maxBytes ? Math.round((totalBytes / maxBytes) * 100) : null,
          fileCount: files.length,
          retentionDays: maxAgeMs ? maxAgeMs / 86400_000 : null,
          sweepHours: intervalMs ? intervalMs / 3600_000 : null,
        },
        ...(pruneResult ? { pruned: {
          removed: pruneResult.removed,
          freedGB: gb(pruneResult.freedBytes),
        } } : {}),
      };
    } catch (e) {
      return { success: false, error: e?.message || String(e) };
    }
  }

  async ensureDownloadDirectory() {
    try {
      await fs.mkdir(this.downloadDir, { recursive: true });
    } catch (error) {
      logger.error('Failed to create download directory:', error);
    }
  }

  /**
   * Sanitize a filename by replacing spaces and problematic characters with underscores.
   * Renames the file on disk and returns the new path.
   */
  async sanitizeDownloadedFile(filePath) {
    if (!filePath) return filePath;
    try {
      const dir = path.dirname(filePath);
      const ext = path.extname(filePath);
      const base = path.basename(filePath, ext);
      // Replace spaces, parentheses, brackets, and other URL-problematic chars with underscores
      // Then collapse multiple underscores and trim trailing ones
      const sanitized = base
        .replace(/[\s]+/g, '_')
        .replace(/[()[\]{}&$#@!%^+~`=,;'"]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '');
      const newName = sanitized + ext;
      if (newName !== path.basename(filePath)) {
        const newPath = path.join(dir, newName);
        await fs.rename(filePath, newPath);
        logger.info(`Sanitized filename: "${path.basename(filePath)}" -> "${newName}"`);
        return newPath;
      }
      return filePath;
    } catch (error) {
      logger.warn(`Failed to sanitize filename, keeping original: ${error.message}`);
      return filePath;
    }
  }

  // When the agent's AI parameter extraction returns nothing (e.g. provider
  // returned empty content, JSON parse failed), the plugin is invoked with
  // only `_context.originalInput` carrying the user's natural-language input.
  // Recover obvious params from it so we don't bail with "URL or search query
  // required" when the URL is sitting right there in the user's message.
  _recoverParamsFromContext(data) {
    const originalInput = data?._context?.originalInput;
    if (!originalInput || typeof originalInput !== 'string') return data;

    if (!data.url) {
      const urlMatch = originalInput.match(/https?:\/\/[^\s<>"'`]+/);
      if (urlMatch) {
        data.url = urlMatch[0];
        logger.info(`Recovered URL from originalInput: ${data.url}`);
      }
    }

    if (!data.format) {
      // Explicit format mention disambiguates video vs audio intent — e.g. user
      // says "send me this as an mp4" but vector-intent matched audio.
      const fmtMatch = originalInput.match(/\b(mp4|webm|mkv|mov|avi|flv|mp3|m4a|aac|flac|opus|wav)\b/i);
      if (fmtMatch) {
        data.format = fmtMatch[1].toLowerCase();
        logger.info(`Recovered format from originalInput: ${data.format}`);
      }
    }

    return data;
  }

  /**
   * Characters that let a value break out of a shell command.
   *
   * Every command in this plugin is built by string interpolation and run through a
   * shell (`promisify(exec)`), and double quotes do not stop command substitution:
   *
   *     yt-dlp -F "https://youtube.com/watch?v=a"$(id)""
   *
   * That URL parses cleanly with `new URL()` and reports hostname `youtube.com`, so
   * every host check upstream passes it. `-f ${format}` is not even quoted.
   *
   * The values are reachable from customer-facing routes (external/routes/social.js
   * /probe, /download, /preview and the youtube routes), so this is an input boundary,
   * not a nicety. Rejecting is used rather than escaping because it is a single choke
   * point that cannot be undone by a later edit to any one of the ten command builders:
   * a legitimate media URL never carries these unencoded — they percent-encode.
   */
  static SHELL_METACHARACTERS = /[`$;|&<>\n\r\\"']/;

  /**
   * Reject any user-supplied value that could escape the shell command it is
   * interpolated into. Applied once, at the only entry point every action goes through.
   */
  _rejectShellUnsafe(data) {
    for (const field of ['url', 'format', 'quality', 'query', 'output', 'audioFormat']) {
      const value = data[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string') continue;
      // A url is always interpolated inside double quotes, where a query separator is inert, and
      // refusing it refused every "watch?v=x&t=30s". Only "&name=" is exempt: "&&" stays refused.
      const checked = field === 'url' ? value.replace(/&(?=[\w.%-]+=)/g, '') : value;
      if (YtDlpPlugin.SHELL_METACHARACTERS.test(checked)) {
        logger.warn(`[ytdlp] Refusing ${field} containing shell metacharacters`);
        return `Invalid ${field}: contains characters that are not allowed`;
      }
    }
    return null;
  }

  async execute(params) {
    const { action, ...data } = params;
    this._recoverParamsFromContext(data);

    // Input boundary — see _rejectShellUnsafe. Checked after param recovery so a value
    // restored from context is covered too.
    const unsafe = this._rejectShellUnsafe(data);
    if (unsafe) {
      return { success: false, error: unsafe };
    }

    try {
      switch(action) {
        case 'download':
          return await this.downloadMedia(data);
          
        case 'info':
          return await this.getVideoInfo(data);
          
        case 'search':
          return await this.searchVideos(data);
          
        case 'playlist':
          return await this.downloadPlaylist(data);
          
        case 'formats':
          return await this.listFormats(data);
          
        case 'audio':
          return await this.downloadAudio(data);
          
        case 'thumbnail':
          return await this.downloadThumbnail(data);

        case 'transcribe':
          return await this.transcribeVideo(data);

        case 'update':
          return await this.updateYtDlp();

        case 'version':
          return await this.getVersion();

        case 'storage':
          return await this.getStorageStatus(data);

        default:
          return {
            success: false,
            error: 'Unknown action. Use: download, info, search, playlist, formats, audio, thumbnail, transcribe, update, version'
          };
      }
    } catch (error) {
      logger.error('YtDlp plugin error:', error);
      return { success: false, error: error.message };
    }
  }

  async downloadMedia(data) {
    let { url, format = 'best', quality = 'best', subtitles = false, output } = data;

    // Asked for in conversation: 720p unless the words name a quality. "Send me this as an mp4" fetched the source file
    // of a long episode, 13.8 GB, and the owner got links nobody can open on a phone (2026-12-23). Callers without the
    // owner's words (paid jobs, a set quality) keep what they ask for.
    const words = data._context?.originalInput;
    if (typeof words === 'string' && words) {
      const { namedVideoQuality, CHAT_VIDEO_QUALITY } = await import('../../services/standingOrders.js');
      quality = namedVideoQuality(words) || (/^(?:\d{3,4}p|worst)$/.test(quality) ? quality : CHAT_VIDEO_QUALITY);
    }

    // If no URL but a search query is provided, search YouTube first and use the top result
    if (!url && data.query) {
      const searchResult = await this.searchVideos({ query: data.query, limit: 1 });
      if (searchResult.success && searchResult.videos && searchResult.videos.length > 0) {
        url = searchResult.videos[0].url;
        logger.info(`Auto-searched for "${data.query}", using: ${searchResult.videos[0].title} (${url})`);
      } else {
        return { success: false, error: `No videos found for: ${data.query}` };
      }
    }

    if (!url) {
      return { success: false, error: 'URL or search query required' };
    }

    if (isBulkUrl(url)) {
      // One video asked for, a channel given: that is its newest one ("send me the latest episode from <channel>").
      // Refusing it left the request with nothing to run (2026-12-17). Never the whole channel from this path.
      const latest = await this._latestInListing(url, data);
      if (!latest) {
        logger.warn(`[ytdlp] No single video found on the listing: ${url}`);
        return {
          success: false,
          error: `"${url}" points at a channel or feed, and its newest video could not be read. ` +
                 `Use the "playlist" command (with maxItems) to download a collection.`
        };
      }
      logger.info(`[ytdlp] ${url} is a listing; taking its newest video: ${latest}`);
      url = latest;
    }

    const dedupKey = `video|${url}|${format}|${quality}|${subtitles ? 1 : 0}|${output || ''}`;
    if (this._inflight.has(dedupKey)) {
      logger.info(`[ytdlp] Joining in-flight video download for: ${url}`);
      return this._inflight.get(dedupKey);
    }
    const promise = this._runVideoDownload({ url, format, quality, subtitles, output, data });
    this._inflight.set(dedupKey, promise);
    try { return await promise; } finally { this._inflight.delete(dedupKey); }
  }

  async _runVideoDownload({ url, format, quality, subtitles, output, data }) {
    await this._ensureVpn();

    // Resolve any cookie context (Cloudflare bypass or stored cookies) for
    // hosts that need it. Cleanup runs in the finally below.
    let cookieCtx = null;
    try {
      cookieCtx = await this._getCookieContext(url);
    } catch (e) {
      return { success: false, error: e.message };
    }
    if (cookieCtx) {
      data._cookieFile = cookieCtx.cookieFile;
      data._cookieUserAgent = cookieCtx.userAgent;
    }

    // Build the yt-dlp command for a given attempt. The base command carries
    // the per-attempt YouTube client (data._ytClient); everything after it is
    // client-independent.
    let direct = null; // Rumble's own stream, read through the solver
    let directTried = false;
    const buildCommand = () => {
      let command = direct ? this._directBase(data) : this._buildBaseCommand({ ...data, url });

      // Format selection
      if (quality === 'best') {
        command += ` -f "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best"`;
      } else if (quality === 'worst') {
        command += ` -f worst`;
      } else if (quality.includes('p')) {
        // Specific resolution like 720p, 1080p
        // "/best" last: a site with nothing at or under that height still downloads something.
        const h = `[height<=${quality.replace('p', '')}]`;
        // mp4 first: it is what phones and Telegram play; without it a capped download came out as mkv.
        command += /^(?:webm|mkv)$/.test(format)
          ? ` -f "bestvideo${h}+bestaudio/best${h}/best"`
          : ` -f "bestvideo${h}[ext=mp4]+bestaudio[ext=m4a]/best${h}[ext=mp4]/bestvideo${h}+bestaudio/best${h}/best" --merge-output-format "mp4/mkv"`;
      } else if (format) {
        command += ` -f ${format}`;
      }

      // Output template
      const outputTemplate = output || (direct ? `${direct.title} [${direct.id}].%(ext)s` : MEDIA_TEMPLATE);
      command += ` -o "${path.join(this.downloadDir, outputTemplate)}"`;

      // Add subtitles if requested
      if (subtitles) {
        command += ` --write-subs --sub-langs "en.*,es.*"`;
      }

      // Backstop for anything isBulkUrl() misses: never let the single-video path
      // expand into a playlist. --playlist-items caps the item count without the
      // non-zero exit --max-downloads would give us on every successful download.
      command += ` --no-playlist --playlist-items 1`;
      command += this._downloadGuards();

      // Add URL
      command += ` "${direct ? direct.stream : url}"`;

      // Progress output
      command += ` --newline`;
      return command;
    };

    // On YouTube, rotate through the configured player clients on a
    // format/extraction failure (YouTube breaks whichever client currently
    // serves clean media). Other sites make a single attempt.
    const isYouTube = /(?:youtube\.com|youtu\.be)\//i.test(url);
    // Sites behind an anti-bot wall rotate the browser fingerprint the same way.
    const impersonating = !isYouTube && this.impersonateTargets.length > 1 &&
      (this._needsImpersonate(url) || (data._cookieFile && this._needsFlareSolverr(url)));
    const clients = isYouTube && this.youtubeClients.length ? this.youtubeClients
      : impersonating ? Array.from({ length: this.impersonatePasses }, () => this.impersonateTargets).flat() : [null];

    try {
      for (let i = 0; i < clients.length; i++) {
        if (clients[i]) {
          if (isYouTube) data._ytClient = clients[i];
          else data._impersonate = clients[i];
        }
        // A new pass through the fingerprints starts with a freshly solved Cloudflare cookie.
        if (impersonating && i > 0 && i % this.impersonateTargets.length === 0 && this._needsFlareSolverr(url)) {
          const fresh = await this._getCookieContext(url).catch(err => { logger.warn(`[ytdlp] re-solving the Cloudflare cookie failed: ${err.message}`); return null; });
          if (fresh) {
            if (cookieCtx?.cleanup) await cookieCtx.cleanup();
            cookieCtx = fresh;
            data._cookieFile = fresh.cookieFile;
            data._cookieUserAgent = fresh.userAgent;
          }
        }
        const command = buildCommand();

        try {
          logger.info(`Downloading media: ${command}`);

          // Use execAsync to capture all output
          const { stdout, stderr } = await this._execRidingOutages(this._bounded(command), url, { maxBuffer: 50 * 1024 * 1024 });
          const outText = stdout + '\n' + stderr;
          if (YtDlpPlugin.wasLiveSkipped(outText)) {
            logger.info(`[ytdlp] ${url} is a live broadcast — not downloading`);
            return YtDlpPlugin.liveResult();
          }

          // Extract filename from output - check multiple patterns:
          // 1. Merged file: [Merger] Merging formats into "path/file.mp4"
          // 2. Direct download: [download] Destination: path/file.mp4
          // 3. Already exists: [download] path/file.mp4 has already been downloaded
          let downloadedFile = null;

          // Check for merged file (most common for video+audio)
          const mergerMatch = outText.match(/\[Merger\] Merging formats into "?([^"\n]+)"?/);
          if (mergerMatch) {
            downloadedFile = mergerMatch[1].trim();
          }

          // Check for direct download destination
          if (!downloadedFile) {
            const destMatch = outText.match(/\[download\] Destination: (.+)/);
            if (destMatch) {
              downloadedFile = destMatch[1].trim();
            }
          }

          // Check for already downloaded file
          if (!downloadedFile) {
            const alreadyMatch = outText.match(/\[download\] (.+\.(?:mp4|mkv|webm|avi|mov)) has already been downloaded/);
            if (alreadyMatch) {
              downloadedFile = alreadyMatch[1].trim();
            }
          }

          // Extract progress
          let lastProgress = '100%';
          const progressMatch = outText.match(/(\d+\.?\d*)%/g);
          if (progressMatch && progressMatch.length > 0) {
            lastProgress = progressMatch[progressMatch.length - 1];
          }

          logger.info(`Video download - extracted file path: ${downloadedFile || 'none'}`);
          const media = splitMediaName(downloadedFile);

          // Sanitize filename (replace spaces/special chars with underscores)
          downloadedFile = await this.sanitizeDownloadedFile(downloadedFile);

          // Get file info
          let fileInfo = null;
          if (downloadedFile) {
            try {
              const stats = await fs.stat(downloadedFile);
              fileInfo = {
                path: downloadedFile,
                size: this.formatFileSize(stats.size),
                filename: path.basename(downloadedFile)
              };
            } catch (e) {
              logger.warn('Could not get file stats:', e);
            }
          }

          // yt-dlp can finish without saving anything: a Telegram post whose video is shown only inside the app
          // ("Please open Telegram to view this post") came back "Video downloaded successfully" with no file, and
          // the paid site charged for it and said Ready with no link (2026-11-10). No file is a failure.
          if (!fileInfo) {
            const tg = /(^|\/\/)(t\.me|telegram\.me)\//i.test(url);
            return {
              success: false,
              noFile: true,
              error: tg
                ? 'Telegram does not show this post\'s video on the web (it says "Please open Telegram to view this post"), so there is no file to download.'
                : 'The link gave no video or audio file to download.'
            };
          }

          // The title as yt-dlp gave it (without the [id] the filename carries)
          const title = fileInfo ? media.title : null;

          if (isYouTube && clients[i] && clients[i] !== this.youtubeClients[0]) {
            logger.info(`[ytdlp] YouTube download succeeded on fallback client "${clients[i]}" for ${url}`);
          }
          if (direct) {
            logger.info(`[ytdlp] download succeeded from Rumble's stream read through the solver for ${url}`);
          } else if (impersonating && i > 0) {
            logger.info(`[ytdlp] download succeeded with fingerprint "${clients[i]}" for ${url}`);
          }

          return {
            success: true,
            result: title || `Video downloaded successfully`,
            title,
            mediaId: media.id,
            note: profileLinkNote(url, media.id),
            file: fileInfo,
            progress: lastProgress,
            command: command
          };

        } catch (error) {
          const detail = `${error.stderr || ''}\n${error.message || ''}`;
          if (YtDlpPlugin.wasLiveSkipped(`${error.stdout || ''}\n${detail}`)) return YtDlpPlugin.liveResult();
          // A stopped download (time limit, kill, restart) is not a client problem: retrying it
          // on the next player client just starts the same download again.
          const stopped = YtDlpPlugin.wasStopped(error);
          const recoverable = !stopped && /Requested format is not available|Only images are available|player.?client|Failed to extract|nsig|unable to download video data|HTTP Error 403/i.test(detail);

          // Try the next client before giving up on YouTube.
          if (isYouTube && recoverable && i < clients.length - 1) {
            logger.warn(`[ytdlp] YouTube client "${clients[i]}" failed for ${url} (${(error.message || '').slice(0, 120)}); falling back to "${clients[i + 1]}"`);
            continue;
          }
          // Rumble began refusing every fingerprint on its video details while the solver's browser still read them
          // (2026-12-23): take the stream address from there, and go back to the fingerprints if that fails too.
          if (direct && !stopped && i < clients.length - 1) {
            logger.warn(`[ytdlp] Rumble's stream failed for ${url} (${downloadErrorText(error, url)}); trying "${clients[i + 1]}"`);
            direct = null;
            continue;
          }
          if (!directTried && !stopped && /HTTP Error 403/i.test(detail) && i < clients.length - 1 && this._isRumble(url)) {
            directTried = true;
            direct = await this._rumbleDirect(url);
            if (direct?.live) return YtDlpPlugin.liveResult();
            if (direct) {
              logger.warn(`[ytdlp] ${url} refused (403); using Rumble's stream read through the solver`);
              continue;
            }
          }
          if (impersonating && /HTTP Error 403/i.test(detail) && !stopped && i < clients.length - 1) {
            logger.warn(`[ytdlp] fingerprint "${clients[i]}" refused (403) for ${url}; trying "${clients[i + 1]}"`);
            continue;
          }

          // Log full stderr so future failures aren't invisible — the route's
          // responseSanitizer strips internal paths from the API response, and
          // the previous version of this catch never wrote anything to disk.
          logger.error(`[ytdlp] Video download failed for ${url}: ${error.message}`, {
            stderr: (error.stderr || '').toString().slice(-2000),
            stdout: (error.stdout || '').toString().slice(-500),
            code: error.code,
            client: clients[i] || 'n/a'
          });
          return {
            success: false,
            error: `Download failed: ${downloadErrorText(error, url)}`,
            stderr: error.stderr || error.message
          };
        }
      }
    } finally {
      if (cookieCtx?.cleanup) await cookieCtx.cleanup();
      // Keep the downloads dir under its cap right after a new (big) file lands,
      // without blocking the response.
      this.pruneDownloads().catch(() => {});
    }
  }

  async getVideoInfo(data) {
    const { url } = data;

    if (!url) {
      return { success: false, error: 'URL required' };
    }
    // -j on a channel or feed prints every item behind it.
    if (isBulkUrl(url)) {
      return { success: false, error: `"${url}" points at a channel or feed, not a single video.` };
    }

    let cookieCtx = null;
    try {
      cookieCtx = await this._getCookieContext(url);
    } catch (e) {
      return { success: false, error: e.message };
    }
    const enrichedData = cookieCtx
      ? { ...data, url, _cookieFile: cookieCtx.cookieFile, _cookieUserAgent: cookieCtx.userAgent }
      : { ...data, url };
    // --no-playlist: a watch URL with &list= would print one JSON per item and fail to parse.
    const command = `${this._buildBaseCommand(enrichedData)} --no-playlist -j "${url}"`;

    try {
      logger.info(`Getting video info: ${command}`);
      // A video's JSON ran 625 KB on 2026-11-04; captions can take it past exec's 1 MB default.
      const { stdout } = await execAsync(command, { maxBuffer: 20 * 1024 * 1024, timeout: 90000 });
      
      const info = JSON.parse(stdout);
      
      // Format the info into a readable format
      const formattedInfo = {
        title: info.title,
        channel: info.channel || info.uploader,
        duration: this.formatDuration(info.duration),
        views: info.view_count ? info.view_count.toLocaleString() : 'N/A',
        likes: info.like_count ? info.like_count.toLocaleString() : 'N/A',
        uploadDate: info.upload_date ? this.formatDate(info.upload_date) : 'N/A',
        description: info.description ? info.description.substring(0, 200) + '...' : 'N/A',
        thumbnail: info.thumbnail,
        formats: info.formats ? info.formats.length : 0,
        url: info.webpage_url || url
      };
      
      return {
        success: true,
        result: this.formatVideoInfo(formattedInfo),
        data: formattedInfo,
        raw: info
      };

    } catch (error) {
      return {
        success: false,
        error: `Failed to get video info: ${error.message}`
      };
    } finally {
      if (cookieCtx?.cleanup) await cookieCtx.cleanup();
    }
  }

  async searchVideos(data) {
    const { query, limit = 5 } = data;
    
    if (!query) {
      return { success: false, error: 'Search query required' };
    }
    
    // yt-dlp search syntax
    const searchUrl = `ytsearch${limit}:${query}`;
    const command = `${this._buildBaseCommand(data)} -j --flat-playlist "${searchUrl}"`;

    try {
      logger.info(`Searching videos: ${command}`);
      const { stdout } = await execAsync(command);
      
      // Parse each line as JSON (yt-dlp outputs one JSON object per line)
      const videos = stdout.trim().split('\n').map(line => {
        try {
          const video = JSON.parse(line);
          return {
            title: video.title,
            channel: video.channel || video.uploader,
            duration: video.duration ? this.formatDuration(video.duration) : 'N/A',
            url: video.url || `https://www.youtube.com/watch?v=${video.id}`,
            id: video.id,
            views: video.view_count ? video.view_count.toLocaleString() : 'N/A'
          };
        } catch (e) {
          return null;
        }
      }).filter(v => v !== null);
      
      return {
        success: true,
        result: `Found ${videos.length} videos`,
        videos: videos,
        query: query
      };
      
    } catch (error) {
      return {
        success: false,
        error: `Search failed: ${error.message}`
      };
    }
  }

  /** A channel, playlist or feed address rather than one video. */
  isListing(url) { return isBulkUrl(url); }

  /** The newest video's own URL on a channel or feed page, or null. Lists one item; downloads nothing. */
  async _latestInListing(url, data = {}) {
    let cookieCtx = null;
    try { cookieCtx = await this._getCookieContext(url); } catch { return null; }
    const enriched = cookieCtx
      ? { ...data, url, _cookieFile: cookieCtx.cookieFile, _cookieUserAgent: cookieCtx.userAgent }
      : { ...data, url };
    const targets = enriched._cookieFile || this._needsImpersonate(url) ? this.impersonateTargets : [null];
    for (const target of targets) {
      const command = `${this._buildBaseCommand(target ? { ...enriched, _impersonate: target } : enriched)} ` +
        `--flat-playlist --playlist-items 1 --print "%(webpage_url,url)s" "${url}"`;
      try {
        const { stdout } = await execAsync(command, { maxBuffer: 4 * 1024 * 1024, timeout: 120000 });
        const found = String(stdout).split('\n').map(l => l.trim()).find(l => /^https?:\/\//.test(l));
        if (found && !isBulkUrl(found)) return found;
        return null;
      } catch (error) {
        if (!/Impersonate target|HTTP Error 403|Forbidden/i.test(`${error.message} ${error.stderr || ''}`)) return null;
        logger.warn(`[ytdlp] listing: ${target || 'plain'} refused, trying the next disguise`);
      }
    }
    return null;
  }

  async downloadPlaylist(data) {
    const { url, format = 'best', maxItems = 0, reverse = false } = data;

    if (!url) {
      return { success: false, error: 'Playlist URL required' };
    }

    // 0/negative used to mean "unlimited" and was the default — clamp to a real
    // cap. An unbounded channel download is never what an unspecified call meant.
    const itemCap = maxItems > 0 ? maxItems : DEFAULT_PLAYLIST_MAX_ITEMS;

    await this._ensureVpn();

    // A Cloudflare-gated site (Rumble) answers 403 to a channel listing without the solved cookies the
    // single-video path already uses. 2026-12-17: "the latest episode from <rumble channel>" failed here in a second.
    let cookieCtx = null;
    try {
      cookieCtx = await this._getCookieContext(url);
    } catch (e) {
      return { success: false, error: e.message };
    }
    const enriched = cookieCtx
      ? { ...data, url, _cookieFile: cookieCtx.cookieFile, _cookieUserAgent: cookieCtx.userAgent }
      : data;

    const commandFor = (target) => {
    let command = `${this._buildBaseCommand(target ? { ...enriched, _impersonate: target } : enriched)} -f ${format}`;

    // Output template for playlists
    command += ` -o "${path.join(this.downloadDir, '%(playlist)s/%(playlist_index)s - %(title).120B [%(id)s].%(ext)s')}"`;
    
    // Limit number of items
    command += ` --playlist-items 1-${itemCap}`;

    // Reverse playlist order
    if (reverse) {
      command += ` --playlist-reverse`;
    }
    
    // Archive file to track downloaded videos
    command += ` --download-archive "${path.join(this.downloadDir, 'archive.txt')}"`;
    
    command += ` "${url}"`;
    return command;
    };

    // The first disguise is not always one this yt-dlp build has ("Impersonate target chrome-136 is not available"),
    // and a gated site may refuse one and take the next: try each before giving up, as the single-video path does.
    const targets = enriched._cookieFile || this._needsImpersonate(url) ? this.impersonateTargets : [null];
    let command = '';
    let lastError = null;
    try {
      for (const target of targets) {
        command = commandFor(target);
        try {
          logger.info(`Downloading playlist: ${command}`);
          const { stdout, stderr } = await execAsync(command, { maxBuffer: 10 * 1024 * 1024 });
      
          // Parse output to count downloads
          const out = `${stdout}\n${stderr}`;
          const downloadCount = (out.match(/\[download\] Downloading (?:video|item)/g) || []).length;
          // The files this run wrote or already had, so the caller can send one without searching the folder.
          const files = [...new Set([...out.matchAll(/\[(?:download|Merger)\] (?:Destination: |Merging formats into ")?(\/[^"\n]+?\.(?:mp4|mkv|webm|mov|m4a|mp3))(?:"| has already been downloaded)?$/gm)].map(m => m[1]))];
      
          return {
            success: true,
            result: `Playlist download completed. Downloaded ${downloadCount} videos`,
            files,
            location: path.join(this.downloadDir),
            command: command
          };
        } catch (error) {
          lastError = error;
          if (!/Impersonate target|HTTP Error 403|Forbidden/i.test(`${error.message} ${error.stderr || ''}`)) break;
          logger.warn(`[ytdlp] playlist: ${target || 'plain'} refused, trying the next disguise`);
        }
      }
      return {
        success: false,
        error: `Playlist download failed: ${lastError?.message}`,
        stderr: lastError?.stderr
      };
    } finally {
      // Playlists land many files at once — trim back to cap when done.
      this.pruneDownloads().catch(() => {});
    }
  }

  async listFormats(data) {
    const { url } = data;
    
    if (!url) {
      return { success: false, error: 'URL required' };
    }
    
    const command = `${this._buildBaseCommand(data)} -F "${url}"`;

    try {
      logger.info(`Listing formats: ${command}`);
      const { stdout } = await execAsync(command);
      
      // Parse the format table
      const lines = stdout.split('\n');
      const formats = [];
      let startParsing = false;
      
      lines.forEach(line => {
        if (line.includes('ID  EXT')) {
          startParsing = true;
          return;
        }
        
        if (startParsing && line.trim()) {
          // Parse format line
          const match = line.match(/^(\S+)\s+(\S+)\s+(.+?)(?:\s+(\d+k))?\s+(.+)$/);
          if (match) {
            formats.push({
              id: match[1],
              ext: match[2],
              resolution: match[3].trim(),
              filesize: match[4] || 'N/A',
              note: match[5].trim()
            });
          }
        }
      });
      
      // Group by quality
      const videoFormats = formats.filter(f => f.note.includes('video') || f.resolution.includes('x'));
      const audioFormats = formats.filter(f => f.note.includes('audio only'));
      
      return {
        success: true,
        result: `Found ${formats.length} formats (${videoFormats.length} video, ${audioFormats.length} audio)`,
        formats: {
          video: videoFormats,
          audio: audioFormats,
          all: formats
        },
        raw: stdout
      };
      
    } catch (error) {
      return {
        success: false,
        error: `Failed to list formats: ${error.message}`
      };
    }
  }

  async downloadAudio(data) {
    const validAudioFormats = ['mp3', 'm4a', 'aac', 'flac', 'opus', 'vorbis', 'wav', 'best'];
    const videoFormats = ['mp4', 'mkv', 'webm', 'avi', 'mov', 'flv'];
    let { url, format = 'mp3', quality = 'best', output } = data;

    // If a video format was requested, redirect to video download instead
    if (videoFormats.includes(format)) {
      logger.info(`Audio handler received video format "${format}", redirecting to video download`);
      return this.downloadMedia(data);
    }

    // Normalize invalid audio formats to mp3
    if (!validAudioFormats.includes(format)) {
      const original = format;
      format = 'mp3';
      logger.info(`Audio format "${original}" is not valid for yt-dlp, using "${format}" instead`);
    }

    // If no URL but a search query is provided, search YouTube first and use the top result
    if (!url && data.query) {
      const searchResult = await this.searchVideos({ query: data.query, limit: 1 });
      if (searchResult.success && searchResult.videos && searchResult.videos.length > 0) {
        url = searchResult.videos[0].url;
        logger.info(`Auto-searched for "${data.query}", using: ${searchResult.videos[0].title} (${url})`);
      } else {
        return { success: false, error: `No videos found for: ${data.query}` };
      }
    }

    if (!url) {
      return { success: false, error: 'URL or search query required' };
    }

    const dedupKey = `audio|${url}|${format}|${quality}|${output || ''}`;
    if (this._inflight.has(dedupKey)) {
      logger.info(`[ytdlp] Joining in-flight audio download for: ${url}`);
      return this._inflight.get(dedupKey);
    }
    const promise = this._runAudioDownload({ url, format, quality, output, data });
    this._inflight.set(dedupKey, promise);
    try { return await promise; } finally { this._inflight.delete(dedupKey); }
  }

  async _runAudioDownload({ url, format, quality, output, data }) {
    await this._ensureVpn();

    let cookieCtx = null;
    try {
      cookieCtx = await this._getCookieContext(url);
    } catch (e) {
      return { success: false, error: e.message };
    }
    if (cookieCtx) {
      data._cookieFile = cookieCtx.cookieFile;
      data._cookieUserAgent = cookieCtx.userAgent;
    }

    const buildCommand = (direct) => {
    let command = `${direct ? this._directBase(data) : this._buildBaseCommand({ ...data, url })} -x --audio-format ${format}`;

    // Audio quality
    if (quality === 'best') {
      command += ` --audio-quality 0`;
    } else if (quality === 'worst') {
      command += ` --audio-quality 9`;
    } else {
      command += ` --audio-quality ${quality}`;
    }
    
    // Output template
    const outputTemplate = output || (direct ? `${direct.title} [${direct.id}].%(ext)s` : MEDIA_TEMPLATE);
    command += ` -o "${path.join(this.downloadDir, outputTemplate)}"`;
    
    // Add metadata (the bare stream has none)
    if (!direct) command += ` --embed-metadata --embed-thumbnail`;
    command += this._downloadGuards();

    command += ` "${direct ? direct.stream : url}"`;
    return command;
    };
    let command = buildCommand(null);

    try {
      logger.info(`Downloading audio: ${command}`);
      let ran;
      try {
        ran = await this._execRidingOutages(this._bounded(command), url);
      } catch (error) {
        // The same Rumble refusal as the video path
        if (YtDlpPlugin.wasStopped(error) || !this._isRumble(url) || !/HTTP Error 403/i.test(`${error.stderr || ''}\n${error.message || ''}`)) throw error;
        const direct = await this._rumbleDirect(url);
        if (direct?.live) return YtDlpPlugin.liveResult();
        if (!direct) throw error;
        logger.warn(`[ytdlp] ${url} refused (403); using Rumble's stream read through the solver`);
        command = buildCommand(direct);
        ran = await this._execRidingOutages(this._bounded(command), url);
      }
      const { stdout, stderr } = ran;
      if (YtDlpPlugin.wasLiveSkipped(`${stdout}\n${stderr}`)) {
        logger.info(`[ytdlp] ${url} is a live broadcast — not downloading audio`);
        return YtDlpPlugin.liveResult();
      }
      
      // Extract filename from output (check both stdout and stderr)
      // Handle multiple yt-dlp output formats:
      // - New download: [ExtractAudio] Destination: /path/file.mp3
      // - Already exists: [download] /path/file.mp3 has already been downloaded
      // - No conversion needed: [ExtractAudio] Not converting audio /path/file.mp3
      let downloadedFile = null;
      const output = stdout + '\n' + stderr;

      const destinationMatch = output.match(/\[ExtractAudio\] Destination: (.+)/);
      const alreadyDownloadedMatch = output.match(/\[download\] (.+\.(?:mp3|m4a|wav|ogg|flac|aac|opus)) has already been downloaded/);
      const notConvertingMatch = output.match(/\[ExtractAudio\] Not converting audio (.+);/);

      if (destinationMatch) {
        downloadedFile = destinationMatch[1].trim();
      } else if (alreadyDownloadedMatch) {
        downloadedFile = alreadyDownloadedMatch[1].trim();
      } else if (notConvertingMatch) {
        downloadedFile = notConvertingMatch[1].trim();
      }

      logger.info(`Audio download - extracted file path: ${downloadedFile || 'none'}`);
      const media = splitMediaName(downloadedFile);

      // Sanitize filename (replace spaces/special chars with underscores)
      downloadedFile = await this.sanitizeDownloadedFile(downloadedFile);

      let fileInfo = null;
      if (downloadedFile) {
        try {
          const stats = await fs.stat(downloadedFile);
          fileInfo = {
            path: downloadedFile,
            size: this.formatFileSize(stats.size),
            filename: path.basename(downloadedFile)
          };
        } catch (e) {
          logger.warn('Could not get file stats:', e);
        }
      }
      
      // The title as yt-dlp gave it ("Artist - Song" for most music), without the [id]
      const title = fileInfo ? media.title : null;

      return {
        success: true,
        result: title || `Audio downloaded successfully in ${format} format`,
        title,
        mediaId: media.id,
        note: profileLinkNote(url, media.id),
        file: fileInfo,
        format: format,
        command: command
      };

    } catch (error) {
      logger.error(`[ytdlp] Audio download failed for ${url}: ${error.message}`, {
        stderr: (error.stderr || '').toString().slice(-2000),
        stdout: (error.stdout || '').toString().slice(-500),
        code: error.code
      });
      return {
        success: false,
        error: `Audio download failed: ${downloadErrorText(error, url)}`,
        stderr: error.stderr
      };
    } finally {
      if (cookieCtx?.cleanup) await cookieCtx.cleanup();
      this.pruneDownloads().catch(() => {});
    }
  }

  async downloadThumbnail(data) {
    const { url } = data;
    
    if (!url) {
      return { success: false, error: 'URL required' };
    }
    
    const command = `${this._buildBaseCommand(data)} --write-thumbnail --skip-download -o "${path.join(this.downloadDir, '%(title).150B [%(id)s]')}" "${url}"`;

    try {
      logger.info(`Downloading thumbnail: ${command}`);
      const { stdout, stderr } = await execAsync(command);
      
      // Extract thumbnail filename
      let thumbnailFile = null;
      const match = stderr.match(/\[info\] Writing video thumbnail to: (.+)/);
      if (match) {
        thumbnailFile = match[1].trim();
      }
      
      if (!thumbnailFile) {
        // Try to find the file
        const files = await fs.readdir(this.downloadDir);
        const recentFile = files
          .filter(f => f.endsWith('.jpg') || f.endsWith('.png') || f.endsWith('.webp'))
          .sort((a, b) => {
            const statA = fs.statSync(path.join(this.downloadDir, a));
            const statB = fs.statSync(path.join(this.downloadDir, b));
            return statB.mtime - statA.mtime;
          })[0];

        if (recentFile) {
          thumbnailFile = path.join(this.downloadDir, recentFile);
        }
      }

      // Sanitize filename (replace spaces/special chars with underscores)
      thumbnailFile = await this.sanitizeDownloadedFile(thumbnailFile);

      return {
        success: true,
        result: 'Thumbnail downloaded successfully',
        file: thumbnailFile,
        command: command
      };
      
    } catch (error) {
      return {
        success: false,
        error: `Thumbnail download failed: ${error.message}`,
        stderr: error.stderr
      };
    }
  }

  // Sites whose default-fingerprint HTTP gets blocked by anti-bot. yt-dlp's
  // --impersonate flag (requires curl-cffi) makes requests look like a real
  // browser. Only enable it where needed — adding it for YouTube/SoundCloud
  // changes nothing useful and risks regressing the extractors that do work.
  _needsImpersonate(url) {
    return hostMatches(extractHost(url), ['tiktok.com', 'instagram.com', 'facebook.com', 'fb.watch']);
  }

  _needsFlareSolverr(url) {
    return hostMatches(extractHost(url), FLARESOLVERR_HOSTS);
  }

  _needsStoredCookies(url) {
    return hostMatches(extractHost(url), STORED_COOKIE_HOSTS);
  }

  /**
   * Convert FlareSolverr's cookies array (or any browser-like cookie objects)
   * to a Netscape-format cookies file consumable by yt-dlp's --cookies flag.
   * Format per https://curl.se/docs/http-cookies.html
   *   domain  includeSubdomains  path  secure  expiry  name  value
   */
  async _writeNetscapeCookies(cookies, hint = 'cookies') {
    const lines = [
      '# Netscape HTTP Cookie File',
      '# Generated by LANAgent for yt-dlp',
      ''
    ];
    const fallbackExpiry = Math.floor(Date.now() / 1000) + 3600; // 1h
    for (const c of cookies || []) {
      if (!c?.name || c.value == null || !c.domain) continue;
      const domain = c.domain;
      const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE';
      const cookiePath = c.path || '/';
      const secure = c.secure ? 'TRUE' : 'FALSE';
      const expiry = Math.floor(Number(c.expires) > 0 ? Number(c.expires) : fallbackExpiry);
      const name = c.name;
      const value = String(c.value);
      lines.push([domain, includeSub, cookiePath, secure, expiry, name, value].join('\t'));
    }
    const dir = path.join(os.tmpdir(), 'lanagent-ytdlp-cookies');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${hint}-${crypto.randomBytes(8).toString('hex')}.txt`);
    await fs.writeFile(file, lines.join('\n'), { mode: 0o600 });
    return file;
  }

  /**
   * For Cloudflare-gated sites: solve the challenge once via FlareSolverr,
   * persist the resulting cf_clearance cookies to a temp Netscape file, and
   * return the path + the matching User-Agent (yt-dlp must reuse the same
   * UA or Cloudflare invalidates the clearance).
   *
   * Uses a long-lived FlareSolverr session keyed by host so successive
   * requests reuse the same browser context and the same cf_clearance —
   * solving fresh on every request causes Cloudflare to escalate challenge
   * difficulty until FS times out.
   */
  async _getFlareSolverrCookies(url) {
    if (!(await isFlareSolverrAvailable())) {
      throw new Error('FlareSolverr is not reachable; cannot download from Cloudflare-gated site');
    }
    const host = extractHost(url) || 'cf';
    let solution;
    try {
      const session = await fsEnsureSession(host);
      solution = await fsRequestGet(url, { maxTimeout: 90000, session });
    } catch (e) {
      // Session may have expired or got into a bad state — drop it and let
      // the next request build a fresh one. Don't retry inline; surface the
      // error so the caller can decide.
      await fsDestroySession(host);
      throw e;
    }
    const cookies = solution?.cookies || [];
    if (!cookies.length) {
      throw new Error('FlareSolverr returned no cookies — Cloudflare challenge may have failed');
    }
    const cookieFile = await this._writeNetscapeCookies(cookies, host);
    return { cookieFile, userAgent: solution.userAgent || null };
  }

  _isRumble(url) {
    return hostMatches(extractHost(url), ['rumble.com']);
  }

  /** The base command for Rumble's bare stream: no cookies and no disguise, which its stream host refuses. */
  _directBase(data) {
    const { _cookieFile, _cookieUserAgent, _impersonate, ...rest } = data;
    return `${this._buildBaseCommand({ ...rest, url: '' })} -N 8`;
  }

  /** A Rumble video's own stream, read by the solver's browser. { id, title, stream } | { live: true } | null */
  async _rumbleDirect(url, get = null) {
    try {
      const read = get || (async (u) => {
        const session = await fsEnsureSession(extractHost(url) || 'rumble.com');
        return (await fsRequestGet(u, { maxTimeout: 60000, session }))?.response || '';
      });
      const id = rumbleEmbedId(url) || rumbleEmbedId(url, await read(url));
      if (!id) { logger.warn(`[ytdlp] no Rumble video id on ${url}`); return null; }
      const found = rumbleStream(await read(`https://rumble.com/embedJS/u3/?request=video&ver=2&v=${id}`), id, url);
      if (!found) logger.warn(`[ytdlp] Rumble's details gave no usable stream for ${url}`);
      return found;
    } catch (err) {
      logger.warn(`[ytdlp] Rumble's details could not be read for ${url}: ${err.message}`);
      return null;
    }
  }

  async _getStoredCookieFile(url) {
    const host = extractHost(url);
    if (!host) return null;
    // Try exact match first, then collapse subdomains: m.facebook.com → facebook.com
    const candidates = [host];
    for (const base of STORED_COOKIE_HOSTS) {
      if (host === base || host.endsWith('.' + base)) candidates.push(base);
    }
    for (const c of [...new Set(candidates)]) {
      const p = path.join(STORED_COOKIES_DIR, `${c}.txt`);
      try { await fs.access(p); return p; } catch {}
    }
    return null;
  }

  /**
   * Returns { cookieFile, userAgent, cleanup } for a URL, or null if no
   * cookie context applies. cleanup() removes any temp file we created;
   * for stored cookies it is a no-op.
   */
  async _getCookieContext(url) {
    if (this._needsFlareSolverr(url)) {
      const ctx = await this._getFlareSolverrCookies(url);
      return {
        cookieFile: ctx.cookieFile,
        userAgent: ctx.userAgent,
        cleanup: async () => { try { await fs.unlink(ctx.cookieFile); } catch {} }
      };
    }
    if (this._needsStoredCookies(url)) {
      const file = await this._getStoredCookieFile(url);
      if (file) return { cookieFile: file, userAgent: null, cleanup: async () => {} };
    }
    return null;
  }

  /**
   * Build the base yt-dlp command with VPN/proxy/cookie flags if configured.
   * data._cookieFile / data._cookieUserAgent are populated upstream by
   * _getCookieContext when the host needs Cloudflare bypass or stored cookies.
   *
   * Cloudflare's cf_clearance is bound to the TLS fingerprint of the client
   * that solved the challenge. yt-dlp's default urllib stack has a different
   * fingerprint than FlareSolverr's headless Chromium, so for the Cloudflare
   * path we force a curl-cffi impersonate target alongside --cookies — without
   * it, Cloudflare rejects the request despite a valid clearance cookie.
   *
   * Target must be pinned: bare `--impersonate chrome` picks the default
   * (currently chrome-99) whose JA3/JA4 no longer matches modern Cloudflare
   * issuance. chrome-131 fingerprints close enough to FlareSolverr's Chrome
   * 142 that Rumble accepts the cookie; chrome-99/110/116/133 all 403.
   */
  /**
   * A live stream never finishes downloading: yt-dlp records the broadcast until it ends,
   * so the job can never complete while the file grows without bound. A 2026-09-28 bot
   * request recorded a YouTube live stream for 6+ minutes, and each kill was retried on the
   * next player client; a 722 MB live-stream .part from 2026-08-04 was still on disk. yt-dlp
   * skips live media with --match-filter (no extra request); a hard time limit backs it up.
   */
  _downloadGuards() {
    return ' --match-filter "!is_live"';
  }

  /** Run a download command under a hard time limit (SIGINT first so yt-dlp stops ffmpeg). */
  _bounded(command) {
    const secs = Math.max(60, Number(process.env.YTDLP_DOWNLOAD_TIMEOUT_SEC) || 1800);
    return `timeout -s INT -k 60 ${secs} ${command}`;
  }

  /** yt-dlp skipped the URL because it is a live broadcast. */
  static wasLiveSkipped(outText) {
    // Filtered by --match-filter, or YouTube refusing a 24/7 stream's recording before the
    // filter runs ("This live stream recording is not available"), or an upcoming premiere.
    return /does not pass filter \(!is_live\)|This live stream recording is not available|This live event will begin/i.test(String(outText || ''));
  }

  /** The download was stopped (time limit, kill, restart) rather than failing on its own. */
  static wasStopped(error) {
    return error?.code === 124 || error?.code === 130 || error?.code === 137 || error?.code === 143 || Boolean(error?.signal);
  }

  static NETWORK_WAITS = 2;

  /** yt-dlp could not reach the site at all (DNS or connection), as opposed to the site refusing it. */
  static isNetworkError(detail) {
    return /Failed to resolve|Temporary failure in name resolution|Name or service not known|Network is unreachable|No route to host|Connection refused|Connection reset by peer|\[Errno (?:-2|-3|101|104|111|113)\]/i.test(String(detail || ''));
  }

  /**
   * Poll until the URL's host resolves (up to `maxMs`), so a retry lands after the outage.
   * @returns {Promise<boolean>} true once it resolves, false on timeout
   */
  static async waitForHost(url, { maxMs = 90000, intervalMs = 3000, lookup = dns.promises.lookup } = {}) {
    let host;
    try { host = new URL(url).hostname; } catch { return false; }
    const start = Date.now();
    do {
      await new Promise(r => setTimeout(r, intervalMs));
      try { await lookup(host); return true; } catch { /* still down */ }
    } while (Date.now() - start < maxMs);
    return false;
  }

  /**
   * Run a download, riding out a network outage (a VPN exit switch, a link flap): when yt-dlp
   * cannot reach the site at all, wait for the host to resolve and run the SAME command again.
   * Without this a scrape's exit rotation failed every player client in a second (2026-10-15).
   */
  async _execRidingOutages(command, url, opts = {}) {
    for (let wait = 0; ; wait++) {
      try {
        return await execAsync(command, opts);
      } catch (error) {
        const detail = `${error.stderr || ''}\n${error.message || ''}`;
        if (wait >= YtDlpPlugin.NETWORK_WAITS || YtDlpPlugin.wasStopped(error) || !YtDlpPlugin.isNetworkError(detail)) throw error;
        logger.warn(`[ytdlp] network unavailable for ${url} (wait ${wait + 1}/${YtDlpPlugin.NETWORK_WAITS}); retrying once it resolves`);
        await YtDlpPlugin.waitForHost(url);
      }
    }
  }

  static liveResult() {
    return {
      success: false,
      live: true,
      error: 'That is a live stream that is still broadcasting, so it cannot be downloaded yet. Try again after the broadcast ends.'
    };
  }

  _buildBaseCommand(data = {}) {
    let cmd = this.ytdlpBase;
    if (data._cookieFile) {
      cmd += ` --cookies "${data._cookieFile}"`;
      if (data._cookieUserAgent) {
        cmd += ` --user-agent "${data._cookieUserAgent.replace(/"/g, '\\"')}"`;
      }
      // Cloudflare-bypass path needs the matching TLS fingerprint.
      if (this._needsFlareSolverr(data.url)) {
        cmd += ` --impersonate ${data._impersonate || this.impersonateTargets[0]}`;
      }
    } else if (this._needsImpersonate(data.url)) {
      cmd += ` --impersonate ${data._impersonate || this.impersonateTargets[0]}`;
    }
    // Pin the YouTube player client (see this.youtubeClients). A single client
    // is used per attempt — the format selector must not merge multiple clients
    // or a PO-token-gated format from one can 403 at media-fetch time. The
    // download path (_runVideoDownload) rotates through the client list on
    // failure via data._ytClient. Namespaced to youtube, so a no-op elsewhere.
    if (/(?:youtube\.com|youtu\.be)\//i.test(data.url || '')) {
      const ytClient = data._ytClient || this.youtubeClients[0] || 'default';
      cmd += ` --extractor-args "youtube:player_client=${ytClient}"`;
    }
    // Per-request proxy overrides config
    const proxy = data.proxy || this.config.proxy;
    if (proxy) {
      cmd += ` --proxy "${proxy}"`;
    }
    return cmd;
  }

  /**
   * Ensure VPN is connected before download if useVpn is enabled.
   * Returns true if VPN is ready (or not needed), false if VPN connect failed.
   */
  async _ensureVpn() {
    if (!this.config.useVpn) return true;
    try {
      const { stdout } = await execAsync('expressvpnctl get connectionstate');
      if (stdout.trim() === 'Connected') return true;
      logger.info('yt-dlp: useVpn enabled but VPN disconnected, connecting...');
      await execAsync('expressvpnctl connect', { timeout: 35000 });
      // Wait for connection
      for (let i = 0; i < 15; i++) {
        await new Promise(r => setTimeout(r, 2000));
        const { stdout: state } = await execAsync('expressvpnctl get connectionstate');
        if (state.trim() === 'Connected') {
          logger.info('yt-dlp: VPN connected successfully');
          return true;
        }
      }
      logger.warn('yt-dlp: VPN connection timed out');
      return false;
    } catch (error) {
      logger.warn('yt-dlp: VPN connect failed:', error.message);
      return false;
    }
  }

  /**
   * Update yt-dlp to the latest version
   */
  async updateYtDlp() {
    try {
      const { stdout: oldVersion } = await execAsync('yt-dlp --version');
      logger.info(`Updating yt-dlp from version ${oldVersion.trim()}`);

      // Try direct binary download (most reliable, avoids PEP 668 issues)
      try {
        await execAsync(
          'curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && chmod a+rx /usr/local/bin/yt-dlp',
          { timeout: 60000 }
        );
      } catch (dlError) {
        // Fallback: try pip
        try {
          await execAsync('pip3 install --break-system-packages -U yt-dlp', { timeout: 120000 });
        } catch (pipError) {
          // Last resort: yt-dlp self-update
          await execAsync('yt-dlp -U', { timeout: 60000 });
        }
      }

      const { stdout: newVersion } = await execAsync('yt-dlp --version');
      const updated = oldVersion.trim() !== newVersion.trim();

      return {
        success: true,
        result: updated
          ? `yt-dlp updated: ${oldVersion.trim()} → ${newVersion.trim()}`
          : `yt-dlp is already at the latest version (${newVersion.trim()})`,
        oldVersion: oldVersion.trim(),
        newVersion: newVersion.trim(),
        updated
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to update yt-dlp: ${error.message}`
      };
    }
  }

  /**
   * Get current yt-dlp version
   */
  async getVersion() {
    try {
      const { stdout } = await execAsync('yt-dlp --version');
      return {
        success: true,
        result: `yt-dlp version: ${stdout.trim()}`,
        version: stdout.trim()
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to get version: ${error.message}`
      };
    }
  }

  // Helper methods
  formatFileSize(bytes) {
    const sizes = ['B', 'KB', 'MB', 'GB'];
    if (bytes === 0) return '0 B';
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / Math.pow(1024, i)).toFixed(2)} ${sizes[i]}`;
  }

  formatDuration(seconds) {
    if (!seconds || seconds === 'N/A') return 'N/A';
    
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    
    if (h > 0) {
      return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    }
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  formatDate(dateStr) {
    if (!dateStr) return 'N/A';
    
    // Parse YYYYMMDD format
    const year = dateStr.substring(0, 4);
    const month = dateStr.substring(4, 6);
    const day = dateStr.substring(6, 8);
    
    return `${year}-${month}-${day}`;
  }

  formatVideoInfo(info) {
    let result = `📹 **${info.title}**\n\n`;
    result += `👤 **Channel**: ${info.channel}\n`;
    result += `⏱️ **Duration**: ${info.duration}\n`;
    result += `👁️ **Views**: ${info.views}\n`;
    result += `👍 **Likes**: ${info.likes}\n`;
    result += `📅 **Upload Date**: ${info.uploadDate}\n`;
    result += `\n📝 **Description**: ${info.description}\n`;
    result += `\n🔗 **URL**: ${info.url}`;

    return result;
  }

  // --- Transcription Methods ---

  async transcribeVideo(data) {
    const { url, lang = 'en', forceAudio = false } = data;
    const videoUrl = url || data.input || data.query || '';

    if (!videoUrl) {
      return { success: false, error: 'URL required' };
    }

    // Get video info for title/duration
    let videoTitle = 'Video';
    let videoDuration = 0;
    try {
      const info = await this.getVideoInfo({ url: videoUrl });
      if (info.success && info.data) {
        videoTitle = info.data.title || 'Video';
        videoDuration = info.raw?.duration || 0;
      }
    } catch (e) {
      logger.warn('Could not get video info for transcription:', e.message);
    }

    // Try subtitle extraction first (fast, free)
    if (!forceAudio) {
      try {
        const subResult = await this.extractSubtitles(videoUrl, lang);
        if (subResult.success && subResult.text) {
          return {
            success: true,
            result: this.formatTranscript(videoTitle, subResult.text, 'subtitles'),
            method: 'subtitles',
            title: videoTitle,
            duration: videoDuration
          };
        }
      } catch (e) {
        logger.info('Subtitle extraction failed, falling back to audio transcription:', e.message);
      }
    }

    // Fall back to audio download + Whisper transcription
    try {
      const transcription = await this.transcribeViaAudio(videoUrl, lang, videoDuration);
      return {
        success: true,
        result: this.formatTranscript(videoTitle, transcription, 'whisper'),
        method: 'whisper',
        title: videoTitle,
        duration: videoDuration
      };
    } catch (e) {
      return {
        success: false,
        error: `Transcription failed: ${e.message}`
      };
    }
  }

  async extractSubtitles(url, lang = 'en') {
    const tempDir = path.join(this.downloadDir, `subs_${Date.now()}`);
    await fs.mkdir(tempDir, { recursive: true });

    const outputTemplate = path.join(tempDir, 'subtitle');

    try {
      // Try manual (human-written) subtitles first
      let command = `${this._buildBaseCommand({})} --write-subs --sub-langs "${lang}.*" --skip-download --sub-format vtt -o "${outputTemplate}" "${url}"`;
      logger.info(`Extracting manual subtitles: ${command}`);

      try {
        await execAsync(command, { timeout: 30000 });
      } catch {
        // yt-dlp may exit non-zero if no subs found, that's ok
      }

      let subFile = await this.findSubtitleFile(tempDir);

      if (!subFile) {
        // Try auto-generated subtitles
        command = `${this._buildBaseCommand({})} --write-auto-subs --sub-langs "${lang}.*" --skip-download --sub-format vtt -o "${outputTemplate}" "${url}"`;
        logger.info(`Extracting auto subtitles: ${command}`);
        try {
          await execAsync(command, { timeout: 30000 });
        } catch {
          // Same - non-zero exit is ok
        }
        subFile = await this.findSubtitleFile(tempDir);
      }

      if (!subFile) {
        return { success: false, error: 'No subtitles available for this video' };
      }

      const rawContent = await fs.readFile(subFile, 'utf-8');
      const ext = path.extname(subFile).toLowerCase();

      let cleanText;
      if (ext === '.vtt') {
        cleanText = this.parseVTT(rawContent);
      } else if (ext === '.srt') {
        cleanText = this.parseSRT(rawContent);
      } else {
        cleanText = rawContent;
      }

      if (!cleanText || cleanText.trim().length < 10) {
        return { success: false, error: 'Subtitles extracted but contained no usable text' };
      }

      return { success: true, text: cleanText };

    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async findSubtitleFile(dir) {
    try {
      const files = await fs.readdir(dir);
      const subExts = ['.vtt', '.srt', '.ass', '.ssa', '.sub'];
      const subFile = files.find(f => subExts.some(ext => f.endsWith(ext)));
      return subFile ? path.join(dir, subFile) : null;
    } catch {
      return null;
    }
  }

  parseVTT(content) {
    const lines = content.split('\n');
    const textLines = [];
    let lastLine = '';

    for (const line of lines) {
      const trimmed = line.trim();

      // Skip VTT header, timestamps, cue IDs, metadata, and empty lines
      if (trimmed === 'WEBVTT' ||
          trimmed === '' ||
          /^\d+$/.test(trimmed) ||
          /-->/.test(trimmed) ||
          /^NOTE/.test(trimmed) ||
          /^STYLE/.test(trimmed) ||
          /^Kind:/.test(trimmed) ||
          /^Language:/.test(trimmed)) {
        continue;
      }

      // Remove HTML tags and entities
      let clean = trimmed
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .trim();

      // Deduplicate consecutive identical lines (common in auto-subs)
      if (clean && clean !== lastLine) {
        textLines.push(clean);
        lastLine = clean;
      }
    }

    return textLines.join(' ');
  }

  parseSRT(content) {
    const lines = content.split('\n');
    const textLines = [];
    let lastLine = '';

    for (const line of lines) {
      const trimmed = line.trim();

      if (trimmed === '' ||
          /^\d+$/.test(trimmed) ||
          /-->/.test(trimmed)) {
        continue;
      }

      let clean = trimmed
        .replace(/<[^>]+>/g, '')
        .trim();

      if (clean && clean !== lastLine) {
        textLines.push(clean);
        lastLine = clean;
      }
    }

    return textLines.join(' ');
  }

  async transcribeViaAudio(url, lang, durationSeconds = 0) {
    // Download audio as MP3 at moderate quality (smaller files)
    const audioResult = await this.downloadAudio({ url, format: 'mp3', quality: '5' });

    if (!audioResult.success || !audioResult.file?.path) {
      throw new Error('Audio download failed: ' + (audioResult.error || 'Unknown error'));
    }

    const audioPath = audioResult.file.path;

    try {
      const stats = await fs.stat(audioPath);
      const fileSizeMB = stats.size / (1024 * 1024);

      logger.info(`Audio file for transcription: ${audioPath}, size: ${fileSizeMB.toFixed(1)}MB`);

      const WHISPER_LIMIT_MB = 24; // 25MB limit with margin

      if (fileSizeMB <= WHISPER_LIMIT_MB) {
        // Single-shot transcription
        const audioBuffer = await fs.readFile(audioPath);
        const transcription = await this.agent.providerManager.transcribeAudio(audioBuffer);
        return transcription;
      }

      // Need to chunk the audio
      logger.info(`Audio exceeds Whisper limit (${fileSizeMB.toFixed(1)}MB > ${WHISPER_LIMIT_MB}MB), splitting into chunks`);
      return await this.transcribeChunked(audioPath);

    } finally {
      await fs.unlink(audioPath).catch(() => {});
    }
  }

  async transcribeChunked(audioPath) {
    const chunkDir = path.join(this.downloadDir, `chunks_${Date.now()}`);
    await fs.mkdir(chunkDir, { recursive: true });

    try {
      // Get audio duration via ffprobe
      const { stdout: probeOut } = await execAsync(
        `ffprobe -v quiet -show_entries format=duration -of csv=p=0 "${audioPath}"`
      );
      const totalDuration = parseFloat(probeOut.trim());

      if (isNaN(totalDuration) || totalDuration <= 0) {
        throw new Error('Could not determine audio duration');
      }

      // 20-minute chunks (~20MB at 128kbps, under 24MB limit)
      const CHUNK_SECONDS = 20 * 60;
      const numChunks = Math.ceil(totalDuration / CHUNK_SECONDS);

      logger.info(`Splitting ${this.formatDuration(totalDuration)} audio into ${numChunks} chunks`);

      const transcriptions = [];

      for (let i = 0; i < numChunks; i++) {
        const startTime = i * CHUNK_SECONDS;
        const chunkPath = path.join(chunkDir, `chunk_${i}.mp3`);

        await execAsync(
          `ffmpeg -i "${audioPath}" -ss ${startTime} -t ${CHUNK_SECONDS} -acodec copy -y "${chunkPath}"`,
          { timeout: 60000 }
        );

        const chunkStats = await fs.stat(chunkPath).catch(() => null);
        if (!chunkStats || chunkStats.size < 1000) {
          logger.warn(`Chunk ${i} is empty or too small, skipping`);
          continue;
        }

        logger.info(`Transcribing chunk ${i + 1}/${numChunks} (${(chunkStats.size / (1024 * 1024)).toFixed(1)}MB)`);

        const chunkBuffer = await fs.readFile(chunkPath);
        const chunkText = await this.agent.providerManager.transcribeAudio(chunkBuffer);

        if (chunkText && chunkText.trim()) {
          transcriptions.push(chunkText.trim());
        }

        await fs.unlink(chunkPath).catch(() => {});
      }

      if (transcriptions.length === 0) {
        throw new Error('No speech detected in audio');
      }

      return transcriptions.join(' ');

    } finally {
      await fs.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  formatTranscript(title, text, method) {
    const methodLabel = method === 'subtitles' ? 'Subtitles' : 'Audio Transcription (Whisper)';
    const truncated = text.length > 3800;
    const displayText = truncated ? text.substring(0, 3800) + '...\n\n[Transcript truncated]' : text;

    return `**${title}**\n` +
           `_Method: ${methodLabel}_\n\n` +
           `${displayText}`;
  }
}