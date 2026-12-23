import { BasePlugin } from '../core/basePlugin.js';
import axios from 'axios';
import NodeCache from 'node-cache';
import { PluginSettings } from '../../models/PluginSettings.js';
import { decrypt } from '../../utils/encryption.js';
import { isTransientRpcError as isTransientRpcErrorShared } from '../../utils/rpcErrorClassifier.js';
import { alchemyRpc, alchemyTokenBalances, alchemyTokenMetadata } from '../../utils/alchemy.js';

// Etherscan V2 unified API — single key works for all chains via chainid param.
// V1 hosts (api.bscscan.com etc.) are deprecated and return NOTOK.
const ETHERSCAN_V2_URL = 'https://api.etherscan.io/v2/api';
// Etherscan's free V2 tier refuses some chains outright (BSC: "Free API access is
// not supported for this chain"), which made every BSC profile read as a wallet
// with no history. Alchemy (ALCHEMY_API_KEY, pay-as-you-go) is the fallback, and
// only the fallback: Ethereum stays on the free explorer.
const apiKeyCache = new NodeCache({ stdTTL: 300 });

let ethersLib = null;
async function getEthers() {
    if (!ethersLib) {
        ethersLib = await import('ethers');
    }
    return ethersLib;
}

const profileCache = new NodeCache({ stdTTL: 300, checkperiod: 60 }); // 5 min TTL

// Per-network RPC fallback lists. Public endpoints rate-limit aggressively;
// we rotate through a small pool and prefer env-configured private RPCs first.
const NETWORK_CONFIG = {
    bsc: {
        rpcUrls: [
            process.env.BSC_RPC_URL,
            'https://bsc.publicnode.com',
            'https://bsc-dataseed.binance.org',
            'https://bsc-dataseed1.binance.org',
            'https://bsc-dataseed2.binance.org',
            'https://rpc.ankr.com/bsc',
            'https://1rpc.io/bnb'
        ].filter(Boolean),
        network: 'bsc',
        chainId: 56,
        nativeSymbol: 'BNB',
        explorerKeySlot: 'bsc',
        legacyEnvKey: 'BSCSCAN_API_KEY',
        goPlusChainId: '56'
    },
    ethereum: {
        rpcUrls: [
            process.env.ETHEREUM_RPC_URL || process.env.ETH_RPC_URL,
            'https://ethereum-rpc.publicnode.com',
            'https://eth.llamarpc.com',
            'https://rpc.ankr.com/eth',
            'https://1rpc.io/eth',
            'https://eth.drpc.org'
        ].filter(Boolean),
        network: 'ethereum',
        chainId: 1,
        nativeSymbol: 'ETH',
        explorerKeySlot: 'eth',
        goPlusChainId: '1'
    }
};

// Treat a wider set of errors as "try next RPC", since public endpoints surface
// rate limits as 429, 403, generic 5xx, or even socket-level resets.
// Shared, hex-safe implementation: matching '429'/'502' as bare substrings also
// matched the digits inside a wallet or token address.
const isTransientRpcError = isTransientRpcErrorShared;

export default class WalletProfilerPlugin extends BasePlugin {
    constructor(agent) {
        super(agent);
        this.name = 'walletProfiler';
        this.version = '1.0.0';
        this.description = 'Profile crypto wallet addresses — balance, token holdings, transaction history, and risk assessment';

        this.commands = [
            {
                command: 'profile',
                description: 'Full wallet profile including balance, tx history, wallet age, and risk flags',
                usage: 'profile({ address: "0x...", network: "bsc" })',
                examples: [
                    'profile wallet 0xABC on BSC',
                    'get wallet profile for 0x123 on ethereum',
                    'analyze address 0xDEF'
                ]
            },
            {
                command: 'tokens',
                description: 'List token holdings for a wallet address',
                usage: 'tokens({ address: "0x...", network: "bsc" })',
                examples: [
                    'show tokens for 0xABC on BSC',
                    'list token holdings for 0x123',
                    'what tokens does 0xDEF hold'
                ]
            },
            {
                command: 'riskScore',
                description: 'Risk assessment score (0-100) for a wallet address',
                usage: 'riskScore({ address: "0x...", network: "bsc" })',
                examples: [
                    'risk score for 0xABC',
                    'is wallet 0x123 risky',
                    'assess risk of address 0xDEF on ethereum'
                ]
            }
        ];
    }

    async execute(params) {
        const { action, ...data } = params;

        this.validateParams(params, {
            action: {
                required: true,
                type: 'string',
                enum: this.commands.map(c => c.command)
            }
        });

        try {
            switch (action) {
                case 'profile':
                    return await this.profile(data);
                case 'tokens':
                    return await this.tokens(data);
                case 'riskScore':
                    return await this.riskScore(data);
                default:
                    return { success: false, error: `Unknown action: ${action}` };
            }
        } catch (error) {
            this.logger.error(`walletProfiler ${action} error: ${error.message}`);
            return { success: false, error: error.message };
        }
    }

    // ── Helpers ────────────────────────────────────────────────────────

    _validateAddressAndNetwork(data) {
        // Chat requests rarely name a chain ("profile 0x…"); BSC is the default.
        if (!data.network) data.network = 'bsc';
        this.validateParams(data, {
            address: { required: true, type: 'string' },
            network: { required: true, type: 'string', enum: ['bsc', 'ethereum'] }
        });
        // Normalize address to proper checksum to avoid ethers INVALID_ARGUMENT errors
        if (ethersLib?.ethers) {
            data.address = ethersLib.ethers.getAddress(data.address.toLowerCase());
        }
        return NETWORK_CONFIG[data.network];
    }

    _getProvider(networkCfg, rpcIndex = 0) {
        const { ethers } = ethersLib || {};
        if (!ethers) throw new Error('ethers not loaded');
        const url = networkCfg.rpcUrls[rpcIndex];
        if (!url) throw new Error(`No RPC URL available at index ${rpcIndex} for ${networkCfg.nativeSymbol}`);
        // Pin staticNetwork + disable batch to avoid the "id: null" rate-limit response bug
        const staticNetwork = ethers.Network.from(networkCfg.chainId);
        return new ethers.JsonRpcProvider(url, staticNetwork, {
            staticNetwork: true,
            batchMaxCount: 1
        });
    }

    /**
     * Run an RPC operation against a provider, rotating to the next RPC URL on
     * transient errors (429, timeouts, 5xx). Returns the operation result.
     */
    async _withProviderFallback(networkCfg, operation) {
        const urls = networkCfg.rpcUrls;
        let lastErr;
        for (let i = 0; i < urls.length; i++) {
            const provider = this._getProvider(networkCfg, i);
            try {
                return await operation(provider);
            } catch (err) {
                lastErr = err;
                if (!isTransientRpcError(err)) throw err;
                this.logger.warn(`RPC ${urls[i]} failed (${err.message?.slice(0, 80)}); trying next`);
            }
        }
        throw lastErr || new Error('All RPC endpoints exhausted');
    }

    async _getExplorerKey(networkCfg) {
        const cacheKey = `apikey:${networkCfg.chainId}`;
        const hit = apiKeyCache.get(cacheKey);
        if (hit !== undefined) return hit;

        let key = '';
        try {
            const stored = await PluginSettings.getCached('crypto', 'explorer_api_keys');
            // Single Etherscan V2 key works for all chains; check the chain's slot
            // first, then fall back to any stored key.
            const candidate = stored?.[networkCfg.explorerKeySlot] || stored?.eth || stored?.bsc;
            if (candidate) key = decrypt(candidate) || '';
        } catch (err) {
            this.logger.debug(`PluginSettings explorer_api_keys lookup failed: ${err.message}`);
        }
        if (!key) {
            key = process.env.ETHERSCAN_API_KEY ||
                  (networkCfg.legacyEnvKey && process.env[networkCfg.legacyEnvKey]) ||
                  '';
        }
        apiKeyCache.set(cacheKey, key);
        return key;
    }

    async _explorerGet(networkCfg, queryParams) {
        const apiKey = await this._getExplorerKey(networkCfg);
        const params = { chainid: networkCfg.chainId, ...queryParams };
        if (apiKey) params.apikey = apiKey;

        try {
            const { data } = await axios.get(ETHERSCAN_V2_URL, { params, timeout: 15000 });
            // V2 returns {status:"0", message:"NOTOK", result:"..."} for missing key,
            // {status:"0", message:"No transactions found", result:[]} for empty results.
            // Surface the missing-key case as null so callers can fall through gracefully.
            if (data?.status === '0' && !apiKey && /api key|apikey|missing|invalid/i.test(String(data.result))) {
                this.logger.warn(`Etherscan V2 rejected request — no API key configured (set ETHERSCAN_API_KEY)`);
                return null;
            }
            return data;
        } catch (error) {
            this.logger.warn(`Explorer API request failed: ${error.message}`);
            return null;
        }
    }

    async _getNativeBalanceUSD(balanceEth, networkCfg) {
        const cacheKey = `price_${networkCfg.nativeSymbol}`;
        let price = profileCache.get(cacheKey);
        if (!price) {
            try {
                const { data } = await axios.get(
                    `https://api.coingecko.com/api/v3/simple/price?ids=${networkCfg.nativeSymbol === 'BNB' ? 'binancecoin' : 'ethereum'}&vs_currencies=usd`,
                    { timeout: 10000 }
                );
                price = data[networkCfg.nativeSymbol === 'BNB' ? 'binancecoin' : 'ethereum']?.usd || 0;
                profileCache.set(cacheKey, price);
            } catch {
                price = 0;
            }
        }
        return { price, usdValue: parseFloat((balanceEth * price).toFixed(2)) };
    }

    async _isContract(networkCfg, address) {
        try {
            const code = await this._withProviderFallback(networkCfg, p => p.getCode(address));
            // EIP-7702: an EOA that delegates to a contract carries 0xef0100 + address
            // as its code. It is still a wallet, not a contract.
            return code !== '0x' && !/^0xef0100[0-9a-f]{40}$/i.test(code);
        } catch {
            return false;
        }
    }

    // Alchemy asset transfer -> the explorer's txlist shape the rest of this file reads.
    _fromAlchemyTransfer(t) {
        let value = '0';
        try { value = BigInt(t.rawContract?.value || '0x0').toString(); } catch { /* keep 0 */ }
        return {
            hash: t.hash,
            from: t.from,
            to: t.to,
            value,
            blockNumber: parseInt(t.blockNum, 16),
            timeStamp: String(Math.floor(Date.parse(t.metadata?.blockTimestamp) / 1000))
        };
    }

    // Native transfers sent AND received, oldest or newest first. Alchemy filters by
    // one side per call, so both sides are fetched and merged.
    async _alchemyTransfers(network, address, order, maxCount) {
        const base = { fromBlock: '0x0', category: ['external'], order, withMetadata: true, excludeZeroValue: false, maxCount: '0x' + maxCount.toString(16) };
        const [sent, received] = await Promise.all([
            alchemyRpc(network, 'alchemy_getAssetTransfers', [{ ...base, fromAddress: address }]),
            alchemyRpc(network, 'alchemy_getAssetTransfers', [{ ...base, toAddress: address }])
        ]);
        if (!sent && !received) return null;
        const seen = new Set();
        const all = [...(sent?.transfers || []), ...(received?.transfers || [])]
            .filter(t => !seen.has(t.hash) && seen.add(t.hash))
            .map(t => this._fromAlchemyTransfer(t))
            .sort((a, b) => order === 'asc' ? a.blockNumber - b.blockNumber : b.blockNumber - a.blockNumber);
        return { txs: all.slice(0, maxCount), more: !!(sent?.pageKey || received?.pageKey) };
    }

    /**
     * Oldest (up to 100) and newest transaction, plus a total count.
     * `txs` is null when no source could supply history — callers must treat that
     * as UNKNOWN, not as a wallet with no transactions.
     */
    async _getTransactionHistory(networkCfg, address) {
        let txs = null;
        let latestTx = null;
        let source = null;

        const data = await this._explorerGet(networkCfg, {
            module: 'account', action: 'txlist', address,
            startblock: 0, endblock: 99999999, page: 1, offset: 100, sort: 'asc'
        });
        if (data && Array.isArray(data.result)) {
            txs = data.result;
            source = 'etherscan';
            if (txs.length === 100) {
                const newest = await this._explorerGet(networkCfg, {
                    module: 'account', action: 'txlist', address,
                    startblock: 0, endblock: 99999999, page: 1, offset: 1, sort: 'desc'
                });
                if (Array.isArray(newest?.result)) latestTx = newest.result[0] || null;
            }
        } else {
            const oldest = await this._alchemyTransfers(networkCfg.network, address, 'asc', 100);
            if (oldest) {
                txs = oldest.txs;
                source = 'alchemy';
                if (oldest.more) {
                    const newest = await this._alchemyTransfers(networkCfg.network, address, 'desc', 1);
                    latestTx = newest?.txs[0] || null;
                }
            }
        }
        if (txs && !latestTx) latestTx = txs[txs.length - 1] || null;

        // The list is capped, so count separately. The nonce (transactions SENT) comes
        // from RPC, which works on every chain; a receive-only wallet has nonce 0, so
        // never report fewer than we actually listed.
        let totalCount = txs ? txs.length : null;
        try {
            const nonce = await this._withProviderFallback(networkCfg, p => p.getTransactionCount(address));
            totalCount = Math.max(nonce, totalCount || 0);
        } catch (err) {
            this.logger.debug(`Nonce lookup failed: ${err.message}`);
        }

        return { txs, latestTx, totalCount, source };
    }

    // Tokens the wallet holds, from Alchemy, in the shape tokens() returns. Metadata
    // costs a call per token, so only the first `withMetadata` get names/decimals.
    async _getAlchemyTokens(networkCfg, address, withMetadata = 20) {
        const held = await alchemyTokenBalances(networkCfg.network, address);
        if (!held) return null;
        const { ethers } = await getEthers();
        const shown = held.slice(0, withMetadata);
        const metadata = await alchemyTokenMetadata(networkCfg.network, shown.map(t => t.contractAddress));
        const described = shown.map((t, i) => {
            const meta = metadata?.[i];
            const decimals = Number.isInteger(meta?.decimals) ? meta.decimals : 18;
            return {
                contractAddress: t.contractAddress,
                symbol: meta?.symbol || 'UNKNOWN',
                name: meta?.name || 'Unknown Token',
                decimals,
                balance: parseFloat(ethers.formatUnits(t.rawBalance, decimals))
            };
        });
        return { tokens: described.filter(t => t.balance > 0), totalHeld: held.length };
    }

    // ── Commands ───────────────────────────────────────────────────────

    async profile(data) {
        const networkCfg = this._validateAddressAndNetwork(data);
        const { address, network } = data;

        const cacheKey = `profile_${network}_${address.toLowerCase()}`;
        const cached = profileCache.get(cacheKey);
        if (cached) return cached;

        await getEthers();
        const { ethers } = ethersLib;

        // Fetch in parallel — RPC calls go through the fallback wrapper so a
        // rate-limited node rotates instead of failing the whole profile.
        const [balanceWei, isContract, txHistory, goPlusData] = await Promise.all([
            this._withProviderFallback(networkCfg, p => p.getBalance(address)),
            this._isContract(networkCfg, address),
            this._getTransactionHistory(networkCfg, address),
            this._getGoPlusSecurity(networkCfg, address)
        ]);

        const balanceNative = parseFloat(ethers.formatEther(balanceWei));
        const { price, usdValue } = await this._getNativeBalanceUSD(balanceNative, networkCfg);

        // Wallet age from tx history
        let firstTxDate = null;
        let lastTxDate = null;
        let walletAgeDays = null;
        if (txHistory.txs?.length > 0) {
            firstTxDate = new Date(parseInt(txHistory.txs[0].timeStamp) * 1000).toISOString();
            lastTxDate = new Date(parseInt(txHistory.latestTx.timeStamp) * 1000).toISOString();
            walletAgeDays = Math.floor((Date.now() - parseInt(txHistory.txs[0].timeStamp) * 1000) / 86400000);
        }

        // Token count from explorer, else Alchemy holdings; null = unknown
        let tokenCount = null;
        const tokenData = await this._explorerGet(networkCfg, {
            module: 'account',
            action: 'tokentx',
            address,
            startblock: 0,
            endblock: 99999999,
            page: 1,
            offset: 1000,
            sort: 'desc'
        });
        if (tokenData && Array.isArray(tokenData.result)) {
            const uniqueTokens = new Set(tokenData.result.map(t => t.contractAddress.toLowerCase()));
            tokenCount = uniqueTokens.size;
        } else {
            const held = await alchemyTokenBalances(networkCfg.network, address);
            if (held) tokenCount = held.length;
        }

        // Risk flags
        const riskFlags = this._computeRiskFlags(walletAgeDays, txHistory, isContract, goPlusData);

        const result = {
            success: true,
            address,
            network,
            balance: {
                native: balanceNative,
                symbol: networkCfg.nativeSymbol,
                usd: usdValue,
                nativePrice: price
            },
            tokenCount,
            transactions: {
                total: txHistory.totalCount,
                firstTxDate,
                lastTxDate,
                walletAgeDays,
                historyAvailable: txHistory.txs !== null,
                source: txHistory.source
            },
            isContract,
            riskFlags
        };

        profileCache.set(cacheKey, result);
        this.logger.info(`Profiled wallet ${address} on ${network}: ${balanceNative} ${networkCfg.nativeSymbol}, ${txHistory.totalCount} txs, age ${walletAgeDays ?? 'unknown'} days`);
        return result;
    }

    async tokens(data) {
        const networkCfg = this._validateAddressAndNetwork(data);
        const { address, network } = data;

        const cacheKey = `tokens_${network}_${address.toLowerCase()}`;
        const cached = profileCache.get(cacheKey);
        if (cached) return cached;

        await getEthers();

        // Get token transfer events to find which tokens this wallet interacted with
        const tokenData = await this._explorerGet(networkCfg, {
            module: 'account',
            action: 'tokentx',
            address,
            startblock: 0,
            endblock: 99999999,
            page: 1,
            offset: 1000,
            sort: 'desc'
        });

        if (!tokenData || !Array.isArray(tokenData.result)) {
            const held = await this._getAlchemyTokens(networkCfg, address);
            if (!held) {
                return { success: false, address, network, error: `Token data is unavailable for ${network} right now` };
            }
            held.tokens.sort((a, b) => b.balance - a.balance);
            const result = { success: true, address, network, tokenCount: held.totalHeld, tokens: held.tokens, source: 'alchemy' };
            profileCache.set(cacheKey, result);
            return result;
        }
        if (tokenData.result.length === 0) {
            const result = { success: true, address, network, tokens: [], message: 'No token transfers found' };
            profileCache.set(cacheKey, result);
            return result;
        }

        // Aggregate unique tokens and their last known transfer amounts
        const tokenMap = new Map();
        for (const tx of tokenData.result) {
            const contract = tx.contractAddress.toLowerCase();
            if (!tokenMap.has(contract)) {
                tokenMap.set(contract, {
                    contractAddress: tx.contractAddress,
                    symbol: tx.tokenSymbol || 'UNKNOWN',
                    name: tx.tokenName || 'Unknown Token',
                    decimals: parseInt(tx.tokenDecimal) || 18,
                    lastTransfer: new Date(parseInt(tx.timeStamp) * 1000).toISOString()
                });
            }
        }

        // Query on-chain balances for top tokens (limit to 20 to avoid rate limits)
        const { ethers } = ethersLib;
        const erc20Abi = ['function balanceOf(address) view returns (uint256)'];

        const tokenEntries = Array.from(tokenMap.values()).slice(0, 20);
        const balanceResults = await Promise.allSettled(
            tokenEntries.map(async (token) => {
                try {
                    const balance = await this._withProviderFallback(networkCfg, (p) => {
                        const contract = new ethers.Contract(token.contractAddress, erc20Abi, p);
                        return contract.balanceOf(address);
                    });
                    const formatted = parseFloat(ethers.formatUnits(balance, token.decimals));
                    return { ...token, balance: formatted };
                } catch {
                    return { ...token, balance: null };
                }
            })
        );

        const tokens = balanceResults
            .filter(r => r.status === 'fulfilled' && r.value.balance !== null && r.value.balance > 0)
            .map(r => r.value)
            .sort((a, b) => b.balance - a.balance);

        const result = {
            success: true,
            address,
            network,
            tokenCount: tokens.length,
            tokens
        };

        profileCache.set(cacheKey, result);
        this.logger.info(`Found ${tokens.length} tokens with balance for ${address} on ${network}`);
        return result;
    }

    async riskScore(data) {
        const networkCfg = this._validateAddressAndNetwork(data);
        const { address, network } = data;

        const cacheKey = `risk_${network}_${address.toLowerCase()}`;
        const cached = profileCache.get(cacheKey);
        if (cached) return cached;

        await getEthers();

        const [isContract, txHistory, goPlusData] = await Promise.all([
            this._isContract(networkCfg, address),
            this._getTransactionHistory(networkCfg, address),
            this._getGoPlusSecurity(networkCfg, address)
        ]);

        let walletAgeDays = null;
        if (txHistory.txs?.length > 0) {
            walletAgeDays = Math.floor((Date.now() - parseInt(txHistory.txs[0].timeStamp) * 1000) / 86400000);
        }

        const flags = this._computeRiskFlags(walletAgeDays, txHistory, isContract, goPlusData);

        // Score calculation: start at 0 (safe), add points for each flag
        let score = 0;
        const scoring = {
            newWallet: 20,
            highValueTransfers: 15,
            isContract: 10,
            scamInteraction: 30,
            maliciousAddress: 40,
            honeypotInteraction: 25,
            mixerInteraction: 20,
            phishingActivity: 35,
            lowTxCount: 10,
            noTxHistory: 15
        };

        const activeFlags = [];
        for (const flag of flags) {
            if (scoring[flag.id] !== undefined) {
                score += scoring[flag.id];
                activeFlags.push({ ...flag, points: scoring[flag.id] });
            }
        }

        score = Math.min(score, 100);

        let riskLevel;
        if (score <= 20) riskLevel = 'low';
        else if (score <= 50) riskLevel = 'medium';
        else if (score <= 75) riskLevel = 'high';
        else riskLevel = 'critical';

        const result = {
            success: true,
            address,
            network,
            riskScore: score,
            riskLevel,
            isContract,
            flags: activeFlags,
            walletAgeDays
        };

        profileCache.set(cacheKey, result);
        this.logger.info(`Risk score for ${address} on ${network}: ${score}/100 (${riskLevel})`);
        return result;
    }

    // ── GoPlus Security API ───────────────────────────────────────────

    async _getGoPlusSecurity(networkCfg, address) {
        const cacheKey = `goplus_${networkCfg.goPlusChainId}_${address.toLowerCase()}`;
        const cached = profileCache.get(cacheKey);
        if (cached) return cached;

        try {
            const { data } = await axios.get(
                `https://api.gopluslabs.io/api/v1/address_security/${address}?chain_id=${networkCfg.goPlusChainId}`,
                { timeout: 10000 }
            );

            if (data?.code === 1 && data.result) {
                profileCache.set(cacheKey, data.result);
                return data.result;
            }
            return null;
        } catch (error) {
            this.logger.warn(`GoPlus API failed for ${address}: ${error.message}`);
            return null;
        }
    }

    // ── Risk Flag Computation ─────────────────────────────────────────

    _computeRiskFlags(walletAgeDays, txHistory, isContract, goPlusData) {
        const flags = [];

        // New wallet (< 7 days)
        if (walletAgeDays !== null && walletAgeDays < 7) {
            flags.push({ id: 'newWallet', label: 'New wallet', detail: `Wallet is only ${walletAgeDays} day(s) old` });
        }

        // No transaction history at all. Skipped when history is unknown (txs null):
        // an unavailable source is not evidence of an empty wallet.
        if (txHistory.txs !== null) {
            if (txHistory.txs.length === 0 && !txHistory.totalCount) {
                flags.push({ id: 'noTxHistory', label: 'No transaction history', detail: 'Address has no recorded transactions' });
            } else if (txHistory.totalCount < 5) {
                flags.push({ id: 'lowTxCount', label: 'Low transaction count', detail: `Only ${txHistory.totalCount} transactions` });
            }
        }

        // High-value transfers (> 10 ETH/BNB in a single tx)
        const highValueThreshold = 10n * (10n ** 18n); // 10 native tokens in wei
        const hasHighValue = (txHistory.txs || []).some(tx => {
            try { return BigInt(tx.value) >= highValueThreshold; } catch { return false; }
        });
        if (hasHighValue) {
            flags.push({ id: 'highValueTransfers', label: 'High-value transfers detected', detail: 'At least one transaction >= 10 native tokens' });
        }

        // Contract address
        if (isContract) {
            flags.push({ id: 'isContract', label: 'Address is a contract', detail: 'This is a smart contract, not an EOA' });
        }

        // GoPlus flags
        if (goPlusData) {
            if (goPlusData.malicious_address === '1') {
                flags.push({ id: 'maliciousAddress', label: 'Known malicious address', detail: 'Flagged by GoPlus as malicious' });
            }
            if (goPlusData.honeypot_related_address === '1') {
                flags.push({ id: 'honeypotInteraction', label: 'Honeypot interaction', detail: 'Associated with honeypot contracts' });
            }
            if (goPlusData.phishing_activities === '1') {
                flags.push({ id: 'phishingActivity', label: 'Phishing activity', detail: 'Flagged for phishing activity' });
            }
            if (goPlusData.blackmail_activities === '1') {
                flags.push({ id: 'scamInteraction', label: 'Blackmail/scam activity', detail: 'Flagged for blackmail or scam activity' });
            }
            if (goPlusData.mixing_activities === '1') {
                flags.push({ id: 'mixerInteraction', label: 'Mixer usage', detail: 'Associated with mixing/tumbling services' });
            }
        }

        return flags;
    }
}
