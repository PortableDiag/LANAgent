import { BasePlugin } from '../core/basePlugin.js';
import NodeCache from 'node-cache';
import { logger } from '../../utils/logger.js';
import cronParser from 'cron-parser';

const MAX_PREVIEW_COUNT = 20;

/**
 * Validate and normalize cron preview options.
 *
 * @param {object} options Preview options supplied by the caller.
 * @param {number} defaultCount Number of occurrences to generate by default.
 * @returns {{ timezone?: string, parserTimezone?: string, count: number, startDate: Date|null, startAt: string|null, cacheOptions: object }}
 */
function normalizeCronOptions(options = {}, defaultCount = 5) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Cron options must be an object');
  }

  let timezone;
  if (options.timezone !== undefined && options.timezone !== null) {
    if (typeof options.timezone !== 'string' || !options.timezone.trim()) {
      throw new Error('Timezone must be a valid IANA timezone string');
    }

    timezone = options.timezone.trim();

    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
    } catch {
      throw new Error(`Invalid timezone: ${timezone}`);
    }
  }

  let count = defaultCount;
  if (options.count !== undefined && options.count !== null) {
    const numericCount = typeof options.count === 'number'
      ? options.count
      : Number(options.count);

    if (!Number.isInteger(numericCount) || numericCount < 1) {
      throw new Error('Count must be a positive integer');
    }

    if (numericCount > MAX_PREVIEW_COUNT) {
      throw new Error(`Count cannot exceed ${MAX_PREVIEW_COUNT}`);
    }

    count = numericCount;
  }

  let startDate = null;
  let startAt = null;
  if (options.startAt !== undefined && options.startAt !== null) {
    if (
      typeof options.startAt !== 'string' &&
      typeof options.startAt !== 'number' &&
      !(options.startAt instanceof Date)
    ) {
      throw new Error('startAt must be a valid date or ISO date string');
    }

    startDate = options.startAt instanceof Date
      ? new Date(options.startAt.getTime())
      : new Date(options.startAt);

    if (Number.isNaN(startDate.getTime())) {
      throw new Error('startAt must be a valid date or ISO date string');
    }

    startAt = startDate.toISOString();
  }

  const effectiveTimezone = timezone ||
    Intl.DateTimeFormat().resolvedOptions().timeZone ||
    'UTC';

  return {
    timezone: effectiveTimezone,
    parserTimezone: timezone,
    count,
    startDate,
    startAt,
    cacheOptions: {
      timezone: timezone || null,
      count,
      startAt
    }
  };
}

export default class SchedulerPlugin extends BasePlugin {
  constructor(agent) {
    super(agent);
    this.name = 'scheduler';
    this.version = '1.0.0';
    this.description = 'Task scheduler with cron expression support';
    this.commands = [
      {
        command: 'parseCron',
        description: 'Parse and explain a cron expression',
        usage: 'parseCron [expression] [timezone] [count] [startAt]'
      },
      {
        command: 'nextRun',
        description: 'Get next scheduled run time for a cron expression',
        usage: 'nextRun [expression] [timezone] [count] [startAt]'
      },
      {
        command: 'listScheduledTasks',
        description: 'List all scheduled tasks',
        usage: 'listScheduledTasks'
      },
      {
        command: 'cancelTask',
        description: 'Cancel a scheduled task',
        usage: 'cancelTask [taskId]'
      },
      {
        command: 'createStandingOrder',
        description: 'Do something for the owner on a repeating schedule: every day, every weekday, every Friday, at a set time. The request is kept in their words and run each time as if they had just asked, and the result (a message or a file) is sent to them. Use this for ANY "every morning/day/week at <time> do X" request that is not a plain reminder',
        usage: 'createStandingOrder({ instruction: "Send me the latest episode video from https://example.com/c/show", cron: "0 7 * * *" }) or createStandingOrder({ request: "<the owner\'s whole sentence>" })',
        examples: ['every morning at 7am send me the latest episode from this channel', 'each day at noon tell me the weather', 'every Friday at 5pm email me the weekly report', 'every night check the backups and tell me', 'daily at 9 summarize my inbox', 'every weekday morning send me the news']
      },
      {
        command: 'listStandingOrders',
        description: 'List the standing orders (the owner\'s own repeating requests): what each does, when it next runs and how its last run went',
        usage: 'listStandingOrders',
        examples: ['what standing orders do I have', 'list my scheduled jobs', 'what cron jobs are set up', 'did the daily job run', 'what do you do for me every day']
      },
      {
        command: 'cancelStandingOrder',
        description: 'Cancel one standing order, by its number in the list, its id, or words from what it does',
        usage: 'cancelStandingOrder({ which: "2" }) or cancelStandingOrder({ which: "rumble episode" })',
        examples: ['cancel the daily video job', 'stop sending me the weather every day', 'delete standing order 2']
      },
      {
        command: 'pauseJob',
        description: 'Pause a recurring scheduled job',
        usage: 'pauseJob [taskId]'
      },
      {
        command: 'resumeJob',
        description: 'Resume a paused recurring scheduled job',
        usage: 'resumeJob [taskId]'
      }
    ];
    this.cache = new NodeCache({ stdTTL: 1800 });
  }

  async execute(params) {
    const {
      action,
      expression,
      taskId,
      timezone,
      count,
      startAt
    } = params;

    try {
      const cronOptions = { timezone, count, startAt };

      switch (action) {
        case 'parseCron':
          return await this.parseCronExpression(expression, cronOptions);

        case 'nextRun':
          return await this.getNextRunTime(expression, cronOptions);

        case 'listScheduledTasks':
          return await this.listScheduledTasks();

        case 'cancelTask':
          return await this.cancelTask(taskId);

        case 'createStandingOrder':
          return await this.createStandingOrder(params);

        case 'listStandingOrders':
          return await this.listStandingOrders();

        case 'cancelStandingOrder':
          return await this.cancelStandingOrder(params);

        case 'pauseJob':
          return await this.pauseJob(taskId);

        case 'resumeJob':
          return await this.resumeJob(taskId);

        default:
          return { 
            success: false, 
            error: 'Unknown action. Supported actions: parseCron, nextRun, listScheduledTasks, cancelTask, pauseJob, resumeJob, createStandingOrder, listStandingOrders, cancelStandingOrder' 
          };
      }
    } catch (error) {
      this.logger.error(`Scheduler plugin error in ${action}:`, error.message);
      return { 
        success: false, 
        error: error.message 
      };
    }
  }

  async parseCronExpression(expression, options = {}) {
    if (!expression) {
      throw new Error('Cron expression is required');
    }

    const normalizedOptions = normalizeCronOptions(options, 5);
    // Only a fixed startAt gives a reproducible preview; a "from now" preview cached for the
    // 30-minute TTL would report run times that have already passed.
    const cacheKey = normalizedOptions.startAt
      ? `cron_parse_${expression}_${JSON.stringify(normalizedOptions.cacheOptions)}`
      : null;
    const cached = cacheKey ? this.cache.get(cacheKey) : undefined;
    if (cached) {
      return cached;
    }

    const calculationStart = normalizedOptions.startDate || new Date();

    try {
      const parserOptions = {
        currentDate: calculationStart
      };

      if (normalizedOptions.parserTimezone) {
        parserOptions.tz = normalizedOptions.parserTimezone;
      }

      const interval = cronParser.parseExpression(expression, parserOptions);
      const result = {
        success: true,
        expression,
        description: this.describeCron(expression),
        timezone: normalizedOptions.timezone,
        calculationStartTime: calculationStart.toISOString(),
        nextRuns: []
      };

      for (let i = 0; i < normalizedOptions.count; i++) {
        result.nextRuns.push(interval.next().toISOString());
      }

      if (cacheKey) this.cache.set(cacheKey, result);
      return result;
    } catch (err) {
      throw new Error(`Invalid cron expression: ${err.message}`);
    }
  }

  async getNextRunTime(expression, options = {}) {
    if (!expression) {
      throw new Error('Cron expression is required');
    }

    const normalizedOptions = normalizeCronOptions(options, 1);
    // Only a fixed startAt gives a reproducible preview; a "from now" preview cached for the
    // 30-minute TTL would report run times that have already passed.
    const cacheKey = normalizedOptions.startAt
      ? `cron_next_${expression}_${JSON.stringify(normalizedOptions.cacheOptions)}`
      : null;
    const cached = cacheKey ? this.cache.get(cacheKey) : undefined;
    if (cached) {
      return cached;
    }

    const calculationStart = normalizedOptions.startDate || new Date();

    try {
      const parserOptions = {
        currentDate: calculationStart
      };

      if (normalizedOptions.parserTimezone) {
        parserOptions.tz = normalizedOptions.parserTimezone;
      }

      const interval = cronParser.parseExpression(expression, parserOptions);
      const nextRuns = [];

      for (let i = 0; i < normalizedOptions.count; i++) {
        nextRuns.push(interval.next().toISOString());
      }

      const result = {
        success: true,
        expression,
        nextRun: nextRuns[0],
        timezone: normalizedOptions.timezone,
        calculationStartTime: calculationStart.toISOString()
      };

      if (normalizedOptions.count > 1) {
        result.nextRuns = nextRuns;
      }

      if (cacheKey) this.cache.set(cacheKey, result);
      return result;
    } catch (err) {
      throw new Error(`Invalid cron expression: ${err.message}`);
    }
  }

  /**
   * List jobs Agenda is actually holding.
   *
   * Reads the agent's own scheduler rather than constructing a second one. The
   * submitted version did `new TaskScheduler()` in the plugin constructor, which
   * builds a fresh, uninitialised copy — `initialize(agent)` is what connects
   * Agenda and defines the jobs, so that instance had no database and no job
   * definitions behind it. `this.agent.scheduler.agenda` is the established
   * accessor, already used by the email and sinch plugins.
   */
  /** A repeating request of the owner's. Takes { instruction, cron } or the whole sentence in `request`. */
  async createStandingOrder(params = {}) {
    const so = await import('../../services/standingOrders.js');
    const ctx = params._context || {};
    const sentence = params.request || params.originalInput || params.query || ctx.originalInput || '';
    let { instruction, cron } = params;
    let every;
    const read = so.parseStandingOrder(sentence) || (instruction && !cron ? so.parseStandingOrder(instruction) : null);
    if (read) {
      // The schedule comes from the owner's words when they hold one; a model's cron is only a fallback.
      cron = read.cron;
      every = read.every;
      instruction = read.instruction;
    }
    if (!cron || !instruction) {
      return { success: false, error: 'No standing order was created: I need what to do and when (for example "every morning at 7am send me …").' };
    }
    try {
      const order = await so.createStandingOrder(this.agent, {
        instruction, cron, every, timezone: params.timezone, userId: ctx.userId, interfaceName: ctx.interface
      });
      const first = order.nextRunAt ? new Date(order.nextRunAt).toLocaleString('en-US', { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'soon';
      return {
        success: true,
        order,
        result: order.existed
          ? `That standing order already exists (${order.every}): ${order.instruction}. Next run: ${first}.`
          : `Standing order saved (${order.every}): ${order.instruction}\nFirst run: ${first}. Each run sends you the result, or tells you it failed. Say "list my standing orders" to see it, or "cancel the standing order" to stop it.`
      };
    } catch (err) {
      return { success: false, error: `No standing order was created: ${err.message}` };
    }
  }

  async listStandingOrders() {
    const so = await import('../../services/standingOrders.js');
    const orders = await so.listStandingOrders(this.agent);
    return {
      success: true,
      count: orders.length,
      orders,
      result: orders.length ? `Standing orders (${orders.length}):\n${so.ordersText(orders)}` : 'There are no standing orders. Nothing is scheduled to run for you on a repeat.'
    };
  }

  async cancelStandingOrder(params = {}) {
    const so = await import('../../services/standingOrders.js');
    try {
      const r = await so.cancelStandingOrder(this.agent, params.which ?? params.taskId ?? params.id ?? '');
      if (r.cancelled) return { success: true, cancelled: r.cancelled, result: `Cancelled the standing order (${r.cancelled.every}): ${r.cancelled.instruction}` };
      if (!r.orders.length) return { success: false, error: 'There are no standing orders to cancel.' };
      return { success: false, error: `Nothing was cancelled: say which one.\n${so.ordersText(r.matches.length ? r.matches : r.orders)}` };
    } catch (err) {
      return { success: false, error: `Nothing was cancelled: ${err.message}` };
    }
  }

  async listScheduledTasks() {
    const agenda = this.agent?.scheduler?.agenda;
    if (!agenda) {
      return { success: false, error: 'Scheduler is not initialised yet' };
    }

    const jobs = await agenda.jobs({});
    const tasks = jobs.map(job => {
      const a = job.attrs || {};
      return {
        id: a._id?.toString(),
        name: a.name,
        // A repeatInterval is what marks a job as one of the system's standing
        // jobs rather than a one-off someone queued.
        recurring: Boolean(a.repeatInterval),
        repeatInterval: a.repeatInterval || null,
        nextRunAt: a.nextRunAt || null,
        lastRunAt: a.lastRunAt || null,
        lastFinishedAt: a.lastFinishedAt || null,
        failCount: a.failCount || 0,
        failReason: a.failReason || null,
        // Set by pauseJob. A paused standing job never fires and raises no
        // error, so it must be visible here or it reads as a healthy schedule.
        paused: a.disabled === true
      };
    });

    return {
      success: true,
      count: tasks.length,
      recurring: tasks.filter(t => t.recurring).length,
      paused: tasks.filter(t => t.paused).length,
      tasks
    };
  }

  /**
   * Cancel a one-off scheduled job.
   *
   * Recurring jobs are refused on purpose. Agenda holds this agent's standing
   * work here — the crypto heartbeat, health checks, email polling, cleanup —
   * and cancelling one does not raise an error anywhere; the job simply stops
   * running and the capability behind it goes quiet. Silent loss of a scheduled
   * job is exactly the kind of failure that gets noticed days later, so a
   * caller has to go through the scheduler service deliberately to stop one.
   */
  async cancelTask(taskId) {
    if (!taskId) {
      throw new Error('Task ID is required');
    }

    const agenda = this.agent?.scheduler?.agenda;
    if (!agenda) {
      return { success: false, error: 'Scheduler is not initialised yet' };
    }

    let objectId;
    try {
      const { ObjectId } = await import('mongodb');
      objectId = new ObjectId(String(taskId));
    } catch {
      return { success: false, error: `'${taskId}' is not a valid task id` };
    }

    const [job] = await agenda.jobs({ _id: objectId });
    if (!job) {
      return { success: false, error: `No scheduled task with id ${taskId}` };
    }

    if (job.attrs?.repeatInterval) {
      return {
        success: false,
        error: `'${job.attrs.name}' is a recurring system job (${job.attrs.repeatInterval}) and will not be cancelled here. ` +
               'Cancelling it would stop that capability silently.'
      };
    }

    const numRemoved = await agenda.cancel({ _id: objectId });
    return {
      success: numRemoved > 0,
      removed: numRemoved,
      message: numRemoved > 0
        ? `Cancelled '${job.attrs.name}' (${taskId})`
        : `Task ${taskId} was already gone`
    };
  }

  /**
   * Pause a recurring scheduled job without cancelling it.
   *
   * Only jobs with a repeatInterval (recurring) can be paused. One-off jobs
   * cannot be paused because they are not scheduled to run again. Pausing sets
   * Agenda's `disabled` flag, which survives a restart (every() does not reset
   * it) and is shown as `paused` by listScheduledTasks; resumeJob clears it.
   *
   * @param {string} taskId - The ID of the job to pause.
   * @returns {Promise<object>} Result with success status and message.
   */
  async pauseJob(taskId) {
    if (!taskId) {
      throw new Error('Task ID is required');
    }

    const agenda = this.agent?.scheduler?.agenda;
    if (!agenda) {
      return { success: false, error: 'Scheduler is not initialised yet' };
    }

    let objectId;
    try {
      const { ObjectId } = await import('mongodb');
      objectId = new ObjectId(String(taskId));
    } catch {
      return { success: false, error: `'${taskId}' is not a valid task id` };
    }

    const [job] = await agenda.jobs({ _id: objectId });
    if (!job) {
      return { success: false, error: `No scheduled task with id ${taskId}` };
    }

    if (!job.attrs?.repeatInterval) {
      return {
        success: false,
        error: `Cannot pause a one-off job. '${job.attrs.name}' is not recurring.`
      };
    }

    if (job.attrs.disabled === true) {
      return { success: true, disabled: 0, message: `'${job.attrs.name}' (${taskId}) is already paused` };
    }

    const numDisabled = await agenda.disable({ _id: objectId });
    return {
      success: numDisabled > 0,
      disabled: numDisabled,
      message: numDisabled > 0
        ? `Paused recurring job '${job.attrs.name}' (${taskId})`
        : `Job ${taskId} was already paused or could not be disabled`
    };
  }

  /**
   * Resume a paused recurring scheduled job.
   *
   * Re-enables a job that was previously paused via pauseJob. The job will
   * resume its normal schedule.
   *
   * @param {string} taskId - The ID of the job to resume.
   * @returns {Promise<object>} Result with success status and message.
   */
  async resumeJob(taskId) {
    if (!taskId) {
      throw new Error('Task ID is required');
    }

    const agenda = this.agent?.scheduler?.agenda;
    if (!agenda) {
      return { success: false, error: 'Scheduler is not initialised yet' };
    }

    let objectId;
    try {
      const { ObjectId } = await import('mongodb');
      objectId = new ObjectId(String(taskId));
    } catch {
      return { success: false, error: `'${taskId}' is not a valid task id` };
    }

    const [job] = await agenda.jobs({ _id: objectId });
    if (!job) {
      return { success: false, error: `No scheduled task with id ${taskId}` };
    }

    if (job.attrs.disabled !== true) {
      return { success: true, enabled: 0, message: `'${job.attrs.name}' (${taskId}) is not paused` };
    }

    const numEnabled = await agenda.enable({ _id: objectId });
    return {
      success: numEnabled > 0,
      enabled: numEnabled,
      message: numEnabled > 0
        ? `Resumed job '${job.attrs.name}' (${taskId})`
        : `Job ${taskId} was already enabled or could not be resumed`
    };
  }

  describeCron(expression) {
    const parts = expression.split(' ');
    if (parts.length !== 5) return 'Custom cron expression';
    
    const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
    let desc = 'Runs ';
    
    if (minute === '*' && hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
      return 'Runs every minute';
    }
    
    if (minute !== '*') {
      desc += minute === '0' ? 'at the start of ' : `at ${minute} minute(s) past `;
    } else {
      desc += 'every minute ';
    }
    
    if (hour !== '*') {
      desc += `of ${hour === '0' ? 'midnight' : `${hour} o'clock`} `;
    } else {
      desc += 'of every hour ';
    }
    
    if (dayOfMonth !== '*' && dayOfWeek !== '*') {
      desc += `on day ${dayOfMonth} and ${this.getDayOfWeekName(dayOfWeek)} `;
    } else if (dayOfMonth !== '*') {
      desc += `on day ${dayOfMonth} `;
    } else if (dayOfWeek !== '*') {
      desc += `on ${this.getDayOfWeekName(dayOfWeek)} `;
    } else {
      desc += 'daily ';
    }
    
    if (month !== '*') {
      const monthNames = ['January','February','March','April','May','June',
                         'July','August','September','October','November','December'];
      desc += `in ${monthNames[parseInt(month)-1] || month} `;
    }
    
    return desc.trim();
  }

  getDayOfWeekName(day) {
    const days = {
      '0': 'Sunday', '1': 'Monday', '2': 'Tuesday', '3': 'Wednesday',
      '4': 'Thursday', '5': 'Friday', '6': 'Saturday', '7': 'Sunday'
    };
    return days[day] || `day ${day}`;
  }
}
