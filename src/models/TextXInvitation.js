import mongoose from 'mongoose';

/**
 * A TextX invitation waiting on the owner's Accept / Decline / Add to calendar tap
 * (services/textx/invitations.js). Persisted so a button still works after a restart;
 * the TTL index drops it 14 days after it arrived, the same window the buttons honour.
 *
 * `status` is the owner's answer. It stays until the TTL, answered or not, so a second tap
 * is told what was already said instead of texting the person again.
 */
const textXInvitationSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  from: { type: String, default: null },
  title: { type: String, default: null },
  what: { type: String, required: true },
  when: { type: String, default: null },
  where: { type: String, default: null },
  threadId: { type: String, default: null },
  deviceId: { type: String, default: null },
  status: { type: String, enum: ['pending', 'accepted', 'declined'], default: 'pending' },
  answeredAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
});

/**
 * Take the answer for an invitation, once. Atomic, so of two taps at the same moment only one gets it.
 * @returns {Promise<string|null>} null when this call took it, else the answer it already had
 *   ('pending' when there is no such invitation to answer).
 */
textXInvitationSchema.statics.claim = async function(id, status) {
  const taken = await this.findOneAndUpdate(
    { id, status: { $nin: ['accepted', 'declined'] } },
    { $set: { status, answeredAt: new Date() } }
  ).lean();
  if (taken) return null;
  const doc = await this.findOne({ id }).lean();
  return doc?.status || 'pending';
};

/** Undo a claim whose reply was never sent, so the owner can answer again. */
textXInvitationSchema.statics.release = function(id) {
  return this.updateOne({ id }, { $set: { status: 'pending', answeredAt: null } });
};

export const TextXInvitation = mongoose.models.TextXInvitation || mongoose.model('TextXInvitation', textXInvitationSchema);
export default TextXInvitation;
