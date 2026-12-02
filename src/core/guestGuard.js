/**
 * Conversation-only handling for anyone who is not the agent's operator.
 *
 * processNaturalLanguage() is the command router: it EXECUTES plugins. The Telegram guest
 * path (interfaces/telegram/multiUserSupport.js) marked its context `isGuest: true,
 * restrictions: 'conversational_only'` and passed a "do not perform system operations"
 * prompt as a third argument — but the router took two arguments and read neither, so a
 * stranger messaging the bot reached the full router (found 2026-09-26). The guard runs
 * before any routing: a restricted context gets a reply from the model and nothing else.
 */

import NodeCache from 'node-cache';

// Short-term guest memory. Keyed ONLY by a caller-supplied `context.guestKey` that names one
// person in one conversation (e.g. tg:<chatId>:<userId>): a display name is not an identity, and
// a history keyed by it would replay one guest's conversation to another guest with the same
// name, or carry one chat's content into a chat where everyone reads the reply. No key, no memory.
const conversationCache = new NodeCache({ stdTTL: 1800, checkperiod: 600 }); // 30 min TTL, cleanup every 10 min
const MAX_HISTORY_MESSAGES = 10; // keep last N exchanges (each exchange = guest + assistant)

export function isConversationOnly(context = {}) {
  return context?.isGuest === true || context?.restrictions === 'conversational_only';
}

const DEFAULT_GUEST_PROMPT = (name) =>
  `You are ${name}, a personal assistant agent, talking to someone who is NOT your authorized user. ` +
  'Be helpful and friendly and answer general questions. Do NOT perform or promise any action ' +
  '(no commands, trades, transfers, emails, deployments or system changes) and do not reveal ' +
  'private data about your user or their systems; say that only your authorized user can ask for that.';

/**
 * Format conversation history into a prompt-friendly string.
 * @param {Array<{role: string, content: string}>} history - array of message objects
 * @param {string} who - the guest's display name, as the current turn is labelled
 * @returns {string} formatted history
 */
function formatHistory(history, who) {
  if (!history || history.length === 0) return '';
  return history.map(msg => `${msg.role === 'guest' ? who : 'You'}: ${msg.content}`).join('\n') + '\n';
}

/**
 * Answer without routing. `generate` is providerManager.generateResponse (never executes).
 * Returns the router's own shape plus `text`, which the guest path reads.
 * With `context.guestKey`, the last few exchanges of that conversation are replayed (30 min TTL).
 */
export async function conversationOnlyReply(generate, input, context = {}, systemPrompt = null, agentName = 'the agent') {
  const who = context.userName || context.username || 'guest';
  const key = typeof context.guestKey === 'string' && context.guestKey ? context.guestKey : null;
  const history = key ? (conversationCache.get(key) || []) : [];

  const prompt = `${systemPrompt || DEFAULT_GUEST_PROMPT(agentName)}\n\n${formatHistory(history, who)}${who}: ${String(input)}\nYou:`;
  // A failure propagates as before (callers log it and send nothing); it is not recorded.
  const res = await generate(prompt, { maxTokens: 700, temperature: 0.5 });
  const content = String(res?.content || '').trim() || 'Sorry — I can only chat here.';

  if (key) {
    const next = [...history, { role: 'guest', content: String(input) }, { role: 'assistant', content }];
    conversationCache.set(key, next.slice(-MAX_HISTORY_MESSAGES * 2));
  }
  return { type: 'text', content, text: content, conversationOnly: true };
}
