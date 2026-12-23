import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import NodeCache from 'node-cache';
import { logger } from '../../../utils/logger.js';

// Track download counts per token
const downloadCounters = new NodeCache({ stdTTL: 7200, checkperiod: 300 });

// The file behind a token, by an opaque id. The path and the agent id used to sit IN the token,
// and a JWT is signed, not encrypted: every client could read this server's file layout
// (the deploy path of downloads/<file>) and its wallet out of the link it was handed (2026-10-02).
// Kept here for the same lifetime as the download counter, which is already in memory.
const fileRefs = new NodeCache({ stdTTL: 7200, checkperiod: 300 });

// Per-token metadata for admin analytics — a parallel cache so the hot
// verify/consume path keeps its existing shape
const tokenMetadata = new NodeCache({ stdTTL: 7200, checkperiod: 300 });

// Links outlive a restart: kept only in memory, every deploy ended the links people held, a paying customer's among
// them (2026-12-23). One small file, readable by this user only; off until persistDownloadTokens() names it.
const STORES = { counters: downloadCounters, files: fileRefs, meta: tokenMetadata };
let storeFile = null;

function save() {
  if (!storeFile) return;
  try {
    const out = {};
    for (const [name, cache] of Object.entries(STORES)) {
      out[name] = cache.keys().map(k => [k, cache.get(k), cache.getTtl(k)]).filter(([, v, until]) => v !== undefined && until);
    }
    const tmp = `${storeFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    fs.renameSync(tmp, storeFile);
  } catch (err) {
    logger.warn(`Download links not saved: ${err.message}`);
  }
}

/** Keep links in `file` from now on, and bring back the ones still valid. Returns how many links came back. */
export function persistDownloadTokens(file) {
  storeFile = file;
  let saved = {};
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    saved = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn(`Saved download links not read: ${err.message}`);
  }
  const now = Date.now();
  for (const [name, cache] of Object.entries(STORES)) {
    for (const [key, value, until] of Array.isArray(saved[name]) ? saved[name] : []) {
      if (until > now && !cache.has(key)) cache.set(key, value, Math.ceil((until - now) / 1000));
    }
  }
  save();
  const links = downloadCounters.keys().length;
  if (links) logger.info(`Download links kept across the restart: ${links}`);
  return links;
}

// node-cache getTtl() returns the expiry as a ms epoch timestamp, NOT
// remaining seconds — convert before passing back into set()
function remainingTtlSeconds(cache, key) {
  const expiry = cache.getTtl(key);
  if (!expiry) return 60;
  return Math.max(1, Math.ceil((expiry - Date.now()) / 1000));
}

function getSecret() {
  return process.env.JWT_SECRET + '-download-tokens';
}

export function generateDownloadToken({ filePath, filename, agentId, maxDownloads = 3, expiresInMinutes = 60 }) {
  const fid = crypto.randomBytes(12).toString('base64url');
  fileRefs.set(fid, { filePath, agentId }, expiresInMinutes * 60);
  const token = jwt.sign(
    {
      type: 'download',
      fid,
      filename,
      maxDownloads
    },
    getSecret(),
    { expiresIn: `${expiresInMinutes}m` }
  );

  // Initialize download counter
  downloadCounters.set(token, maxDownloads, expiresInMinutes * 60);

  tokenMetadata.set(token, {
    agentId,
    filename,
    maxDownloads,
    createdAt: Date.now(),
    consumedCount: 0,
    revoked: false
  }, expiresInMinutes * 60);

  save();
  logger.info(`Download token generated for ${filename} (agent: ${agentId}, max: ${maxDownloads})`);
  return token;
}

/** A verified token's claims with the file it names filled in from fileRefs; null if gone. */
function resolveClaims(decoded) {
  if (!decoded || decoded.type !== 'download') return null;
  if (decoded.filePath) return decoded;            // a token minted before the path left the token
  const ref = decoded.fid ? fileRefs.get(decoded.fid) : null;
  if (!ref) return null;
  return { ...decoded, filePath: ref.filePath, agentId: ref.agentId };
}

export function verifyDownloadToken(token) {
  try {
    return resolveClaims(jwt.verify(token, getSecret()));
  } catch (error) {
    return null;
  }
}

export function consumeDownload(token) {
  const remaining = downloadCounters.get(token);

  if (remaining === undefined || remaining <= 0) {
    return false;
  }

  downloadCounters.set(token, remaining - 1, remainingTtlSeconds(downloadCounters, token));

  const meta = tokenMetadata.get(token);
  if (meta) {
    meta.consumedCount++;
    tokenMetadata.set(token, meta, remainingTtlSeconds(tokenMetadata, token));
  }
  save();
  return true;
}

/**
 * Revoke a download token, preventing further use.
 * @param {string} token - The token to revoke.
 */
export function revokeDownloadToken(token) {
  if (downloadCounters.del(token)) {
    logger.info(`Download token revoked: ${token}`);
    const meta = tokenMetadata.get(token);
    if (meta) {
      meta.revoked = true;
      tokenMetadata.set(token, meta, remainingTtlSeconds(tokenMetadata, token));
    }
    save();
  } else {
    logger.warn(`Attempted to revoke non-existent or already revoked token: ${token}`);
  }
}

/**
 * Live snapshot of download-token usage for the admin API: tokens still within
 * their TTL window, restarts included once persistDownloadTokens() has run.
 */
export function getTokenAnalytics() {
  const now = Date.now();
  const HOUR = 60 * 60 * 1000;
  const totals = { generated: 0, consumed: 0, revoked: 0, active: 0 };
  const timeBased = { generatedLastHour: 0, generatedLast24Hours: 0 };
  const byAgent = {};

  for (const token of tokenMetadata.keys()) {
    const meta = tokenMetadata.get(token);
    if (!meta) continue;

    totals.generated++;
    totals.consumed += meta.consumedCount;
    if (meta.revoked) totals.revoked++;

    const remaining = downloadCounters.get(token);
    const active = !meta.revoked && typeof remaining === 'number' && remaining > 0;
    if (active) totals.active++;

    const agent = byAgent[meta.agentId] || (byAgent[meta.agentId] = { generated: 0, consumed: 0, revoked: 0, active: 0 });
    agent.generated++;
    agent.consumed += meta.consumedCount;
    if (meta.revoked) agent.revoked++;
    if (active) agent.active++;

    if (now - meta.createdAt <= HOUR) timeBased.generatedLastHour++;
    if (now - meta.createdAt <= 24 * HOUR) timeBased.generatedLast24Hours++;
  }

  return { totals, byAgent, timeBased, timestamp: new Date(now).toISOString() };
}

/**
 * Inspect a download token to retrieve its metadata without consuming it.
 * @param {string} token - The token to inspect.
 * @returns {Object|null} Token metadata including validation status and remaining downloads.
 */
export function inspectDownloadToken(token) {
  try {
    // Verify the token first
    const raw = jwt.verify(token, getSecret());
    if (raw.type !== 'download') {
      return { isValid: false, error: 'Not a download token' };
    }
    const decoded = resolveClaims(raw) || { ...raw, filePath: null, agentId: tokenMetadata.get(token)?.agentId ?? null };

    // Get current metadata
    const meta = tokenMetadata.get(token);
    const remainingDownloads = downloadCounters.get(token);

    // Revocation deletes the counter entry, so fall back to the metadata
    // cache's TTL to still report when a revoked token would have expired
    const expiry = downloadCounters.getTtl(token) || tokenMetadata.getTtl(token);
    const expiration = expiry ? new Date(expiry).toISOString() : null;

    const isRevoked = !!meta?.revoked;
    const remaining = typeof remainingDownloads === 'number' ? remainingDownloads : 0;

    return {
      filePath: decoded.filePath,
      filename: decoded.filename,
      agentId: decoded.agentId,
      maxDownloads: decoded.maxDownloads,
      remainingDownloads: remaining,
      expiration,
      // isValid = signature + expiry only; usable also requires not revoked
      // and downloads remaining — check `usable` before promising a download
      isValid: true,
      usable: !isRevoked && remaining > 0,
      isRevoked,
      consumedCount: meta?.consumedCount || 0
    };
  } catch (error) {
    // Token is invalid/expired
    return {
      isValid: false,
      usable: false,
      error: error.message
    };
  }
}
