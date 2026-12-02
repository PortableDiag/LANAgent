import { BasePlugin } from '../core/basePlugin.js';
import { PluginSettings } from '../../models/PluginSettings.js';
import axios from 'axios';
import NodeCache from 'node-cache';
import { retryOperation } from '../../utils/retryUtils.js';
import { safeJsonParse } from '../../utils/jsonUtils.js';

export default class ClickUpPlugin extends BasePlugin {
  constructor(agent) {
    super(agent);
    this.name = 'clickup';
    this.version = '1.0.0';
    this.description = 'Robust, cloud-based project management tool API';

    // Required credentials – configured via web UI or environment variable
    this.requiredCredentials = [
      { key: 'apiKey', label: 'API Key', envVar: 'CLICKUP_API_KEY', required: true }
    ];

    // Commands that the AI can invoke via natural language
    this.commands = [
      {
        command: 'getTeams',
        description: 'Retrieve all authorized ClickUp teams (workspaces)',
        usage: 'getTeams()',
        examples: [
          'show me my ClickUp teams',
          'list all workspaces',
          'what teams do I have access to?',
          'get my teams'
        ]
      },
      {
        command: 'getSpace',
        description: 'Get details of a specific ClickUp space',
        usage: 'getSpace({ spaceId: "12345" })',
        examples: [
          'get space 12345',
          'show details for space 12345',
          'what is in space 12345?',
          'fetch space info for 12345'
        ]
      },
      {
        command: 'getList',
        description: 'Get details (name, status, task count) of a specific ClickUp list',
        usage: 'getList({ listId: "98765" })',
        examples: [
          'get list 98765',
          'show list details for 98765',
          'how many tasks are in list 98765?',
          'fetch list 98765'
        ]
      },
      {
        command: 'getTask',
        description: 'Get full details of a ClickUp task',
        usage: 'getTask({ taskId: "9hx" })',
        examples: [
          'get task 9hx',
          'show me task 9hx',
          'what is the status of task 9hx?',
          'details for task 9hx'
        ]
      },
      {
        command: 'createTask',
        description: 'Create a new task in a ClickUp list',
        usage: 'createTask({ listId: "98765", name: "New feature", description: "Details..." })',
        examples: [
          'create a task in list 98765 called "Design landing page"',
          'add a new task to 98765 named "Review PR" with description "Check for errors"',
          'make a task "Write docs" in list 98765',
          'new task "Fix bug" in list 98765'
        ]
      }
    ];

    // Configuration – API key loaded dynamically in initialize()
    this.config = {
      apiKey: null,
      baseUrl: 'https://api.clickup.com/api/v2/',
      defaultTeamId: null,  // optional, can be set via PluginSettings
    };

    this.initialized = false;
    this.cache = new NodeCache({ stdTTL: 300, checkperiod: 60 }); // 5 min default TTL
  }

  async initialize() {
    this.logger.info(`Initializing ${this.name} plugin...`);

    try {
      // Load credentials (from DB or env var)
      try {
        const credentials = await this.loadCredentials(this.requiredCredentials);
        this.config.apiKey = credentials.apiKey;
        this.logger.info('Loaded API credentials');
      } catch (credError) {
        this.logger.warn(`Credentials not configured: ${credError.message}`);
      }

      // Load cached configuration (non-credential)
      const savedConfig = await PluginSettings.getCached(this.name, 'config');
      if (savedConfig) {
        const { apiKey, ...otherConfig } = savedConfig; // never overwrite credentials from cache
        Object.assign(this.config, otherConfig);
        this.logger.info('Loaded cached configuration');
      }

      if (!this.config.apiKey) {
        this.logger.warn('API key not configured – plugin will have limited functionality');
      }

      // Save non-credential config back to cache
      const { apiKey, ...configToCache } = this.config;
      await PluginSettings.setCached(this.name, 'config', configToCache);

      this.initialized = true;
      this.logger.info(`${this.name} plugin initialized successfully`);
    } catch (error) {
      this.logger.error(`Failed to initialize ${this.name} plugin:`, error);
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

    // AI parameter extraction when needed
    if (params.needsParameterExtraction && this.agent.providerManager) {
      const extracted = await this.extractParameters(params.originalInput || params.input, action);
      Object.assign(data, extracted);
    }

    // Ensure API key is available
    if (!this.config.apiKey) {
      throw new Error('ClickUp API key is not configured. Please set it in Settings > Plugins > ClickUp > Credentials.');
    }

    try {
      switch (action) {
        case 'getTeams':
          return await this.getTeams();
        case 'getSpace':
          return await this.getSpace(data.spaceId);
        case 'getList':
          return await this.getList(data.listId);
        case 'getTask':
          return await this.getTask(data.taskId);
        case 'createTask':
          return await this.createTask(data);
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
For ClickUp plugin action: ${action}

Return JSON with appropriate parameters based on the action.
- For getSpace: { spaceId: "..." }
- For getList: { listId: "..." }
- For getTask: { taskId: "..." }
- For createTask: { listId: "...", name: "...", description: "...", assignees: [...], priority: 1-4, status: "..." }
Only include fields that are explicitly mentioned.`;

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

  // ------------------- API Implementation Methods -------------------

  async getTeams() {
    const cacheKey = 'clickup_teams';
    const cached = this.cache.get(cacheKey);
    if (cached) return { success: true, data: cached };

    try {
      const response = await retryOperation(
        () => axios.get(`${this.config.baseUrl}team`, {
          headers: { Authorization: this.config.apiKey }
        }),
        { retries: 3, context: 'ClickUp getTeams' }
      );

      const teams = response.data.teams;
      this.cache.set(cacheKey, teams, 600); // cache 10 min
      return { success: true, data: teams };
    } catch (error) {
      throw new Error(`Failed to fetch teams: ${error.response?.data?.err || error.message}`);
    }
  }

  async getSpace(spaceId) {
    if (!spaceId) throw new Error('spaceId is required');

    const cacheKey = `clickup_space_${spaceId}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return { success: true, data: cached };

    try {
      const response = await retryOperation(
        () => axios.get(`${this.config.baseUrl}space/${spaceId}`, {
          headers: { Authorization: this.config.apiKey }
        }),
        { retries: 3, context: 'ClickUp getSpace' }
      );

      const space = response.data;
      this.cache.set(cacheKey, space, 300); // 5 min
      return { success: true, data: space };
    } catch (error) {
      throw new Error(`Failed to fetch space ${spaceId}: ${error.response?.data?.err || error.message}`);
    }
  }

  async getList(listId) {
    if (!listId) throw new Error('listId is required');

    const cacheKey = `clickup_list_${listId}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return { success: true, data: cached };

    try {
      const response = await retryOperation(
        () => axios.get(`${this.config.baseUrl}list/${listId}`, {
          headers: { Authorization: this.config.apiKey }
        }),
        { retries: 3, context: 'ClickUp getList' }
      );

      const list = response.data;
      this.cache.set(cacheKey, list, 300);
      return { success: true, data: list };
    } catch (error) {
      throw new Error(`Failed to fetch list ${listId}: ${error.response?.data?.err || error.message}`);
    }
  }

  async getTask(taskId) {
    if (!taskId) throw new Error('taskId is required');

    const cacheKey = `clickup_task_${taskId}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return { success: true, data: cached };

    try {
      const response = await retryOperation(
        () => axios.get(`${this.config.baseUrl}task/${taskId}`, {
          headers: { Authorization: this.config.apiKey }
        }),
        { retries: 3, context: 'ClickUp getTask' }
      );

      const task = response.data;
      this.cache.set(cacheKey, task, 120); // 2 min – tasks change often
      return { success: true, data: task };
    } catch (error) {
      throw new Error(`Failed to fetch task ${taskId}: ${error.response?.data?.err || error.message}`);
    }
  }

  async createTask({ listId, name, description, assignees, priority, status, ...extra }) {
    if (!listId) throw new Error('listId is required');
    if (!name) throw new Error('Task name is required');

    const payload = {
      name,
      description: description || '',
      assignees: assignees || [],
      priority: priority || null,
      status: status || null
    };
    // Only known ClickUp task fields pass through; extracted params like
    // needsParameterExtraction/originalInput must not reach the API body.
    for (const key of ['due_date', 'start_date', 'tags', 'time_estimate', 'notify_all', 'parent']) {
      if (extra[key] !== undefined) payload[key] = extra[key];
    }

    // Remove undefined/null fields
    Object.keys(payload).forEach(key => {
      if (payload[key] === null || payload[key] === undefined) delete payload[key];
    });

    try {
      const response = await retryOperation(
        () => axios.post(`${this.config.baseUrl}list/${listId}/task`, payload, {
          headers: {
            Authorization: this.config.apiKey,
            'Content-Type': 'application/json'
          }
        }),
        // A POST is not safe to replay: a retry after a timed-out-but-applied request
        // would create the task twice.
        { retries: 0, context: 'ClickUp createTask' }
      );

      // Invalidate list cache because tasks changed
      this.cache.del(`clickup_list_${listId}`);

      return { success: true, data: response.data };
    } catch (error) {
      throw new Error(`Failed to create task: ${error.response?.data?.err || error.message}`);
    }
  }

  async cleanup() {
    this.logger.info(`Cleaning up ${this.name} plugin...`);
    this.cache.flushAll();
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
