import { logger } from '../../utils/logger.js';
import { sendRich } from './richMessage.js';
import { getAgentFeatures, setAgentFeatures, trustPeer, untrustPeer, ignoreBot, unignoreBot, normalizeUsername, GUEST_MODES } from './agentFeatures.js';

/**
 * Telegram controls for the agent features (agentFeatures.js), owner only:
 *   /agents                       the switches as a card with buttons
 *   /trustbot @bot  /untrustbot @bot
 *   /unignorebot @bot             stop ignoring a bot (it gets the Trust / Ignore prompt again)
 *   /askbot @bot <question>       ask another agent
 *   /askbots @bot1 @bot2 ... <question>  ask multiple agents simultaneously (max 5)
 *   /peerskills @bot              what skills it offers
 *   /getskill @bot <name…>        ask it for skills (they arrive pending your approval)
 *   /sendskill @bot <name>        send it one of ours (privacy-audited ones only)
 * The same switches are in the web UI and at /api/telegram/agent-features.
 */

const GUEST_LABEL = { owner: 'only me', everyone: 'anyone', off: 'off' };
const nextGuest = (m) => GUEST_MODES[(GUEST_MODES.indexOf(m) + 1) % GUEST_MODES.length];

export function formatAgentsCard(f, bot = {}) {
  const on = (b) => (b ? 'on' : 'off');
  const peers = f.peers.length
    ? f.peers.map(p => `- @${p.username}${p.id ? '' : ' (not seen yet)'}${p.muted && Date.parse(p.muted) > Date.now() ? ' 🔇 muted' : ''}`).join('\n')
    : '- none yet: /trustbot @their_bot';
  const notes = [
    bot.supports_guest_queries === false && f.guestMode !== 'off' ? 'Guest Mode is not enabled for this bot in @BotFather yet.' : null,
    bot.has_topics_enabled === false && f.topics ? 'Topics are not enabled for this bot in @BotFather yet.' : null,
    f.botToBot ? 'Bot-to-bot also needs Bot-to-Bot Communication Mode in @BotFather, on both bots. If a bot\'s access is limited to selected users, add the other bot to that list.' : null
  ].filter(Boolean);
  const rich = [
    '### 🤝 Telegram agents',
    `| Feature | State |\n|---|---|\n| Bot-to-bot | **${on(f.botToBot)}** |\n| Who else may talk to me (DMs and @mentions) | **${GUEST_LABEL[f.guestMode]}** |\n| Topics as separate chats | **${on(f.topics)}** |`,
    `**Trusted agents**\n${peers}`,
    notes.length ? notes.map(n => `> ${n}`).join('\n') : ''
  ].filter(Boolean).join('\n\n');
  const text = [
    '🤝 Telegram agents',
    `Bot-to-bot: ${on(f.botToBot)}\nGuest mode: ${GUEST_LABEL[f.guestMode]}\nTopics: ${on(f.topics)}`,
    `Trusted agents:\n${peers.replace(/^- /gm, '• ')}`,
    notes.join('\n')
  ].filter(Boolean).join('\n\n');
  const keyboard = { inline_keyboard: [
    [{ text: `Bot-to-bot: turn ${f.botToBot ? 'off' : 'on'}`, callback_data: `tgagents:b2b:${f.botToBot ? 'off' : 'on'}` }],
    [{ text: `Guest mode → ${GUEST_LABEL[nextGuest(f.guestMode)]}`, callback_data: `tgagents:guest:${nextGuest(f.guestMode)}` }],
    [{ text: `Topics: turn ${f.topics ? 'off' : 'on'}`, callback_data: `tgagents:topics:${f.topics ? 'off' : 'on'}` }]
  ] };
  return { rich, text, keyboard };
}

/** "@bot rest of the line" → { bot, rest } */
export function splitBotArg(text) {
  const m = /^\/\w+(?:@\w+)?\s+(@?\w+)\s*([\s\S]*)$/.exec(String(text || '').trim());
  if (!m) return null;
  return { bot: normalizeUsername(m[1]), rest: m[2].trim() };
}

export const MAX_ASKBOTS = 5;

/**
 * "/askbots @bot1 @bot2 ... rest of the line" -> { bots, rest, dropped }
 * Bots are de-duplicated and capped at MAX_ASKBOTS; `dropped` lists the ones cut.
 * Returns null when there is no bot or no question.
 */
export function splitBotsArg(text) {
  const parts = String(text || '').trim().split(/\s+/);
  if (parts.length < 2 || !parts[0].startsWith('/')) return null;
  const bots = [];
  let i = 1;
  while (i < parts.length && parts[i].startsWith('@')) {
    const u = normalizeUsername(parts[i]);
    if (u && !bots.includes(u)) bots.push(u);
    i++;
  }
  const rest = parts.slice(i).join(' ').trim();
  if (!bots.length || !rest) return null;
  return { bots: bots.slice(0, MAX_ASKBOTS), rest, dropped: bots.slice(MAX_ASKBOTS) };
}

export function installAgentCommands(bot, { isMaster, getLink, getBotInfo }) {
  const showCard = async (ctx) => {
    const card = formatAgentsCard(await getAgentFeatures(), (await getBotInfo()) || {});
    const sent = await sendRich(ctx.telegram, ctx.chat.id, card.rich, { replyMarkup: card.keyboard, threadId: ctx.message?.message_thread_id });
    if (!sent) await ctx.reply(card.text, { reply_markup: card.keyboard });
  };
  const ownerOnly = (fn) => async (ctx) => {
    if (!isMaster(ctx)) return;
    try { await fn(ctx); } catch (err) { await ctx.reply(`❌ ${err.message}`); }
  };
  const withBot = (fn, usage) => ownerOnly(async (ctx) => {
    const a = splitBotArg(ctx.message?.text);
    if (!a) return ctx.reply(`Usage: ${usage}`);
    await fn(ctx, a);
  });

  bot.command('agents', ownerOnly(showCard));
  bot.command('trustbot', withBot(async (ctx, { bot: u }) => {
    await trustPeer(u);
    const { botToBot } = await getAgentFeatures();
    await ctx.reply(`✅ @${u} is a trusted agent. It can ask me questions and send skills (which wait for your approval).${botToBot ? '' : ' Bot-to-bot is OFF: turn it on with /agents.'}`);
  }, '/trustbot @their_bot'));
  bot.command('untrustbot', withBot(async (ctx, { bot: u }) => {
    await ctx.reply((await untrustPeer(u)) ? `🚫 @${u} is no longer trusted.` : `@${u} was not trusted.`);
  }, '/untrustbot @their_bot'));
  bot.command('unignorebot', withBot(async (ctx, { bot: u }) => {
    await ctx.reply((await unignoreBot(u)) ? `👀 @${u} is no longer ignored. Its next message asks you to trust or ignore it.` : `@${u} was not ignored.`);
  }, '/unignorebot @their_bot'));
  bot.command('askbot', withBot(async (ctx, { bot: u, rest }) => {
    if (!rest) return ctx.reply('Usage: /askbot @their_bot your question');
    await ctx.reply(`⏳ Asking @${u}…`);
    const answer = await getLink().ask(u, rest);
    const sent = await sendRich(ctx.telegram, ctx.chat.id, `**@${u} answered:**\n\n${answer}`, { threadId: ctx.message?.message_thread_id });
    if (!sent) await ctx.reply(`@${u} answered:\n\n${answer}`);
  }, '/askbot @their_bot your question'));
  bot.command('askbots', ownerOnly(async (ctx) => {
    const parsed = splitBotsArg(ctx.message?.text);
    if (!parsed) return ctx.reply(`Usage: /askbots @bot1 @bot2 ... your question (up to ${MAX_ASKBOTS} bots)`);
    const { bots, rest, dropped } = parsed;
    logger.info(`[agents] askbots: asking ${bots.length} bot(s) [${bots.join(', ')}]`);
    await ctx.reply(`⏳ Asking ${bots.map(b => '@' + b).join(', ')}…` +
      (dropped.length ? ` (not asking ${dropped.map(b => '@' + b).join(', ')}: ${MAX_ASKBOTS} at most)` : ''));
    const link = getLink();
    // No retry: a peer that got the question may already be answering it, and each
    // ask already waits up to its own timeout.
    const results = await Promise.allSettled(bots.map(u => link.ask(u, rest)));
    const parts = bots.map((u, i) => results[i].status === 'fulfilled'
      ? { u, text: `**@${u} answered:**\n\n${results[i].value}` }
      : { u, text: `**@${u} failed:** ${results[i].reason?.message || results[i].reason}` });
    const threadId = ctx.message?.message_thread_id;
    const sent = await sendRich(ctx.telegram, ctx.chat.id, parts.map(p => p.text).join('\n\n'), { threadId });
    if (!sent) {
      // Plain fallback: one message per bot, each inside Telegram's 4096-character limit
      for (const p of parts) await ctx.reply(p.text.replace(/\*\*/g, '').slice(0, 4000));
    }
  }));
  bot.command('peerskills', withBot(async (ctx, { bot: u }) => {
    const skills = await getLink().listSkills(u);
    await ctx.reply(skills.length
      ? `🧩 @${u} offers ${skills.length} skill(s):\n\n${skills.map(s => `• ${s.name} — ${s.description}`).join('\n')}\n\nGet one with /getskill @${u} <name>`
      : `@${u} offers no skills right now.`);
  }, '/peerskills @their_bot'));
  bot.command('getskill', withBot(async (ctx, { bot: u, rest }) => {
    const names = await getLink().requestSkills(u, rest);
    await ctx.reply(`📨 Asked @${u} for ${names.join(', ')}. Each one arrives waiting for your approval.`);
  }, '/getskill @their_bot skill-name'));
  bot.command('sendskill', withBot(async (ctx, { bot: u, rest }) => {
    if (!rest) return ctx.reply('Usage: /sendskill @their_bot skill-name');
    await getLink().sendSkill(u, rest.split(/\s+/)[0]);
    await ctx.reply(`📤 Sent "${rest.split(/\s+/)[0]}" to @${u}.`);
  }, '/sendskill @their_bot skill-name'));

  bot.action(/^tgagents:(b2b|guest|topics):(\w+)$/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    if (!isMaster(ctx)) return;
    const [, what, value] = ctx.match;
    try {
      if (what === 'b2b') await setAgentFeatures({ botToBot: value === 'on' });
      if (what === 'topics') await setAgentFeatures({ topics: value === 'on' });
      if (what === 'guest') await setAgentFeatures({ guestMode: value });
      logger.info(`[agents] owner set ${what} → ${value} from Telegram`);
      const card = formatAgentsCard(await getAgentFeatures(), (await getBotInfo()) || {});
      await ctx.editMessageReplyMarkup(card.keyboard).catch(() => {});
      await ctx.reply(`⚙️ ${what === 'b2b' ? 'Bot-to-bot' : what === 'topics' ? 'Topics' : 'Guest mode'}: ${what === 'guest' ? GUEST_LABEL[value] : value}.`);
    } catch (err) {
      await ctx.reply(`❌ ${err.message}`);
    }
  });
  bot.action(/^tgpeer_(trust|ignore):(\w+)$/, async (ctx) => {
    ctx.answerCbQuery().catch(() => {});
    if (!isMaster(ctx)) return;
    const [, verb, u] = ctx.match;
    try {
      if (verb === 'trust') await trustPeer(u); else await ignoreBot(u);
      await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      await ctx.reply(verb === 'trust' ? `✅ @${u} is now a trusted agent.` : `🙈 I will ignore @${u} from now on.`);
    } catch (err) {
      await ctx.reply(`❌ ${err.message}`);
    }
  });
}
