/**
 * Paid chat completions (open instruct models), billed per started 4,000 tokens.
 *
 *   POST /api/external/chat           JSON { model?, system?, messages, max_tokens?, temperature?, stop?, json? }
 *                                     → { success, text, json?, model, usage, creditsCharged, creditsRemaining }
 *   POST /api/external/chat/estimate  free: the credits a POST /chat would charge, after the same checks
 *   GET  /api/external/chat/models    free: the models sold, their price and speed notes
 *
 * The price is known before anything is charged: the prompt is counted generously (one token
 * per 3 characters) and max_tokens is counted in full, so a reply can never cost more than was
 * quoted. Models run through OpenRouter; when one fails (rate limit, provider error, timeout, or
 * JSON asked for and not returned) the next model is tried, and the last resort is the same
 * small Llama on the HuggingFace router. The reply names the model that answered.
 */
import { Router } from 'express';
import axios from 'axios';
import { creditAuth } from '../middleware/creditAuth.js';
import ExternalCreditBalance from '../../../models/ExternalCreditBalance.js';
import { ConcurrencyLimiter } from '../../../utils/concurrencyLimiter.js';
import { logger } from '../../../utils/logger.js';

// Live OpenRouter prices 2026-12-25 (USD per token, prompt/completion). A block of 4,000 tokens
// at the dearest of them (70B, $0.79/M) costs $0.0032, under a third of the 1-credit price.
export const CHAT_MODELS = {
  'meta-llama/llama-3.3-70b-instruct': { note: 'Default. Mid-size, follows instructions and JSON well. ~0.3-1.5 s for a short reply' },
  'meta-llama/llama-3.1-8b-instruct': { note: 'Fastest and lightest. ~0.3-0.6 s for a short reply' },
  'mistralai/mistral-small-3.2-24b-instruct': { note: 'Mistral Small 3.2. ~0.8-1.3 s for a short reply' }
};
export const CHAT_DEFAULT_MODEL = 'meta-llama/llama-3.3-70b-instruct';
export const CHAT_TOKENS_PER_CREDIT = 4000;
export const CHAT_MAX_TOKENS = 1024;
export const CHAT_DEFAULT_MAX_TOKENS = 256;
export const CHAT_MAX_PROMPT_CHARS = 24000;
export const CHAT_MAX_MESSAGES = 60;
const ATTEMPT_TIMEOUT_MS = 20000;
const HF_LAST_RESORT = 'meta-llama/Llama-3.1-8B-Instruct';

/** Credits for a prompt of `promptChars` characters with room for `maxTokens`: per started 4,000 tokens. */
export function chatCredits(promptChars, maxTokens) {
  const tokens = Math.ceil(promptChars / 3) + maxTokens;
  return Math.max(1, Math.ceil(tokens / CHAT_TOKENS_PER_CREDIT));
}

/** Validate a request. Returns { error: { status, body } } or the normalised call. */
export function checkChatRequest(body = {}) {
  const fail = (status, b) => ({ error: { status, body: { success: false, ...b, creditsCharged: 0 } } });
  const model = body.model === undefined || body.model === null || body.model === '' ? CHAT_DEFAULT_MODEL : String(body.model);
  if (!CHAT_MODELS[model]) return fail(400, { error: `Unknown model "${model}". See GET /chat/models`, models: Object.keys(CHAT_MODELS) });

  const raw = Array.isArray(body.messages) ? body.messages : (typeof body.prompt === 'string' ? [{ role: 'user', content: body.prompt }] : null);
  if (!raw || raw.length === 0) return fail(400, { error: '"messages" (an array of {role, content}) is required' });
  if (raw.length > CHAT_MAX_MESSAGES) return fail(400, { error: `At most ${CHAT_MAX_MESSAGES} messages` });
  const messages = [];
  if (body.system !== undefined && body.system !== null && body.system !== '') {
    if (typeof body.system !== 'string') return fail(400, { error: '"system" must be a string' });
    messages.push({ role: 'system', content: body.system });
  }
  for (const m of raw) {
    if (!m || !['system', 'user', 'assistant'].includes(m.role) || typeof m.content !== 'string') {
      return fail(400, { error: 'Each message needs role "system", "user" or "assistant" and a string content' });
    }
    messages.push({ role: m.role, content: m.content });
  }
  if (!messages.some(m => m.role === 'user')) return fail(400, { error: 'At least one "user" message is required' });
  const promptChars = messages.reduce((n, m) => n + m.content.length, 0);
  if (promptChars > CHAT_MAX_PROMPT_CHARS) return fail(400, { error: `The prompt is ${promptChars} characters; the limit is ${CHAT_MAX_PROMPT_CHARS}` });

  let maxTokens = CHAT_DEFAULT_MAX_TOKENS;
  if (body.max_tokens !== undefined) {
    maxTokens = Number(body.max_tokens);
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > CHAT_MAX_TOKENS) return fail(400, { error: `max_tokens must be an integer from 1 to ${CHAT_MAX_TOKENS}` });
  }
  let temperature;
  if (body.temperature !== undefined) {
    temperature = Number(body.temperature);
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) return fail(400, { error: 'temperature must be a number from 0 to 2' });
  }
  let stop;
  if (body.stop !== undefined) {
    stop = Array.isArray(body.stop) ? body.stop : [body.stop];
    if (stop.length > 4 || !stop.every(s => typeof s === 'string' && s.length > 0 && s.length <= 40)) return fail(400, { error: 'stop must be a string or up to 4 strings of at most 40 characters' });
  }
  const json = body.json === true || body.json === 'true' || body.response_format?.type === 'json_object';
  return { model, messages, maxTokens, temperature, stop, json, credits: chatCredits(promptChars, maxTokens) };
}

/** The text as JSON, allowing a ```json fence around it; null when it is not JSON. */
export function parseJsonReply(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { const v = JSON.parse(t); return v && typeof v === 'object' ? v : null; } catch { return null; }
}

/**
 * Run the call: the asked model first, then the other models we sell, then the HuggingFace
 * router. `post(url, key, body)` is axios.post in production; tests pass a fake.
 */
export async function runChat(call, { openrouterKey, hfKey, post = defaultPost } = {}) {
  const attempts = [];
  if (openrouterKey) {
    for (const m of [call.model, ...Object.keys(CHAT_MODELS).filter(m => m !== call.model)]) {
      attempts.push({ url: 'https://openrouter.ai/api/v1/chat/completions', key: openrouterKey, model: m, extra: { provider: { sort: 'latency' } } });
    }
  }
  if (hfKey) attempts.push({ url: 'https://router.huggingface.co/v1/chat/completions', key: hfKey, model: HF_LAST_RESORT, extra: {} });
  if (attempts.length === 0) throw new Error('No chat provider is configured');

  let lastError = null;
  for (const a of attempts) {
    const body = {
      model: a.model, messages: call.messages, max_tokens: call.maxTokens,
      ...(call.temperature !== undefined && { temperature: call.temperature }),
      ...(call.stop && { stop: call.stop }),
      ...(call.json && { response_format: { type: 'json_object' } }),
      ...a.extra
    };
    try {
      const res = await post(a.url, a.key, body);
      const text = res?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) throw new Error('empty reply');
      const parsed = call.json ? parseJsonReply(text) : undefined;
      if (call.json && !parsed) throw new Error('reply was not JSON');
      return {
        text, ...(call.json && { json: parsed }),
        model: a.model === HF_LAST_RESORT ? 'meta-llama/llama-3.1-8b-instruct' : a.model,
        usage: { prompt_tokens: res.usage?.prompt_tokens ?? null, completion_tokens: res.usage?.completion_tokens ?? null },
        ...(a.model !== call.model && { fallback: true, originalModel: call.model })
      };
    } catch (e) {
      lastError = e;
      logger.warn(`[chat] ${a.model} failed (${e.message}); trying the next model`);
    }
  }
  throw lastError || new Error('every chat model failed');
}

async function defaultPost(url, key, body) {
  const res = await axios.post(url, body, {
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    timeout: ATTEMPT_TIMEOUT_MS, validateStatus: () => true
  });
  if (res.status >= 400) {
    const e = res.data?.error;
    throw new Error(`HTTP ${res.status}: ${(typeof e === 'string' ? e : e?.message) || 'provider error'}`);
  }
  return res.data;
}

function keysFor(req) {
  const agent = req.app.locals.agent;
  const or = agent?.providerManager?.providers?.get('openrouter');
  const hf = agent?.apiManager?.apis?.get('huggingface');
  return {
    openrouterKey: or?.config?.apiKey || process.env.OPENROUTER_API_KEY || null,
    hfKey: (hf?.instance || hf)?.config?.apiKey || process.env.HUGGINGFACE_TOKEN || null
  };
}

function requireCredits(req, res, next) {
  if (req.wallet) return next();
  return res.status(401).json({ success: false, error: 'Chat is billed in credits: send your API key (X-API-Key) or a Bearer token' });
}

const limiter = new ConcurrencyLimiter({ maxConcurrent: 8, maxQueue: 40 });
const router = Router();

router.get('/models', (req, res) => {
  res.json({
    success: true,
    default: CHAT_DEFAULT_MODEL,
    models: Object.entries(CHAT_MODELS).map(([id, m]) => ({ id, note: m.note })),
    billing: `1 credit per started ${CHAT_TOKENS_PER_CREDIT.toLocaleString('en-US')} tokens: the prompt (counted as characters / 3) plus max_tokens; known before charging`,
    limits: { maxTokens: CHAT_MAX_TOKENS, defaultMaxTokens: CHAT_DEFAULT_MAX_TOKENS, maxPromptChars: CHAT_MAX_PROMPT_CHARS, maxMessages: CHAT_MAX_MESSAGES },
    json: 'Send json: true (or response_format: {type: "json_object"}) and say in the prompt what JSON you want; the reply then carries `json`, parsed',
    creditValueUsd: 0.01
  });
});

router.post('/estimate', (req, res) => {
  const checked = checkChatRequest(req.body);
  if (checked.error) return res.status(checked.error.status).json(checked.error.body);
  res.json({ success: true, credits: checked.credits, model: checked.model, maxTokens: checked.maxTokens });
});

router.post('/',
  creditAuth(false),
  requireCredits,
  async (req, res) => {
    const checked = checkChatRequest(req.body);
    if (checked.error) return res.status(checked.error.status).json(checked.error.body);
    const { credits } = checked;
    // A reseller (the api.lanagent.net gateway) says what its customer can afford; refuse
    // anything costlier before charging.
    const budget = Number.parseInt(req.get('x-max-credits'), 10);
    if (Number.isFinite(budget) && budget >= 0 && credits > budget) {
      return res.status(402).json({ success: false, creditsCharged: 0, required: credits, budget, error: `This call costs ${credits} credits; the available budget is ${budget}` });
    }
    const keys = keysFor(req);
    if (!keys.openrouterKey && !keys.hfKey) return res.status(503).json({ success: false, error: 'Chat is not available', creditsCharged: 0 });

    try {
      await limiter.run(async () => {
        const debited = await ExternalCreditBalance.debitCredits(req.wallet, credits);
        if (!debited) {
          const account = await ExternalCreditBalance.findByWallet(req.wallet);
          return res.status(402).json({ success: false, error: 'Insufficient credits', required: credits, balance: account?.credits || 0 });
        }
        const started = Date.now();
        try {
          const out = await runChat(checked, keys);
          const account = await ExternalCreditBalance.findByWallet(req.wallet);
          return res.json({ success: true, ...out, timing_ms: Date.now() - started, creditsCharged: credits, creditsRemaining: account?.credits ?? null });
        } catch (error) {
          logger.error(`[chat] failed after charging ${credits} credits: ${error.message}`);
          await ExternalCreditBalance.refundCredits(req.wallet, credits)
            .catch(e => logger.error(`[chat] REFUND FAILED for ${req.wallet} (${credits} credits): ${e.message}`));
          return res.status(502).json({ success: false, error: 'Every chat model failed; try again shortly', targetError: true, credited: true, creditsRefunded: credits, creditsCharged: 0 });
        }
      });
    } catch {
      if (!res.headersSent) res.status(503).json({ success: false, error: 'Chat queue is full — retry shortly', creditsCharged: 0 });
    }
  });

export default router;
