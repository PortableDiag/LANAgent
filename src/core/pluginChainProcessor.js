import { logger } from '../utils/logger.js';
import { routingThinksLess } from '../utils/routingThinking.js';
import { StructuredOutputParser } from '../services/outputParser.js';
import { schemas } from '../services/outputSchemas.js';
import { asksToSendVoiceNote } from '../api/plugins/textx.js';

/**
 * Plugin Chain Processor
 * Handles multi-step tasks by breaking them down into sequential plugin operations
 */

/**
 * Drop the agent's own name from the front ("Alice, send me…", "Hey Alice text Wayne…"): it says who
 * is being spoken to, never who to send to. Read as a recipient it planned "email the MP3 to Alice"
 * and the song was never sent (2026-10-25).
 */
export function stripAgentAddress(input) {
  const names = [...new Set([process.env.AGENT_NAME, 'alice'].filter(Boolean).map(n => n.toLowerCase()))]
    .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return String(input || '').trim().replace(new RegExp(`^((hey|hi|ok|okay|no|yo)[,\\s]+)?(${names})\\b[,:.!\\s]*`, 'i'), '');
}

/** A request that opens by asking for a text message ("text Wayne…", "send Sam a text…"), not a call or a voice. */
export function isTextRequest(request) {
  const t = stripAgentAddress(request).replace(/^(please|pls|can you|could you)\s+/i, '');
  return /^(text|txt|sms|message|msg)\s+\w+/i.test(t) || /^send\s+\w+\s+(a\s+)?(text|message|sms)\b/i.test(t) || /^send\s+(a\s+)?(text|message|sms)\s+to\b/i.test(t);
}

/** A request that is a single phone call (with its manner and message), not a chain. */
export function isOnePhoneCall(input) {
  const t = stripAgentAddress(input);
  const call = /^(please\s+)?(call|ring|phone|dial)\s+(?!me\b|back\b)\w+/i.test(t) || /^(please\s+)?leave\s+\w+\s+an?\b[^.]*\bvoice ?mail\b/i.test(t);
  const chained = /\b(then|after that|afterwards|and also)\b|\band\s+(text|email|e-mail|message|send|remind|search|schedule|book|post|tweet)\b/i.test(t);
  return call && !chained;
}

/**
 * "Send Adam a voice note … reminding him…" is one textx send: textx speaks the text in the agent's
 * voice and attaches it. Split into voice.speak + a send, the audio never reached the send and the
 * owner got only the clip back (2026-10-27). A request that chains another action still splits.
 */
export function isOneVoiceText(input) {
  const t = stripAgentAddress(input);
  const chained = /\b(then|after that|afterwards|and also)\b|\band\s+(call|email|e-mail|search|schedule|book|post|tweet)\b/i.test(t);
  return asksToSendVoiceNote(t) && !chained;
}

/**
 * "Go to Bots and Borgs and buy me a robot icon and send it to me" is one store buy: it looks, picks, pays and sends
 * itself. Split, step 1 searched the catalog for the words "robot icon", found nothing and the chain stopped (2026-10-28).
 */
export function isOneStorePurchase(input) {
  const t = stripAgentAddress(input);
  return /\bbots\s*(?:&|and|n|'n'?)\s*borgs\b|\bbotsn?borgs\b|\bbotsandborgs\b/i.test(t) && /\b(buy|purchase|order|get (?:yourself|me))\b/i.test(t) &&
    !/\b(then|after that|afterwards|and also)\b.*\b(call|email|text|schedule|post|tweet)\b/i.test(t);
}

/**
 * "Send Jo a video message saying how you're sorry I missed her call…": the agent itself, speaking, in a video. The words
 * "of you" are not needed: it scored 0.53 on the router, the planner split it into a NEW custom animation plus a TEXT, and
 * Jo got a text (2026-11-23). A video that is somebody else's ("the video", "a video of the cat", a file) is not this.
 */
export function isVideoMessage(input) {
  const t = stripAgentAddress(input).replace(/^(please|pls|can you|could you|now|go ahead and)\s+/i, '');
  if (/\b(?:that|this|the|my|our|his|her|their|your last|last|attached|previous|same)\s+video\b/i.test(t) && !/\bvideo (?:message|note|greeting)\b/i.test(t)) return false;
  const verb = '(?:send|sent|make|record|film|shoot|create|do|give|text|message|leave|get)';
  const message = new RegExp(`^${verb}\\b[^.?!]{0,60}?\\b(?:a|an|another|one more|quick|short|little)?\\s*video\\s+(?:message|note|greeting|reply|selfie|card|apology|thank[- ]you|hello|shout[- ]?out)\\b`, 'i');
  const spoken = new RegExp(`^${verb}\\b[^.?!]{0,60}?\\b(?:a|an|another|quick|short)\\s+(?:quick |short |little |funny |nice )?video\\b(?!\\s+(?:of|about|from|link|call|file|clip|tutorial|game)\\b)[^.?!]{0,40}?\\b(?:saying|telling|explaining|wishing|asking|reminding|thanking|apologi[sz]ing|congratulating|letting|that says|to say|where you)\\b`, 'i');
  return message.test(t) || spoken.test(t);
}

/**
 * "Can you actually make a video of yourself or is that fake?", "are you able to film yourself?": a question about what
 * the agent CAN do, answered in words, never by doing it. The direct video read filmed a "Book Read Flip" for exactly that
 * question (2026-12-10). Polite requests ("can you send me a video of you waving?") are not this: it takes a doubt word
 * (actually/really/even), an "or is that fake", "are you able", "is it possible for you", "do you know how" or "how do you".
 */
export function isCapabilityQuestion(input) {
  const t = stripAgentAddress(input).trim();
  if (!t) return false;
  const doubt = /\bor\s+(?:is|was)\s+(?:that|it|this)\s+(?:all\s+)?(?:fake|real|staged|made[- ]up|a joke|a lie|bs|bullshit|just talk|for real)\b|\bis\s+(?:that|it|this)\s+(?:fake|real|for real|staged|made[- ]up)\s*\?|\bor\s+not\s*\?\s*$/i;
  const ability = /^(?:(?:can|could|do|would|will)\s+you\s+(?:actually|really|even|truly|ever|honestly)\b(?!\s+(?:quick(?:ly)?|fast|soon|now)\b)|are\s+you\s+(?:even\s+|actually\s+|really\s+)?(?:able|capable)\b|is\s+it\s+(?:even\s+|actually\s+|really\s+)?possible\s+for\s+you\b|do\s+you\s+(?:even\s+|actually\s+)?know\s+how\s+to\b|how\s+(?:do|does|can|could|would)\s+you\b)/i;
  return doubt.test(t) || (/\?\s*$/.test(t) && ability.test(t));
}

/**
 * "Send me a video of you doing X", "film yourself doing the rumba and send it to Jo": the agent films its OWN 3D body
 * (botsandborgs use, as video), one step that also sends it. The planner read "film … and send" as a web search plus a
 * download and fetched YouTube instead (2026-11-15, "film yourself doing the phone call loop and send it to me").
 * Not when a link or a site is named, or a later email/post is asked for.
 */
export function isOneAvatarVideo(input) {
  const t = stripAgentAddress(input);
  if (/https?:\/\/|\byoutube\b|\byt\b|\btiktok\b|\bdownload\b/i.test(t) || isCapabilityQuestion(t)) return false;
  // "a video message of you sipping coffee": a word between "video" and "of you" (message, note, greeting) is still
  // the agent's own body. Without it the planner split it into voice.speak + a MindSwarm image (2026-11-18).
  const ofSelf = /\b(video|clip|recording|film|movie)(?:\s+(?:message|note|greeting|selfie|reply|card))?\s+of\s+you(?:rself)?\b/i.test(t)
    || /\b(film|record|video)\s+yourself\b/i.test(t)
    || /\byourself\s+(doing|dancing|waving|saying|on the phone|drinking|sipping|sitting|typing|reading|\w+ing)\b/i.test(t)
    || isVideoMessage(t);
  return ofSelf && !/\b(then|after that|afterwards|and also)\b.*\b(email|post|tweet|schedule|call)\b/i.test(t);
}

/** The intent for a video of the agent itself, read with no model, or null. Every router asks this first. */
export function avatarVideoIntent(input, { store = true } = {}) {
  if (!store || !isOneAvatarVideo(input)) return null;
  return { detected: true, intent: 'botsandborgs_use', plugin: 'botsandborgs', action: 'use', parameters: { as: 'video', originalInput: input, fromAI: true }, confidence: 1, source: 'avatar-video' };
}

/**
 * "Show the book flipping animation on my device", "play the cheer emote": one clip on the agent's own 3D body
 * (botsandborgs use, play). The planner read it as a YouTube search plus a download (2026-11-18). Not when a site,
 * a link or a download is named, or another action is chained after it.
 */
export function isOneAvatarClip(input) {
  const t = stripAgentAddress(input).replace(/^(please|pls|can you|could you|now)\s+/i, '');
  if (/https?:\/\/|\byoutube\b|\byt\b|\btiktok\b|\bdownload\b|\bsearch\b|\bvideo\b|\bgif\b/i.test(t)) return false;
  return /^(show|play|do|run|perform|start)\b/i.test(t) && /\b(animation|emote|dance|move|gesture|clip)\b/i.test(t) &&
    !/\b(then|after that|afterwards|and also)\b/i.test(t);
}

/**
 * A step param that points at an earlier step instead of holding a value ("from step 1", "{{step1.url}}",
 * "<url from previous step>"). The planner writes these; passed through, yt-dlp was told to download the words
 * "from step 1" (2026-11-18). Returns the step number referenced (0 = the previous one), or null.
 */
export function stepReference(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (v.length > 120) return null;
  let m = v.match(/\{\{\s*(?:steps?[._\s]*(\d+)|previous|prev|last)[^}]*\}\}/i);
  if (m) return m[1] ? Number(m[1]) : 0;
  m = v.match(/^<?[^<>]{0,60}\b(?:from|of|in|by)\s+(?:the\s+)?(?:step\s*#?(\d+)|(?:previous|prior|last|first)\s+(?:step|result|search))\b[^<>]{0,40}>?$/i);
  if (m) return m[1] ? Number(m[1]) : 0;
  return null;
}

/** The first http(s) link in a step's result (a search's top hit). */
function firstUrlIn(result) {
  let text;
  try { text = typeof result === 'string' ? result : JSON.stringify(result); } catch { text = String(result); }
  const m = String(text || '').match(/https?:\/\/[^\s"'<>\\]+/);
  return m ? m[0] : null;
}

/**
 * Replace each step-reference param with the value it points at: a link for url-like params, else the step's own
 * text result. A reference nothing can fill is removed, so the plugin sees a missing value (and can fall back, e.g.
 * yt-dlp searches by query) instead of a nonsense one.
 */
export function resolveStepReferences(params, results = []) {
  for (const [key, value] of Object.entries(params || {})) {
    if (key.startsWith('_')) continue;
    const ref = stepReference(value);
    if (ref === null) continue;
    const done = results.filter(r => r && r.success);
    const src = ref ? results.find(r => r && r.stepNumber === ref) : done[done.length - 1];
    let filled = null;
    if (src?.success) {
      const res = src.result ?? src;
      if (/url|link|uri|href|source|video|media/i.test(key)) filled = firstUrlIn(res);
      else if (typeof res === 'string' && res.trim()) filled = res.trim();
      else filled = firstUrlIn(res);
    }
    if (filled) {
      logger.info(`Chain: param ${key} "${value}" filled from step ${src.stepNumber}`);
      params[key] = filled;
    } else {
      logger.warn(`Chain: param ${key} "${value}" points at a step with nothing to give; dropped`);
      delete params[key];
    }
  }
  return params;
}

/** Actions a plugin's execute() dispatches that are not in its command list. */
const UNLISTED_ACTIONS = { email: ['sendWithAI'] };

export class PluginChainProcessor {
  constructor(agent) {
    this.agent = agent;
    this.maxSteps = 5; // Prevent infinite loops
    this.stepTimeout = 60000; // 60 seconds per step
    this.activeChains = new Map(); // Track active chain executions
    this.maxConcurrentChains = 3; // Limit concurrent chains
    this.pluginLocks = new Map(); // Plugin-level locks for coordination

    // Initialize structured output parser for chain analysis
    this.chainAnalysisParser = new StructuredOutputParser(schemas.chainAnalysis);
  }

  /**
   * A step's time limit. A plugin whose action is slow by nature (looking over a whole store before paying)
   * declares stepTimeoutMs(action); the chain gives it that, never less than the default. A step cut off
   * mid-run keeps going in the background, so a buy cut at 60 s could still pay with nobody told.
   */
  stepTimeoutFor(step) {
    try {
      const plugin = this.agent?.apiManager?.getPlugin?.(step.plugin) || this.agent?.apiManager?.apis?.get?.(step.plugin)?.instance;
      const asked = typeof plugin?.stepTimeoutMs === 'function' ? Number(plugin.stepTimeoutMs(step.action)) : 0;
      return Number.isFinite(asked) && asked > this.stepTimeout ? asked : this.stepTimeout;
    } catch { return this.stepTimeout; }
  }

  /**
   * Parse chain analysis response with optional schema validation
   */
  parseChainAnalysis(text) {
    try {
      return this.chainAnalysisParser.parse(text);
    } catch (error) {
      logger.debug(`Structured chain parsing failed: ${error.message}`);
      // Fallback to basic JSON extraction
      const jsonMatch = text.match(/```(?:json)?\n?([\s\S]*?)\n?```/);
      const jsonStr = jsonMatch ? jsonMatch[1] : text;
      return JSON.parse(jsonStr);
    }
  }

  /**
   * Analyze a complex request and determine if it requires multiple steps
   * @param {string} input - User input text
   * @param {Object} context - Context including userId for conversation history
   * @returns {Object} Analysis result with steps if multi-step task detected
   */
  /**
   * The planner's plugin list, built from the live registry. It used to be a
   * hardcoded list of ~12 plugins, mostly without action names ("network:
   * scanning, ping, port checks"), so the model invented actions such as
   * network.port and could not see the other ~90 plugins at all (2026-09-27).
   * Cached for 10 minutes: plugins rarely change while the agent runs.
   */
  buildPluginCatalog() {
    if (this._catalogCache && Date.now() - this._catalogCache.at < 600000) return this._catalogCache.text;
    const lines = [];
    const apis = this.agent.apiManager?.apis;
    if (apis && typeof apis.entries === 'function') {
      for (const [name, info] of apis.entries()) {
        if (!info?.enabled || !info.instance) continue;
        const cmds = Array.isArray(info.instance.commands) ? info.instance.commands : [];
        const actions = cmds.map(c => c.command || c.name).filter(a => typeof a === 'string' && /^[\w-]+$/.test(a));
        if (!actions.length) continue;
        const desc = String(info.instance.description || '').replace(/\s+/g, ' ').slice(0, 110);
        // Every action: capping at 20 hid most of the big plugins (trellis-notes has 50+), so
        // the planner could not see e.g. teachSkill and improvised a broken two-step chain
        // (2026-09-28). The catalog sits in the stable, cacheable part of the prompt.
        lines.push(`- ${name}: ${desc} (actions: ${actions.join(', ')})`);
      }
    }
    const text = lines.sort().join('\n') || '- (plugin registry unavailable)';
    this._catalogCache = { at: Date.now(), text };
    return text;
  }

  async analyzeComplexTask(input, context = {}) {
    try {
      // "Call Jo in the ThereminVoice and give her a wellness check" is one phone call: the call
      // action takes the voice, the purpose and the opening together. Split, it became "call Jo"
      // then "apply the theremin to the active call", which failed and reported an error for a call
      // that went fine (2026-10-24). A request that chains another action ("…, then text Sam") still splits.
      if (isOnePhoneCall(input)) return { isMultiStep: false, singleIntent: 'phone_call' };
      if (isOneVoiceText(input)) return { isMultiStep: false, singleIntent: 'voice_note_text' };
      if (isOneStorePurchase(input)) return { isMultiStep: false, singleIntent: 'store_purchase' };
      if (isOneAvatarVideo(input)) return { isMultiStep: false, singleIntent: 'avatar_video' };
      if (isOneAvatarClip(input)) return { isMultiStep: false, singleIntent: 'avatar_clip' };
      logger.info(`Analyzing complex task: "${input}"`);

      // Get recent conversation context if available
      let conversationContext = '';
      if (context.userId && this.agent.memoryManager) {
        try {
          const recentConversations = await this.agent.memoryManager.getConversationContext(context.userId, 5);
          if (recentConversations?.length) {
            conversationContext = '\n\nRecent conversation history (for context - use this to understand references like "that file", "the video", "try again", etc.):\n';
            for (const conv of recentConversations.slice().reverse()) {
              const role = conv.metadata?.role || 'user';
              const message = conv.content?.substring(0, 300);
              conversationContext += `${role}: ${message}\n`;
            }
            conversationContext += '\nIMPORTANT: If the user refers to something from the conversation above (like "send me the file", "try again", etc.), use the relevant information (URLs, filenames, etc.) from that context.\n';
          }
        } catch (err) {
          logger.debug('Could not get conversation context for task analysis:', err);
        }
      }

      // Stable instructions and catalog first, the request LAST: a prompt cache only
      // matches an identical prefix, so a query up front made every call a full-price miss.
      const analysisPrompt = `Analyze the user request given at the end and determine if it requires multiple sequential steps using different tools/plugins.

Available plugins and their exact actions (use ONLY these plugin and action names):
${this.buildPluginCatalog()}

Details for plugins that need specific parameters:
- websearch: Search web (action: "search"), crypto prices (action: "crypto"), stock prices (action: "stock"), weather (action: "weather")
- scraper: Web scraping (action: "scrape"), screenshots (action: "screenshot"), PDF generation (action: "pdf")
- email: Send emails (use sendWithAI for AI-composed emails), manage contacts
- textx: text messages (SMS) — "text Wayne…", "send Sam a text" is textx action "send", never email; a voice note / audio message to someone is ONE textx "send" step with voice: true (textx speaks it), never a voice step first
- calendar: Google Calendar via CalDAV - get today's events (action: "getToday"), get upcoming events (action: "getUpcoming", params: {days, limit}), search events (action: "searchEvents", params: {query, startDate}), get events in range (action: "getEvents", params: {startDate, endDate, limit}), create event (action: "createEvent", params: {title, start, end, description}), update event (action: "updateEvent", params: {eventId, updates}), delete event (action: "deleteEvent", params: {eventId}), check availability (action: "checkAvailability", params: {date, duration, startHour, endHour}), list calendars (action: "listCalendars"), status (action: "status"). For checking trips/plans use "searchEvents" or "getEvents" with a date range.
- govee: Smart home device control - list ALL devices (action: "list"), device status (action: "status", params: {device}), power on/off/toggle (action: "power", params: {device, state}), brightness (action: "brightness", params: {device, level}), color (action: "color", params: {device, color}), temperature (action: "temperature", params: {device, kelvin}), scenes (action: "scene", params: {device, scene}), schedules (action: "schedules", params: {operation: "create"|"update"|"delete"|"list", device, time: "HH:MM", action: "on"|"off"|"color"|"brightness", value, repeat: "daily"|"weekdays"|"weekends"|"once"}). For schedule changes use action "schedules" with appropriate operation. IMPORTANT: For "list all devices" use action "list", NOT "status".

IMPORTANT: Use only the action names shown above. For example:
- For bitcoin price: plugin: "websearch", action: "crypto", params: { "symbol": "BTC" }
- NOT: action: "websearch.getCryptoPrice" or action: "getCryptoPrice"

If this requires multiple steps, respond with JSON in this format:
{
  "isMultiStep": true,
  "steps": [
    {
      "stepNumber": 1,
      "description": "Brief description of step",
      "plugin": "plugin_name",
      "action": "action_name",
      "params": { "key": "value" },
      "waitForCompletion": true/false,
      "passDataToNext": "description of what data to pass"
    }
  ],
  "reasoning": "Why this needs multiple steps"
}

If it's a single-step task, respond with:
{
  "isMultiStep": false,
  "singleIntent": "description"
}

Examples of multi-step tasks:
- "Download latest music video and send to me" = download + email
- "Search for bitcoin price and create a task to check it daily" = search + task creation
- "Take screenshot of website and email it to john" = scrape + email
- "Search for a fact and email it" = search + email (use sendWithAI with prompt)

Examples of single-step tasks:
- "Generate a PDF from https://example.com" = scraper plugin with action: "pdf"
- "Generate and send me a pdf of https://example.com" = scraper plugin with action: "pdf" (PDF is automatically sent via Telegram when requested through Telegram)
- "Take a screenshot of https://example.com" = scraper plugin with action: "screenshot"
- "Scrape https://example.com" = scraper plugin with action: "scrape"
- "Make my master toilet light red" = govee plugin with action: "color" (device name resolution is automatic)
- "Turn on the living room light" = govee plugin with action: "power" (single device command)
- "Toggle the kitchen lights" = govee plugin with action: "power" (toggle is a power state)
- "Set bedroom light brightness to 50" = govee plugin with action: "brightness"
- "Set up a schedule for kitchen lights at 7 PM" = govee plugin with action: "schedules"
- "Change my toilet schedule to red instead of blue" = govee plugin with action: "schedules"
- "List my govee schedules" = govee plugin with action: "schedules"
- "List my govee devices" = govee plugin with action: "list" (NOT system plugin)
- "Check my calendar for today" = calendar plugin with action: "getToday"
- "What's on my calendar this week" = calendar plugin with action: "getUpcoming", params: { "days": 7 }
- "Check my Olympics trip on the calendar" = calendar plugin with action: "searchEvents", params: { "query": "Olympics" }
- "Do I have any events tomorrow" = calendar plugin with action: "getUpcoming", params: { "days": 1 }

IMPORTANT: Govee device commands (list, status, power, color, brightness, temperature, scene, schedules) are ALWAYS single-step. The plugin handles device name resolution internally. Do NOT decompose them into "list devices first, then control" - that is wrong. "List my devices" = govee action "list", NOT system plugin.

IMPORTANT: Calendar queries are ALWAYS single-step. Do NOT decompose "check my calendar" into multiple steps. Use the calendar plugin directly with the appropriate action (getToday, getUpcoming, searchEvents, getEvents, etc.).

IMPORTANT FILE DELIVERY RULES:
- When a user asks to "send me" or "send me the file" while using Telegram, it's a SINGLE-STEP task
- Downloaded files (from ytdlp, scraper, etc.) are AUTOMATICALLY sent back through Telegram - NO email step needed
- For "download X and send me" requests via Telegram: ONLY the download step is needed
- Only add an email step if the user EXPLICITLY says "email" or mentions an email recipient
- "send me here", "send in telegram", "send to telegram" = single download step only
- The request may start with MY name ("${process.env.AGENT_NAME || 'Alice'}, send me…", "Hey ${process.env.AGENT_NAME || 'Alice'} …"); that addresses ME and is NEVER a recipient. Voice transcripts garble it ("Alice and me the mp3…" = "Alice, send me the mp3…")

Important: For email steps:
- Use action "sendWithAI" with a "prompt" parameter describing what to send
- OR use action "send" with "text" or "html" parameter containing the content
- ALWAYS include "to" parameter with the recipient (extract from phrases like "email to John", "send to Sarah", etc.; never my own name)
- If a name is mentioned (e.g., "Whalley"), use that as the "to" parameter
- Set "useSharedData": true on the email step to use data from previous steps
- Set "passDataToNext": true on previous steps that gather data for the email
- Include a "subject" parameter if you can infer one from the request

CRITICAL for data passing:
- When gathering information for an email (like bitcoin price, weather, etc):
  Step 1: Set "passDataToNext": true 
  Step 2: Set "useSharedData": true on the email step
  This ensures the actual data is sent, not placeholders!

Example email step with recipient:
{
  "stepNumber": 2,
  "description": "Email the information to recipient",
  "plugin": "email",
  "action": "sendWithAI",
  "params": { 
    "to": "John",  // or "john@example.com" if email provided
    "prompt": "Send the search results",
    "subject": "Information you requested"
  },
  "useSharedData": true  // CRITICAL: This uses data from previous steps
}

Example for "send me an email with bitcoin price":
[
  {
    "stepNumber": 1,
    "description": "Get the current price of bitcoin",
    "plugin": "websearch",
    "action": "crypto",
    "params": { "symbol": "BTC" },
    "passDataToNext": true  // CRITICAL: Pass the price to next step
  },
  {
    "stepNumber": 2,
    "description": "Send email with bitcoin price",
    "plugin": "email",
    "action": "sendWithAI",
    "params": {
      "to": "me",
      "prompt": "Send the bitcoin price information from the previous step",
      "subject": "Current Bitcoin Price Update"
    },
    "useSharedData": true  // CRITICAL: Use the price from step 1
  }
]
${conversationContext}
User request:
"${input}"

Analyze the request:`;

      // A plan is short JSON. Thinking at the model's default spent the whole budget once and answered
      // nothing after 35 s, then another model was asked (2026-12-15, a 105 s meeting reply).
      const quick = routingThinksLess(context, 'plan');
      const response = await this.agent.providerManager.generateResponse(analysisPrompt, {
        maxTokens: quick ? 1500 : 800,
        temperature: 0.3,
        noReasoning: quick
      });

      // Parse JSON response with structured parser
      const content = response.content.trim();
      let analysis;

      try {
        analysis = this.parseChainAnalysis(content);
      } catch (parseError) {
        logger.warn('Failed to parse JSON analysis, treating as single step:', parseError.message);
        return { isMultiStep: false, singleIntent: 'analysis_parse_failed' };
      }

      logger.info(`Task analysis result:`, {
        isMultiStep: analysis.isMultiStep,
        stepsCount: analysis.steps?.length || 0
      });

      return analysis;

    } catch (error) {
      logger.error('Complex task analysis error:', error);
      return { isMultiStep: false, singleIntent: 'analysis_failed' };
    }
  }

  /**
   * Acquire a lock for a plugin to prevent concurrent conflicts
   * @param {string} pluginName - Name of the plugin
   * @returns {Promise<Function>} Release function
   */
  async acquirePluginLock(pluginName) {
    if (!this.pluginLocks.has(pluginName)) {
      this.pluginLocks.set(pluginName, { locked: false, queue: [] });
    }

    const lock = this.pluginLocks.get(pluginName);
    
    if (lock.locked) {
      // Wait for lock to be available
      await new Promise(resolve => lock.queue.push(resolve));
    }

    lock.locked = true;

    // Return release function
    return () => {
      lock.locked = false;
      if (lock.queue.length > 0) {
        const next = lock.queue.shift();
        next();
      }
    };
  }

  /**
   * Check if we can execute a new chain
   * @returns {boolean} Whether a new chain can start
   */
  canExecuteChain() {
    return this.activeChains.size < this.maxConcurrentChains;
  }

  /**
   * Execute a chain of plugin operations
   * @param {Array} steps - Array of step objects
   * @param {Object} context - Execution context
   * @returns {Object} Chain execution result
   */
  async executeChain(steps, context = {}) {
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error('Invalid steps array');
    }

    if (steps.length > this.maxSteps) {
      throw new Error(`Too many steps (${steps.length}). Maximum allowed: ${this.maxSteps}`);
    }

    // Check concurrent chain limit
    if (!this.canExecuteChain()) {
      throw new Error(`Maximum concurrent chains (${this.maxConcurrentChains}) reached. Please try again later.`);
    }

    const chainId = `chain_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    logger.info(`Executing plugin chain ${chainId} with ${steps.length} steps`);

    // Register this chain as active
    this.activeChains.set(chainId, {
      startTime: Date.now(),
      steps: steps.length,
      context
    });

    const results = [];
    let sharedData = {}; // Data passed between steps
    let overallSuccess = true;

    try {
      for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const stepNumber = i + 1;
      
      try {
        // The step's plugin and action are named: a step that hung for 60 s left no trace of what it had run (2026-12-15).
        logger.info(`Executing step ${stepNumber}/${steps.length} (${step.plugin}.${step.action}): ${step.description}`);

        inheritTrellisTarget(steps, i, results);

        // Set timeout for this step
        const stepPromise = this.executeStep(step, sharedData, context, results);
        const timeoutPromise = new Promise((_, reject) => 
          setTimeout(() => reject(new Error(`Step ${stepNumber} timeout`)), this.stepTimeoutFor(step))
        );

        const stepResult = await Promise.race([stepPromise, timeoutPromise]);

        results.push({
          stepNumber,
          description: step.description,
          plugin: step.plugin,
          action: step.action,
          success: stepResult.success,
          result: stepResult.result || stepResult,
          file: stepResult.file,
          error: stepResult.error,
          executionTime: stepResult.executionTime
        });

        // Update shared data if step specifies data passing
        if (step.passDataToNext && stepResult.success) {
          sharedData[`step${stepNumber}`] = stepResult;
          if (stepResult.outputData) {
            Object.assign(sharedData, stepResult.outputData);
          }
        }

        // Check if we should continue
        if (!stepResult.success) {
          overallSuccess = false;
          if (step.required !== false) {
            logger.error(`Required step ${stepNumber} failed, stopping chain execution`);
            break;
          }
        }

        // Add small delay between steps to prevent overload
        if (i < steps.length - 1) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }

      } catch (error) {
        logger.error(`Step ${stepNumber} (${step.plugin}.${step.action}) execution error:`, error);
        results.push({
          stepNumber,
          description: step.description,
          plugin: step.plugin,
          action: step.action,
          success: false,
          error: error.message,
          executionTime: 0
        });
        overallSuccess = false;
        break;
      }
      }

      const details = this.generateChainSummary(results, overallSuccess);
      // "why is it so slow" ran three steps and the owner got their raw output (a diagnostics JSON, df,
      // ip addr) under ✅ headings (2026-10-26). The reply now answers the question from the steps.
      const answer = await this.answerFromSteps(context.originalInput, results, overallSuccess).catch(() => null);
      const summary = answer || details;

      return {
        details,
        success: overallSuccess,
        totalSteps: steps.length,
        completedSteps: results.length,
        results,
        summary,
        executionTime: results.reduce((total, r) => total + (r.executionTime || 0), 0)
      };
    } finally {
      // Always remove chain from active list
      this.activeChains.delete(chainId);
      logger.info(`Chain ${chainId} completed and removed from active chains`);
    }
  }

  /**
   * Execute a single step in the chain
   * @param {Object} step - Step configuration
   * @param {Object} sharedData - Data from previous steps
   * @param {Object} context - Execution context
   * @returns {Object} Step execution result
   */
  async executeStep(step, sharedData, context, priorResults = []) {
    const startTime = Date.now();
    let releaseLock = null;

    try {
      // Acquire lock if plugin requires exclusive access
      if (step.requiresLock !== false) {
        releaseLock = await this.acquirePluginLock(step.plugin);
        logger.debug(`Acquired lock for plugin: ${step.plugin}`);
      }

      // Merge step params with shared data
      const params = { ...step.params };
      
      // Allow steps to reference shared data
      if (step.useSharedData) {
        Object.assign(params, sharedData);
      }
      
      // Special handling for email composition from previous step results
      if (step.plugin === 'email' && (step.action === 'send' || step.action === 'sendWithAI')) {
        // Ensure 'to' parameter exists
        if (!params.to) {
          logger.error('Email step missing "to" parameter:', step);
          throw new Error('Email step requires a "to" parameter with the recipient name or email address');
        }
        
        // If we have data from previous steps but no text/html/prompt, create one
        if (!params.text && !params.html && !params.prompt && Object.keys(sharedData).length > 0) {
          // Find the most recent step result
          const previousSteps = Object.keys(sharedData)
            .filter(key => key.startsWith('step'))
            .sort()
            .reverse();
          
          if (previousSteps.length > 0) {
            const lastStepData = sharedData[previousSteps[0]];
            const content = lastStepData.result?.result || lastStepData.result || JSON.stringify(lastStepData);
            
            // If using sendWithAI, create a prompt
            if (step.action === 'sendWithAI') {
              params.prompt = params.prompt || `Send the following information: ${content}`;
            } else {
              // For regular send, provide the content as text
              params.text = params.text || content;
            }
            
            logger.info('Auto-generated email content from previous step:', {
              action: step.action,
              hasPrompt: !!params.prompt,
              hasText: !!params.text,
              hasTo: !!params.to
            });
          }
        }
        
        // Add default subject if missing
        if (!params.subject) {
          params.subject = `Information from ${this.agent.config.name}`;
        }
      }

      resolveStepReferences(params, priorResults);

      // Mark as AI-originated so plugins can resolve device names, aliases, etc.
      params.fromAI = true;
      // The same request context a single-step command gets: who asked, their words, and the
      // file they just sent (2026-10-20: "send it to Wayne as a gif" lost the owner's video).
      params._context = {
        ...(params._context || {}),
        ...(context.originalInput || context.input ? { originalInput: context.originalInput || context.input } : {}),
        ...(context.userId ? { userId: context.userId } : {}),
        ...(context.threadId ? { threadId: context.threadId } : {}),
        ...(context.attachedFile ? { attachedFile: context.attachedFile } : {})
      };

      // Validate action exists for the plugin before executing
      // The real registry is apiManager; agent.plugins does not exist, so this
      // check silently never ran and invented actions reached the plugin.
      const plugin = this.agent.apiManager?.getPlugin?.(step.plugin) || this.agent.plugins?.get?.(step.plugin);
      if (plugin && plugin.commands && Array.isArray(plugin.commands)) {
        const validActions = plugin.commands.map(c => c.command || c.name).filter(Boolean);
        // Actions the plugin runs without listing them as commands. This prompt tells the planner to
        // use email.sendWithAI, and the check refused it: the chain stopped at that step (2026-10-25).
        validActions.push(...(UNLISTED_ACTIONS[step.plugin] || []));
        if (validActions.length > 0 && !validActions.includes(step.action)) {
          logger.warn(`Invalid action "${step.action}" for plugin "${step.plugin}". Valid actions: ${validActions.join(', ')}`);
          return {
            success: false,
            error: `Invalid action "${step.action}" for plugin "${step.plugin}". Valid actions: ${validActions.join(', ')}`,
            executionTime: Date.now() - startTime
          };
        }
      }

      // Execute the plugin action
      const result = await this.agent.executePluginWithLogging(
        step.plugin,
        step.action,
        params,
        context
      );

      const executionTime = Date.now() - startTime;

      // Process the result for next step
      let outputData = {};
      if (step.extractData && result.success) {
        outputData = this.extractDataForNextStep(result, step.extractData);
      }

      return {
        success: result.success || false,
        result: result.result || result,
        // ytdlp's result.result is its caption, so the line above drops the file; keep it so the
        // chain can still send what it downloaded.
        file: result.file,
        error: result.error,
        executionTime,
        outputData
      };

    } catch (error) {
      const executionTime = Date.now() - startTime;
      return {
        success: false,
        error: error.message,
        executionTime
      };
    } finally {
      // Release lock if acquired
      if (releaseLock) {
        releaseLock();
        logger.debug(`Released lock for plugin: ${step.plugin}`);
      }
    }
  }

  /**
   * Extract specific data from step result for next steps
   * @param {Object} result - Step result
   * @param {Object} extractConfig - Configuration for data extraction
   * @returns {Object} Extracted data
   */
  extractDataForNextStep(result, extractConfig) {
    const extracted = {};

    try {
      if (extractConfig.fields) {
        for (const [key, path] of Object.entries(extractConfig.fields)) {
          extracted[key] = this.getNestedProperty(result, path);
        }
      }

      if (extractConfig.regex) {
        const text = result.result || JSON.stringify(result);
        for (const [key, pattern] of Object.entries(extractConfig.regex)) {
          const match = text.match(new RegExp(pattern));
          extracted[key] = match ? match[1] || match[0] : null;
        }
      }
    } catch (error) {
      logger.warn('Data extraction error:', error.message);
    }

    return extracted;
  }

  /**
   * Get nested property from object using dot notation
   * @param {Object} obj - Source object
   * @param {string} path - Dot notation path (e.g., 'result.data.url')
   * @returns {*} Property value or undefined
   */
  getNestedProperty(obj, path) {
    return path.split('.').reduce((current, key) => current?.[key], obj);
  }

  /**
   * Generate a human-readable summary of the chain execution
   * @param {Array} results - Step execution results
   * @param {boolean} overallSuccess - Whether the entire chain succeeded
   * @returns {string} Summary text
   */
  /** The user's question answered from what the steps found, in a few plain sentences; null when that fails. */
  async answerFromSteps(question, results, overallSuccess) {
    const pm = this.agent?.providerManager;
    if (!question || !pm?.generateResponse || !results.length) return null;
    const found = results.map(r => {
      let out = r.success ? r.result : { error: r.error || 'failed' };
      try { out = typeof out === 'string' ? out : JSON.stringify(out); } catch { out = String(out); }
      return `Step ${r.stepNumber} (${r.description || `${r.plugin}.${r.action}`}): ${r.success ? 'ok' : 'FAILED'}\n${String(out).slice(0, 2500)}`;
    }).join('\n\n');
    const res = await pm.generateResponse(
      `The owner asked: "${String(question).slice(0, 500)}"\nYou ran these steps; their raw results:\n${found}\n\n` +
      'Answer the owner\'s question from these results in a few short plain sentences: what the results mean for what ' +
      'they asked, with the specific numbers or names that matter. No JSON, no step list, no headings. ' +
      (overallSuccess ? '' : 'Say plainly which step failed and what that means. ') +
      'Never claim anything the results do not show.',
      { maxTokens: 400, temperature: 0.2 });
    const text = String(res?.content ?? res ?? '').trim();
    return text.length > 10 ? text : null;
  }

  generateChainSummary(results, overallSuccess) {
    // Lead with what each step FOUND. The old summary listed only step names and
    // statuses, so a successful chain answered "SUCCESS, 2/2" and never showed
    // the certificate, the DNS records or whatever was asked for (2026-09-27).
    const MAX_STEP_CHARS = 1500;
    const readable = (value) => {
      if (value == null) return '';
      if (typeof value === 'string') return value.trim();
      if (typeof value.result === 'string') return value.result.trim();
      if (typeof value.message === 'string' && Object.keys(value).length <= 3) return value.message.trim();
      try {
        return '```\n' + JSON.stringify(value, null, 2).slice(0, MAX_STEP_CHARS - 10) + '\n```';
      } catch {
        return String(value);
      }
    };
    const clip = (text) => text.length > MAX_STEP_CHARS ? `${text.slice(0, MAX_STEP_CHARS)}\n… (truncated)` : text;

    const successful = results.filter(r => r.success).length;
    let summary = '';
    // A chain that stopped says so FIRST. The failure used to come last, under the earlier steps'
    // output (2026-09-30: a 1,900-character search write-up, then "❌ … No basket matching"), so
    // the reply read as an answer to a task that had not been done.
    const firstFailure = results.find(r => !r.success);
    if (!overallSuccess && firstFailure) {
      summary += `⚠️ **Not finished:** ${firstFailure.description || `step ${firstFailure.stepNumber}`} — ${firstFailure.error || 'failed'}\n\n`;
    }
    results.forEach((result) => {
      summary += `**${result.success ? '✅' : '❌'} ${result.description || `Step ${result.stepNumber}`}**\n`;
      if (result.success) {
        const out = readable(result.result);
        summary += out ? `${clip(out)}\n\n` : '_Done._\n\n';
      } else {
        summary += `⚠️ ${result.error || 'Step failed'}\n\n`;
      }
    });

    const totalTime = results.reduce((total, r) => total + (r.executionTime || 0), 0);
    const seconds = totalTime ? ` · ${(totalTime / 1000).toFixed(1)}s` : '';
    summary += `${overallSuccess ? '✅' : '⚠️'} ${successful}/${results.length} steps completed${seconds}`;
    return summary;
  }

  /**
   * Get status of all active chains
   * @returns {Object} Active chains status
   */
  getActiveChains() {
    const chains = [];
    for (const [id, info] of this.activeChains) {
      chains.push({
        id,
        startTime: info.startTime,
        duration: Date.now() - info.startTime,
        steps: info.steps,
        context: info.context
      });
    }
    return {
      active: chains.length,
      max: this.maxConcurrentChains,
      chains
    };
  }

  /**
   * Get plugin lock status
   * @returns {Object} Lock status for all plugins
   */
  getPluginLockStatus() {
    const locks = [];
    for (const [plugin, lock] of this.pluginLocks) {
      locks.push({
        plugin,
        locked: lock.locked,
        queueLength: lock.queue.length
      });
    }
    return locks;
  }
}

/**
 * A Trellis step that names no card or document acts on the one the chain's earlier Trellis
 * step named. The planner wrote "read card 21 and find the attachment" then "read the file
 * attached to the card at index 0" with no card, and the second step failed (2026-10-01).
 * Trellis only: other plugins' "card" may mean something else.
 */
export function inheritTrellisTarget(steps, i, results = []) {
  const step = steps[i];
  if (step?.plugin !== 'trellis-notes') return;
  step.params = step.params || {};
  for (let j = i - 1; j >= 0; j--) {
    const prev = steps[j];
    if (prev?.plugin !== 'trellis-notes') continue;
    // The card the earlier step named, or else the one its result was about (the planner
    // does not always put the card in params; readCard's result carries card.id).
    const res = results.find(r => r.stepNumber === j + 1)?.result;
    const resultCard = res && typeof res === 'object' ? (res.card?.id ?? (Number.isInteger(res.card) ? res.card : null)) : null;
    const from = { card: prev.params?.card ?? resultCard, document: prev.params?.document };
    for (const k of ['card', 'document']) {
      if ((step.params[k] == null || step.params[k] === '') && from[k] != null && from[k] !== '') step.params[k] = from[k];
    }
    return;
  }
}
