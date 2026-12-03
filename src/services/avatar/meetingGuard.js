/**
 * What a turn from an AvatarX group meeting may do (Trellis 2119 #694-#696, owner approved 2026-12-03).
 *
 * A meeting turn reaches the agent on the separate `avatarx-meet` key and is always the owner's own
 * speech (AvatarX sends peers' lines only as context). It is owner-level, with two limits:
 *   - nothing that signs with the wallet: no trades, transfers, staking or contract writes. The check sits
 *     where the seed is decrypted (seedFor), so every path is covered, whatever route reached it;
 *   - anything that goes to another person (email, SMS, calls, posts) waits for the owner's yes on Telegram.
 * The limits follow the turn through its async chain (AsyncLocalStorage), so the trading loop and every
 * other background job, which never run inside a meeting turn, are untouched.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

const store = new AsyncLocalStorage();

/** Run fn as a meeting turn: meta = { id, present[] }. */
export function runMeetingTurn(meta, fn) {
  return store.run({ id: meta?.id || 'meeting', present: meta?.present || [] }, fn);
}

/** The meeting this async chain belongs to, or null. */
export function meetingTurn() {
  return store.getStore() || null;
}

export class MeetingRefusal extends Error {
  constructor(message) { super(message); this.name = 'MeetingRefusal'; this.meetingRefusal = true; }
}

const WALLET_REFUSAL = 'That uses the wallet, which a meeting cannot do. Ask me on Telegram or the dashboard.';

/** Before decrypting the wallet seed: refuse inside a meeting turn, else hand the ciphertext back. */
export function seedFor(wallet) {
  if (meetingTurn()) throw new MeetingRefusal(WALLET_REFUSAL);
  return wallet?.encryptedSeed;
}

// Plugins whose every action trades or signs.
const DENIED = new Set(['cryptotools', 'contractCommands']);
// Plugins that reach other people; only their sending actions need the owner's yes.
// TextX is not here: every TextX send is already tapped on the phone.
const OUTBOUND = new Set(['email', 'sendgrid', 'messagebird', 'vonage', 'sinch', 'signalwire', 'twitter', 'mindswarm', 'slack', 'dialx']);
const SENDING = /^(send|reply|forward|post|tweet|publish|call|schedule|dm|message|broadcast|invite|share)/i;

export const CONFIRM_WAIT_MS = Number(process.env.MEETING_CONFIRM_WAIT_MS) || 120000;

let agentRef = null;
export function setMeetingAgent(agent) { agentRef = agent; }

const pending = new Map(); // id -> { resolve, timer }

/** A tap on a meeting confirm button (telegramDashboard: mtg:<id>:y|n). Returns the line to show. */
export function answerMeetingConfirm(id, yes) {
  const p = pending.get(id);
  if (!p) return 'That meeting request has expired.';
  pending.delete(id);
  clearTimeout(p.timer);
  p.resolve(!!yes);
  return yes ? '✅ Going ahead.' : '🛑 Not sent.';
}

/** Ask the owner on Telegram; true only on a yes within the wait. */
export async function ownerConfirm(summary, { agent = agentRef, waitMs = CONFIRM_WAIT_MS } = {}) {
  const tg = agent?.interfaces?.get?.('telegram');
  if (!tg?.sendNotification) return false;
  const id = crypto.randomBytes(5).toString('hex');
  const answer = new Promise(resolve => {
    const timer = setTimeout(() => { pending.delete(id); resolve(false); }, waitMs);
    timer.unref?.();
    pending.set(id, { resolve, timer });
  });
  const text = `🥽 From the meeting: ${summary}. Go ahead?`;
  const keyboard = [[{ text: '✅ Yes', callback_data: `mtg:${id}:y` }, { text: '🛑 No', callback_data: `mtg:${id}:n` }]];
  try {
    await tg.sendNotification(text, { parse_mode: undefined, reply_markup: { inline_keyboard: keyboard }, urgent: true });
  } catch {
    answerMeetingConfirm(id, false);
  }
  return answer;
}

function describe(name, action, params) {
  const to = params?.to || params?.recipient || params?.contact || params?.number || params?.channel || params?.username;
  const what = params?.subject || params?.text || params?.message || params?.body || params?.content;
  const short = what ? ` "${String(what).slice(0, 120)}"` : '';
  return `${name} ${action}${to ? ` to ${String(to).slice(0, 80)}` : ''}${short}`;
}

/** Before a plugin runs (apiManager.executeAPI): no-op outside a meeting turn. */
export async function gatePlugin(name, method, params = {}) {
  if (!meetingTurn()) return;
  if (DENIED.has(name)) throw new MeetingRefusal(WALLET_REFUSAL);
  if (!OUTBOUND.has(name)) return;
  const action = String((method === 'execute' ? params?.action : method) || '');
  if (!SENDING.test(action)) return;
  if (!(await ownerConfirm(describe(name, action, params)))) {
    throw new MeetingRefusal('The owner did not confirm that on Telegram, so nothing was sent.');
  }
}

/** For tests. */
export const _internal = { DENIED, OUTBOUND, SENDING, pending };
