import { logger } from '../../utils/logger.js';
import { readFileSync } from 'fs';
import { writeFile, rename, mkdir } from 'fs/promises';
import path from 'path';

/**
 * Private-chat topics (Bot API: `has_topics_enabled` in getMe, needs @BotFather). Each topic is
 * its own conversation: the text handler passes its message_thread_id as the conversation's
 * threadId, so follow-ups in one topic never see another's (memoryManager.conversationKey).
 *
 * This file titles a new topic from its first message, the way AI chat apps do — but only a
 * topic that still has a placeholder name. A name the operator typed is never changed.
 */

const GENERIC = /^(new (chat|topic|conversation|thread)|topic|chat|untitled|thread)(\s*#?\d+)?$/i;
const MAX_TITLE = 64;

export function isPlaceholderName(name) {
  return GENERIC.test(String(name ?? '').trim());
}

/** A title from the message itself, when no model answers: its first few words. */
export function fallbackTitle(text) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ');
  const t = words.length > 48 ? `${words.slice(0, 47).trimEnd()}…` : words;
  return t || 'Conversation';
}

export function cleanTitle(raw, text) {
  const t = String(raw ?? '').split('\n')[0].replace(/^["'“”‘’`*#\s]+|["'“”‘’`*.\s]+$/g, '').replace(/^title:\s*/i, '').trim();
  return (t && t.length <= MAX_TITLE ? t : fallbackTitle(text)).slice(0, MAX_TITLE);
}

export class TopicTitler {
  /**
   * @param {object} options
   * @param {object} options.telegram - Telegram API client
   * @param {function} [options.generate=null] - AI title generation function
   * @param {string} [options.storagePath=null] - JSON file that keeps topics still waiting
   *   for a title, so a restart between "topic created" and "first message" does not
   *   leave the topic with its placeholder name forever
   */
  constructor({ telegram, generate = null, storagePath = null }) {
    this.telegram = telegram;
    this.generate = generate;
    this.storagePath = storagePath;
    this.names = new Map();   // `${chat}:${thread}` → the name it was created with
    this._saveTimer = null;
    this.load();
  }

  /** A forum_topic_created service message: remember the topic's name. */
  noteCreated(msg) {
    const name = msg?.forum_topic_created?.name;
    if (!msg?.message_thread_id || name === undefined) return;
    this.names.set(`${msg.chat.id}:${msg.message_thread_id}`, name);
    if (isPlaceholderName(name)) this._scheduleSave();
  }

  /** Topics still waiting for a title; only these need to survive a restart. */
  pending() {
    const out = {};
    for (const [key, name] of this.names) {
      if (name !== null && isPlaceholderName(name)) out[key] = name;
    }
    return out;
  }

  /** Read the pending topics back (once, at construction; the file is a few lines). */
  load() {
    if (!this.storagePath) return;
    try {
      const data = JSON.parse(readFileSync(this.storagePath, 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        for (const [key, name] of Object.entries(data)) {
          if (typeof name === 'string' && !this.names.has(key)) this.names.set(key, name);
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') logger.warn(`[topics] could not read ${this.storagePath}: ${err.message}`);
    }
  }

  /** Write the pending topics atomically (temp file + rename). */
  async save() {
    if (!this.storagePath) return;
    const tmp = `${this.storagePath}.tmp`;
    await mkdir(path.dirname(this.storagePath), { recursive: true });
    await writeFile(tmp, JSON.stringify(this.pending()), 'utf8');
    await rename(tmp, this.storagePath);
  }

  _scheduleSave() {
    if (!this.storagePath) return;
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.save().catch(err => logger.warn(`[topics] save failed: ${err.message}`));
    }, 500);
    this._saveTimer.unref?.();
  }

  /** After the first message in a placeholder-named topic: give it a real name, once. */
  async maybeTitle(msg, text) {
    const key = `${msg?.chat?.id}:${msg?.message_thread_id}`;
    const name = this.names.get(key);
    if (name === undefined || name === null || !isPlaceholderName(name)) return null;
    this.names.set(key, null);   // once, whatever happens below
    this._scheduleSave();
    let title = fallbackTitle(text);
    if (this.generate) {
      try {
        const r = await this.generate(`Give a title of at most five words for a conversation that starts with this message. Reply with the title only.\n\n${String(text).slice(0, 800)}`, { maxTokens: 24, temperature: 0.2 });
        title = cleanTitle(r?.content, text);
      } catch (err) {
        logger.debug(`[topics] title model failed: ${err.message}`);
      }
    }
    try {
      await this.telegram.callApi('editForumTopic', { chat_id: msg.chat.id, message_thread_id: msg.message_thread_id, name: title });
      logger.info(`[topics] titled topic ${msg.message_thread_id}: "${title}"`);
      return title;
    } catch (err) {
      logger.debug(`[topics] editForumTopic failed: ${err.description || err.message}`);
      return null;
    }
  }
}
