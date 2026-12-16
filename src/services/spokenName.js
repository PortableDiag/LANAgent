/**
 * The agent's name as a voice should read it. A name written in capitals ("ALICE") is read by some voices with the
 * weight of emphasis, differently on each take, so it is handed over as an ordinary word ("Alice"). Only the spoken text:
 * captions, messages and everything written keep the name as it is.
 * AGENT_NAME_SPOKEN sets any other spoken form; a name that is an acronym ("ADA" by its letters) can be set to itself.
 */
export function nameAsSpoken(text, name = process.env.AGENT_NAME || '', spoken = process.env.AGENT_NAME_SPOKEN || '') {
  const n = String(name || '').trim();
  const said = String(spoken || '').trim() || (/^[A-Z]{4,}$/.test(n) ? n[0] + n.slice(1).toLowerCase() : '');
  if (!n || !said || said === n || !text) return text;
  return String(text).replace(getNamePattern(n), () => said);
}

/**
 * A RegExp (global, unicode) matching the name as a whole word: not inside another word, an
 * address, a handle or a dotted name ("MALICE", "ALICE_KEY", "ALICE@x.io", "alice.ALICE.dev").
 * nameAsSpoken uses it; anything else that looks for the name should too, so the boundary
 * rule lives in one place. Global: use match/replace, or reset lastIndex before test().
 * @param {string} name - The name to match.
 * @returns {RegExp} A global, unicode-aware RegExp matching the name as a whole word.
 */
export function getNamePattern(name) {
  const n = String(name || '').trim();
  if (!n) return /(?!)/gu; // empty regex that never matches
  const safe = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_@.-])${safe}(?![\\p{L}\\p{N}_@]|[.-][\\p{L}\\p{N}])`, 'gu');
}
