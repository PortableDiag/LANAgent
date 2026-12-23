import axios from 'axios';
import NodeCache from 'node-cache';
import { logger } from './logger.js';
import { retryOperation, isRetryableError } from './retryUtils.js';

// Alchemy enhanced APIs (Transfers, Token) for chains where the free explorer tier
// refuses service (Etherscan V2 free no longer serves BSC). The key is pay-as-you-go,
// so callers use these only as a fallback or for one-shot discovery, never for
// chunked log scans.
const NETWORKS = {
  bsc: 'bnb-mainnet',
  ethereum: 'eth-mainnet',
  polygon: 'polygon-mainnet'
};

export function alchemyAvailable(network) {
  return !!process.env.ALCHEMY_API_KEY && !!NETWORKS[network];
}

/**
 * One JSON-RPC call to Alchemy. Returns the `result`, or null on any failure.
 * The key is part of the URL, so errors are logged by message only.
 * Automatically retries on transient errors (network issues, 5xx, 429) with
 * exponential backoff (up to 2 retries).
 */
export async function alchemyRpc(network, method, params, timeout = 20000) {
  const key = process.env.ALCHEMY_API_KEY;
  const host = NETWORKS[network];
  if (!key || !host) return null;

  const makeRequest = async () => {
    try {
      const { data } = await axios.post(
        `https://${host}.g.alchemy.com/v2/${key}`,
        { jsonrpc: '2.0', id: 1, method, params },
        { timeout, headers: { 'Content-Type': 'application/json' } }
      );
      if (data?.error) {
        logger.warn(`Alchemy ${method} on ${network} failed: ${data.error.message || data.error.code}`);
        return null;
      }
      return data?.result ?? null;
    } catch (error) {
      if (isRetryableError(error)) {
        throw error; // rethrow to trigger retry
      }
      logger.warn(`Alchemy ${method} on ${network} failed: ${error.message}`);
      return null;
    }
  };

  try {
    // Own context: retryOperation tunes retries per context, and the default 'Operation'
    // would share that history with every other uncontexted caller. Two retries keep the
    // worst case near 3 x timeout (+6 s backoff) for the paid wallet profiler.
    return await retryOperation(makeRequest, { retries: 2, context: `Alchemy ${network} ${method}` });
  } catch (error) {
    // All retries exhausted
    logger.warn(`Alchemy ${method} on ${network} failed after retries: ${error.message}`);
    return null;
  }
}

/**
 * Token contracts the address currently holds (non-zero ERC-20 balances).
 * Returns [{ contractAddress, rawBalance: bigint }] or null when unavailable.
 */
export async function alchemyTokenBalances(network, address, maxPages = 5) {
  const held = [];
  let pageKey;
  for (let page = 0; page < maxPages; page++) {
    const params = pageKey ? [address, 'erc20', { pageKey }] : [address, 'erc20'];
    const result = await alchemyRpc(network, 'alchemy_getTokenBalances', params);
    if (!result) return page === 0 ? null : held;
    for (const t of result.tokenBalances || []) {
      if (t.error || !t.tokenBalance) continue;
      let raw;
      try { raw = BigInt(t.tokenBalance); } catch { continue; }
      if (raw > 0n) held.push({ contractAddress: t.contractAddress.toLowerCase(), rawBalance: raw });
    }
    pageKey = result.pageKey;
    if (!pageKey) break;
  }
  return held;
}

// A token's name, symbol and decimals do not change, and each lookup is a paid call.
const metadataCache = new NodeCache({ stdTTL: 24 * 3600, maxKeys: 5000 });
const METADATA_CONCURRENCY = 10;

/**
 * Name, symbol and decimals for a list of token contracts.
 *
 * alchemy_getTokenMetadata takes ONE address and does not name it in the reply, so this
 * makes one call per address not already known, a few at a time. Only answers are
 * remembered: a failed lookup is asked again next time.
 *
 * @param {string} network - 'ethereum', 'bsc' or 'polygon'
 * @param {string[]} addresses - token contract addresses
 * @returns {Promise<Array<{contractAddress: string, name: string|null, symbol: string|null, decimals: number|null}|null>|null>}
 *   One entry per address, in the order given (null where the lookup failed), or null
 *   when Alchemy is not available for the network.
 */
export async function alchemyTokenMetadata(network, addresses) {
  if (!alchemyAvailable(network)) return null;
  const list = [].concat(addresses || []).map(a => String(a).toLowerCase());
  const known = new Map();
  const missing = [];
  for (const address of new Set(list)) {
    const cached = metadataCache.get(`${network}:${address}`);
    if (cached) known.set(address, cached); else missing.push(address);
  }
  for (let i = 0; i < missing.length; i += METADATA_CONCURRENCY) {
    await Promise.all(missing.slice(i, i + METADATA_CONCURRENCY).map(async (address) => {
      const meta = await alchemyRpc(network, 'alchemy_getTokenMetadata', [address]);
      if (!meta) return;
      const entry = {
        contractAddress: address,
        name: meta.name || null,
        symbol: meta.symbol || null,
        decimals: Number.isInteger(meta.decimals) ? meta.decimals : null
      };
      known.set(address, entry);
      try { metadataCache.set(`${network}:${address}`, entry); } catch { /* cache full: still answered */ }
    }));
  }
  return list.map(address => known.get(address) || null);
}

/** Test hook. */
export function clearTokenMetadataCache() { metadataCache.flushAll(); }
