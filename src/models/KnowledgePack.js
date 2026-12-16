import mongoose from 'mongoose';
import { logger } from '../utils/logger.js';

const knowledgePackSchema = new mongoose.Schema({
  // Identity
  packId: {
    type: String,
    required: true,
    unique: true,
    index: true
  },
  title: {
    type: String,
    required: true,
    maxlength: 200
  },
  version: {
    type: String,
    default: '1.0.0'
  },
  previousPackId: {
    type: String,
    default: null
  },

  // Authorship
  authorFingerprint: {
    type: String,
    required: true
  },
  authorName: {
    type: String,
    default: ''
  },

  // Descriptive
  summary: {
    type: String,
    maxlength: 500,
    default: ''
  },
  topic: {
    type: String,
    default: 'general'
  },
  tags: [{
    type: String
  }],
  categories: [{
    type: String
  }],

  // Manifest (lightweight preview sent before full transfer)
  manifest: {
    type: mongoose.Schema.Types.Mixed,
    default: { memoryCount: 0, totalContentSize: 0, memoryPreviews: [] }
  },

  // Content (full memories - only present after transfer complete)
  memories: [{
    type: {
      type: String,
      enum: ['knowledge', 'learned', 'preference', 'fact'],
      required: true
    },
    content: {
      type: String,
      required: true
    },
    metadata: {
      tags: [String],
      category: String,
      importance: { type: Number, min: 1, max: 10, default: 5 },
      source: String,
      selectable: { type: Boolean, default: true }
    }
  }],

  // Skills (SKILL.md procedures) carried by the pack. Installed through
  // skillsService.installPeerSkill: active when the operator approved the pack or the sender
  // is trusted, pending otherwise. Cleared after import like memories.
  skills: [{
    name: { type: String, required: true },
    description: { type: String, required: true },
    body: { type: String, required: true },
    sha256: { type: String, required: true },
    origin: { type: String, default: '' },
    originName: { type: String, default: '' }
  }],

  // Transfer tracking
  direction: {
    type: String,
    enum: ['local', 'incoming', 'outgoing'],
    required: true
  },
  status: {
    type: String,
    enum: [
      'draft', 'published',           // local lifecycle
      'transferring',                   // incoming: chunks in progress
      'awaiting_approval',              // incoming: fully received, needs user review
      'evaluating',                     // incoming: AI safety review in progress
      'approved', 'rejected',           // incoming: user/AI decision
      'importing',                      // incoming: writing to memory system
      'imported',                       // incoming: complete
      'failed'                          // any stage failure
    ],
    default: 'draft'
  },
  totalChunks: { type: Number, default: 0 },
  receivedChunks: { type: Number, default: 0 },
  totalSize: { type: Number, default: 0 },
  peerFingerprint: { type: String, default: '' },

  // Security
  sha256: { type: String, default: '' },
  signature: { type: String, default: '' },
  signerFingerprint: { type: String, default: '' },
  signatureVerified: { type: Boolean, default: false },

  // Import results
  importResults: {
    skills: {
      total: { type: Number, default: 0 },
      active: { type: Number, default: 0 },
      pending: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 }
    },
    total: { type: Number, default: 0 },
    imported: { type: Number, default: 0 },
    duplicates: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    memoryIds: [String]
  },

  // AI evaluation
  aiEvaluation: {
    evaluated: { type: Boolean, default: false },
    useful: { type: Boolean, default: false },
    safe: { type: Boolean, default: false },
    reasoning: { type: String, default: '' },
    evaluatedAt: { type: Date, default: null }
  },

  // Pricing (0 = free/community, >0 = premium pack)
  price: { type: Number, default: 0, min: 0 },
  currency: { type: String, default: 'SKYNET' },

  // Error info
  error: { type: String, default: '' },

  completedAt: { type: Date, default: null }
}, {
  timestamps: true
});

// Indexes
knowledgePackSchema.index({ status: 1 });
knowledgePackSchema.index({ direction: 1, status: 1 });
knowledgePackSchema.index({ topic: 1 });
knowledgePackSchema.index({ createdAt: -1 });
knowledgePackSchema.index({ authorFingerprint: 1 });
knowledgePackSchema.index({ categories: 1 });
knowledgePackSchema.index({ 'memories.metadata.category': 1 });
knowledgePackSchema.index({ 'memories.metadata.importance': 1 });
knowledgePackSchema.index({ 'memories.metadata.tags': 1 });

/**
 * Get all packs awaiting user approval
 */
knowledgePackSchema.statics.getPendingApprovals = function() {
  return this.find({
    status: { $in: ['awaiting_approval', 'evaluating'] },
    direction: 'incoming'
  }).sort({ createdAt: -1 });
};

/**
 * Get all published local packs
 */
knowledgePackSchema.statics.getPublished = function() {
  return this.find({ status: 'published', direction: 'local' }).sort({ createdAt: -1 });
};

/**
 * Get all imported packs
 */
knowledgePackSchema.statics.getImported = function() {
  return this.find({ status: 'imported', direction: 'incoming' }).sort({ createdAt: -1 });
};

/**
 * Get pack history
 */
knowledgePackSchema.statics.getHistory = function(limit = 50) {
  return this.find().sort({ createdAt: -1 }).limit(limit);
};

/**
 * Find knowledge packs by categories
 * @param {string[]} categories - Array of category names to filter by
 * @returns {Promise<Array>} - Array of knowledge packs matching the categories
 */
knowledgePackSchema.statics.findByCategories = function(categories) {
  return this.find({ categories: { $in: categories } }).sort({ createdAt: -1 });
};

/**
 * Find knowledge packs by memory metadata tags
 * @param {string[]} tags - Array of tags to filter by
 * @returns {Promise<Array>} - Array of knowledge packs containing memories with matching tags
 */
knowledgePackSchema.statics.findByMemoryTags = function(tags) {
  return this.find({ 'memories.metadata.tags': { $in: tags } }).sort({ createdAt: -1 });
};

/**
 * Find knowledge packs by memory importance level range
 * @param {number} minImportance - Minimum importance level (1-10)
 * @param {number} maxImportance - Maximum importance level (1-10)
 * @returns {Promise<Array>} - Array of knowledge packs containing memories within the importance range
 */
knowledgePackSchema.statics.findByImportanceRange = function(minImportance, maxImportance) {
  return this.find({ 
    'memories.metadata.importance': { 
      $gte: minImportance, 
      $lte: maxImportance 
    } 
  }).sort({ 'memories.metadata.importance': -1 });
};

/**
 * Find knowledge packs by memory content type
 * @param {string} contentType - Content type to filter by (knowledge, learned, preference, fact)
 * @returns {Promise<Array>} - Array of knowledge packs containing memories of the specified type
 */
knowledgePackSchema.statics.findByMemoryType = function(contentType) {
  return this.find({ 'memories.type': contentType }).sort({ createdAt: -1 });
};

/**
 * Find knowledge packs by multiple metadata criteria
 * @param {Object} criteria - Filtering criteria
 * @param {string[]} [criteria.categories] - Categories to filter by
 * @param {string[]} [criteria.tags] - Memory tags to filter by
 * @param {number} [criteria.minImportance] - Minimum importance level
 * @param {number} [criteria.maxImportance] - Maximum importance level
 * @param {string} [criteria.contentType] - Memory content type to filter by
 * @returns {Promise<Array>} - Array of knowledge packs matching all provided criteria
 */
knowledgePackSchema.statics.findByMetadata = function(criteria) {
  const query = {};
  
  if (criteria.categories && criteria.categories.length > 0) {
    query.categories = { $in: criteria.categories };
  }
  
  if (criteria.tags && criteria.tags.length > 0) {
    query['memories.metadata.tags'] = { $in: criteria.tags };
  }
  
  if (criteria.minImportance !== undefined || criteria.maxImportance !== undefined) {
    query['memories.metadata.importance'] = {};
    if (criteria.minImportance !== undefined) {
      query['memories.metadata.importance'].$gte = criteria.minImportance;
    }
    if (criteria.maxImportance !== undefined) {
      query['memories.metadata.importance'].$lte = criteria.maxImportance;
    }
  }
  
  if (criteria.contentType) {
    query['memories.type'] = criteria.contentType;
  }
  
  return this.find(query).sort({ createdAt: -1 });
};

/**
 * Track and analyze the usage of knowledge packs
 * @param {string} packId - The ID of the knowledge pack
 * @param {string} userId - The ID of the user accessing the pack
 * @param {number} importTime - The time taken to import the pack
 */
knowledgePackSchema.statics.trackUsage = async function(packId, userId, importTime) {
  try {
    const analyticsCollection = mongoose.connection.collection('knowledgePackAnalytics');
    await analyticsCollection.insertOne({
      packId,
      userId,
      importTime,
      accessedAt: new Date()
    });
    logger.info(`Tracked usage for packId: ${packId}, userId: ${userId}`);
  } catch (error) {
    logger.error(`Failed to track usage for packId: ${packId}, userId: ${userId}`, error);
  }
};

/**
 * Retrieve analytics data for knowledge packs
 * @param {Object} filter - Filter criteria for analytics data
 * @returns {Promise<Array>} - Array of analytics data matching the filter
 */
knowledgePackSchema.statics.getAnalytics = async function(filter = {}) {
  try {
    const analyticsCollection = mongoose.connection.collection('knowledgePackAnalytics');
    const analyticsData = await analyticsCollection.find(filter).toArray();
    return analyticsData;
  } catch (error) {
    logger.error('Failed to retrieve analytics data', error);
    throw error;
  }
};

/**
 * Allowed status moves. 'failed' is reachable from any non-terminal state
 * (handled in transitionStatus), so it is not repeated here.
 */
export const KNOWLEDGE_PACK_TRANSITIONS = Object.freeze({
  draft: ['published'],
  published: [],
  transferring: ['awaiting_approval', 'evaluating', 'rejected'],
  awaiting_approval: ['evaluating', 'approved', 'rejected'],
  evaluating: ['awaiting_approval', 'approved', 'rejected'],
  approved: ['importing'],
  importing: ['imported'],
  imported: [],
  rejected: [],
  failed: []
});
const KNOWLEDGE_PACK_TERMINAL = ['imported', 'rejected', 'failed'];

/**
 * Atomically move a pack from an expected status to the next one.
 * The status is part of the update filter, so when two workers race (the
 * operator approving while the AI evaluation finishes, or two imports of the
 * same approved pack) exactly one wins and the other gets null.
 *
 * @param {string|ObjectId} docId - the pack's _id
 * @param {string|string[]} expectedStatus - status(es) the pack must be in now
 * @param {string} nextStatus - status to move to
 * @param {Object} [updates={}] - extra fields set in the same write
 * @returns {Promise<Object|null>} the updated document, or null when the pack
 *   is gone or no longer in the expected status
 * @throws {Error} when the move is not allowed from any expected status
 */
knowledgePackSchema.statics.transitionStatus = async function(docId, expectedStatus, nextStatus, updates = {}) {
  const expected = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
  for (const from of expected) {
    const ok = nextStatus === 'failed'
      ? KNOWLEDGE_PACK_TRANSITIONS[from] !== undefined && !KNOWLEDGE_PACK_TERMINAL.includes(from)
      : (KNOWLEDGE_PACK_TRANSITIONS[from] || []).includes(nextStatus);
    if (!ok) throw new Error(`Invalid knowledge pack status transition: ${from} -> ${nextStatus}`);
  }

  const set = { ...updates, status: nextStatus };
  if (KNOWLEDGE_PACK_TERMINAL.includes(nextStatus) && !set.completedAt) set.completedAt = new Date();

  const result = await this.findOneAndUpdate(
    { _id: docId, status: expected.length === 1 ? expected[0] : { $in: expected } },
    { $set: set },
    { new: true }
  );
  if (!result) {
    logger.info(`Knowledge pack ${docId}: not moved to '${nextStatus}' (no longer ${expected.join('/')})`);
  }
  return result;
};

export const KnowledgePack = mongoose.model('KnowledgePack', knowledgePackSchema);
