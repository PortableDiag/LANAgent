import { EventEmitter } from "events";
import { logger } from "../utils/logger.js";
import { retryOperation } from '../utils/retryUtils.js';

const RECENT_WINDOW = 20;                 // calls the response-time alert looks at
const ALERT_REPEAT_MS = 60 * 60 * 1000;   // a lasting condition is repeated at most hourly

export class BaseProvider extends EventEmitter {
  constructor(name, config = {}) {
    super();
    this.name = name;
    this.config = config;
    this.isActive = false;
    this.simulationMode = config.simulationMode || false;
    // Does generateResponse() honour options.enableWebSearch by calling a real search tool?
    // Providers that leave this false answer search queries from training data instead —
    // silently, and slowly. Callers should check before asking one to search.
    this.supportsWebSearch = false;
    this.metrics = {
      totalRequests: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      errors: 0,
      averageResponseTime: 0,
      tokensByDay: {},
      tokensByModel: {},
      costEstimate: 0
    };
    // Model calls take seconds, not milliseconds: the old 1000 ms default, checked against the
    // lifetime average, was crossed for good after the first few calls and then warned on every
    // call (934 "High response time" warnings on 2026-10-02). Alerts now judge the last
    // RECENT_WINDOW calls and fire on a change (and at most hourly while it stays high).
    this.alertThresholds = {
      responseTime: config.responseTimeThreshold || Number(process.env.PROVIDER_ALERT_RESPONSE_MS) || 60000,
      errorRate: config.errorRateThreshold || 0.1 // 10%
    };
    this.recentResponseTimes = [];
    this.alertState = {};
    // Token usage batching — flush via insertMany instead of per-request create
    this.tokenUsageQueue = [];
    this.queueThreshold = config.queueThreshold || 10;
    this.queueFlushInterval = config.queueFlushInterval || 5000;
    // unref()'d: this is a batching optimisation, and a ref'd interval per provider
    // instance means constructing ANY provider is enough to pin the event loop open
    // for the life of the process. There is a shutdown() that clears it, but a
    // timer must not be the thing keeping a finished process alive when nobody
    // calls it — several unit test files hung forever on exactly this. The queue
    // also flushes on `queueThreshold`, so batching still works; unref only means
    // the interval cannot by itself hold the loop open.
    this._flushTimer = setInterval(() => this.flushTokenUsageQueue(), this.queueFlushInterval);
    this._flushTimer.unref?.();
  }

  async initialize() {
    logger.info(`Initializing ${this.name} provider`);
    // Override in subclasses
  }

  async generateResponse(prompt, options = {}) {
    if (this.simulationMode) {
      logger.info(`[Simulation] ${this.name}.generateResponse called`);
      return { text: "Simulated response", tokens: 10 };
    }
    throw new Error("generateResponse must be implemented by subclass");
  }

  /**
   * The wall-clock budget this provider allows ONE generateResponse() call before
   * it aborts, in ms — or null when the provider imposes no budget it can describe.
   *
   * Callers that wrap generateResponse() in their own watchdog must derive it from
   * this rather than hard-coding one, and must sit ABOVE it. A caller deadline
   * shorter than the provider's own budget can never be satisfied: the caller gives
   * up while the request is still legitimately in flight, so the slow tail of calls
   * can never succeed — a permanent failure that looks like a flaky provider. The
   * capability scanner raced a hard-coded 60s against HuggingFace's 90s budget and
   * lost 15-24% of its analyses that way; ollama's budget is 600s, which the same
   * deadline would truncate by an order of magnitude.
   */
  getGenerationTimeoutMs(options = {}) {
    const budget = Number(this.requestTimeoutMs ?? this.timeout);
    return Number.isFinite(budget) && budget > 0 ? budget : null;
  }

  async generateEmbedding(text) {
    if (this.simulationMode) {
      logger.info(`[Simulation] ${this.name}.generateEmbedding called`);
      return { embedding: [0.1, 0.2, 0.3], tokens: 5 };
    }
    throw new Error("generateEmbedding must be implemented by subclass");
  }

  async transcribeAudio(audioBuffer) {
    if (this.simulationMode) {
      logger.info(`[Simulation] ${this.name}.transcribeAudio called`);
      return { transcript: "Simulated transcript", tokens: 15 };
    }
    throw new Error("transcribeAudio must be implemented by subclass");
  }

  async generateSpeech(text, options = {}) {
    if (this.simulationMode) {
      logger.info(`[Simulation] ${this.name}.generateSpeech called`);
      return { audioBuffer: Buffer.from("Simulated audio"), tokens: 20 };
    }
    throw new Error("generateSpeech must be implemented by subclass");
  }

  async analyzeImage(imageBuffer, prompt) {
    if (this.simulationMode) {
      logger.info(`[Simulation] ${this.name}.analyzeImage called`);
      return { analysis: "Simulated analysis", tokens: 25 };
    }
    throw new Error("analyzeImage must be implemented by subclass");
  }

  async updateMetrics(requestTime, usage = {}) {
    this.metrics.totalRequests++;
    
    let inputTokens, outputTokens, totalTokens;
    
    if (usage.input_tokens !== undefined && usage.output_tokens !== undefined) {
      inputTokens = usage.input_tokens;
      outputTokens = usage.output_tokens;
      totalTokens = inputTokens + outputTokens;
    } else if (usage.prompt_tokens !== undefined || usage.completion_tokens !== undefined) {
      inputTokens = usage.prompt_tokens || 0;
      outputTokens = usage.completion_tokens || 0;
      totalTokens = usage.total_tokens || (inputTokens + outputTokens);
    } else {
      inputTokens = usage.inputTokens || 0;
      outputTokens = usage.outputTokens || 0;
      totalTokens = usage.totalTokens || (inputTokens + outputTokens);
    }
    
    this.metrics.inputTokens += inputTokens;
    this.metrics.outputTokens += outputTokens;
    this.metrics.totalTokens += totalTokens;
    
    const today = new Date().toISOString().split('T')[0];
    if (!this.metrics.tokensByDay[today]) {
      this.metrics.tokensByDay[today] = { input: 0, output: 0, total: 0 };
    }
    this.metrics.tokensByDay[today].input += inputTokens;
    this.metrics.tokensByDay[today].output += outputTokens;
    this.metrics.tokensByDay[today].total += totalTokens;
    
    const model = usage.model || this.config.model || 'unknown';
    if (!this.metrics.tokensByModel[model]) {
      this.metrics.tokensByModel[model] = { input: 0, output: 0, total: 0, count: 0 };
    }
    this.metrics.tokensByModel[model].input += inputTokens;
    this.metrics.tokensByModel[model].output += outputTokens;
    this.metrics.tokensByModel[model].total += totalTokens;
    this.metrics.tokensByModel[model].count += 1;
    
    let requestCost = 0;
    // Use directCost for image/video generation (priced per-generation, not per-token)
    if (usage.directCost !== undefined) {
      requestCost = usage.directCost;
      this.metrics.costEstimate += requestCost;
    } else if (this.calculateCost) {
      const tempMetrics = {
        tokensByModel: {
          [model]: { input: inputTokens, output: outputTokens }
        }
      };
      requestCost = this.calculateCost(tempMetrics);
      this.metrics.costEstimate = this.calculateCost(this.metrics);
    }
    
    this.recentResponseTimes.push(requestTime);
    if (this.recentResponseTimes.length > RECENT_WINDOW) this.recentResponseTimes.shift();

    const prevAvg = this.metrics.averageResponseTime;
    this.metrics.averageResponseTime = 
      (prevAvg * (this.metrics.totalRequests - 1) + requestTime) / this.metrics.totalRequests;
    
    this.tokenUsageQueue.push({
      provider: this.name.toLowerCase(),
      model,
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      totalTokens,
      cost: requestCost,
      responseTime: requestTime,
      requestType: usage.requestType || 'chat',
      success: true,
      userId: usage.userId,
      metadata: usage.metadata
    });

    if (this.tokenUsageQueue.length >= this.queueThreshold) {
      this.flushTokenUsageQueue();
    }

    this.checkAlerts();
  }

  checkAlerts() {
    const times = this.recentResponseTimes || [];
    const recentAvg = times.length ? times.reduce((a, b) => a + b, 0) / times.length : 0;
    this._alertOnChange('High response time', times.length >= 5 && recentAvg > this.alertThresholds.responseTime,
      `${this.name}: the last ${times.length} calls averaged ${Math.round(recentAvg)} ms (threshold ${this.alertThresholds.responseTime} ms)`);
    const total = this.metrics.totalRequests + this.metrics.errors;
    const errorRate = total ? this.metrics.errors / total : 0;
    this._alertOnChange('High error rate', total >= 10 && errorRate > this.alertThresholds.errorRate,
      `${this.name}: ${(errorRate * 100).toFixed(1)}% of calls failed (threshold ${(this.alertThresholds.errorRate * 100).toFixed(0)}%)`);
  }

  /** Warn when a condition starts (and hourly while it lasts); note once when it clears. */
  _alertOnChange(title, on, message) {
    const st = this.alertState[title] || (this.alertState[title] = { firing: false, at: 0 });
    const now = Date.now();
    if (on) {
      if (!st.firing || now - st.at >= ALERT_REPEAT_MS) {
        st.firing = true; st.at = now;
        this.emitAlert(title, message);
      }
    } else if (st.firing) {
      st.firing = false;
      logger.info(`Alert cleared: ${title} - ${message}`);
    }
  }

  emitAlert(title, message) {
    logger.warn(`Alert: ${title} - ${message}`);
    this.emit('alert', { title, message });
  }

  getMetrics() {
    return { ...this.metrics };
  }

  activate() {
    this.isActive = true;
    // deactivate() clears the flush timer; a provider switched away from and
    // back again would otherwise only flush token usage at the queue threshold.
    if (!this._flushTimer) {
      this._flushTimer = setInterval(() => this.flushTokenUsageQueue(), this.queueFlushInterval);
      this._flushTimer.unref?.();
    }
    this.emit("activated");
  }

  async flushTokenUsageQueue() {
    if (this.tokenUsageQueue.length === 0) return;
    const queueCopy = [...this.tokenUsageQueue];
    this.tokenUsageQueue = [];
    try {
      const { TokenUsage } = await import('../models/TokenUsage.js');
      await retryOperation(() => TokenUsage.insertMany(queueCopy), { retries: 3, context: 'TokenUsagePersist' });
      logger.debug(`Token usage batch persisted for ${this.name}: ${queueCopy.length} records`);
    } catch (error) {
      logger.error(`Failed to persist token usage batch for ${this.name} (${queueCopy.length} records lost):`, error);
    }
  }

  deactivate() {
    this.isActive = false;
    if (this._flushTimer) {
      clearInterval(this._flushTimer);
      this._flushTimer = null;
    }
    this.flushTokenUsageQueue();
    this.emit("deactivated");
  }

  updateAvailableModels(models) {
    logger.info(`Updating available models for ${this.name}:`,
      Array.isArray(models) ? `${models.length} models` : 'model categories');

    if (Array.isArray(models)) {
      this.availableModels = models;
    } else if (models && typeof models === 'object') {
      // Categorized catalog ({chat:[...], vision:[...]}) is an AVAILABILITY
      // list, not configuration. Object.assign-ing it into this.models used
      // to clobber models.chat with an array, and every subsequent request
      // 400'd ("expected string, received array" — HF, daily at 03:00).
      this.availableModelsByCategory = models;
      if (Array.isArray(models.chat)) this.availableModels = models.chat;
    }

    this.emit('models-updated', models);
  }

  getAvailableModels() {
    if (this.availableModels) {
      return this.availableModels;
    }
    
    if (this.models && typeof this.models === 'object' && !Array.isArray(this.models)) {
      return [];
    }
    
    return this.models || [];
  }

  /**
   * Update the configuration dynamically and apply changes to the provider's behavior at runtime.
   * @param {Object} newConfig - The new configuration parameters.
   */
  updateConfig(newConfig) {
    try {
      this.config = { ...this.config, ...newConfig };
      logger.info(`Configuration updated for ${this.name}`);
      this.emit('config-updated', this.config);
    } catch (error) {
      logger.error(`Failed to update configuration for ${this.name}:`, error);
    }
  }

  /**
   * Update alert thresholds dynamically and emit an event when thresholds are updated.
   * @param {Object} newThresholds - The new alert threshold values.
   */
  updateAlertThresholds(newThresholds) {
    try {
      this.alertThresholds = { ...this.alertThresholds, ...newThresholds };
      logger.info(`Alert thresholds updated for ${this.name}`);
      this.emit('alert-thresholds-updated', this.alertThresholds);
    } catch (error) {
      logger.error(`Failed to update alert thresholds for ${this.name}:`, error);
    }
  }

  /**
   * Perform a health check to ensure the provider is functioning correctly.
   * @returns {Object} - The health status of the provider.
   */
  healthCheck() {
    const status = {
      isActive: this.isActive,
      totalRequests: this.metrics.totalRequests,
      errorRate: this.metrics.errors / this.metrics.totalRequests,
      averageResponseTime: this.metrics.averageResponseTime
    };
    logger.info(`Health check for ${this.name}:`, status);
    return status;
  }

  /**
   * Retrieve detailed token usage statistics.
   * @returns {Object} - A comprehensive breakdown of token usage by model, day, and request type.
   */
  async getDetailedTokenUsageStats() {
    try {
      const detailedStats = {
        tokensByDay: this.metrics.tokensByDay,
        tokensByModel: this.metrics.tokensByModel,
        totalTokens: this.metrics.totalTokens,
        totalRequests: this.metrics.totalRequests,
        averageResponseTime: this.metrics.averageResponseTime,
        costEstimate: this.metrics.costEstimate
      };
      logger.info(`Detailed token usage stats for ${this.name}:`, detailedStats);
      return detailedStats;
    } catch (error) {
      logger.error(`Failed to retrieve detailed token usage stats for ${this.name}:`, error);
      throw new Error('Failed to retrieve detailed token usage statistics');
    }
  }
}
