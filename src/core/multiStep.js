/**
 * Whether an instruction asks for more than one action: a sequence word, or a second verb of
 * doing joined by "and". Used only to stop a weak single-intent match from swallowing the rest.
 */
export function looksMultiStep(input) {
  const t = String(input || '');
  if (/\b(then|after that|afterwards|followed by|once (?:that|it|you)(?:'s| is|'ve| have)? ?(?:done|finished))\b/i.test(t)) return true;
  return /\b(?:and|&)\s+(?:also\s+)?(?:make|create|record|post|upload|register|sign up|add|put|write|send|submit|report|verify|check|test|run)\b/i.test(t);
}

/**
 * Whether a request turns on something another agent sent or will send: "once you get the recipe from Orbit, reply to
 * Mom with it", "did you get the recipe from Orbit?". `agents` are the agents this one has had messages from. The chain
 * planner phoned "Orbit" for a recipe that had already arrived, and a single command answered the question with
 * "readChannel needs the channel card id" (2026-12-22). A phone call with an agent on it is not this.
 */
export function agentSource(input, agents = []) {
  const t = String(input || '');
  for (const name of agents) {
    const n = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!n) continue;
    if (new RegExp(`\\bfrom\\s+@?${n}\\b`, 'i').test(t)
      || new RegExp(`(?<!\\b(?:and|with)\\s+@?)\\b${n}(?:'s\\s+(?:message|reply|answer|note|file|post)|\\s+(?:has\\s+|have\\s+|just\\s+|already\\s+)*(?:sent|sends|send|gave|gives|give|posted|posts|post|shared|shares|share|passed|replied|replies|reply|answered|answers|answer))\\b`, 'i').test(t)) return name;
  }
  return null;
}

/** The same content, whole or nearly: at least 80% of `text`'s words (8 or more) are in `source`. */
export function carriesOver(text, source) {
  const words = (v) => String(v || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const mine = words(text);
  if (mine.length < 8) return false;
  const theirs = new Set(words(source));
  return mine.filter(w => theirs.has(w)).length / mine.length >= 0.8;
}
