/**
 * Should a routing call skip the model's long thinking? Two kinds sit in front of every answer:
 * the intent pick ('pick', a one-number answer) and the multi-step plan ('plan', short JSON).
 *
 * Measured on ALICE 2026-12-16 with scripts/testing/intent-check.mjs, the same requests both ways:
 *   plan  12/12 right either way; median 1.0-1.5 s without thinking, 3.2-5.3 s with (worst 4.6 s vs 15 s)
 *   pick  52/56 right without thinking, 55/56 with: three plain questions went to a plugin
 *         ("write me a haiku about rain" to music.generate). Median 1.5 s vs 3.7 s.
 * So the plan skips it and the pick keeps it. A caller may decide for one request with
 * context.routeReasoning (true = think, false = don't): the dry run POST /api/test/route uses it.
 * ROUTING_REASONING=on|off sets both kinds. A model that cannot turn thinking off ignores all of
 * this (see openrouter.js noReasoning).
 */
const THINKS = { pick: true, plan: false };

export function routingThinksLess(context = {}, kind = 'pick') {
  if (context?.routeReasoning === true) return false;
  if (context?.routeReasoning === false) return true;
  const set = String(process.env.ROUTING_REASONING || '').trim().toLowerCase();
  if (set === 'off' || set === 'false' || set === 'none') return true;
  if (set === 'on' || set === 'true') return false;
  return !(THINKS[kind] ?? true);
}
