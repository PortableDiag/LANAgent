/**
 * A dance or a move asked for where the owner is LOOKING at the body (AvatarX, the live avatar page), read with no model.
 * The owner, 2026-11-24, by voice on AvatarX: "do the Roger Rabbit" took five turns and 12 to 60 s each, was answered with
 * a file list and "I have no Roger clip", and "try another" got a dance that was never played. Someone who asks a body on
 * screen to dance expects it to dance.
 */

/** Words as they compare: lower case, no punctuation, single spaces, padded. */
export const flatWords = (t) => ` ${String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

/** A move's name as people say it: "Twerk 2" is "twerk" ("do the twerk dance" did a plain Dance, 2026-11-24). */
export const spokenLabel = (label) => flatWords(label).replace(/ \d+ $/, ' ');

/** How long a move was asked for, in seconds, or null: "for 10 to 15 seconds" 15, "a minute" 60, "longer" 30. */
export function secondsAsked(text) {
  const t = String(text || '').toLowerCase();
  const n = /(\d+(?:\.\d+)?)(?:\s*(?:-|–|to|or)\s*(\d+(?:\.\d+)?))?\s*(seconds?|secs?|s|minutes?|mins?)\b/.exec(t);
  if (n) return Math.min(120, Math.max(1, Number(n[2] || n[1]) * (/^m/.test(n[3]) ? 60 : 1)));
  if (/\bhalf a minute\b/.test(t)) return 30;
  if (/\b(?:a )?(?:couple of|few|two) minutes\b/.test(t)) return 120;
  if (/\b(?:a|one) (?:full |whole )?minute\b/.test(t)) return 60;
  if (/\b(?:longer|keep (?:going|dancing|doing|it going)|don'?t stop|for a while|a long time|all night)\b/.test(t)) return 30;
  return null;
}

// Not a request to move now: another medium, another day, a story, a purchase.
const ELSEWHERE = /https?:|\b(?:videos?|film|record|gif|text|texts|email|e-mail|(?<!api )call|phone|post|tweet|send|remind|reminder|schedule|every|tomorrow|tonight|yesterday|later|last night|buy|bought|price|cost|music|song|youtube|playlist|remember|did you|were you|was it|story|poem|why|who)\b/i;
const VERB = '(?:do|doing|dance|dancing|perform|performing|play|playing|run|running|show|showing|start|starting|try|trying|hit|bust out|loop|looping|repeat|engage|trigger|see|give|keep)';

/**
 * The owner's own words and what they point at. AvatarX (0.4.46+) puts a click, tap or VR trigger on part of a room into
 * the message as text: "sit there (I am pointing at the stool in the Record Shop: a red bar stool.)". Read whole, the note's
 * words were taken for the request: "record" in the room's name read as "record a video", so "sit there", "dance here"
 * and every other move said while pointing did nothing (2026-12-04). → { words, pointed: { label, set, about } | null }.
 */
export function pointedAt(text) {
  const raw = String(text || '');
  const m = /\s*\(\s*I am pointing at ([^()]*)\)\s*/i.exec(raw);
  if (!m) return { words: raw.trim(), pointed: null };
  const inner = m[1].trim().replace(/\.$/, '');
  const colon = inner.indexOf(':');
  const head = (colon >= 0 ? inner.slice(0, colon) : inner).trim();
  const about = colon >= 0 ? inner.slice(colon + 1).trim() : '';
  const at = head.lastIndexOf(' in ');
  // An unresolved point names the raw mesh node ("wall_right", "room_outer"; 3910/4784 #26): read it as words.
  const label = (at > 0 ? head.slice(0, at) : head).replace(/[_-]+/g, ' ').replace(/^(?:the|a|an|that|this) /i, '').trim();
  const set = at > 0 ? head.slice(at + 4).replace(/^the /i, '').trim() : '';
  return { words: (raw.slice(0, m.index) + ' ' + raw.slice(m.index + m[0].length)).trim(), pointed: label ? { label, set, about } : null };
}

/**
 * The room thing a pointed label names, by its own name or its node's (`aka`: "DJ counter" is the turntable): the same
 * words, else a shared word of 4+ letters ("bar stool" → the stool), else a thing the note's description names
 * ("record": "A vinyl record on the turntable").
 */
function thingNamed(label, things, about = '') {
  const f = flatWords(label);
  const names = (t) => [t.label, ...(t.aka || [])].map(flatWords);
  return things.find(t => names(t).some(n => f.includes(n) || n.includes(f)))
    || things.find(t => names(t).some(n => n.trim().split(' ').filter(w => w.length > 3).some(w => f.includes(` ${w} `))))
    || (about && things.find(t => new RegExp(` (?:on|in|at|inside) (?:the|a|an)${flatWords(t.label).trimEnd()} `).test(flatWords(about))));
}

/**
 * Whether a message asks the body to BE somewhere ("go to the beach", "put yourself in the cozy room", "change the
 * background to the desert", "dance on the rooftop"): 'go', 'leave' ("go back to your normal background"), or null. Which
 * place is for the caller, who knows the sets; `names` are their names, never read as another medium.
 */
export function placeRequest(text, names = []) {
  const raw = String(text || '').trim();
  // A room's own name is not another medium: "the record shop" is not "record a video" (2026-12-04, live).
  const rest = names.filter(Boolean).reduce((t, n) => t.replace(new RegExp(String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' '), raw);
  if (!raw || raw.length > 300 || ELSEWHERE.test(rest.replace(/\btonight\b|\bphone\b/gi, ' '))) return null;
  const said = flatWords(raw);
  if (/ (?:leave|go back|get out of|back to|return to|normal|usual|regular|old|default|original) .*(?:background|scene|place|beach|room|desert|snow|stage|studio|rooftop|set|normal|home) | (?:remove|clear|get rid of) .*(?:background|scene|set) | go back $| go home $/.test(said)) return 'leave';
  if (/ (?:go|take|put|stand|move|change|switch|set|be|bring|teleport|head|come|step|use|show|travel|let s|get|jump|dance|dancing|do|perform) .*(?<= )(?:to|in|on|at|into|onto|inside) /.test(said)) return 'go';
  return null;
}

/**
 * Whether a message asks the body to use a thing in the room it stands in (AvatarX 0.4.48 room props): "sit in the
 * chair", "play the turntable", "take a seat", "stand on the table top" → { mark }; "stand up", "get off the chair" → { mark: 'none' }; else null.
 * `things` are the room's usable things ({ mark, label, verbs }), from AvatarX. `pointed` is what the owner points at
 * (pointedAt): "sit there", "use that", "play this" mean it. Pointing at a thing nobody can use → { unusable: label }.
 */
/**
 * The owner asks to be seated (AvatarX 0.4.83 who=owner): "seat me at the table", "sit me in the right dining chair",
 * "I'd like to sit down", "stand me up". → { mark } (a seat named), { mark: 'any' } (a seat, none named: one the body
 * is not on), { mark: 'none' } (stand him up), or null. Only seats count: things whose verbs include sit.
 */
export function seatOwnerRequest(text, things = [], { pointed = null } = {}) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 300) return null;
  const said = flatWords(raw);
  if (/ (?:stand me up|get me up|let me (?:stand|get) up|help me up) /.test(said)) return { mark: 'none' };
  // Standing somewhere in this room (AvatarX 0.4.102, 4784 #363): "move me to the centre of the room", "put me by the
  // jukebox". Only the middle or a thing in the room showing: "take me to the diner" is another room (placeByWords).
  const to = / (?:move|take|put|bring|stand|place|walk|get) me (?:over )?(?:to|at|in|by|next to|near|beside|into) (?:the |that |this )?(.+?) (?:please |now |alice )*$/.exec(said);
  if (to) {
    const where = to[1].trim();
    if (/^(?:centre|center|middle)(?: of (?:the |this )?(?:room|set|place|floor))?$|^(?:room|floor) (?:centre|center|middle)$/.test(where)) return { mark: 'centre', stand: true };
    const named = things.find(t => t.label && flatWords(t.label).trim() === where)
      || things.find(t => t.label && (flatWords(t.label).includes(` ${where} `) || ` ${where} `.includes(flatWords(t.label))));
    if (named) return { mark: named.mark, stand: !(named.verbs || []).includes('sit') };
  }
  const asks = / (?:seat me|sit me|put me (?:in|on|at) (?:the|a|that|this)|let me sit|have me sit|get me (?:a )?seat|find me a seat|(?:i d|i would|i ll|i will|i want to|i wanna|can i|could i|may i|should i) (?:like to )?(?:sit|take a seat|have a seat)|where (?:can|should|do) i sit) /;
  if (!asks.test(said)) return null;
  const seats = things.filter(t => (t.verbs || []).includes('sit') || /\b(?:chair|seat|stool|bench|sofa|couch|armchair|booth)\b/i.test(t.label || ''));
  if (!seats.length) return { mark: 'any' };
  // The seat named, read as if he had said "sit in the …" himself.
  const r = useRequest(said.replace(asks, ' sit ').replace(/ me /g, ' ').trim(), seats, { pointed });
  if (r?.mark && r.mark !== 'none' && seats.some(t => t.mark === r.mark)) return { mark: r.mark };
  return { mark: 'any' };
}

/**
 * The owner, laser on a part of the room (AvatarX 0.4.91 spots), asking for it to be fixed: "this looks a little sloppy,
 * have this refined", "fix that", "that's clipping". Needs a fault or fix word AND "this/that/here/it". A plain question
 * ("what is this?") is not one.
 */
/**
 * A move with words to say ("wave and say hi to everyone", "say goodbye and wave", "do a cheer and tell them we won"):
 * → { move: the move part, speech: the words part }, or null. Both halves must be there; the speech is a say/tell/
 * announce/shout clause. Reported 4784 #337: the move played and the line was dropped (or the move never played).
 */
export function moveWithSpeech(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 300) return null;
  const SPEAK = '(?:say|tell|announce|shout|yell|call out|greet)';
  const after = new RegExp(`^(.*?\\S)\\s*,?\\s+(?:and|then|and then|while you|as you)\\s+(${SPEAK}\\b.*)$`, 'i').exec(raw);
  if (after) return { move: after[1].trim(), speech: after[2].trim() };
  const before = new RegExp(`^(${SPEAK}\\b.*?)\\s*,?\\s+(?:and|then|and then|while you)\\s+(.+)$`, 'i').exec(raw);
  if (before) return { move: before[2].trim(), speech: before[1].trim() };
  return null;
}

/**
 * Rooms and resets (AvatarX 0.4.96/0.4.97), said on the owner's own page:
 * "reset me" / "reset the room" / "reset everything" → { reset: 'owner' | 'room' | 'both' };
 * "mark this room as a favourite" / "this is my favourite" → { favourite: true }; "unmark it" → { favourite: false };
 * "take us somewhere we haven't been" → { somewhereNew: true }; "which are our favourite rooms" → { list: true }.
 */
export function roomRequest(text) {
  const said = flatWords(text);
  if (!said.trim() || said.length > 300) return null;
  // Only about rooms: "reset my password", "what is your favourite colour", "this is my favourite song" are not.
  const roomWord = / (?:rooms?|sets?|scenes?|places?|worlds?) /.test(said);
  const here = / (?:this|here|in here) /.test(said);
  const me = / (?:me|my (?:position|location|spot|place)|where i am|my body) /.test(said);
  if (/ (?:reset|restart) /.test(said) || / put me back | take me back to the (?:start|entrance|way in|door) /.test(said)) {
    if (/ password| router| phone| wifi| settings?| app /.test(said)) return null;
    if ((me && roomWord) || / (?:everything|it all|all of it) (?:in here|in the room|here) | reset (?:us|both of us|everything in here) /.test(said)) return { reset: 'both' };
    if (me || / put me back | take me back /.test(said)) return { reset: 'owner' };
    if (roomWord) return { reset: 'room' };
    return null;
  }
  if (/ favou?rites? /.test(said)) {
    if (/ (?:which|what|where|list|tell me|show me) /.test(said) && roomWord) return { list: true };
    if (!(roomWord || /^ (?:this|it|that) (?:is|s) (?:my |our |a )?(?:new )?favou?rite(?: one| now)? $/.test(said) || / (?:mark|make|add|save|set|remove|unmark|take) (?:this|it|here|that) /.test(said))) return null;
    if (/ (?:remove|unmark|take (?:it|this) off|not (?:a |my |our )?favou?rite|no longer|un ?favou?rite) /.test(said)) return { favourite: false };
    if (/ (?:mark|make|add|set|save|this is|that s|it s|this s) /.test(said) && (here || roomWord)) return { favourite: true };
    return null;
  }
  if (/ (?:somewhere|someplace|a room|a place|anywhere|a set) (?:we (?:have ?n t|havent|have not|have never|ve never|never)|new) /.test(said)) return { somewhereNew: true };
  if (/ where (?:do|have) we (?:spend|spent) (?:the )?most time /.test(said)) return { list: true };
  return null;
}

/**
 * "Point the laser at the piano", "shine your laser on the clock", "point at the mirror with the laser" (AvatarX 0.4.105)
 * → { at: 'piano' }, or null. Needs the laser named, so "point at the door" stays a gesture.
 */
export function laserPointRequest(text) {
  const said = flatWords(text);
  if (!said.trim() || said.length > 300 || !/ (?:laser|beam|pointer) /.test(said)) return null;
  const m = / (?:point|aim|shine|put|turn) (?:the |your |that |this )?(?:laser|beam|laser pointer|pointer)? ?(?:pointer )?(?:at|on|onto|toward|towards) (?:the |that |this |a )?(.+?)(?: with (?:the |your )?(?:laser|beam|laser pointer|pointer))?(?: please| now| alice)* $/.exec(said);
  if (!m) return null;
  const at = m[1].replace(/ (?:with )?(?:the |your )?(?:laser|beam|laser pointer|pointer)$/, '').trim();
  return at && !/^(?:me|it|this|that|there|here)$/.test(at) ? { at } : null;
}

/**
 * Where the whole body turns for a move (AvatarX 0.4.139, `at` on a gesture; weapon moves keep it): "turn left and wave",
 * "shoot at the barrel", "dance facing the door", "face me and bow", "turn 90 degrees". → { at, rest } (rest: the words
 * left for the move itself), or null. A laser is laserPointRequest's; a question is not a move.
 */
export function facingRequest(text) {
  const said = flatWords(text);
  if (!said.trim() || said.length > 300 || / (?:laser|beam|pointer) /.test(said)) return null;
  if (/^ (?:what|which|where|who|why|how|is|are|does|do|did|can you see|could you see) /.test(said)) return null;
  const END = '(?= (?:and|then|while|with|for|please|now|alice|again) | $)';
  const THING = '(?:the |that |this |a |an |your |my )?([a-z0-9]+(?: [a-z0-9]+){0,2}?)';
  const tidy = (t) => ` ${t.replace(/\s+/g, ' ').trim().replace(/^(?:and|then) /, '').replace(/ (?:and|then)$/, '')} `;
  const vague = /^(?:me|us|it|this|that|there|here|you|him|her|them|something|anything)$/;
  let m;
  if ((m = new RegExp(` (?:turn(?:ing)?|face|facing|spin|pivot)(?: to(?: the| your)?)? (left|right)${END}`).exec(said))) return { at: m[1], rest: tidy(said.replace(m[0], ' ')) };
  if ((m = / (?:turn(?:ing)? around|turn(?:ing)? away|fac(?:e|ing) away)(?= |$)/.exec(said))) return { at: 'away', rest: tidy(said.replace(m[0], ' ')) };
  if ((m = / (?:turn|spin|rotate|pivot)(?: by)? (\d{1,3}) degrees(?= |$)/.exec(said))) return { at: m[1], rest: tidy(said.replace(m[0], ' ')) };
  if ((m = / (?:face|facing|turn(?:ing)? (?:to|toward|towards)|turn(?:ing)? back to) (?:me|us|the owner)(?= |$)/.exec(said))) return { at: 'owner', rest: tidy(said.replace(m[0], ' ')) };
  if ((m = new RegExp(` (?:face|facing|turn(?:ing)? (?:to|toward|towards)|toward|towards) ${THING}${END}`).exec(said)) && !vague.test(m[1])) return { at: m[1], rest: tidy(said.replace(m[0], ' ')) };
  // "Shoot at the barrel", "aim your rifle at the crate": the verb stays (it is the move), the target goes.
  if ((m = new RegExp(` (aim|aiming|shoot|shooting|fire|firing)((?: (?:your|the|my|that|this) [a-z0-9]+(?: [a-z0-9]+)?)?) at ${THING}${END}`).exec(said)) && !vague.test(m[3])) {
    return { at: m[3], rest: tidy(said.replace(m[0], ` ${m[1]}${m[2]} `)) };
  }
  // A shoot-out at the owner (Scrapyard Holdout, AvatarX 0.4.146 passes it on): "shoot at me", "aim your rifle at
  // me", "use the flamethrower on me", a bare "shoot me". The body turns to the owner; the verb stays.
  if ((m = / (aim|aiming|shoot|shooting|fire|firing|use|using)((?: (?:your|the|my|that|this) [a-z0-9]+(?: [a-z0-9]+)?)?) (?:at|on) (?:me|us|the owner)(?= |$)/.exec(said))
    || (m = / (shoot|shooting)()(?: at)? (?:me|us)(?= (?:and|then|with|now|please|alice|again) | $)/.exec(said))) {
    return { at: 'owner', rest: tidy(said.replace(m[0], ` ${m[1]}${m[2]} `)) };
  }
  // "Use the flamethrower on the barrel": a weapon used on a thing faces it.
  if ((m = new RegExp(` (use|using)((?: (?:your|the|my|that|this) [a-z0-9]+(?: [a-z0-9]+)?)) (?:on|at) ${THING}${END}`).exec(said)) && !vague.test(m[3])) {
    return { at: m[3], rest: tidy(said.replace(m[0], ` ${m[1]}${m[2]} `)) };
  }
  return null;
}

/**
 * "Start the game", "let's play scrapyard holdout", "end the game" on the owner's open AvatarX page (0.4.138,
 * POST /agent/v1/game/play) → { action: 'play' | 'end' }, or null. A question about games is not a start.
 */
export function gameRequest(text) {
  const said = flatWords(text);
  if (!said.trim() || said.length > 200) return null;
  if (/^ (?:what|which|where|who|why|how|is|are|does|do|did|can you tell|tell me|show me the) /.test(said) || / leaderboard | score /.test(said)) return null;
  const GAME = '(?:the |a |a new |another |our |that )?(?:game|round|match|scrapyard holdout|holdout|scrapyard)';
  if (new RegExp(` (?:end|stop|quit|finish|exit|close|leave) ${GAME}(?= |$)`).test(said)) return { action: 'end' };
  if (new RegExp(` (?:start|play|begin|launch|run|kick off|fire up)(?: up)? ${GAME}(?= |$)`).test(said) || / (?:let s|lets) play(?: a game)?(?: now)? $/.test(said)
    // The game's name alone, as an order: "Scrapyard Holdout, now." (owner, 4784 #515).
    || /^ (?:scrapyard holdout|holdout)(?: now| please| time)*(?: alice)? $/.test(said)) return { action: 'play' };
  return null;
}

/**
 * Walk to the owner (AvatarX 0.4.169, 4784 #564) or to his side (0.4.182, #592). → the mark AvatarX takes:
 * "come here", "come over here", "come to me", "come closer", "get over here" → 'come here' (a metre in front of him);
 * "stand beside me", "come stand next to me" → 'beside me' (the side nearer the body); "stand on my left" → 'on my left';
 * "go to my right" → 'on my right'; else null. Not "come here often", "how did you come here", "come to me with the
 * report" (an errand), or a question about coming.
 */
export function comeHereRequest(text) {
  const said = flatWords(text).replace(/ (?:alice|please|now|right now|for me|quick|quickly|babe|again) /g, ' ').replace(/ (?:alice|please|now|right now|for me|quick|quickly|babe|again) /g, ' ');
  if (said.length > 80) return null;
  if (/ (?:how|why|when|did|does|do you|often|from|with the|with my|with your|with that|with this) /.test(said)) return null;
  const lead = '^ (?:(?:can|could|would|will) you |hey |ok |okay |just )?(?:(?:come|go|get|walk|move) (?:and |over and |over )?)?';
  const side = new RegExp(`${lead}(?:stand|be|stay|sit|get|come|go|walk|move)? ?(?:on|to|at) my (left|right)(?: side| hand side)? $`).exec(said);
  if (side) return `on my ${side[1]}`;
  if (new RegExp(`${lead}(?:stand|be|stay|get|come|walk|move) (?:beside|next to|by|alongside|with) me $`).test(said)) return 'beside me';
  if (/^ (?:(?:can|could|would|will) you |hey |ok |okay |just )?(?:come (?:here|over|over here|to me|closer|close|back to me)|get over here|walk (?:over )?(?:here|to me)) $/.test(said)) return 'come here';
  return null;
}

/**
 * Staying at the owner's side in VR (AvatarX 0.4.245, PATCH /agent/v1/state { stay_by_side }, 4784 #755). A standing
 * setting, not one walk: "stay by my side", "follow me" → { on: true }; "you can walk freely", "stop following me",
 * "turn off stay by my side" → { on: false }; else null. A question about it is not an order.
 */
export function stayBySideRequest(text) {
  const tidy = / (?:alice|please|now|right now|for me|okay|ok|hey|from now on|always|just) /g;
  const said = flatWords(text).replace(tidy, ' ').replace(tidy, ' ');
  if (said.length > 80) return null;
  // Talk about the words (a song, something somebody said) is not an order.
  if (/ (?:said|says|say|sang|sings|song|lyrics?|called|titled|means?|mode do) /.test(said)) return null;
  if (/^ (?:how|why|when|what|which|who|is|are|was|were|did|does|do you|will you|would you|can i|should) /.test(said)) return null;
  if (/ (?:turn|switch|shut) (?:the )?(?:stay by my side|follow me|following)(?: mode)? off | (?:turn|switch|shut) off (?:the )?(?:stay by my side|follow me|following)(?: mode)? | stay by my side(?: mode)? off /.test(said)) return { on: false };
  if (/ you (?:can|may|are free to|re free to) (?:walk|roam|wander|move|go|walk around|roam around|wander around|move around) (?:freely|free|around|wherever|anywhere|on your own|where you (?:like|want|please)|as you (?:like|want|please)) | (?:walk|roam|wander|move)(?: around)? (?:freely|free) | (?:go|feel free to) (?:roam|wander) /.test(said)) return { on: false };
  if (/ (?:stop|quit|no need to keep|you can stop|don t keep|do not keep|don t|do not) (?:following me|staying (?:by|at|on) my side|stay (?:by|at|on) my side|sticking (?:by|to) my side|tailing me|trailing me) | no more following /.test(said)) return { on: false };
  if (/ (?:turn|switch) (?:the )?(?:stay by my side|follow me|following)(?: mode)? on | (?:turn|switch) on (?:the )?(?:stay by my side|follow me|following)(?: mode)? | stay by my side(?: mode)? on /.test(said)) return { on: true };
  if (/ (?:stay|keep|stick|remain|walk|be) (?:right |close )?(?:by|at|on|to) my side | stay (?:right |close )?(?:beside|next to|close to|near) me | (?:follow|keep following|tail|trail) me(?: around| everywhere| wherever i go| where i go)? $| keep (?:following|up with) me (?:around|everywhere|wherever i go) /.test(said)) return { on: true };
  return null;
}

/**
 * "Where am I?", "how far am I from you?" in VR (AvatarX 0.4.245 owner_at, 4784 #756): true when the words ask where
 * the owner stands. Answered only while he is in VR; otherwise the question is an ordinary one.
 */
export function whereAmIRequest(text) {
  const said = flatWords(text).replace(/ (?:alice|please|right now|now|exactly|currently) /g, ' ');
  if (said.length > 90) return false;
  return / where am i (?:standing |at |in here |in the room |in vr )?$| (?:do you know|can you (?:see|tell)|tell me) where i am (?:standing |at )?$| where do you (?:think|see) i am | what (?:is|s) my (?:position|location) (?:in (?:here|the room|vr) )?$| how far (?:away )?(?:am i|are you) from (?:you|me) | how far (?:apart|away) are we /.test(said);
}

export const VR_SIZES = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
/**
 * The body's size in VR (AvatarX 0.4.199, POST /agent/v1/vr-size, 4784 #619): times the owner's own height.
 * "make yourself bigger" / "smaller" → { step: 1 | -1 }; "normal size", "life size", "make your size 1x" → { size: 1 };
 * "make yourself twice as big", "1.5x", "half size" → { size } (the nearest step); else null.
 */
export function sizeRequest(text) {
  const said = flatWords(text).replace(/ (?:alice|please|now|right now|for me|a bit|a little|again) /g, ' ').replace(/ (?:alice|please|now|right now|for me|a bit|a little|again) /g, ' ');
  if (said.length > 90 || / (?:font|text|window|screen|watch|menu|image|picture|photo|file|room|map|world) /.test(said)) return null;
  if (!/ (?:you|yourself|your|size|scale) /.test(said)) return null;
  const nearest = (n) => VR_SIZES.reduce((b, v) => (Math.abs(v - n) < Math.abs(b - n) ? v : b), 1);
  if (/ (?:normal|regular|life|real|default|usual|human|my) size | (?:back to )?(?:normal|life size) $| size (?:1|one) ?x? | (?:1|one) ?x (?:size|scale)? /.test(said)) return { size: 1 };
  if (/ (?:twice|double) (?:as big|the size|size|your size) | 2 ?x | two times /.test(said)) return { size: 2 };
  if (/ (?:three times|triple|3 ?x) /.test(said)) return { size: 3 };
  if (/ half (?:size|as big|your size) | 0 ?5 ?x /.test(said)) return { size: 0.5 };
  const x = / (\d(?: \d+)?) ?(?:x|times) /.exec(said);
  if (x && / (?:make|set|scale|size|be|grow|shrink) /.test(said)) return { size: nearest(Number(x[1].replace(' ', '.'))) };
  if (/ (?:make|get|grow|go|be|scale) (?:yourself |your body |your size )?(?:bigger|larger|taller) | grow | (?:bigger|larger|taller) (?:size|body) /.test(said)) return { step: 1 };
  if (/ (?:make|get|go|be|scale) (?:yourself |your body |your size )?(?:smaller|shorter|tinier) | shrink /.test(said)) return { step: -1 };
  return null;
}

const COUNTS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, couple: 2, few: 3 };
/**
 * Enemies on AvatarX (0.4.171, 4784 #573). `npcs` = the page's [{ id, title }].
 * "spawn a zombie", "send in three patrol bots" → { spawn: id, n }; "spawn a dragon" (none here) → { missing: 'dragon' };
 * "spawn an enemy" → { spawn: 'any', n }; "turn on attack mode", "start the attack" → { attack: true };
 * "turn off attack mode", "call off the attack" → { attack: false }; "what enemies do you have" → { list: true };
 * "cover me", "combat mode", "shoot the zombies" → { fight: true } (0.4.175: arm the body; the page aims and fires); else null.
 */
export function npcRequest(text, npcs = []) {
  const said = flatWords(text).replace(/ (?:alice|please|now|right now|for me|quick|quickly) /g, ' ').replace(/ (?:alice|please|now|right now|for me|quick|quickly) /g, ' ');
  if (said.length > 160) return null;
  if (/ (?:what|which) (?:enemies|npcs|monsters|enemy types) | (?:what|which) (?:enemies|npcs|monsters) (?:can|do) you /.test(said)) return { list: true };
  // The fight log (AvatarX 0.4.182, GET /agent/v1/npcs/fight): asked before the question guard below.
  if (/ (?:how (?:did|was|is|s) (?:the |that |our )?(?:fight|battle|wave|attack|round)(?: go| going)?|fight (?:report|stats|score)|battle report|how many (?:did you |have you |kills|enemies|zombies|did we |have we )(?:kill|killed|get|got|left|still)?|how many (?:are |enemies |zombies |of them )?(?:left|still (?:up|standing|alive))|what s the (?:score|kill count)|kill count|who s winning|score so far) /.test(said)) return { report: true };
  if (/^ (?:how|why|when|what|is|are|was|did|does) /.test(said)) return null;
  // AvatarX 0.4.175: a body holding a gun with enemies about aims and fires on its own; these only arm it.
  if (/ cover me | (?:go into |switch to |enter )?combat mode(?! off) | help me fight | fight (?:with me|beside me|alongside me|them|the enemies|the zombies|the monsters|back) | defend me | (?:shoot|kill|take out|get) (?:the |those |these |all the |all those )?(?:enemies|zombies|monsters|npcs|bad guys|robots|bots|mutants|orcs|spiders) /.test(said)) return { fight: true };
  if (/ (?:turn|switch|shut|put) (?:the )?attack(?: mode)? off | (?:turn|switch|shut) off (?:the )?attack(?: mode)? | attack mode off | (?:stop|end|call off|cancel|quit) (?:the )?(?:attack|attack mode|waves?|enemies|npcs) | no more (?:enemies|waves|npcs) /.test(said)) return { attack: false };
  if (/ (?:turn|switch|put) (?:the )?attack(?: mode)? on | (?:turn|switch) on (?:the )?attack(?: mode)? | attack mode on | (?:start|begin|kick off) (?:the |an |a )?(?:attack|attack mode|waves?|enemy waves?|npc attack) | (?:send|bring) in (?:the )?(?:enemies|waves|npcs) /.test(said)) return { attack: true };
  const verb = / (?:spawn|summon|send in|bring in|bring out|throw in|drop in) /.exec(said);
  if (!verb) return null;
  const rest = said.slice(verb.index + verb[0].length - 1);
  const num = /^ (a|an|one|two|three|four|five|six|seven|eight|nine|ten|couple|few|\d+)(?: of)? /.exec(rest);
  const n = Math.max(1, Math.min(10, num ? (COUNTS[num[1]] || Number(num[1]) || 1) : 1));
  const names = (x) => [x.title, String(x.id || '').replace(/[-_]+/g, ' ')].map(t => flatWords(t).trim()).filter(Boolean);
  const hit = npcs.map(x => ({ x, len: Math.max(0, ...names(x).filter(nm => new RegExp(` ${nm}(?:s|es)? `).test(rest)).map(nm => nm.length)) }))
    .filter(h => h.len > 0).sort((a, b) => b.len - a.len)[0];
  if (hit) return { spawn: hit.x.id, n };
  if (/ (?:enemy|enemies|npc|npcs|monster|monsters|bad guy|bad guys|something|some) /.test(rest)) return { spawn: 'any', n };
  // "spawn a dragon" names one this page lacks; "send in the report" is not an enemy at all.
  if (!/ (?:spawn|summon) /.test(verb[0])) return null;
  const named = /^ (?:(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|couple|few|\d+)(?: of)? )?(?:the |some )?((?:[a-z0-9]+ ?){1,3}) $/.exec(rest.replace(/ (?:in front of me|here|in|over here) $/, ' '));
  return named ? { missing: named[1].trim().replace(/s$/, '') } : null;
}

export function spotRefineRequest(text) {
  const said = flatWords(text);
  if (!said.trim() || said.length > 400) return false;
  if (/^ (?:what|which|where|who|why|how|is|are|does|do|can) /.test(said) && !/ (?:refine|fix|clean|tidy|tidie|redo)\w* /.test(said)) return false;
  const fault = / (?:refine|refined|refining|fix|fixed|clean (?:it |this |that )?up|cleaned up|tidy|tidied|redo|redone|sloppy|messy|overlap\w*|clipping|clips|collid\w*|collision|floating|sinking|crooked|misaligned|out of place|in the wrong place) /;
  return fault.test(said) && / (?:this|that|here|it|there|these|those) /.test(said);
}

export function useRequest(text, things = [], { pointed = null } = {}) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 300 || !things.length) return null;
  // A thing's own name is not another medium: "record player" is not "record a video".
  const rest = things.reduce((t, x) => t.replace(new RegExp(String(x.label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' '), raw);
  if (ELSEWHERE.test(rest)) return null;
  const said = flatWords(raw);
  if (/ (?:stand|get|jump|hop) up | get (?:off|out of) (?:the|that|your) | stop (?:sitting|playing|using) | leave (?:the|that) (?:chair|seat|deck|turntable|mic) /.test(said)) return { mark: 'none' };
  if (/ (?:what|which) (?:can you|could you) (?:use|sit|play) | (?:can|could|do) you (?:see|like|think) /.test(said)) return null;
  // Going somewhere inside the room said any way (4784 #620: "go inside the farmhouse" reloaded the Farmhouse): "go into
  // the lab", "go down to the basement", "head over to the shed", "meet me in the kitchen", "go upstairs".
  const goes = / (?:go|walk|head|run|move|come|get|climb|wander) (?:back |over |down |up |out |right |on )?(?:to|into|inside|in|onto|towards?|inside of) | meet me (?:in|at|on|by|inside) | (?:go|walk|head|run|come|climb) (?:back )?(?:upstairs|downstairs|up the stairs|down the stairs) /.test(said);
  const plain = / (?:sit|sitting|seat|play|playing|use|using|go to|walk to|head to|get on|stand on|stand at|stand by|climb on|jump on|spin|sing at|take a seat|have a seat|lounge|relax|chill) /.test(said);
  const verb = goes || plain;
  // "Dance on the pole", "dance at the pole" (the club sets, 2026-12-04): a dance verb uses only a thing made for dancing.
  // Any other answer is not ours: "dance on the catwalk" (a dance mark AvatarX can't walk to yet) is still a dance.
  // Table things (the Night Train's newspaper and cup, 3910 #8228-#8231): "read the newspaper", "drink your coffee",
  // "pick up the cup". These verbs are everyday speech ("read me the news"), so they act only on a thing this room has,
  // never answer "there's no X here".
  // turn/push/pull/press: an escape room's dial, mirror, lever (adventure/1, desert-tomb).
  const HANDS = '(?:read|reading|drink|drinking|sip|sipping|pick up|pick (?:it|that|this|them) up|grab|hold|holding|take|eat|eating|open|look at|flip through|turn|rotate|push|pull|press)';
  if (!verb && new RegExp(` ${HANDS} `).test(said)) {
    const r = useRequest(raw.replace(/\bpick (it|that|this|them) up\b/gi, 'use $1').replace(new RegExp(`\\b${HANDS}\\b`, 'gi'), 'use'), things, { pointed });
    if (r?.mark && r.mark !== 'none') return r;
    if (!/ (?:dance|dancing|twirl|spin) /.test(said)) return null;
  }
  if (!verb) {
    if (!/ (?:dance|dancing|twirl|spin) /.test(said)) return null;
    const dancer = (t) => (t.verbs || []).some(v => v === 'dance' || v === 'pole');
    const r = useRequest(raw.replace(/\b(?:dance|dancing|twirl|spin)\b/gi, 'use'), things, { pointed });
    return r?.mark && r.mark !== 'none' && dancer(things.find(t => t.mark === r.mark) || {}) ? r : null;
  }
  if (pointed?.label && / (?:there|that|this|it|that one|this one|here) /.test(said)) {
    const at = thingNamed(pointed.label, things, pointed.about);
    if (at) return { mark: at.mark };
    if (!things.some(t => said.includes(flatWords(t.label)))) return { unusable: pointed.label };
  }
  // Else the thing sharing the MOST words: "the ringside center armchair" is center armchair 1, not left armchair 1,
  // which shares only "ringside"/"armchair" (2026-12-04). A tie keeps the room's order.
  // Words of 3 letters count too ("cup", "mug", "bar"), not the small ones every sentence has.
  // "room", "floor", "area" alone name nothing: "the power room" is not the living room (4784 #620).
  const SMALL = new Set(['the', 'and', 'for', 'you', 'your', 'its', 'one', 'two', 'with', 'from', 'that', 'this', 'room', 'rooms', 'floor', 'area', 'place', 'side', 'part', 'level']);
  const shared = (t) => [t.label, ...(t.aka || [])].map(l => flatWords(l).trim().split(' ').filter(w => (w.length >= 3 && !SMALL.has(w)) || /^\d+$/.test(w)).filter(w => said.includes(` ${w} `)).length).reduce((a, b) => Math.max(a, b), 0);
  const best = things.reduce((b, t) => { const n = shared(t); return n > b.n ? { t, n } : b; }, { t: null, n: 0 });
  const hit = things.find(t => said.includes(flatWords(t.label))) || best.t;
  if (hit) return { mark: hit.mark };
  // A thing named that this room lacks ("sit in the hot tub" in the Record Shop) is said so, not swapped for the stool.
  const named = / (?:in|on|at|by|to|into|onto) (?:the|a|an|that|this|your) ((?:[a-z0-9]+ ?){1,3}) $/.exec(said.replace(/ (?:please|now|for me|for a bit|for a while) /g, ' '));
  // Only the long-standing verbs say "there's no X here": "go out in the rain" is not a place in this room.
  if (named && plain) return { missing: named[1].trim() };
  // "sit down", "take a seat": the one thing here made for sitting.
  if (/ (?:sit|sit down|take a seat|have a seat) /.test(said)) {
    const seats = things.filter(t => t.verbs.includes('sit'));
    if (seats.length === 1) return { mark: seats[0].mark };
  }
  return null;
}

/**
 * What a message asks this body to do: { kind: 'named', label } | { kind: 'dance' } | { kind: 'another' } | { kind: 'again' }
 * | { kind: 'list' } | null, with `seconds` when a length was asked. `labels` are the moves it owns now, `recent` the last
 * move played here within a few minutes ({ label }), so "try another" and "again" mean something.
 */
export function moveRequest(text, { labels = [], recent = null } = {}) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 600 || ELSEWHERE.test(raw)) return null;
  const said = flatWords(raw);
  const seconds = secondsAsked(raw);
  const out = (o) => ({ ...o, ...(seconds ? { seconds } : {}) });
  if (/ (?:what|which|how many) (?:other |kind of |kinds of |sort of )?(?:dances?|moves|dance moves|animations) /.test(said) || / (?:list|name|tell me) (?:all )?(?:your|the|of your) (?:dances|moves|dance moves) /.test(said)
    || / what can you (?:dance|do as a dance) /.test(said)) return out({ kind: 'list' });
  if (/ do (?:you|i|we) (?:know|own|have|like) /.test(said) && !/ (?:can|could|please|show) /.test(said)) return null;
  const named = labels.map(l => ({ l, f: said.includes(flatWords(l)) ? flatWords(l) : spokenLabel(l) })).filter(x => x.f.trim().length > 2 && said.includes(x.f))
    // A one-word name is also an ordinary word ("jump", "wave"): only right after its verb. "Dance" is any dance.
    .filter(x => x.f.trim().includes(' ') ? new RegExp(` ${VERB} `).test(said) || said.replace(x.f, ' ').trim().split(' ').filter(Boolean).length <= 3
      : x.f.trim() !== 'dance' && (said === x.f || new RegExp(` (?:do|perform|show|play|try|hit|bust out|give) (?:me |us )?(?:a |an |the |your |that |some )?${x.f.trim()} `).test(said)))
    .sort((a, b) => b.f.length - a.f.length)[0];
  if (named) return out({ kind: 'named', label: named.l });
  if (recent && raw.length < 160) {
    if (/ (?:another|a different|something else|different|the next|next)(?: one| dance| move)? $/.test(said) || / (?:try|do|show me|play|give me|how about) (?:another|a different|something else|one more|a new)(?: one| dance| move)? /.test(said)) return out({ kind: 'another' });
    if (/ (?:again|one more time|once more|repeat (?:it|that)|keep (?:going|dancing|doing (?:it|that))|longer|don t stop) /.test(said)) return out({ kind: 'again', ...(seconds ? {} : {}) });
  }
  // "can you dance", "dance for me", "do a dance", "they want me to dance", "let's see you dance", "show me some dances".
  if (/ danc(?:e|es|ing) /.test(said) && (/^ (?:ok |okay |hey |please |now |so |well |and |alice |yes )*(?:dance|do|show|give|start|bust|perform|let me see|let s see|i want|i d like|i would like|keep)\b/.test(said)
    || / (?:can|could|will|would) (?:you|i|she|it) .*danc/.test(said) || / (?:wants?|asked|asks|asking|like) (?:me|you|her|it|for) .*danc/.test(said))) return out({ kind: 'dance' });
  return null;
}

/**
 * "Put the crown on", "wear the crown", "take the crown off", "take it off", "take everything off" (AvatarX 0.4.59 worn
 * props, POST /agent/v1/wear). props: the prop names AvatarX holds ("king_crown"); worn: the ones on now. Returns
 * { prop }, { prop, off: true }, { prop: 'none' } (all off), { missing: word } for a wear of nothing held, or null.
 */
export function wearRequest(text, props = [], worn = []) {
  const said = flatWords(text);
  const off = /\b(?:take|get|pull) (?:\S+ ){0,3}off\b|\btake off\b|\bremove\b/.test(said);
  // "put the crown on" ends on "on"; "put the book on the table" is a place, not a wear.
  const on = (/\b(?:wear|wearing|try on|put on)\b/.test(said) || /\bput (?:\S+ ){1,3}on (?:(?:please|now|again|for me) )*$/.test(said)) && !off;
  if (!on && !off) return null;
  const named = (list) => {
    const all = list.map(p => ({ p, w: flatWords(String(p).replace(/[_-]+/g, ' ')) }));
    const whole = all.filter(x => said.includes(x.w));
    if (whole.length) return whole.sort((a, b) => b.w.length - a.w.length)[0].p;
    // "the crown" names king_crown or queen_crown: one already worn first, else the first held.
    const part = all.filter(x => x.w.trim().split(' ').some(w => w.length > 2 && said.includes(` ${w} `)));
    return (part.find(x => worn.includes(x.p)) || part[0])?.p || null;
  };
  if (off) {
    if (/\b(?:everything|all|it all|all of it|them all)\b/.test(said)) return worn.length ? { prop: 'none' } : null;
    const p = named(worn.length ? worn : props);
    if (p) return { prop: p, off: true };
    return / (?:it|that|this) /.test(said) && worn.length === 1 ? { prop: worn[0], off: true } : null;
  }
  // "put on some music" / "put a dance on" name no prop: not a wear.
  const p = named(props);
  if (p) return { prop: p };
  const m = said.match(/\b(?:wear|try on|put on) (?:the|your|a|my|this|that) (\w+) /);
  return m && !['music', 'song', 'dance', 'show', 'movie', 'film', 'video'].includes(m[1]) ? { missing: m[1] } : null;
}

/**
 * "Pick up the newspaper", "grab the book", "drink your coffee", "put it down" (AvatarX 0.4.59 grabbables, POST
 * /agent/v1/grab). things: the room's grabbables [{ node, label, about }]. Returns { thing: node }, { thing: 'none' }, or null.
 */
/**
 * "Hand it back", "give the mug back", "toss it to me", "hand me the cocoa" (AvatarX 0.4.81 give): what to hand the
 * owner, by the name of something held, or '' for whatever is held. "Give me the weather" is not one: without "back" or
 * "to me", only a thing the body holds counts. → { give } or null.
 */
export function giveRequest(text, held = []) {
  const said = flatWords(text);
  if (!/ (?:give|hand|pass|toss|throw) /.test(said) || / give (?:it|that|this|them|me) (?:a|an|some|up|time|go|try|minute|second|break|chance|rest) /.test(said)) return null;
  const raw = held.map(h => String(h.thing || h));
  const names = raw.map(n => n.toLowerCase().replace(/[-_]+/g, ' '));
  // AvatarX's own name for it (cocoa_mug), found by a word of it ("the cocoa").
  const at = names.findIndex(n => n.split(' ').some(w => w.length > 2 && said.includes(` ${w} `)));
  const named = at >= 0 ? raw[at] : null;
  const back = / (?:give|hand|pass|toss|throw) (?:it|that|this|them|(?:the|your|my) [a-z]+(?: [a-z]+)?) (?:back|over|to me) | (?:give|hand|pass|toss|throw) (?:it|that|this|them) | back to me | (?:give|hand|pass|toss|throw) (?:me|it) back /.test(said);
  const toMe = / (?:give|hand|pass|toss|throw) me (?:the|your|that|this|my) /.test(said);
  if (back && (/ (?:back|over|to me) /.test(said) || names.length)) return { give: named || '' };
  if (toMe && named) return { give: named };
  return null;
}

export function grabRequest(text, things = [], { pointed = null } = {}) {
  if (!things.length) return null;
  const said = flatWords(text);
  if (/\b(?:put|set|leave|drop) (?:it|that|this|them|everything|(?:the|your) \w+(?: \w+)?) (?:down|back)\b|\b(?:put|set) (?:down|back) /.test(said)) return { thing: 'none' };
  if (!/\b(?:pick up|pick (?:it|that|this|them) up|grab|hold|holding|take|read|reading|drink|drinking|sip|sipping|flip through|look at)\b/.test(said)) return null;
  const words = (t) => flatWords(t).trim().split(' ').filter(w => w.length > 2 && !['the', 'and', 'with', 'from', 'that', 'this', 'your', 'its'].includes(w));
  const score = (t) => Math.max(...[t.label, t.node].map(l => words(l).filter(w => said.includes(` ${w} `)).length),
    // "drink your coffee" → the mug labelled "cup of coffee"; "read the paper" → the newspaper.
    /\b(?:drink|drinking|sip|sipping)\b/.test(said) && /\b(?:coffee|tea|drink|mug|cup)\b/.test(`${t.label} ${t.node}`) ? 1 : 0,
    / (?:the|your|a|that|this) paper /.test(said) && /newspaper/.test(`${t.label} ${t.node}`) ? 1 : 0);
  let best = null, top = 0;
  for (const t of things) { const s = score(t); if (s > top) { top = s; best = t; } }
  if (best) return { thing: best.node };
  if (pointed && / (?:it|that|this|them) /.test(said)) {
    const p = flatWords(pointed.label);
    const hit = things.find(t => flatWords(t.label) === p || flatWords(t.node) === p || p.includes(flatWords(t.label)));
    if (hit) return { thing: hit.node };
  }
  return null;
}

/**
 * "Put the scarab on the sarcophagus", "place it in the niche", "put it there" (pointing): a held thing set down at a room
 * thing. AvatarX 0.4.61 plays an escape room's place step when the agent uses the target's mark while holding the thing
 * (4784 #151). Returns { mark } of the target, or null. "Put me on the stage" moves the body, not a held thing: not this.
 */
export function putOnRequest(text, things = [], { pointed = null } = {}) {
  const said = flatWords(text);
  // "put it there" while pointing: the thing pointed at is the target.
  if (/ (?:put|place|set|drop) (?:it|that|this|them) (?:over )?(?:there|here) /.test(said)) {
    const r = pointed ? useRequest('use that', things, { pointed }) : null;
    return r?.mark && r.mark !== 'none' ? r : null;
  }
  const m = said.match(/ (?:put|place|set|lay|rest|drop) (?!me |yourself |us |myself |ourselves )(?:\S+ ){1,4}?(?:on top of|onto|on|into|inside|in) (.+?) $/);
  if (!m) return null;
  const target = m[1].replace(/^(?:the|a|an|your|my|that|this) /, '');
  if (/^(?:there|here|that|this|it)$/.test(target)) {
    const r = pointed ? useRequest('use that', things, { pointed }) : null;
    return r?.mark && r.mark !== 'none' ? r : null;
  }
  const r = useRequest(`use the ${target}`, things);
  return r?.mark && r.mark !== 'none' ? r : null;
}

/**
 * The camera's captures (AvatarX 0.4.62, 4784 #166/#169): "take a picture of us", "record a video", "send me the last
 * photo", "send me those two pictures", "delete that video", "how many photos did I take". Returns
 * { action: 'take'|'send'|'delete'|'list', kind: 'photo'|'clip'|null, count, seconds? }, or null.
 * "Send me a video of you dancing" is a new video, not a capture: "of you" without "you took" is left alone.
 */
export function captureRequest(text) {
  // "Show the agent" on a photo or video (AvatarX 0.4.64, 4784 #214) sends exactly: "Have a look at this photo|video
  // from the camera and tell me what you see: capture <id> (<name>)."
  const shown = String(text || '').match(/\b(?:look at|see) (?:this|that|the) (photo|video|picture|clip)\b.*?\bcapture ([A-Za-z0-9_-]{2,80})(?:\s*\(([^)]{0,120})\))?/i);
  if (shown) return { action: 'look', kind: /video|clip/i.test(shown[1]) ? 'clip' : 'photo', id: shown[2], name: shown[3] || null, count: 1 };
  // What the owner wrote or drew with the marker in VR (AvatarX 0.4.65, 4784 #218): "what did I write", "can you read
  // what I drew", "read my writing", "look at my drawing".
  const t = String(text || '').toLowerCase();
  if (!/\b(?:e-?mails?|messages?|texts?|notes?|posts?|docs?|documents?|letters?|essays?|code|songs?|yesterday|last (?:week|night|time)|earlier today)\b/.test(t)
    && /\b(?:what (?:did|have) i (?:just )?(?:write|written|draw|drawn|wrote|drew|scribble|scribbled)|(?:read|see|look at|check)\s+(?:what i (?:just )?(?:wrote|drew|wrote down|scribbled|have written|have drawn)|my (?:writing|drawing|handwriting|doodle|sketch|scribbles?|marker))|what(?:'s| is) (?:written|drawn) (?:here|there|on (?:the|this) (?:board|wall|air))|(?:read|see) the (?:marker|board|whiteboard))\b/.test(t)) {
    return { action: 'drawing', kind: 'photo', count: 1, write: /\b(?:writ|wrote|read|handwriting)/.test(t) };
  }
  const said = flatWords(text);
  // A selfie of the agent (AvatarX 0.4.74 still render, no page needed): "send me a selfie", "take a selfie in the
  // dining room", "a picture of yourself". Not the owner's ("my selfie", "put ... in the frame") and not one taken
  // with the camera ("the selfie you took").
  const self = said.match(/ (?:selfie|(?:picture|photo|pic|photograph|snapshot|portrait|headshot) of (?:you|yourself)) /);
  if (self && !/ (?:my|our|his|her) selfie | (?:put|hang|frame) | (?:you|i|we) (?:just )?took | video | clip | us /.test(said)) {
    const framing = / full (?:body|length) | head to toe | whole body /.test(said) ? 'full' : / waist up | half body /.test(said) ? 'waist' : / (?:headshot|close up|face) /.test(said) ? 'head' : 'portrait';
    const room = String(text || '').match(/\b(?:in|at|from) (?:the |your |my )?([a-z][a-z0-9' -]{2,40}?)(?:\s+(?:room|set))?\s*[.!?]?$/i)?.[1] || null;
    return { action: 'selfie', kind: 'photo', count: 1, framing, room: room && !/^(?:it|there|here|now|vr|telegram|chat)$/i.test(room) ? room.trim() : null };
  }
  const NOUN = '(?:pictures?|photos?|photographs?|pics?|snapshots?|shots?|selfies?|videos?|clips?|recordings?|captures?|movies?)';
  const kindOf = (s) => (/(?:video|clip|recording|movie|film)/.test(s) ? 'clip' : /(?:capture)/.test(s) ? null : 'photo');
  const WORD_N = { one: 1, two: 2, three: 3, four: 4, five: 5, both: 2, couple: 2 };
  const countOf = (s) => {
    if (/ (?:all|every|everything) /.test(s)) return 'all';
    const m = s.match(/ (\d+|one|two|three|four|five|both|couple) /);
    if (m) return WORD_N[m[1]] || Number(m[1]) || 1;
    // "those pictures", "the photos I took": every one meant (the sender caps how many go at once).
    return / (?:those|these|them) /.test(s) || new RegExp(` (?:pictures|photos|photographs|pics|snapshots|shots|selfies|videos|clips|recordings|captures|movies) `).test(s) ? 'all' : 1;
  };
  // Take: "take a picture (of us)", "snap a photo", "record a video", "film us".
  const take = said.match(/ (?:take|snap|grab|shoot) (?:us |me )?(?:a |an |another |one more )?(?:quick )?(picture|photo|pic|photograph|snapshot|selfie|video|clip) /)
    || said.match(/ (?:record|film|shoot) (?:a |an |another )?(video|clip|movie) | (film) (?:us|this|me) /);
  if (take && !/ (?:send|delete|remove) /.test(said)) {
    const kind = kindOf(take[1] || take[2]);
    // "Of us", "of the two of us", "with me": AvatarX 0.4.77 poses the agent beside the owner, his body in the frame.
    const us = / (?:of|with) (?:us|me and you|you and me|both of us|the two of us|me) | take us | film us /.test(said) || / us (?:a |an )?(?:picture|photo|pic|selfie|video) /.test(said);
    return { action: 'take', kind, count: 1, ...(us && kind === 'photo' ? { of: 'us' } : {}), ...(kind === 'clip' ? { seconds: secondsAsked(text) || null } : {}) };
  }
  const noun = said.match(new RegExp(` (${NOUN}) `));
  if (!noun) return null;
  // Never a capture: a video from the web (a link, a channel, an episode) or a standing order ("every morning at 7").
  // 2026-12-17: "every morning at 7am send me the latest episode video from <link>" was answered "no videos from the camera yet".
  if (/https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|tv|io|co)\b/i.test(String(text || ''))
    || / (?:episodes?|channels?|podcasts?|streams?|livestreams?|youtube|rumble|odysee|tiktok|twitter|instagram|online|website|internet) /.test(said)
    || / (?:every|each) (?:morning|day|night|evening|afternoon|week|weekday|hour|monday|tuesday|wednesday|thursday|friday|saturday|sunday) | daily | weekly | nightly /.test(said)) return null;
  // A capture is meant: the one(s) taken, the last, those, from VR/the camera; never "a video of you dancing".
  // The pointing word has to sit by the noun ("my last two videos"), not anywhere in the sentence ("send me the video so ... my viewing").
  const meant = new RegExp(` (?:that|those|these|the (?:last|latest|newest|most recent|first)|last|latest|newest|my|our) (?:[a-z0-9]+ ){0,2}${NOUN} `).test(said)
    || / (?:i|we|you) (?:just )?(?:took|shot|recorded|made|snapped) | (?:did|have) (?:i|we|you) (?:take|taken|shoot|shot|record|recorded) | do (?:i|we|you) have | (?:from|in|with) (?:the )?(?:vr|camera|headset) /.test(said)
    || new RegExp(` the (?:\\d+|two|three) ${NOUN} | the ${NOUN} $`).test(said);
  if (!meant || (/ of (?:you|yourself) /.test(said) && !/ (?:you|i|we) (?:just )?took /.test(said))) return null;
  const kind = kindOf(noun[1]);
  if (/ (?:send|text|share|forward) (?:me|it|them|those|that)?/.test(said) && / send | text | share | forward /.test(said)) return { action: 'send', kind, count: countOf(said) };
  if (/ (?:delete|remove|trash|discard|get rid of|erase) /.test(said)) return { action: 'delete', kind, count: countOf(said) };
  if (/ (?:how many|what|which|list|show me|do (?:i|we|you) have) /.test(said)) return { action: 'list', kind, count: 'all' };
  return null;
}

/**
 * "Switch back to the normal assistant avatar for Jo", "clear Jo's avatar", "stop using GLaDOS for Jo": the person whose
 * own avatar is to be dropped, so they see the assistant avatar like everyone else; null for anything else. Read from
 * the words: a model could take "assistant avatar" for the role and change what every contact sees.
 */
export function contactAvatarReset(text) {
  const t = String(text || '').trim().replace(/[\u2018\u2019]/g, "'").replace(/[\s.!?]+$/, '').replace(/[,\s]+(?:please|again|now|thanks)$/i, '')
    .replace(/^(?:(?:hey|ok|okay)[,\s]+)?(?:alice[,\s]+)?(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?/i, '');
  // Up to three words, never the possessive "'s" or "back".
  const WORD = "(?!back\\b)\\p{L}(?:[\\p{L}\\p{M}.-]|'(?!s\\b))*";
  const NAME = `(${WORD}(?:\\s+${WORD}){0,2}?)`;
  const BODY = '(?:avatar|model|look)';
  const forms = [
    `^(?:switch|change|go|set\\s+it|put\\s+it|turn\\s+it)\\s+back\\s+to\\s+(?:the\\s+|your\\s+|my\\s+)?(?:(?:normal|default|usual|regular|standard|assistant)\\s+)+${BODY}\\s+(?:for|with)\\s+${NAME}$`,
    `^(?:switch|change|set|put|move)\\s+${NAME}(?:'s\\s+${BODY})?\\s+(?:back\\s+)?to\\s+(?:the\\s+|your\\s+)?(?:(?:normal|default|usual|regular|standard|assistant)\\s+)+${BODY}$`,
    `^use\\s+(?:the\\s+|your\\s+)?(?:(?:normal|default|usual|regular|standard|assistant)\\s+)+${BODY}\\s+(?:for|with)\\s+${NAME}$`,
    `^(?:clear|reset|remove|delete|drop|undo)\\s+(?:the\\s+)?(?:(?:custom|special|own|personal)\\s+)*${BODY}\\s+(?:for|of)\\s+${NAME}$`,
    `^(?:clear|reset|remove|delete|drop|undo)\\s+${NAME}'s\\s+(?:(?:custom|special|own|personal)\\s+)*${BODY}$`,
    `^stop\\s+using\\s+(?:the\\s+|a\\s+)?[\\w .()-]{2,40}?\\s+(?:for|with)\\s+${NAME}$`
  ];
  for (const [i, f] of forms.entries()) {
    const who = new RegExp(f, 'iu').exec(t)?.[1];
    if (!who) continue;
    // "stop using X for Y" is about an avatar only when it says so.
    if (i === 5 && !new RegExp(`\\b${BODY}\\b`, 'i').test(t)) return null;
    return /^(?:me|myself|you|yourself|us|it|that|this|them|him|her|everyone|everybody|people|contacts|all|my|your|the|assistant|public|personal|videos?|telegram|textx|dialx|avatarx)\b/i.test(who) ? null : who;
  }
  return null;
}

/**
 * "Link my Bots & Borgs avatars" (AvatarX's button says it too), "connect yourself to my avatars", "send me the link to
 * approve my avatars": the tap-to-approve store link. Not "unlink", not a question about links, not an email given.
 */
export function linkAvatarsRequest(text) {
  const t = String(text || '').toLowerCase().replace(/&amp;/g, '&');
  if (/\bunlink|\bdisconnect|@|\b(?:which|what|how many|do you|are you|is it)\b/.test(t)) return false;
  return /\b(?:link|connect)\s+(?:me\s+(?:up\s+)?to\s+|(?:up\s+)?(?:to\s+)?)?(?:my|your(?:self)?(?:\s+to\s+my)?|you(?:\s+to\s+my)?)\s+(?:(?:bots?\s*(?:and|&|n)\s*borgs?|b\s*&\s*b|store)\s+)?(?:avatars?|models?|bodies|account)\b/.test(t)
    || /\b(?:send|give)\s+me\s+(?:the|a)\s+(?:link|qr(?:\s+code)?)\s+to\s+(?:approve|link)\s+(?:my|the)\s+(?:avatars?|models?|bodies)\b/.test(t);
}
