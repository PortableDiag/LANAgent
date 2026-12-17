import { BaseStrategy } from './BaseStrategy.js';
import { logger } from '../../../utils/logger.js';

/**
 * Dollar Cost Averaging (DCA) Strategy
 * Goal: Steadily accumulate native tokens by buying regularly regardless of price
 *
 * Logic:
 * - Buy a fixed amount at regular intervals
 * - Optional: Buy more when price drops significantly (value averaging)
 * - Dynamically adjusts buy intervals based on market volatility
 * - Never sells - pure accumulation strategy
 * - Reduces timing risk and emotional decision-making
 */

/** The most a dip tier may multiply a buy by. */
export const MAX_DIP_MULTIPLIER = 5;

export class DCAStrategy extends BaseStrategy {
    constructor() {
        super(
            'dca',
            'Dollar Cost Averaging - Buy regularly to accumulate tokens over time'
        );

        // Strategy-specific config
        this.config = {
            ...this.config,
            // DCA settings
            buyAmountUSD: 10,           // Fixed USD amount per buy
            buyIntervalHours: 24,       // Buy every 24 hours
            valueAveraging: true,       // Enable value averaging (buy more when cheap)
            dipThreshold: -5,           // Buy extra when price down 5%+
            dipMultiplier: 1.5,         // Buy 1.5x on dips
            dipTiers: [],               // Multi-tier dip thresholds for value averaging
            riskTolerance: 0.5,         // Risk tolerance level (0 to 1)
            // Per-asset settings
            assetSettings: {
                'BNB': { buyAmountUSD: 10, intervalHours: 24 },
                'ETH': { buyAmountUSD: 15, intervalHours: 24 },
                'MATIC': { buyAmountUSD: 5, intervalHours: 48 }
            }
        };

        // DCA-specific state
        this.state = {
            ...this.state,
            lastBuyTime: {},         // Per-network last buy timestamp
            totalInvested: {},       // Per-network total USD invested
            averageBuyPrice: {},     // Per-network average buy price
            buyCount: {},            // Per-network number of buys
            totalTokensBought: {}    // Per-network total tokens accumulated
        };
    }

    /**
     * Get settings for a specific asset
     */
    getAssetSettings(symbol) {
        const custom = this.config.assetSettings[symbol];
        if (custom) {
            return {
                buyAmountUSD: custom.buyAmountUSD,
                intervalHours: custom.intervalHours
            };
        }
        return {
            buyAmountUSD: this.config.buyAmountUSD,
            intervalHours: this.config.buyIntervalHours
        };
    }

    /**
     * Calculate market volatility index from price history
     */
    calculateVolatilityIndex(marketData, symbol) {
        try {
            const priceHistory = marketData.priceHistory?.[symbol];
            if (!priceHistory || priceHistory.length < 2) {
                return 0;
            }

            const priceChanges = priceHistory.slice(1).map((price, index) => {
                return Math.abs((price - priceHistory[index]) / priceHistory[index]);
            });

            return priceChanges.reduce((sum, change) => sum + change, 0) / priceChanges.length;
        } catch (error) {
            logger.error(`Error calculating volatility index for ${symbol}: ${error.message}`);
            return 0;
        }
    }

    /**
     * Adjust buy interval based on market volatility
     */
    adjustBuyInterval(symbol, marketData) {
        const volatilityIndex = this.calculateVolatilityIndex(marketData, symbol);
        const settings = this.getAssetSettings(symbol);

        if (volatilityIndex > 0.05) {
            settings.intervalHours = Math.max(1, settings.intervalHours / 2);
        } else if (volatilityIndex < 0.02) {
            settings.intervalHours = Math.min(48, settings.intervalHours * 2);
        }

        logger.info(`Adjusted buy interval for ${symbol} to ${settings.intervalHours}h (volatility: ${volatilityIndex.toFixed(4)})`);
    }

    /**
     * Adjust buy amount based on market volatility and risk tolerance
     */
    adjustBuyAmount(symbol, marketData) {
        const volatilityIndex = this.calculateVolatilityIndex(marketData, symbol);
        const settings = this.getAssetSettings(symbol);
        const riskAdjustedAmount = settings.buyAmountUSD * (1 - this.config.riskTolerance * volatilityIndex);

        logger.info(`Adjusted buy amount for ${symbol} to $${riskAdjustedAmount.toFixed(2)} (volatility: ${volatilityIndex.toFixed(4)})`);
        return riskAdjustedAmount;
    }

    /**
     * Check if it's time to buy for a network
     */
    isTimeToBy(network) {
        const lastBuy = this.state.lastBuyTime[network];
        if (!lastBuy) return true;

        const settings = this.getAssetSettings(network);
        const intervalMs = settings.intervalHours * 60 * 60 * 1000;
        return Date.now() - new Date(lastBuy).getTime() >= intervalMs;
    }

    /**
     * The buy multiplier for a price change, or null when it is not a dip.
     * With `dipTiers` ([{ threshold: -10, multiplier: 2 }, ...]) the deepest tier the change has reached applies;
     * without valid tiers the single dipThreshold / dipMultiplier applies, as before.
     * A tier counts only when its threshold is a negative percent and its multiplier is a number above 0; a multiplier
     * above MAX_DIP_MULTIPLIER is cut to it, so a typo (20 for 2.0) cannot buy twenty times the amount.
     * @param {number} priceChange - Percentage price change from baseline
     * @returns {number|null}
     */
    _getDipMultiplier(priceChange) {
        const tiers = (Array.isArray(this.config.dipTiers) ? this.config.dipTiers : [])
            .map(t => ({ threshold: Number(t?.threshold), multiplier: Number(t?.multiplier) }))
            .filter(t => Number.isFinite(t.threshold) && t.threshold < 0 && Number.isFinite(t.multiplier) && t.multiplier > 0)
            .sort((a, b) => a.threshold - b.threshold); // most negative first: the deepest tier reached wins
        if (tiers.length > 0) {
            const tier = tiers.find(t => priceChange <= t.threshold);
            return tier ? Math.min(tier.multiplier, MAX_DIP_MULTIPLIER) : null;
        }
        return priceChange <= this.config.dipThreshold ? this.config.dipMultiplier : null;
    }

    /**
     * Analyze market for DCA opportunities
     */
    async analyze(marketData, portfolio, network, networkMode, tokenConfig) {
        const analysis = {
            network,
            networkMode,
            opportunity: null,
            currentPrice: 0,
            timeToBy: false,
            isDip: false,
            buyMultiplier: 1,
            reason: null
        };

        const symbol = tokenConfig.symbol.replace('t', '');
        const pricePair = `${symbol}/USD`;
        const currentPrice = marketData.prices[pricePair]?.price;

        if (!currentPrice) {
            analysis.reason = `No price data for ${pricePair}`;
            return analysis;
        }

        analysis.currentPrice = currentPrice;

        // Adjust buy interval based on volatility
        this.adjustBuyInterval(symbol, marketData);

        analysis.timeToBy = this.isTimeToBy(network);

        // Check for dip (value averaging)
        if (this.config.valueAveraging) {
            const baseline = this.getBaseline(network, pricePair, networkMode);
            if (baseline) {
                const priceChange = ((currentPrice - baseline.price) / baseline.price) * 100;
                const multiplier = this._getDipMultiplier(priceChange);
                if (multiplier !== null) {
                    analysis.isDip = true;
                    analysis.buyMultiplier = multiplier;
                    analysis.priceChange = priceChange;
                }
            } else {
                // Set initial baseline
                this.setBaseline(network, pricePair, networkMode, currentPrice);
            }
        }

        // Determine if we should buy
        if (analysis.timeToBy) {
            const settings = this.getAssetSettings(symbol);
            let buyAmountUSD = this.adjustBuyAmount(symbol, marketData) * analysis.buyMultiplier;

            analysis.opportunity = {
                action: 'dca_buy',
                buyAmountUSD,
                reason: analysis.isDip
                    ? `DCA buy + dip detected (${analysis.priceChange?.toFixed(2)}% down). Buying $${buyAmountUSD.toFixed(2)} of ${symbol}`
                    : `Regular DCA buy. Purchasing $${buyAmountUSD.toFixed(2)} of ${symbol}`,
                confidence: 85, // DCA is a disciplined strategy, high confidence
                currentPrice,
                isDip: analysis.isDip,
                multiplier: analysis.buyMultiplier
            };
        } else {
            const lastBuy = this.state.lastBuyTime[network];
            const settings = this.getAssetSettings(symbol);
            const nextBuyTime = new Date(new Date(lastBuy).getTime() + settings.intervalHours * 60 * 60 * 1000);
            analysis.reason = `Next DCA buy scheduled for ${nextBuyTime.toISOString()}`;
        }

        return analysis;
    }

    /**
     * Make trading decisions
     */
    async decide(analyses, portfolio, config) {
        const decisions = [];

        for (const analysis of analyses) {
            if (!analysis.opportunity) continue;

            const { opportunity, network, currentPrice } = analysis;
            const balance = portfolio.balances[network];

            if (!balance) continue;

            // For DCA, we need stablecoin balance to buy with
            // In testnet, we might use native token value as proxy
            const nativeBalance = parseFloat(balance.native) || 0;

            // Calculate how much native token to buy based on USD amount
            const tokenAmount = opportunity.buyAmountUSD / currentPrice;

            // Check if we have enough to make the trade worthwhile
            if (tokenAmount >= config.minTradeValueNative) {
                decisions.push({
                    strategy: this.name,
                    network,
                    action: 'dca_buy',
                    amountUSD: opportunity.buyAmountUSD,
                    amountToken: tokenAmount.toString(),
                    symbol: balance.symbol,
                    reason: opportunity.reason,
                    confidence: opportunity.confidence,
                    priceAtDecision: currentPrice,
                    isDip: opportunity.isDip,
                    expectedSlippage: config.slippageTolerance
                });
                this.state.tradesProposed++;
            }
        }

        if (decisions.length > 0) {
            this.state.lastDecision = {
                timestamp: new Date(),
                decisions
            };
        }

        return decisions;
    }

    /**
     * Record a DCA buy
     */
    recordDCABuy(network, amountUSD, amountToken, price) {
        // Update last buy time
        this.state.lastBuyTime[network] = new Date();

        // Update total invested
        this.state.totalInvested[network] = (this.state.totalInvested[network] || 0) + amountUSD;

        // Update buy count
        this.state.buyCount[network] = (this.state.buyCount[network] || 0) + 1;

        // Update total tokens bought. A missing or unparseable amount must not
        // turn the running total into NaN for good.
        const tokens = parseFloat(amountToken);
        if (Number.isFinite(tokens) && tokens > 0) {
            this.state.totalTokensBought[network] = (this.state.totalTokensBought[network] || 0) + tokens;
        }

        // Update average buy price
        const prevAvg = this.state.averageBuyPrice[network] || 0;
        const prevCount = (this.state.buyCount[network] || 1) - 1;
        this.state.averageBuyPrice[network] = ((prevAvg * prevCount) + price) / this.state.buyCount[network];

        // Record the trade
        this.recordTrade({
            network,
            action: 'dca_buy',
            amountUSD,
            amountToken,
            price,
            averageBuyPrice: this.state.averageBuyPrice[network],
            totalInvested: this.state.totalInvested[network]
        });
    }

    /**
     * Get performance metrics for a network
     * @param {string} network - Network identifier
     * @param {number} [currentPrice] - Current price of the token (optional)
     * @returns {Object} Performance metrics including totalInvested, totalTokens, averageBuyPrice,
     *                   costBasis, and if currentPrice is provided, currentValue, unrealizedPnL, ROI
     *
     * averageBuyPrice is the plain mean of the prices paid. With equal-dollar buys
     * the price actually paid per token is lower (more tokens are bought when the
     * price is low), so costBasis = totalInvested / totalTokens is the figure to
     * judge a DCA position by.
     */
    getPerformanceMetrics(network, currentPrice) {
        const totalInvested = this.state.totalInvested[network] || 0;
        const totalTokens = this.state.totalTokensBought[network] || 0;
        const averageBuyPrice = this.state.averageBuyPrice[network] || 0;
        const metrics = {
            network,
            totalInvested,
            totalTokens,
            averageBuyPrice,
            costBasis: totalTokens > 0 ? totalInvested / totalTokens : null
        };
        if (Number.isFinite(currentPrice) && totalTokens > 0) {
            const currentValue = totalTokens * currentPrice;
            const unrealizedPnL = currentValue - totalInvested;
            const ROI = totalInvested > 0 ? (unrealizedPnL / totalInvested) * 100 : 0;
            metrics.currentValue = currentValue;
            metrics.unrealizedPnL = unrealizedPnL;
            metrics.ROI = ROI;
        }
        return metrics;
    }

    /**
     * Strategy info plus the DCA accumulation figures, so they show up in
     * GET /api/crypto/strategy/info/dca (getDCAStats had no caller).
     */
    getInfo() {
        return { ...super.getInfo(), dca: this.getDCAStats() };
    }

    /**
     * Get DCA statistics
     */
    getDCAStats() {
        const performanceMetrics = {};
        for (const network of Object.keys(this.state.totalInvested)) {
            performanceMetrics[network] = this.getPerformanceMetrics(network);
        }
        return {
            lastBuyTime: this.state.lastBuyTime,
            totalInvested: this.state.totalInvested,
            averageBuyPrice: this.state.averageBuyPrice,
            buyCount: this.state.buyCount,
            totalTokensBought: this.state.totalTokensBought,
            performanceMetrics,
            config: {
                buyAmountUSD: this.config.buyAmountUSD,
                intervalHours: this.config.buyIntervalHours,
                valueAveraging: this.config.valueAveraging,
                dipTiers: this.config.dipTiers,
                riskTolerance: this.config.riskTolerance
            }
        };
    }
}

export default DCAStrategy;
