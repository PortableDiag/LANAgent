import { toRichMarkdown } from './richMessage.js';
import { escapeMarkdown, truncateText } from '../../utils/markdown.js';

/**
 * Telegram notice for a post the agent published on its own (X, MindSwarm).
 *
 * Built twice, like the PR notices: Rich Markdown (a heading, who and how many today, the post
 * as a quote) for sendNotification's rich path, and plain text for the fallback. The old notice
 * sent `*X post (1/3):*` through legacy Markdown, so a post holding an _ or * broke the send
 * and the link was a bare "[View tweet](…)". The link now rides as an inline button.
 */

const PLATFORMS = {
  x: { icon: '𝕏', name: 'X', button: 'View on X' },
  mindswarm: { icon: '🐝', name: 'MindSwarm', button: 'View on MindSwarm' }
};

/**
 * @param {object} p
 * @param {'x'|'mindswarm'} p.platform
 * @param {string} p.text              the post as published
 * @param {string} [p.url]             the post's link
 * @param {string} [p.handle]          the account, without @
 * @param {number} [p.count]           this post's number today
 * @param {number} [p.max]             the daily limit
 * @param {string} [p.agentName]
 * @returns {{ rich: string, text: string, replyMarkup?: object }}
 */
export function formatSocialPostNotice(p = {}) {
  const pf = PLATFORMS[p.platform] || { icon: '📣', name: p.platform || 'social', button: 'View post' };
  const who = p.agentName || 'The agent';
  const body = String(p.text ?? '').trim();
  const handle = p.handle ? `@${String(p.handle).replace(/^@/, '')}` : null;
  const today = Number.isFinite(p.count) && Number.isFinite(p.max) ? `post ${p.count} of ${p.max} today` : null;
  const meta = [handle, today, `${[...body].length} chars`].filter(Boolean);

  const quote = toRichMarkdown(body).split('\n').map(l => `> ${l}`).join('\n');
  const rich = [
    `### ${pf.icon} ${who} posted on ${pf.name}`,
    meta.map((m, i) => (i === 0 && handle ? `**${m}**` : m)).join(' · '),
    quote
  ].join('\n\n');

  const text = [`${pf.icon} ${who} posted on ${pf.name}`, meta.join(' · '), body, p.url || ''].filter(Boolean).join('\n\n');

  const replyMarkup = /^https?:\/\//.test(String(p.url || ''))
    ? { inline_keyboard: [[{ text: pf.button, url: p.url }]] }
    : undefined;
  return { rich, text, replyMarkup };
}

/**
 * Telegram notice for a post that was written but that the network did not take.
 *
 * @param {object} p
 * @param {'x'|'mindswarm'} p.platform
 * @param {string} p.text              the post that was not published
 * @param {string|Error} p.error       why
 * @param {string} [p.agentName]
 * @returns {{ rich: string, text: string }}
 */
export function formatSocialPostErrorNotice(p = {}) {
  const name = PLATFORMS[p.platform]?.name || p.platform || 'social';
  const who = p.agentName || 'The agent';
  const body = String(p.text ?? '').trim();
  // One line: an error is often a whole HTML page or a stack.
  const error = truncateText(String(p.error?.message ?? p.error ?? '').replace(/\s+/g, ' ').trim() || 'no reason given', 200);

  const quote = toRichMarkdown(body).split('\n').map(l => `> ${l}`).join('\n');
  const rich = [
    `### ❌ ${who} could not post on ${name}`,
    `**Error:** ${escapeMarkdown(error).replace(/</g, '&lt;')}`,
    body ? quote : ''
  ].filter(Boolean).join('\n\n');
  const text = [`❌ ${who} could not post on ${name}`, `Error: ${error}`, body].filter(Boolean).join('\n\n');
  return { rich, text };
}

// The auto-post job tries again on its next run, so one outage would send the same notice all day.
const failureTold = new Map(); // platform -> day

/**
 * Tell the owner that an auto-post failed: silent, and once a day per network.
 * Never throws. Returns whether a notice was sent.
 */
export async function reportFailedPost(agent, { platform, text, error }, now = new Date()) {
  const telegram = agent?.interfaces?.get?.('telegram');
  const day = now.toDateString();
  if (!telegram?.sendNotification || failureTold.get(platform) === day) return false;
  failureTold.set(platform, day);
  try {
    const notice = formatSocialPostErrorNotice({ platform, text, error, agentName: process.env.AGENT_NAME });
    await telegram.sendNotification(notice.text, { parse_mode: undefined, rich: notice.rich });
    return true;
  } catch {
    failureTold.delete(platform);
    return false;
  }
}
