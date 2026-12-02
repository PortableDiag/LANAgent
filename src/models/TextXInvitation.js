import mongoose from 'mongoose';

/**
 * A TextX invitation waiting on the owner's Accept / Decline / Add to calendar tap
 * (services/textx/invitations.js). Persisted so a button still works after a restart;
 * the TTL index drops it 14 days after it arrived, the same window the buttons honour.
 */
const textXInvitationSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  from: { type: String, default: null },
  title: { type: String, default: null },
  what: { type: String, required: true },
  when: { type: String, default: null },   // local date-time as detectInvite returns it
  where: { type: String, default: null },
  threadId: { type: String, default: null },
  deviceId: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
});

export const TextXInvitation = mongoose.models.TextXInvitation || mongoose.model('TextXInvitation', textXInvitationSchema);
export default TextXInvitation;
