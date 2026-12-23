import cronParser from 'cron-parser';
import { logger } from '../utils/logger.js';

/**
 * Standing orders: something the owner asks for on a schedule ("every morning at 7am send me the latest episode from
 * <channel>"). Until 2026-12-18 there was no such thing: the request reached a model with no tools, which answered "I'm
 * setting up that 7am job", and next morning invented a crontab to explain where the video was.
 *
 * A standing order is an Agenda job (it survives restarts) holding the request in the owner's words. When it is due the
 * request runs exactly as if the owner had just typed it, and what comes back (text, or a file) is sent to them. A run
 * that fails says so: the owner is never left guessing whether it ran.
 */

export const STANDING_ORDER_JOB = 'standing-order';
const MAX_ORDERS = 40;

const DAYS = { sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3, thursday: 4, thu: 4, thurs: 4, friday: 5, fri: 5, saturday: 6, sat: 6 };
const PART_OF_DAY = { morning: 8, afternoon: 14, evening: 19, night: 21, noon: 12, midday: 12, midnight: 0 };

function clockAt(text) {
  // "at 7", "at 7am", "at 7:30 pm", "at 19:00", "at noon"
  const named = text.match(/\bat (noon|midday|midnight)\b/);
  if (named) return { hour: PART_OF_DAY[named[1]], minute: 0, span: named[0] };
  const m = text.match(/\b(?:at|@) ?(\d{1,2})(?::(\d{2}))? ?(a\.?m\.?|p\.?m\.?)?(?![\d:])/);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const half = (m[3] || '').replace(/\./g, '');
  if (hour > 23 || minute > 59 || (half && (hour < 1 || hour > 12))) return null;
  if (half === 'pm' && hour < 12) hour += 12;
  if (half === 'am' && hour === 12) hour = 0;
  return { hour, minute, span: m[0], bare: !half && !m[2] };
}

/**
 * Read a schedule out of a request. Returns { cron, instruction, every } or null when the words hold no schedule.
 * `instruction` is the request with the schedule taken out: what to do each time.
 */
export function parseStandingOrder(input) {
  const raw = String(input || '').trim();
  if (!raw || raw.length > 1500) return null;
  const text = raw.toLowerCase();
  if (/\bremind(?:er|ers| me| us)?\b/.test(text)) return null;                 // reminders have their own job
  if (/\?\s*$/.test(raw)) return null;                                           // a question, not an order
  if (/^(?:i|we|my|he|she|they|it)\b(?! (?:want|need|would like|'d like)\b)/.test(text)) return null;   // telling, not asking

  let dow = '*';
  let dom = '*';
  let part = null;
  let span = null;
  let every = '';
  let m;
  if ((m = text.match(/\b(?:every|each) (weekday|week ?day)s?(?: (morning|afternoon|evening|night))?\b/)) || (m = text.match(/\bon weekdays\b/))) {
    dow = '1-5'; part = m[2] || null; span = m[0]; every = 'every weekday';
  } else if ((m = text.match(/\b(?:every|each) (weekend)s?(?: (morning|afternoon|evening|night))?\b/))) {
    dow = '0,6'; part = m[2] || null; span = m[0]; every = 'every weekend day';
  } else if ((m = text.match(/\b(?:every|each|on) ((?:sun|mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?)(?:day)?)s?(?: (morning|afternoon|evening|night))?\b/)) && DAYS[m[1]] !== undefined
    && (/^(every|each)/.test(m[0]) || /s\b/.test(m[0].replace(/ (morning|afternoon|evening|night)$/, '')))) {
    dow = String(DAYS[m[1]]); part = m[2] || null; span = m[0]; every = `every ${Object.keys(DAYS).find(k => DAYS[k] === DAYS[m[1]])}`;
  } else if ((m = text.match(/\b(?:every|each) (morning|afternoon|evening|night|day)\b/)) || (m = text.match(/\b(daily|nightly|every single day)\b/))) {
    part = PART_OF_DAY[m[1]] !== undefined ? m[1] : (m[1] === 'nightly' ? 'night' : null); span = m[0]; every = 'every day';
  } else if ((m = text.match(/\b(?:every|each) (week|month)\b/)) || (m = text.match(/\b(weekly|monthly)\b/))) {
    const unit = /week/.test(m[1]) ? 'week' : 'month';
    if (unit === 'week') dow = '1'; else dom = '1';
    span = m[0]; every = unit === 'week' ? 'every Monday' : 'the 1st of every month';
  } else {
    return null;
  }

  const clock = clockAt(text);
  let hour = clock ? clock.hour : (part ? PART_OF_DAY[part] : 8);
  const minute = clock ? clock.minute : 0;
  // "every evening at 7" means 19:00; "every morning at 7" stays 7.
  if (clock?.bare && part && ['afternoon', 'evening', 'night'].includes(part) && hour >= 1 && hour < 12) hour += 12;

  // What is left once the schedule words are out is the thing to do.
  let instruction = raw;
  for (const piece of [span, clock?.span].filter(Boolean)) {
    const at = instruction.toLowerCase().indexOf(piece);
    if (at >= 0) instruction = instruction.slice(0, at) + instruction.slice(at + piece.length);
  }
  instruction = instruction.replace(/\s{2,}/g, ' ').replace(/^[\s,;:.\-]+|[\s,;:\-]+$/g, '').replace(/^(?:please |can you |could you |i want you to |i need you to )+/i, '').trim();
  if (instruction.replace(/[^a-z]/gi, '').length < 4) return null;                // a schedule with nothing to do
  if (/^(what|when|where|why|who|how|did|do you|does|is|are|was|were)\b/i.test(instruction) && /\?\s*$/.test(raw)) return null;   // a question about a schedule

  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return { cron: `${minute} ${hour} ${dom} * ${dow}`, instruction: instruction[0].toUpperCase() + instruction.slice(1), every: `${every} at ${hh}:${mm}` };
}

function agendaOf(agent) {
  return agent?.scheduler?.agenda || null;
}

function localZone() {
  return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function describe(job) {
  const a = job.attrs || {};
  const d = a.data || {};
  return {
    id: String(a._id),
    instruction: d.instruction,
    every: d.every || a.repeatInterval,
    cron: a.repeatInterval,
    timezone: a.repeatTimezone || null,
    nextRunAt: a.nextRunAt || null,
    lastRunAt: a.lastRunAt || null,
    lastOutcome: d.lastOutcome || null,
    paused: a.disabled === true
  };
}

/** Every standing order held now. */
export async function listStandingOrders(agent) {
  const agenda = agendaOf(agent);
  if (!agenda) return [];
  const jobs = await agenda.jobs({ name: STANDING_ORDER_JOB });
  return jobs.map(describe).sort((x, y) => new Date(x.nextRunAt || 0) - new Date(y.nextRunAt || 0));
}

/** Create one. Throws with a plain reason when it cannot. */
export async function createStandingOrder(agent, { instruction, cron, every, timezone, userId, interfaceName } = {}) {
  const agenda = agendaOf(agent);
  if (!agenda) throw new Error('the scheduler is not running, so nothing was scheduled');
  const what = String(instruction || '').trim().slice(0, 1500);
  if (!what) throw new Error('there is nothing to do on that schedule');
  const zone = timezone || localZone();
  let next;
  try {
    next = cronParser.parseExpression(String(cron), { tz: zone }).next().toDate();
  } catch (err) {
    throw new Error(`"${cron}" is not a schedule I can run (${err.message})`);
  }
  const held = await agenda.jobs({ name: STANDING_ORDER_JOB });
  if (held.length >= MAX_ORDERS) throw new Error(`there are already ${held.length} standing orders; cancel one first`);
  const same = held.find(j => j.attrs.repeatInterval === cron && String(j.attrs.data?.instruction || '').toLowerCase() === what.toLowerCase());
  if (same) return { ...describe(same), existed: true };

  const job = agenda.create(STANDING_ORDER_JOB, {
    instruction: what,
    every: every || cron,
    userId: userId ? String(userId) : null,
    interface: interfaceName || 'telegram',
    createdAt: new Date().toISOString()
  });
  job.repeatEvery(cron, { timezone: zone, skipImmediate: true });
  job.attrs.nextRunAt = next;
  await job.save();
  logger.info(`[standing-order] created ${job.attrs._id}: "${what.slice(0, 100)}" ${cron} (${zone}), first run ${next.toISOString()}`);
  return describe(job);
}

/** Cancel by id, by position in the list (1-based) or by words from the instruction. Returns what was cancelled. */
export async function cancelStandingOrder(agent, which) {
  const agenda = agendaOf(agent);
  if (!agenda) throw new Error('the scheduler is not running');
  const orders = await listStandingOrders(agent);
  const key = String(which ?? '').trim().toLowerCase();
  let hit = orders.filter(o => o.id === key);
  if (!hit.length && /^\d{1,2}$/.test(key)) hit = orders[Number(key) - 1] ? [orders[Number(key) - 1]] : [];
  if (!hit.length && key) {
    const words = key.split(/[^a-z0-9]+/).filter(w => w.length > 2 && !['the', 'job', 'order', 'standing', 'cancel', 'stop', 'daily', 'every'].includes(w));
    if (words.length) hit = orders.filter(o => words.every(w => String(o.instruction).toLowerCase().includes(w)));
  }
  if (!hit.length && !key && orders.length === 1) hit = orders;
  if (hit.length !== 1) return { cancelled: null, matches: hit, orders };
  const { ObjectId } = await import('mongodb');
  await agenda.cancel({ _id: new ObjectId(hit[0].id), name: STANDING_ORDER_JOB });
  logger.info(`[standing-order] cancelled ${hit[0].id}: "${String(hit[0].instruction).slice(0, 100)}"`);
  return { cancelled: hit[0], matches: hit, orders };
}

/** One line per order, for a reply or a prompt. */
export function ordersText(orders, { withIds = false } = {}) {
  if (!orders.length) return 'none';
  const when = (d) => d ? new Date(d).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'not scheduled';
  return orders.map((o, i) => `${i + 1}. ${o.every}: ${o.instruction}${o.paused ? ' (paused)' : ''} — next ${when(o.nextRunAt)}` +
    `${o.lastOutcome ? `; last run ${when(o.lastOutcome.at)}: ${o.lastOutcome.ok ? `done (${o.lastOutcome.note})` : `FAILED (${o.lastOutcome.note})`}` : '; has not run yet'}` +
    `${withIds ? ` [${o.id}]` : ''}`).join('\n');
}

const FILE_TYPES = new Set(['video', 'document', 'audio', 'photo', 'animation']);

/** The job body: run the request as the owner would have typed it, and send them what came back. */
export async function runStandingOrder(agent, job) {
  const data = job?.attrs?.data || {};
  const instruction = String(data.instruction || '').trim();
  if (!instruction) return { ok: false, note: 'empty order' };
  const label = `⏰ ${data.every || 'Standing order'}: ${instruction.slice(0, 160)}`;
  const telegram = agent?.interfaces?.get?.('telegram');
  const context = {
    userId: data.userId || process.env.TELEGRAM_USER_ID || 'owner',
    interface: data.interface || 'telegram',
    isMaster: true,
    standingOrder: true,
    // The video this order sent last: the same newest video again is a one-line "nothing new", not the file again.
    lastVideoUrl: data.lastVideoUrl || null,
    lastVideoAt: data.lastVideoAt || null
  };
  let sentVideo = null;
  let outcome;
  try {
    logger.info(`[standing-order] running ${job.attrs._id}: "${instruction.slice(0, 120)}"`);
    const result = await agent.processNaturalLanguage(instruction, context);
    const type = result?.type || 'text';
    const text = typeof result === 'string' ? result : String(result?.content ?? result?.caption ?? '');
    if (result?.unchanged) {
      // Nothing new: said quietly, so the owner is not woken for a repeat.
      await agent.notify(`${label}\n\n${text.trim()}`);
      outcome = { ok: true, note: 'no new video since the last one sent' };
    } else if (FILE_TYPES.has(type) && result.path && telegram?.sendFileToOwner) {
      if (result.sourceUrl) sentVideo = result.sourceUrl;
      const how = await telegram.sendFileToOwner(result.path, { type, caption: `${label}${result.caption ? `\n${result.caption}` : ''}`, filename: result.filename });
      // What went out and how, so "where is today's video?" has an answer: the file itself, or download links.
      const size = how?.sizeMB ? `, ${how.sizeMB.toFixed(0)}MB` : '';
      outcome = { ok: true, note: `sent ${type}${how?.sent === 'links' ? ' as download links on Telegram' : (how?.sent === 'file' ? ' on Telegram' : '')}${size}${result.caption ? `: ${String(result.caption).slice(0, 90)}` : ''}` };
    } else if (text.trim()) {
      await agent.notify(`${label}\n\n${text.trim()}`, { urgent: true });
      const failed = /^(?:⚠️|❌)|\b(?:failed|could not|couldn't|unable to|error:)\b/i.test(text.slice(0, 300));
      outcome = { ok: !failed, note: failed ? text.trim().slice(0, 160) : 'answered' };
    } else {
      throw new Error('the request ran and returned nothing');
    }
  } catch (err) {
    logger.error(`[standing-order] ${job.attrs._id} failed: ${err.message}`);
    outcome = { ok: false, note: String(err.message || err).slice(0, 160) };
    await agent.notify?.(`${label}\n\n⚠️ This did not get done: ${outcome.note}`, { urgent: true }).catch?.(() => {});
  }
  job.attrs.data = { ...data, ...(sentVideo ? { lastVideoUrl: sentVideo, lastVideoAt: new Date().toISOString() } : {}),
    lastOutcome: { ...outcome, at: new Date().toISOString() }, runs: (data.runs || 0) + 1 };
  await job.save?.().catch?.(err => logger.warn(`[standing-order] outcome not saved: ${err.message}`));
  logger.info(`[standing-order] ${job.attrs._id} ${outcome.ok ? 'done' : 'FAILED'}: ${outcome.note}`);
  return outcome;
}

/** Words that ask what is scheduled, or to stop one. */
export function standingOrderQuestion(input) {
  const t = String(input || '').toLowerCase();
  if (/\b(cancel|stop|delete|remove|kill)\b.{0,40}\b(standing order|cron ?job|scheduled (?:job|task)|daily (?:job|task|video|download)|recurring (?:job|task))/.test(t)) return 'cancel';
  if (/\b(what|which|list|show|any|do (?:you|i) have)\b.{0,40}\b(standing orders?|cron ?jobs?|scheduled (?:jobs?|tasks?)|recurring (?:jobs?|tasks?))/.test(t)) return 'list';
  return null;
}

/**
 * The picture quality a request names ("1080p", "4k", "best quality"), or null when it names none. The address is not
 * read: a number in a link or its title is no wish for a size.
 */
export function namedVideoQuality(input) {
  const t = String(input || '').replace(/https?:\/\/\S+/gi, ' ').toLowerCase();
  if (/\b4k\b/.test(t)) return '2160p';
  const q = t.match(/\b(2160|1440|1080|720|480|360)p?\b/);
  if (q) return `${q[1]}p`;
  return /\b(?:best|highest|full|original|source|max(?:imum)?) (?:quality|resolution)\b/.test(t) ? 'best' : null;
}

/** What a video asked for in conversation comes at unless the words name a quality: small enough to open on a phone. */
export const CHAT_VIDEO_QUALITY = '720p';

/**
 * "Send me the latest episode from <channel address>": the newest video of a channel, as a file. Returns
 * { url, quality } or null. Read from the words so it runs as one download, not as a search for how to do it: handed to
 * the reasoning agent on 2026-12-18 it listed folders for fifteen steps and sent nothing.
 */
export function latestVideoRequest(input) {
  const raw = String(input || '');
  const url = (raw.match(/https?:\/\/[^\s"'<>)]+/i) || [])[0];
  if (!url) return null;
  const t = raw.toLowerCase();
  if (!/\b(latest|newest|most recent|last|today'?s|new)\b[^.?!]{0,30}\b(episode|video|upload|stream|show|broadcast|vod)\b/.test(t)) return null;
  if (!/\b(send|download|get|grab|fetch|save|give|bring)\b/.test(t)) return null;
  if (/\b(summar|transcri|what (?:is|was)|tell me about|audio only|mp3|as audio)\b/.test(t)) return null;
  let pathname = '';
  try { pathname = new URL(url).pathname.replace(/\/+$/, ''); } catch { return null; }
  // A channel or listing page, not one video: /c/name, /channel/id, /user/name, /@name, …/videos, …/streams.
  if (!/^\/(?:c|channel|user)\/[^/]+$/.test(pathname) && !/^\/@[^/]+(?:\/(?:videos|streams|live))?$/.test(pathname) && !/\/(?:videos|streams)$/.test(pathname)) return null;
  return { url: url.replace(/[.,;]+$/, ''), quality: namedVideoQuality(raw) || CHAT_VIDEO_QUALITY };
}
