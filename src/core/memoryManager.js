import { Memory } from "../models/Memory.js";
import { Transcript } from "../models/Transcript.js";
import { logger } from "../utils/logger.js";
import { safeJsonParse } from "../utils/jsonUtils.js";
import { memoryVectorStore } from "../services/memoryVectorStore.js";

/** The follow-up buffer's key: the user, or the user in one Telegram private-chat topic. */
export function conversationKey(userId, threadId) {
  const uid = String(userId || 'default');
  return Number.isInteger(threadId) && threadId > 0 ? `${uid}#${threadId}` : uid;
}

export class MemoryManager {
  constructor(agent) {
    this.agent = agent;
    this.cache = new Map();
    this.maxCacheSize = 1000;
    this.settings = {
      autoAddEnabled: true,
      deduplicationEnabled: true,
      deduplicationThreshold: 0.85 // Similarity threshold for deduplication
    };
    this.vectorStoreReady = false;
  }

  async initialize() {
    logger.info("Initializing memory manager...");

    // Load settings
    await this.loadSettings();

    // Initialize vector store for semantic search
    try {
      await memoryVectorStore.initialize();
      this.vectorStoreReady = true;
      logger.info("Memory vector store initialized");
      // A change of embedding provider changes the vector width; memories
      // embedded at the old width are invisible to searches at the new one
      // until re-embedded.
      memoryVectorStore.onDimensionChange = (dim, previous) =>
        this.reembedForWidth(dim, previous).catch(err =>
          logger.warn(`Memory re-embed after width change failed: ${err?.message || err}`));

      // Check if we need to rebuild the index
      const stats = await memoryVectorStore.getStats();
      if (stats.totalMemories === 0) {
        await this.rebuildVectorIndex();
      }
    } catch (error) {
      logger.warn("Memory vector store initialization failed, falling back to text search:", error.message);
      this.vectorStoreReady = false;
    }

    // Load recent memories into cache
    await this.loadRecentMemories();

    // Restore the short follow-up buffer from the transcript so a restart does not make
    // the agent forget what it was just talking about.
    await this.restoreConversationBuffer();

    // Set up periodic cleanup
    setInterval(() => this.cleanup(), 3600000); // Every hour
  }

  /**
   * Rebuild the vector index from existing memories
   */
  async rebuildVectorIndex() {
    if (!this.vectorStoreReady) {
      logger.warn("Cannot rebuild vector index - vector store not ready");
      return { indexed: 0 };
    }

    logger.info("Rebuilding memory vector index...");
    const result = await memoryVectorStore.rebuildIndex(async () => {
      return Memory.getMemoriesWithEmbeddings();
    });
    logger.info(`Memory vector index rebuilt: ${result.indexed} memories indexed`);
    return result;
  }

  /**
   * Re-embed indexable memories whose stored embedding is missing or was made
   * at a different width, so they become searchable with the current provider.
   * Runs in the background, one memory at a time, and stops early if the
   * provider's width changes again mid-run.
   */
  async reembedForWidth(dim, previous = null) {
    if (this._reembedRunning) {
      logger.info(`Memory re-embed already running; skipping trigger for width ${dim}`);
      return { reembedded: 0, skipped: true };
    }
    this._reembedRunning = true;
    const startedAt = Date.now();
    let reembedded = 0, failed = 0, candidates = 0;
    try {
      const indexableTypes = ['knowledge', 'learned', 'preference', 'fact'];
      const memories = await Memory.find({ type: { $in: indexableTypes } })
        .select('+embedding')
        .sort({ createdAt: -1 })
        .limit(parseInt(process.env.MEMORY_REEMBED_LIMIT || '2000', 10));
      const todo = memories.filter(m => !Array.isArray(m.embedding) || m.embedding.length !== dim);
      candidates = todo.length;
      logger.info(`Memory re-embed: width ${previous ?? '?'} → ${dim}; ${candidates} of ${memories.length} indexable memories need re-embedding`);

      for (const memory of todo) {
        try {
          const text = typeof memory.content === 'string' ? memory.content : JSON.stringify(memory.content);
          const embedding = await this.agent.providerManager.generateEmbedding(text);
          if (!Array.isArray(embedding) || embedding.length !== dim) {
            logger.warn(`Memory re-embed: provider now returns width ${embedding?.length}, expected ${dim}; stopping`);
            break;
          }
          memory.embedding = embedding;
          await memory.save();
          if (this.vectorStoreReady) await memoryVectorStore.addMemory(memory);
          reembedded++;
        } catch (err) {
          failed++;
          if (failed >= 5 && reembedded === 0) {
            logger.warn(`Memory re-embed: ${failed} consecutive failures, stopping (${err?.message || err})`);
            break;
          }
        }
        await new Promise(r => setTimeout(r, parseInt(process.env.MEMORY_REEMBED_DELAY_MS || '150', 10)));
      }
      if (this.vectorStoreReady) {
        try { await memoryVectorStore.flushBatch(); } catch (e) { /* logged by the store */ }
      }
      logger.info(`Memory re-embed complete: ${reembedded}/${candidates} re-embedded, ${failed} failed, ${Math.round((Date.now() - startedAt) / 1000)}s`);
      return { reembedded, failed, candidates };
    } finally {
      this._reembedRunning = false;
    }
  }

  async store(type, content, metadata = {}) {
    try {
      // Ensure content is a string - convert objects to JSON
      let contentStr = content;
      if (typeof content !== 'string') {
        if (content === null || content === undefined) {
          contentStr = '';
        } else if (typeof content === 'object') {
          try {
            // For very large objects (like scraped web content), summarize instead
            const jsonStr = JSON.stringify(content);
            if (jsonStr.length > 10000) {
              // Extract meaningful summary for large objects
              const keys = Object.keys(content);
              contentStr = `[Object with ${keys.length} keys: ${keys.slice(0, 10).join(', ')}${keys.length > 10 ? '...' : ''}]`;
              logger.warn(`Converted large object (${jsonStr.length} chars) to summary for memory storage`);
            } else {
              contentStr = jsonStr;
            }
          } catch (e) {
            contentStr = String(content);
          }
        } else {
          contentStr = String(content);
        }
      }

      // Generate embedding if we have a provider that supports it
      let embedding = null;
      try {
        embedding = await this.agent.providerManager.generateEmbedding(contentStr);
      } catch (error) {
        logger.warn("Could not generate embedding:", error.message);
      }

      // Check for semantic duplicates if deduplication is enabled
      if (this.settings.deduplicationEnabled && embedding && this.vectorStoreReady) {
        const duplicate = await memoryVectorStore.findDuplicate(
          embedding,
          this.settings.deduplicationThreshold
        );

        if (duplicate) {
          logger.debug(`Skipping duplicate memory (similarity: ${duplicate.similarity.toFixed(3)}): ${contentStr.substring(0, 50)}...`);
          // Return the existing memory instead of creating a new one
          const existingMemory = await Memory.findById(duplicate.id);
          if (existingMemory) {
            // Update access count on the existing memory
            await existingMemory.access();
            return existingMemory;
          }
        }
      }

      const memory = new Memory({
        type,
        content: contentStr,
        embedding,
        isPermanent: metadata.isPermanent || false,
        metadata: {
          ...metadata,
          timestamp: new Date()
        }
      });

      await memory.save();

      // Add to vector store for semantic search - only for long-term knowledge types
      // Conversation history is temporal and shouldn't be in the semantic index
      const indexableTypes = ['knowledge', 'learned', 'preference', 'fact'];
      if (embedding && this.vectorStoreReady && indexableTypes.includes(type)) {
        try {
          await memoryVectorStore.addMemory(memory);
        } catch (error) {
          logger.warn("Failed to add memory to vector store:", error.message);
        }
      }

      // Add to cache
      this.addToCache(memory);

      logger.info(`Stored ${type} memory: ${contentStr.substring(0, 50)}...`);
      return memory;
    } catch (error) {
      logger.error("Failed to store memory:", error);
      throw error;
    }
  }

  async recall(query, options = {}) {
    const {
      type = null,
      limit = 10,
      userId = null,
      tags = [],
      useEmbedding = true,
      minSimilarity = 0.5
    } = options;

    try {
      // Try vector search first if available
      if (useEmbedding && query && this.vectorStoreReady) {
        try {
          const queryEmbedding = await this.agent.providerManager.generateEmbedding(query);
          if (queryEmbedding) {
            const vectorResults = await memoryVectorStore.search(queryEmbedding, {
              limit,
              minSimilarity,
              type,
              userId
            });

            if (vectorResults.length > 0) {
              // Fetch full memory documents from MongoDB
              const memoryIds = vectorResults.map(r => r.id);
              const memories = await Memory.find({ _id: { $in: memoryIds } });

              // Sort by vector similarity order and update access counts
              const memoriesMap = new Map(memories.map(m => [m._id.toString(), m]));
              const sortedMemories = [];

              for (const result of vectorResults) {
                const memory = memoriesMap.get(result.id);
                if (memory) {
                  memory._similarity = result.similarity; // Attach similarity score
                  await memory.access();
                  sortedMemories.push(memory);
                }
              }

              logger.debug(`Vector search returned ${sortedMemories.length} memories for query: ${query.substring(0, 50)}...`);
              return sortedMemories;
            }
          }
        } catch (error) {
          logger.warn("Vector search failed, falling back to text search:", error.message);
        }
      }

      // Fallback to text/keyword search
      const mongoQuery = {};
      if (type) mongoQuery.type = type;
      if (userId) mongoQuery["metadata.userId"] = userId;
      if (tags.length > 0) mongoQuery["metadata.tags"] = { $in: tags };

      if (query) {
        mongoQuery.$text = { $search: query };
      }

      const memories = await Memory.find(mongoQuery)
        .sort({ "metadata.importance": -1, createdAt: -1 })
        .limit(limit);

      // Update access count
      for (const memory of memories) {
        await memory.access();
      }

      logger.debug(`Text search returned ${memories.length} memories for query: ${query?.substring(0, 50) || 'none'}...`);
      return memories;
    } catch (error) {
      logger.error("Failed to recall memories:", error);
      throw error;
    }
  }

  /**
   * The last turns of this user's live conversation (the in-memory follow-up buffer: last 10
   * messages, 30 minutes; refilled from the transcript after a restart). Raw conversations are not
   * stored as Memory documents, so getConversationContext() below finds none for them.
   */
  /**
   * Put something the user didn't say into their live conversation, so follow-ups can refer to
   * it ("what did Sam just say?"). Buffer only: no learning, no background review.
   */
  addContextTurn(userId, threadId, role, content) {
    if (!this._conversationBuffer) this._conversationBuffer = new Map();
    const key = conversationKey(String(userId || 'default'), threadId);
    const now = Date.now();
    const buf = (this._conversationBuffer.get(key) || []).filter(m => now - m.ts < 30 * 60 * 1000);
    buf.push({ role, content: String(content).substring(0, 1000), ts: now });
    this._conversationBuffer.set(key, buf.slice(-10));
  }

  /**
   * The user cleared this chat on their side (TextX 0.4.83 `chat_cleared`): its live conversation is dropped and nothing
   * said before now comes back as recent context, after a restart either. The transcript stays as the record.
   */
  async clearConversation(userId) {
    const uid = String(userId || 'default');
    for (const k of [...(this._conversationBuffer?.keys() || [])]) if (k === uid || k.startsWith(`${uid}#`)) this._conversationBuffer.delete(k);
    const at = new Date();
    (this._clearedAt ||= new Map()).set(uid, at.getTime());
    if (Transcript.db?.readyState === 1) {
      await Transcript.db.collection('chat_clears').updateOne({ userId: uid }, { $set: { clearedAt: at } }, { upsert: true })
        .catch(err => logger.warn(`Chat clear for ${uid} not saved: ${err.message}`));
    }
    return at;
  }

  /** When this user last cleared their chat (ms), or 0. */
  clearedAt(userId) { return this._clearedAt?.get(String(userId || 'default')) || 0; }

  /**
   * The conversation a message belongs to. A Telegram message sent without replying opens a NEW private-chat topic, and
   * a voice note comes with none, so each looked like a fresh conversation: "Do it now" right after "make the light
   * bright white" got "what are you referring to?" (2026-11-11). A topic with nothing said in it yet, or no topic,
   * carries on the user's conversation from the last 30 minutes, wherever it was.
   */
  activeThread(userId, threadId) {
    const uid = String(userId || 'default');
    const now = Date.now();
    const fresh = (k) => (this._conversationBuffer?.get(k) || []).filter(m => now - m.ts < 30 * 60 * 1000);
    if (fresh(conversationKey(uid, threadId)).length) return threadId;
    let best = null, bestTs = 0;
    for (const k of this._conversationBuffer?.keys() || []) {
      if (k !== uid && !k.startsWith(`${uid}#`)) continue;
      const last = fresh(k).at(-1)?.ts || 0;
      if (last && last >= bestTs) { bestTs = last; best = k; }
    }
    if (!best) return threadId;
    const t = best.includes('#') ? parseInt(best.split('#')[1], 10) : undefined;
    return t;
  }

  getRecentTurns(userId, threadId, limit = 6) {
    const buf = this._conversationBuffer?.get(conversationKey(String(userId || 'default'), threadId)) || [];
    return buf.slice(-limit).map(m => ({ role: m.role, content: m.content }));
  }

  /**
   * The user's recent messages and the agent's replies, newest first, shaped like the old
   * conversation Memory documents ({ content, metadata: { role }, createdAt }).
   *
   * This used to query `type: "conversation"` Memory documents, which are never written (raw
   * conversations are not persisted as memories). It returned nothing on every call, so the
   * general answer, the plugin chain and the follow-up lookups all ran with no idea what was just
   * said: asked "did you really send him my instruction?" right after a text went out, the agent
   * answered blind and denied it (2026-10-19). Now: the live buffer, and the transcript when the
   * buffer has expired (30 minutes) or been lost.
   */
  async getConversationContext(userId, limit = 20, threadId) {
    const shape = (role, content, ts) => ({ content: String(content || ''), metadata: { role, userId }, createdAt: new Date(ts || Date.now()) });
    const live = this._conversationBuffer?.get(conversationKey(String(userId || 'default'), threadId)) || [];
    if (live.length) return live.slice(-limit).reverse().map(m => shape(m.role, m.content, m.ts));
    if (Transcript.db?.readyState !== 1) return [];
    try {
      // Only today's thread of talk: a conversation from yesterday is not "what was just said".
      const rows = await Transcript.find({ userId: String(userId), createdAt: { $gte: new Date(Math.max(Date.now() - 6 * 3600_000, this.clearedAt(userId) + 1)) } }).sort({ _id: -1 }).limit(Math.min(Number(limit) || 20, 100)).lean();
      return rows.map(r => shape(r.role, r.content, r.createdAt));
    } catch (err) {
      logger.debug(`Conversation context from the transcript failed: ${err.message}`);
      return [];
    }
  }

  /** A message another agent sent on a shared channel, kept as it arrives (its transcript is written only after the run). */
  noteAgentMessage(from, text) {
    if (!from || !text) return;
    this._agentMessages = [...(this._agentMessages || []), { from: String(from), content: String(text), createdAt: new Date() }].slice(-30);
  }

  /** The agents this one has had messages from. "trellis" is left out: it is also the app's name. */
  async agentNames() {
    if (!this._agentNames || Date.now() - this._agentNames.at > 600_000) {
      const ids = Transcript.db?.readyState === 1 ? await Transcript.distinct('userId', { userId: /^trellis-peer:/ }).catch(() => []) : [];
      this._agentNames = { at: Date.now(), names: ids.map(id => String(id).slice('trellis-peer:'.length)) };
    }
    return [...new Set([...this._agentNames.names, ...(this._agentMessages || []).map(m => m.from)])].filter(n => n && n.toLowerCase() !== 'trellis');
  }

  /** What an agent sent in the last days, oldest first: it sits in that agent's own thread, never in the owner's. */
  async agentMessages(name, { days = 3, limit = 4 } = {}) {
    const since = new Date(Date.now() - days * 86400_000);
    let rows = [];
    if (Transcript.db?.readyState === 1) {
      rows = await Transcript.find({ userId: `trellis-peer:${name}`, role: 'user', createdAt: { $gte: since } }).sort({ _id: -1 }).limit(limit).lean()
        .catch((err) => { logger.debug(`Messages from ${name} failed: ${err.message}`); return []; });
    }
    const clean = (c) => String(c || '').split('\n\n(Note for ')[0].trim();
    const seen = new Map();
    for (const m of [...rows, ...(this._agentMessages || []).filter(m => m.from === name)]) {
      const content = clean(m.content);
      if (content && !seen.has(content)) seen.set(content, { from: name, content, createdAt: new Date(m.createdAt) });
    }
    return [...seen.values()].sort((a, b) => a.createdAt - b.createdAt).slice(-limit);
  }

  /**
   * What was said before today's talk: the end of the previous conversation, plus older turns that share words with the
   * question. getConversationContext() stops at six hours on purpose, which left "where is the video from the job you
   * set up yesterday?" with no yesterday to look at (2026-12-18). Oldest first, each with its date.
   */
  async getEarlierConversation(userId, query, { days = 30, recent = 8, matches = 8 } = {}) {
    if (Transcript.db?.readyState !== 1) return [];
    const before = new Date(Date.now() - 6 * 3600_000);
    const after = new Date(Math.max(Date.now() - days * 86400_000, this.clearedAt(userId) + 1));
    if (after >= before) return [];
    const base = { userId: String(userId), createdAt: { $gte: after, $lt: before } };
    const STOP = new Set(['what', 'when', 'where', 'which', 'that', 'this', 'with', 'from', 'have', 'your', 'about', 'there', 'their', 'they', 'were', 'will', 'would', 'could', 'should', 'does', 'said', 'still', 'just', 'like', 'want', 'need', 'please', 'today', 'todays', 'yesterday', 'tell', 'know', 'been', 'them', 'then', 'than', 'some', 'into', 'here', 'also', 'make', 'made', 'send', 'sent']);
    const words = [...new Set(String(query || '').toLowerCase().match(/[a-z0-9][a-z0-9'-]{3,}/g) || [])].filter(w => !STOP.has(w)).slice(0, 8)
      .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    try {
      const [last, hits] = await Promise.all([
        Transcript.find(base).sort({ _id: -1 }).limit(recent).lean(),
        words.length ? Transcript.find({ ...base, content: { $regex: words.join('|'), $options: 'i' } }).sort({ _id: -1 }).limit(matches).lean() : []
      ]);
      const seen = new Map();
      for (const r of [...last, ...hits]) seen.set(String(r._id), r);
      return [...seen.values()].sort((x, y) => new Date(x.createdAt) - new Date(y.createdAt))
        .map(r => ({ role: r.role, content: String(r.content || ''), createdAt: new Date(r.createdAt) }));
    } catch (err) {
      logger.debug(`Earlier conversation lookup failed: ${err.message}`);
      return [];
    }
  }

  /**
   * Refill the in-memory follow-up buffer (last 10 messages per user, 30-minute window)
   * from the transcript after a restart.
   */
  async restoreConversationBuffer() {
    try {
      const since = new Date(Date.now() - 30 * 60 * 1000);
      // Chats the user cleared stay cleared across a restart (TextX 0.4.83 chat_cleared).
      const clears = await Transcript.db.collection('chat_clears').find({}).toArray().catch(() => []);
      this._clearedAt ||= new Map();
      for (const c of clears) if (c?.userId && c.clearedAt) this._clearedAt.set(String(c.userId), new Date(c.clearedAt).getTime());
      const recent = await Transcript.find({ createdAt: { $gte: since } }).sort({ _id: -1 }).limit(500).lean();
      recent.reverse(); // newest 500, replayed in insertion order
      if (!this._conversationBuffer) this._conversationBuffer = new Map();
      for (const m of recent) {
        if (new Date(m.createdAt).getTime() <= this.clearedAt(m.userId)) continue;
        const key = conversationKey(m.userId, m.threadId);
        const buffer = this._conversationBuffer.get(key) || [];
        buffer.push({ role: m.role, content: m.content.substring(0, 1000), ts: new Date(m.createdAt).getTime() });
        this._conversationBuffer.set(key, buffer.slice(-10));
      }
      if (recent.length) logger.info(`Restored conversation buffer: ${recent.length} messages across ${this._conversationBuffer.size} user(s)`);
    } catch (error) {
      logger.warn(`Could not restore conversation buffer: ${error.message}`);
    }
  }

  /**
   * Full-text search over past conversations.
   * @param {string} query - words to find
   * @param {object} [opts] - { userId, days (default 90), limit (default 10), role }
   * @returns {Promise<Array>} matching messages, best match first, each with the reply or
   *   question next to it for context
   */
  async searchConversations(query, { userId, days = 90, limit = 10, role } = {}) {
    const filter = { createdAt: { $gte: new Date(Date.now() - days * 86400000) } };
    if (userId) filter.userId = userId;
    if (role) filter.role = role;
    const cap = Math.min(Number(limit) || 10, 50);

    let hits;
    try {
      hits = await Transcript.find({ ...filter, $text: { $search: query } }, { score: { $meta: 'textScore' } })
        .sort({ score: { $meta: 'textScore' } }).limit(cap).lean();
    } catch (error) {
      // Text index still building (first boot) or a query the parser rejects: fall back to regex
      const escaped = String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      hits = await Transcript.find({ ...filter, content: { $regex: escaped, $options: 'i' } })
        .sort({ _id: -1 }).limit(cap).lean();
    }

    // Attach the adjacent message (the question for an answer, the answer for a question).
    // Ordered by _id, not createdAt: both sides of an exchange share a timestamp, and
    // ObjectIds increase monotonically in insertion order.
    return Promise.all(hits.map(async (hit) => {
      const after = hit.role === 'user';
      const neighbour = await Transcript.findOne({
        userId: hit.userId,
        role: after ? 'assistant' : 'user',
        _id: after ? { $gt: hit._id } : { $lt: hit._id }
      }).sort({ _id: after ? 1 : -1 }).lean();
      return {
        when: hit.createdAt,
        interface: hit.interface,
        role: hit.role,
        content: hit.content,
        context: neighbour ? { role: neighbour.role, content: neighbour.content.substring(0, 500) } : null
      };
    }));
  }

  /** Most recent messages, newest last. */
  async recentConversations({ userId, limit = 20 } = {}) {
    const filter = userId ? { userId } : {};
    const rows = await Transcript.find(filter).sort({ _id: -1 }).limit(Math.min(Number(limit) || 20, 100)).lean();
    return rows.reverse().map(r => ({ when: r.createdAt, interface: r.interface, role: r.role, content: r.content }));
  }

  async storeConversation(userId, userMessage, agentResponse, metadata = {}) {
    // Track in-memory conversation buffer for follow-up detection
    // (raw conversations are NOT stored in DB — only learnable knowledge is persisted)
    if (!this._conversationBuffer) this._conversationBuffer = new Map();
    // String key: Telegram passes a numeric id, the transcript restore a string one
    const uid = String(userId || 'default');
    // A Telegram private-chat topic is its own conversation (metadata.threadId).
    const bufKey = conversationKey(uid, metadata?.threadId);
    const buffer = this._conversationBuffer.get(bufKey) || [];
    const userContent = typeof userMessage === 'string' ? userMessage : (userMessage?.content || String(userMessage || ''));
    const agentContent = typeof agentResponse === 'string' ? agentResponse : (agentResponse?.content || String(agentResponse || ''));
    if (userContent) buffer.push({ role: 'user', content: userContent.substring(0, 1000), ts: Date.now() });
    if (agentContent) buffer.push({ role: 'assistant', content: agentContent.substring(0, 1000), ts: Date.now() });
    // Keep last 10 messages per user, expire after 30 min
    const now = Date.now();
    const filtered = buffer.filter(m => now - m.ts < 30 * 60 * 1000).slice(-10);
    this._conversationBuffer.set(bufKey, filtered);

    // Background review of the operator's own turns (not guests, and not another agent's Trellis
    // message recorded here under the operator's id — those carry `from`).
    if (!metadata?.isGuest && metadata?.restrictions !== 'conversational_only' && !metadata?.from && this.agent?.backgroundReview) {
      this.agent.backgroundReview.consider({ userId: uid, input: userContent, reply: agentContent, recent: filtered.slice(0, -2) });
    }

    // Verbatim transcript (separate collection, TTL-expired). Not awaited: a slow write
    // must never delay a reply, and a failed one only costs searchable history.
    const iface = metadata.interface || 'unknown';
    const docs = [];
    const thread = Number.isInteger(metadata?.threadId) ? { threadId: metadata.threadId } : {};
    if (userContent) docs.push({ userId: uid, interface: iface, role: 'user', content: userContent.substring(0, 8000), ...thread });
    if (agentContent) docs.push({ userId: uid, interface: iface, role: 'assistant', content: agentContent.substring(0, 8000), ...thread });
    if (docs.length) {
      Transcript.insertMany(docs).catch(err => logger.debug(`Transcript write failed: ${err.message}`));
    }

    // Only analyze for learnable knowledge — don't store raw conversations as memories.
    // Raw conversation storage was creating 13K+ junk entries (every message and response
    // stored verbatim with no value for recall). The AI filter in analyzeAndLearn
    // extracts only genuinely useful personal facts, preferences, and instructions.
    // The owner on any channel: TextX/DialX chats and the LANAgent app run as master under their own
    // ids (textx:<device>), so what the owner said there never reached their learned facts (2026-10-23).
    if (userId === process.env.TELEGRAM_USER_ID || metadata.isAuthenticated || userId === 'admin' || userId === 'web-user' ||
        (metadata.isMaster === true && !metadata.isGuest)) {
      await this.analyzeAndLearn(userMessage, metadata);
    }
  }
  
  async analyzeAndLearn(message, metadata = {}) {
    try {
      // Enhanced patterns to capture complete information
      // Tight regex fast-pass for obvious patterns only.
      // Removed: instruction, goal, routine, method, project (too broad — caught commands as knowledge).
      // The AI filter in aiAnalyzeForMemory handles subtle/ambiguous cases.
      const patterns = {
        // Case-SENSITIVE name: with /i, [A-Z][a-z]+ matched any word, so "I'm thinking of
        // having you append the line" renamed the master contact (2026-09-29). "I'm"/"I am"
        // are dropped: "I'm Back", "I am Ready" are not names.
        name: /(?:\b[Mm]y name is|\b[Cc]all me)\s+([A-Z][a-z]+(?: [A-Z][a-z]+){0,2})\b/,
        // Require "I like/love/hate X" at start or after punctuation — NOT inside questions
        preference: /(?:^|[.!?]\s+)i (?:prefer|like|love|enjoy|hate|dislike)\s+(.+?)(?=\.\s|!\s|$)/i,
        work: /i (?:work|job|profession|do for a living)(?:\s+(?:is|as|at|in))?\s+(.+?)(?=\.\s|!\s|$)/i,
        location: /i (?:live|stay|from|located)(?:\s+in)?\s+([A-Za-z\s,]+?)(?=\.\s|!\s|$)/i,
        fact: /(?:remember that|keep in mind|note that|important:|fact:)\s*(.+?)(?=\.\s|!\s|$)/i
      };
      
      const userId = process.env.TELEGRAM_USER_ID;
      
      for (const [type, pattern] of Object.entries(patterns)) {
        const match = message.match(pattern);
        if (match) {
          let content = match[1].trim();
          
          // Ensure we capture the complete sentence for context
          const sentencePattern = new RegExp(`[^.!?]*${match[0]}[^.!?]*[.!?]?`);
          const fullSentenceMatch = message.match(sentencePattern);
          const fullContext = fullSentenceMatch ? fullSentenceMatch[0].trim() : message;
          
          // Use a more descriptive key based on content hash
          const contentHash = content.substring(0, 50).replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
          const key = `master_${type}_${contentHash}`;
          
          // Check if we already know this
          const existing = await Memory.findOne({
            type: "knowledge",
            "metadata.userId": userId,
            "metadata.key": key
          });
          
          if (!existing) {
            // Store the full content with context
            const memoryContent = content.length > 100 ? content : fullContext;
            
            await this.store("knowledge", memoryContent, {
              userId,
              category: `master_${type}`,
              key,
              importance: type === 'name' ? 9 : 8,
              isPermanent: true,
              source: "conversation_analysis",
              tags: ["master_info", type],
              originalMessage: message.substring(0, 500), // Store original for context
              extractedValue: content // Store the extracted value separately
            });
            
            logger.info(`Learned about master's ${type}: ${content}`);
            
            // If this is a name detection for the master user, update their contact record
            if (type === 'name' && content) {
              const masterEmail = process.env.EMAIL_OF_MASTER;
              if (masterEmail && this.agent.apiManager && this.agent.apiManager.apis.has('email')) {
                try {
                  // Use executeAPI method instead of direct method call
                  await this.agent.apiManager.executeAPI('email', 'updateContact', {
                    email: masterEmail,
                    name: content
                  });
                  logger.info(`Updated master contact name to: ${content}`);
                } catch (error) {
                  logger.error('Failed to update master contact name:', error);
                }
              }
            }
          }
        }
      }
      
      // Run AI-based relevance filter for anything the regex didn't catch
      await this.aiAnalyzeForMemory(message, metadata);
    } catch (error) {
      logger.error("Failed to analyze and learn:", error);
    }
  }

  async aiAnalyzeForMemory(message, metadata = {}) {
    try {
      // Quick pre-filters — skip obvious non-knowledge messages
      if (!message || message.trim().length < 30) return;
      if (message.startsWith('/')) return;

      // Skip URL-only messages (e.g. "send me this as mp4 https://...")
      const urlPattern = /https?:\/\/\S+/g;
      const withoutUrls = message.replace(urlPattern, '').trim();
      if (withoutUrls.length < 20) return;

      // Skip obvious commands/requests (cheap string check before AI call)
      // Only skip unambiguous action verbs — NOT question words (what/who/how/why/where)
      // which can contain personal info like "what I like is..." or "who I work with"
      const commandStarts = /^(send|show|check|download|get|play|open|run|deploy|restart|stop|start|list|delete|remove|find|search|create|make|set|update|can you|could you|please)\b/i;
      if (commandStarts.test(withoutUrls)) return;

      const userId = process.env.TELEGRAM_USER_ID;

      const prompt = `You are a memory relevance filter for a personal AI assistant. Analyze this user message and decide if it contains personal information worth remembering permanently.

REMEMBER (return worth_remembering=true):
- Personal facts about the user (name, age, family, pets, relationships)
- Preferences, opinions, likes/dislikes (food, music, habits, pet peeves)
- Explicit instructions for how the assistant should behave
- Important project context or ongoing situations
- Corrections to previously known information

IGNORE (return worth_remembering=false):
- Commands or requests (download X, send Y, show Z, check status)
- Questions or queries (what is X, how do I Y)
- Transient tasks (one-off operations, temporary instructions)
- URLs being shared for processing (not for remembering)
- Operational confirmations or status updates
- Greetings, small talk, acknowledgements

User message: "${message.substring(0, 500)}"

Respond with ONLY valid JSON, no other text:
{"worth_remembering": true/false, "type": "preference|fact|instruction|relationship|context", "summary": "concise fact to remember", "importance": 1-10}`;

      const response = await this.agent.providerManager.generateAux(prompt, {
        maxTokens: 150,
        temperature: 0.1,
        auxTask: 'memory-analysis'
      });

      if (!response) return;

      // Parse the AI response — extract JSON from potentially noisy output
      const jsonMatch = response.match(/\{[\s\S]*?\}/);
      if (!jsonMatch) return;

      let result;
      try {
        result = JSON.parse(jsonMatch[0]);
      } catch {
        return; // Malformed JSON, skip silently
      }

      if (!result.worth_remembering || !result.summary) return;

      const contentHash = result.summary.substring(0, 50).replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
      const key = `ai_learned_${result.type || 'general'}_${contentHash}`;

      const existing = await Memory.findOne({
        type: "knowledge",
        "metadata.userId": userId,
        "metadata.key": key
      });

      if (!existing) {
        await this.store("knowledge", result.summary, {
          userId,
          category: `ai_${result.type || 'general'}`,
          key,
          importance: Math.min(Math.max(result.importance || 6, 1), 10),
          isPermanent: true,
          source: "ai_conversation_analysis",
          tags: ["ai_learned", result.type || "general"],
          originalMessage: message.substring(0, 500)
        });

        logger.info(`AI memory filter stored (${result.type}): ${result.summary}`);
      }
    } catch (error) {
      // AI filter failures must never break conversation flow
      logger.debug("AI memory filter skipped:", error.message);
    }
  }

  async getUserPreferences(userId) {
    const preferences = await Memory.find({
      type: "preference",
      "metadata.userId": userId
    });
    
    // Convert to object
    const prefObject = {};
    preferences.forEach(pref => {
      const key = pref.metadata.key || pref.metadata.category;
      if (key) {
        prefObject[key] = pref.content;
      }
    });
    
    return prefObject;
  }

  async storePreference(userId, key, value) {
    // Check if preference exists
    const existing = await Memory.findOne({
      type: "preference",
      "metadata.userId": userId,
      "metadata.key": key
    });

    if (existing) {
      existing.content = value;
      await existing.save();
      return existing;
    }

    return await this.store("preference", value, {
      userId,
      key,
      isPermanent: true
    });
  }

  async getSystemKnowledge(category = null) {
    const query = {
      type: "knowledge",
      isPermanent: true
    };
    
    if (category) {
      query["metadata.category"] = category;
    }
    
    return await Memory.find(query)
      .sort({ "metadata.importance": -1 });
  }

  async storeKnowledge(content, category, metadata = {}) {
    return await this.store("knowledge", content, {
      category,
      isPermanent: true,
      importance: metadata.importance || 7,
      ...metadata
    });
  }

  async summarizeMemories(userId, timeRange = 86400000) { // 24 hours
    const since = new Date(Date.now() - timeRange);
    
    const memories = await Memory.find({
      "metadata.userId": userId,
      createdAt: { $gte: since }
    }).sort({ createdAt: 1 });

    if (memories.length === 0) {
      return "No recent memories found.";
    }

    // Group by type
    const grouped = {};
    memories.forEach(memory => {
      if (!grouped[memory.type]) {
        grouped[memory.type] = [];
      }
      grouped[memory.type].push(memory);
    });

    // Create summary
    let summary = `Memory summary for the last ${timeRange / 3600000} hours:\n\n`;
    
    for (const [type, mems] of Object.entries(grouped)) {
      summary += `**${type.charAt(0).toUpperCase() + type.slice(1)} (${mems.length})**:\n`;
      
      // Get top 3 most important/recent
      const topMems = mems
        .sort((a, b) => b.metadata.importance - a.metadata.importance)
        .slice(0, 3);
      
      topMems.forEach(mem => {
        summary += `- ${mem.content.substring(0, 100)}...\n`;
      });
      
      summary += "\n";
    }

    return summary;
  }

  addToCache(memory) {
    if (this.cache.size >= this.maxCacheSize) {
      // Remove oldest entry
      const firstKey = this.cache.keys().next().value;
      this.cache.delete(firstKey);
    }
    
    this.cache.set(memory._id.toString(), memory);
  }

  getCached(id) {
    return this.cache.get(id);
  }

  async loadRecentMemories(limit = 100) {
    try {
      const memories = await Memory.find({})
        .sort({ lastAccessedAt: -1, createdAt: -1 })
        .limit(limit);
      
      memories.forEach(memory => {
        this.addToCache(memory);
      });
      
      logger.info(`Loaded ${memories.length} memories into cache`);
    } catch (error) {
      logger.error("Failed to load memories into cache:", error);
    }
  }

  async cleanup() {
    try {
      const result = await Memory.cleanupExpired();
      if (result.deletedCount > 0) {
        logger.info(`Cleaned up ${result.deletedCount} expired memories`);
      }
    } catch (error) {
      logger.error("Memory cleanup failed:", error);
    }
  }

  // Advanced retrieval methods
  async searchByTimeRange(startDate, endDate, options = {}) {
    const query = {
      createdAt: {
        $gte: new Date(startDate),
        $lte: new Date(endDate)
      }
    };

    if (options.type) query.type = options.type;
    if (options.userId) query["metadata.userId"] = options.userId;

    return await Memory.find(query)
      .sort({ createdAt: -1 })
      .limit(options.limit || 50);
  }

  async getRelatedMemories(memoryId, limit = 10) {
    const memory = await Memory.findById(memoryId);
    if (!memory) return [];

    // Find memories with similar tags, same conversation, or same category
    const relatedQueries = [
      { "metadata.conversationId": memory.metadata.conversationId },
      { "metadata.tags": { $in: memory.metadata.tags || [] } },
      { "metadata.category": memory.metadata.category }
    ];

    const related = await Memory.find({
      $or: relatedQueries,
      _id: { $ne: memoryId }
    })
    .sort({ "metadata.importance": -1, createdAt: -1 })
    .limit(limit);

    return related;
  }

  async searchByImportance(minImportance = 5, options = {}) {
    const query = {
      "metadata.importance": { $gte: minImportance }
    };

    if (options.type) query.type = options.type;
    if (options.category) query["metadata.category"] = options.category;

    return await Memory.find(query)
      .sort({ "metadata.importance": -1, createdAt: -1 })
      .limit(options.limit || 20);
  }

  async getMostAccessed(limit = 10, type = null) {
    const query = type ? { type } : {};
    
    return await Memory.find(query)
      .sort({ accessCount: -1, lastAccessedAt: -1 })
      .limit(limit);
  }

  async fullTextSearch(searchText, options = {}) {
    const results = await Memory.aggregate([
      {
        $match: {
          $text: { $search: searchText },
          ...(options.type && { type: options.type }),
          ...(options.userId && { "metadata.userId": options.userId })
        }
      },
      {
        $addFields: {
          score: { $meta: "textScore" }
        }
      },
      {
        $sort: {
          score: { $meta: "textScore" },
          createdAt: -1
        }
      },
      {
        $limit: options.limit || 20
      }
    ]);

    return results;
  }

  async getMemoryStats(userId = null) {
    const matchStage = userId ? { "metadata.userId": userId } : {};

    const stats = await Memory.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: "$type",
          count: { $sum: 1 },
          avgImportance: { $avg: "$metadata.importance" },
          totalAccessCount: { $sum: "$accessCount" }
        }
      },
      {
        $sort: { count: -1 }
      }
    ]);

    const totalMemories = await Memory.countDocuments(matchStage);
    const oldestMemory = await Memory.findOne(matchStage).sort({ createdAt: 1 });
    const newestMemory = await Memory.findOne(matchStage).sort({ createdAt: -1 });

    // Get vector store stats
    let vectorStoreStats = { initialized: false };
    if (this.vectorStoreReady) {
      try {
        vectorStoreStats = await memoryVectorStore.getStats();
      } catch (error) {
        logger.warn("Failed to get vector store stats:", error.message);
      }
    }

    return {
      total: totalMemories,
      byType: stats,
      dateRange: {
        oldest: oldestMemory?.createdAt,
        newest: newestMemory?.createdAt
      },
      vectorStore: vectorStoreStats,
      settings: this.settings
    };
  }

  async exportMemories(userId, format = 'json') {
    const memories = await Memory.find({ "metadata.userId": userId })
      .sort({ createdAt: -1 });

    if (format === 'json') {
      return memories;
    } else if (format === 'text') {
      let text = `Memory Export for User ${userId}\n`;
      text += `Generated: ${new Date().toISOString()}\n\n`;

      memories.forEach(mem => {
        text += `[${mem.type.toUpperCase()}] ${mem.createdAt.toISOString()}\n`;
        text += `${mem.content}\n`;
        if (mem.metadata.tags?.length) {
          text += `Tags: ${mem.metadata.tags.join(', ')}\n`;
        }
        text += `---\n\n`;
      });

      return text;
    }
  }

  async consolidateMemories(userId, olderThan = 7) {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - olderThan);

    const oldMemories = await Memory.find({
      "metadata.userId": userId,
      type: "conversation",
      createdAt: { $lt: cutoffDate }
    }).sort({ createdAt: 1 });

    if (oldMemories.length < 10) return null;

    // Group by conversation
    const conversations = {};
    oldMemories.forEach(mem => {
      const convId = mem.metadata.conversationId || 'default';
      if (!conversations[convId]) conversations[convId] = [];
      conversations[convId].push(mem);
    });

    // Create summaries
    const summaries = [];
    for (const [convId, mems] of Object.entries(conversations)) {
      if (mems.length < 5) continue;

      const summary = `Conversation summary from ${mems[0].createdAt.toLocaleDateString()}: ${mems.length} exchanges covering: ${this.extractTopics(mems).join(', ')}`;
      
      const summaryMem = await this.store('summary', summary, {
        userId,
        conversationId: convId,
        sourceMemories: mems.map(m => m._id),
        importance: 6
      });

      summaries.push(summaryMem);
    }

    return summaries;
  }

  extractTopics(memories) {
    // Simple topic extraction - could be enhanced with NLP
    const words = {};
    memories.forEach(mem => {
      const content = mem.content.toLowerCase();
      const importantWords = content.match(/\b\w{4,}\b/g) || [];
      importantWords.forEach(word => {
        if (!['that', 'this', 'with', 'from', 'have', 'will', 'what', 'when', 'where'].includes(word)) {
          words[word] = (words[word] || 0) + 1;
        }
      });
    });

    return Object.entries(words)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([word]) => word);
  }

  // Get recent conversations for admin dashboard
  async getRecentConversations(limit = 20) {
    try {
      const conversations = await Memory.find({
        type: 'conversation'
      })
      .sort({ createdAt: -1 })
      .limit(limit);

      // Group by conversation pairs (user message + agent response)
      const conversationPairs = [];
      for (let i = 0; i < conversations.length; i += 2) {
        const userMsg = conversations[i];
        const agentMsg = conversations[i + 1];
        
        if (userMsg && agentMsg) {
          conversationPairs.push({
            id: userMsg._id,
            userMessage: userMsg.content || 'No content',
            agentMessage: agentMsg.content || 'No response',
            timestamp: userMsg.createdAt,
            userId: userMsg.metadata?.userId || 'Unknown',
            userName: userMsg.metadata?.userName || 'Unknown User',
            role: userMsg.metadata?.role || 'user'
          });
        } else if (userMsg) {
          // Single message without pair
          conversationPairs.push({
            id: userMsg._id,
            userMessage: userMsg.content || 'No content',
            agentMessage: 'No response',
            timestamp: userMsg.createdAt,
            userId: userMsg.metadata?.userId || 'Unknown',
            userName: userMsg.metadata?.userName || 'Unknown User',
            role: userMsg.metadata?.role || 'user'
          });
        }
      }

      return conversationPairs.slice(0, limit / 2); // Return half since we're pairing
    } catch (error) {
      logger.error('Failed to get recent conversations:', error);
      return [];
    }
  }

  // Method for agent to retrieve its own operational knowledge
  async getAgentKnowledge(category = null) {
    const query = {
      type: 'knowledge',
      'metadata.isAgentKnowledge': true
    };

    if (category) {
      query['metadata.category'] = category;
    }

    return await Memory.find(query)
      .sort({ 'metadata.importance': -1, lastAccessedAt: -1 });
  }

  // Store learned patterns or behaviors
  async learnPattern(pattern, context, success = true) {
    return await this.store('pattern', pattern, {
      context,
      success,
      isAgentKnowledge: true,
      category: 'behavioral_pattern',
      importance: success ? 8 : 4
    });
  }

  // Clear conversation history for a user
  async clearConversationHistory(userId) {
    try {
      // Get memory IDs before deleting (for vector store cleanup)
      const memoriesToDelete = await Memory.find({
        type: 'conversation',
        'metadata.userId': userId,
        isPermanent: { $ne: true }
      }).select('_id');

      const memoryIds = memoriesToDelete.map(m => m._id.toString());

      const result = await Memory.deleteMany({
        type: 'conversation',
        'metadata.userId': userId,
        isPermanent: { $ne: true } // Don't delete permanent memories
      });

      logger.info(`Cleared ${result.deletedCount} conversation memories for user ${userId}`);

      // Clear from vector store
      if (this.vectorStoreReady && memoryIds.length > 0) {
        try {
          await memoryVectorStore.deleteMemories(memoryIds);
        } catch (error) {
          logger.warn('Failed to clear memories from vector store:', error.message);
        }
      }

      // Clear from cache as well
      for (const [key, memory] of this.cache.entries()) {
        if (memory.type === 'conversation' && memory.metadata.userId === userId) {
          this.cache.delete(key);
        }
      }

      return result;
    } catch (error) {
      logger.error('Failed to clear conversation history:', error);
      throw error;
    }
  }

  // Get current memory settings
  getSettings() {
    return { ...this.settings };
  }

  // Update memory settings
  async updateSettings(updates) {
    this.settings = {
      ...this.settings,
      ...updates
    };
    
    // Store settings in database for persistence
    try {
      await Memory.findOneAndUpdate(
        { type: 'system_settings', 'metadata.key': 'memory_settings' },
        {
          type: 'system_settings',
          content: JSON.stringify(this.settings),
          metadata: {
            key: 'memory_settings',
            updatedAt: new Date()
          }
        },
        { upsert: true, new: true }
      );
      logger.info('Memory settings updated:', this.settings);
    } catch (error) {
      logger.error('Failed to save memory settings:', error);
    }
    
    return this.settings;
  }

  // Load settings from database
  async loadSettings() {
    try {
      const savedSettings = await Memory.findOne({
        type: 'system_settings',
        'metadata.key': 'memory_settings'
      });
      
      if (savedSettings) {
        const parsedSettings = safeJsonParse(savedSettings.content, this.settings);
        if (parsedSettings) {
          this.settings = parsedSettings;
          logger.info('Loaded memory settings:', this.settings);
        }
      }
    } catch (error) {
      logger.error('Failed to load memory settings:', error);
    }
  }
}