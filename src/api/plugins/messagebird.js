import { BasePlugin } from '../core/basePlugin.js';
import { PluginSettings } from '../../models/PluginSettings.js';
import axios from 'axios';
import { retryOperation } from '../../utils/retryUtils.js';
import { safeJsonParse } from '../../utils/jsonUtils.js';

export default class MessageBirdPlugin extends BasePlugin {
  constructor(agent) {
    super(agent);
    this.name = 'messagebird';
    this.version = '1.0.0';
    this.description = 'Global communication API for SMS, chat, and voice';

    this.requiredCredentials = [
      { key: 'apiKey', label: 'API Key', envVar: 'MESSAGEBIRD_API_KEY', required: true }
    ];

    this.commands = [
      {
        command: 'sendSMS',
        description: 'Send an SMS to a recipient',
        usage: 'sendSMS({ originator: "YourName", recipient: "+1234567890", message: "Hello!" })',
        examples: [
          'send an SMS to John saying hello',
          'text my friend about the meeting',
          'send a message to +1234567890'
        ]
      },
      {
        command: 'sendBulkSMS',
        description: 'Send one SMS to multiple recipients',
        usage: 'sendBulkSMS({ originator: "YourName", recipients: ["+1234567890", "+1987654321"], message: "Hello!" })',
        examples: [
          'send an SMS to multiple recipients',
          'text the team about the meeting',
          'send a bulk message to these phone numbers'
        ]
      },
      {
        command: 'sendMMS',
        description: 'Send an MMS with media to a recipient',
        usage: 'sendMMS({ originator: "YourName", recipient: "+1234567890", message: "Check this out!", mediaUrl: "https://example.com/image.jpg" })',
        examples: [
          'send an MMS to John with a photo',
          'send a picture message to +1234567890',
          'MMS a photo to my friend'
        ]
      },
      {
        command: 'getBalance',
        description: 'Retrieve account balance',
        usage: 'getBalance()',
        examples: [
          'check my MessageBird account balance',
          'how much balance do I have left',
          'account balance status'
        ]
      },
      {
        command: 'getMessageStatus',
        description: 'Get delivery status of a sent message',
        usage: 'getMessageStatus({ messageId: "<id>" })',
        examples: [
          'check status for message 1234567890',
          'what is the delivery status of my last SMS',
          'get delivery details for message id abcdef'
        ]
      },
      {
        command: 'listMessages',
        description: 'Retrieve paginated message history with optional filtering',
        usage: 'listMessages({ limit: 20, offset: 0, status: "delivered", direction: "mt", dateFrom: "2024-01-01T00:00:00Z", dateTo: "2024-12-31T23:59:59Z" })',
        examples: [
          'list recent messages',
          'show message history for last week',
          'get all delivered messages',
          'list messages from January 2024',
          'show messages between two dates'
        ]
      }
    ];

    this.config = {
      apiKey: null,
      baseUrl: 'https://rest.messagebird.com',
      // MessageBird accepts at most 50 recipients per /messages request.
      maxBatchSize: 50
    };

    this.initialized = false;
    this.cache = new Map();
  }

  async initialize() {
    this.logger.info(`Initializing ${this.name} plugin...`);

    try {
      const credentials = await this.loadCredentials(this.requiredCredentials);
      this.config.apiKey = credentials.apiKey;
      this.logger.info('Loaded API credentials');

      const savedConfig = await PluginSettings.getCached(this.name, 'config');
      if (savedConfig) {
        const { apiKey, ...otherConfig } = savedConfig;
        Object.assign(this.config, otherConfig);
        this.logger.info('Loaded cached configuration');
      }

      if (!this.config.apiKey) {
        this.logger.warn('API key not configured - plugin will have limited functionality');
      }

      const { apiKey, ...configToCache } = this.config;
      await PluginSettings.setCached(this.name, 'config', configToCache);

      this.initialized = true;
      this.logger.info(`${this.name} plugin initialized successfully`);
    } catch (error) {
      if (error && error.message && (error.message.includes('Missing required credentials') || /API[_-]?KEY.*(required|missing|not configured)/i.test(error.message) || /environment variable .* (required|not set)/i.test(error.message) || /credentials? (not configured|missing|required)/i.test(error.message))) {
        this.logger.warn(`Failed to initialize ${this.name} plugin: ${error.message}`);
      } else {
        this.logger.error(`Failed to initialize ${this.name} plugin:`, error);
      }
      throw error;
    }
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

    if (params.needsParameterExtraction && this.agent.providerManager) {
      const extracted = await this.extractParameters(params.originalInput || params.input, action);
      Object.assign(data, extracted);
    }

    try {
      switch (action) {
        
        case 'sendSMS':
          return await this.sendSMS(data);

        case 'sendBulkSMS':
          return await this.sendBulkSMS(data);

        case 'sendMMS':
          return await this.sendMMS(data);

        case 'getBalance':
          return await this.getBalance();

        case 'getMessageStatus':
          return await this.getMessageStatus(data);

        case 'listMessages':
          return await this.listMessages(data);

        default:
          throw new Error(`Unknown action: ${action}`);
      }
    } catch (error) {
      this.logger.error(`${action} failed:`, error);
      return {
        success: false,
        error: error.message
      };
    }
  }

  async extractParameters(input, action) {
    const prompt = `Extract parameters from: "${input}"
    For ${this.name} plugin action: ${action}

    Return JSON with appropriate parameters based on the action.`;

    const response = await this.agent.providerManager.generateResponse(prompt, {
      temperature: 0.3,
      maxTokens: 200
    });

    const parsed = safeJsonParse(response.content, {});
    if (!parsed || Object.keys(parsed).length === 0) {
      this.logger.warn('Failed to parse AI parameters from response');
    }
    return parsed;
  }

  async getAICapabilities() {
    return {
      enabled: true,
      examples: this.commands.flatMap(cmd => cmd.examples || [])
    };
  }

  async sendSMS({ originator, recipient, message }) {
    this.validateParams({ originator, recipient, message }, {
      originator: { required: true, type: 'string' },
      recipient: { required: true, type: 'string' },
      message: { required: true, type: 'string' }
    });

    const url = `${this.config.baseUrl}/messages`;
    const headers = {
      Authorization: `AccessKey ${this.config.apiKey}`
    };
    const data = {
      originator,
      recipients: [recipient],
      body: message
    };

    try {
      const response = await retryOperation(() => axios.post(url, data, { headers }), { retries: 3, context: 'sendSMS' });
      return { success: true, data: response.data };
    } catch (error) {
      this.logger.error('sendSMS failed:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Send one SMS message to multiple recipients through MessageBird's
   * POST /messages endpoint.
   */
  async sendBulkSMS({ originator, recipients, message }) {
    this.validateParams({ originator, message }, {
      originator: { required: true, type: 'string' },
      message: { required: true, type: 'string' }
    });

    if (!Array.isArray(recipients) || recipients.length === 0) {
      throw new Error('recipients must be a non-empty array');
    }

    const maxBatchSize = Number(this.config.maxBatchSize);
    if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1) {
      throw new Error('MessageBird maxBatchSize must be a positive integer');
    }

    if (recipients.length > maxBatchSize) {
      throw new Error(`recipients cannot contain more than ${maxBatchSize} recipients`);
    }

    if (recipients.some(recipient => typeof recipient !== 'string' || recipient.trim().length === 0)) {
      throw new Error('recipients must contain only non-empty strings');
    }

    const url = `${this.config.baseUrl}/messages`;
    const headers = {
      Authorization: `AccessKey ${this.config.apiKey}`
    };
    const data = {
      originator,
      recipients,
      body: message
    };

    try {
      const response = await retryOperation(() => axios.post(url, data, { headers }), { retries: 3, context: 'sendBulkSMS' });
      return { success: true, data: response.data };
    } catch (error) {
      this.logger.error('sendBulkSMS failed:', error);
      return { success: false, error: error.message };
    }
  }

  async sendMMS({ originator, recipient, message, mediaUrl }) {
    this.validateParams({ originator, recipient, mediaUrl }, {
      originator: { required: true, type: 'string' },
      recipient: { required: true, type: 'string' },
      mediaUrl: { required: true, type: 'string' }
    });

    const url = `${this.config.baseUrl}/mms`;
    const headers = {
      Authorization: `AccessKey ${this.config.apiKey}`
    };
    const data = {
      originator,
      recipients: [recipient],
      body: message || '',
      mediaUrls: [mediaUrl]
    };

    try {
      const response = await retryOperation(() => axios.post(url, data, { headers }), { retries: 3, context: 'sendMMS' });
      return { success: true, data: response.data };
    } catch (error) {
      this.logger.error('sendMMS failed:', error);
      return { success: false, error: error.message };
    }
  }

  async getBalance() {
    const url = `${this.config.baseUrl}/balance`;
    const headers = {
      Authorization: `AccessKey ${this.config.apiKey}`
    };

    try {
      const response = await retryOperation(() => axios.get(url, { headers }), { retries: 3, context: 'getBalance' });
      return { success: true, data: response.data };
    } catch (error) {
      this.logger.error('getBalance failed:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Retrieve delivery status and metadata for a specific message via
   * GET /messages/{id}.
   */
  async getMessageStatus({ messageId }) {
    this.validateParams({ messageId }, {
      messageId: { required: true, type: 'string' }
    });

    const url = `${this.config.baseUrl}/messages/${encodeURIComponent(messageId)}`;
    const headers = { Authorization: `AccessKey ${this.config.apiKey}` };

    try {
      const response = await retryOperation(() => axios.get(url, { headers }), { retries: 3, context: 'getMessageStatus' });
      return { success: true, data: response.data };
    } catch (error) {
      this.logger.error('getMessageStatus failed:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Retrieve paginated message history with optional filtering by status,
   * direction, and date range.
   * @param {Object} params
   * @param {number} [params.limit=20] - Number of messages to return (max 50).
   * @param {number} [params.offset=0] - Offset for pagination.
   * @param {string} [params.status] - Filter by message status (e.g., 'delivered', 'failed').
   * @param {string} [params.direction] - Filter by direction ('mt' for mobile terminated, 'mo' for mobile originated).
   * @param {string} [params.dateFrom] - ISO 8601 date string to filter messages from (inclusive).
   * @param {string} [params.dateTo] - ISO 8601 date string to filter messages to (inclusive).
   * @returns {Promise<{success: boolean, data?: Object, error?: string}>}
   */
  async listMessages({ limit, offset, status, direction, dateFrom, dateTo } = {}) {
    // Parameters extracted from natural language often arrive as numeric
    // strings ("10"), so accept anything that converts to an integer.
    const toInt = (value) => (value === undefined || value === null || value === '' ? undefined : Number(value));
    const limitNum = toInt(limit);
    const offsetNum = toInt(offset);

    if (limitNum !== undefined && (!Number.isInteger(limitNum) || limitNum < 1 || limitNum > 50)) {
      throw new Error('limit must be a number between 1 and 50');
    }
    if (offsetNum !== undefined && (!Number.isInteger(offsetNum) || offsetNum < 0)) {
      throw new Error('offset must be a non-negative number');
    }
    if (status !== undefined) {
      // Message statuses documented for the MessageBird SMS API
      const allowedStatuses = ['scheduled', 'sent', 'buffered', 'delivered', 'expired', 'delivery_failed'];
      if (!allowedStatuses.includes(status)) {
        throw new Error(`status must be one of: ${allowedStatuses.join(', ')}`);
      }
    }
    if (direction !== undefined) {
      const allowedDirections = ['mt', 'mo'];
      if (!allowedDirections.includes(direction)) {
        throw new Error(`direction must be one of: ${allowedDirections.join(', ')}`);
      }
    }
    if (dateFrom !== undefined) {
      if (typeof dateFrom !== 'string' || isNaN(Date.parse(dateFrom))) {
        throw new Error('dateFrom must be a valid ISO 8601 date string');
      }
    }
    if (dateTo !== undefined) {
      if (typeof dateTo !== 'string' || isNaN(Date.parse(dateTo))) {
        throw new Error('dateTo must be a valid ISO 8601 date string');
      }
    }

    const queryParams = new URLSearchParams();
    queryParams.set('limit', String(limitNum ?? 20));
    queryParams.set('offset', String(offsetNum ?? 0));
    if (status) queryParams.set('status', status);
    if (direction) queryParams.set('direction', direction);
    // The MessageBird list endpoint names its date range `from` / `until` and wants RFC 3339;
    // any other parameter name is silently ignored and returns the unfiltered history.
    if (dateFrom) queryParams.set('from', new Date(dateFrom).toISOString().replace(/\.\d{3}Z$/, 'Z'));
    if (dateTo) queryParams.set('until', new Date(dateTo).toISOString().replace(/\.\d{3}Z$/, 'Z'));

    const url = `${this.config.baseUrl}/messages?${queryParams.toString()}`;
    const headers = { Authorization: `AccessKey ${this.config.apiKey}` };

    try {
      const response = await retryOperation(() => axios.get(url, { headers }), { retries: 3, context: 'listMessages' });
      return { success: true, data: response.data };
    } catch (error) {
      this.logger.error('listMessages failed:', error);
      return { success: false, error: error.message };
    }
  }

  async cleanup() {
    this.logger.info(`Cleaning up ${this.name} plugin...`);
    this.cache.clear();
    await PluginSettings.clearCache(this.name);
    this.initialized = false;
  }

  getCommands() {
    return this.commands.reduce((acc, cmd) => {
      acc[cmd.command] = cmd.description;
      return acc;
    }, {});
  }
}
