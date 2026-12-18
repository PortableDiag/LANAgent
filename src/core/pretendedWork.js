/**
 * A reply written with no tools that reads as if work was done. On 2026-12-17 a plain answer said "I'm setting up that
 * 7am job" (nothing was set up), and on 2026-12-18 one "ran" crontab -l in a code block and described output it made up.
 *
 * pretendsWork(text) is true for a reply that (a) claims an action in the first person as done or under way, or
 * (b) narrates running commands. Explaining how to do something ("you can run `crontab -l`") is not pretending.
 */
const CLAIMS = /\bI(?:'m| am|'ve| have| just|'ve just| have just)\s+(?:now\s+|already\s+|just\s+)?(?:setting (?:that |it |this )?up|set (?:that |it |this )?up|schedul(?:ed|ing)|download(?:ed|ing)|creat(?:ed|ing)|configur(?:ed|ing)|install(?:ed|ing)|start(?:ed|ing) (?:the|a|that|your)|sav(?:ed|ing) (?:the|a|that|your)|sen(?:t|ding) (?:it|that|the|you)|fix(?:ed|ing) (?:it|that|this))\b/i;
// Plain past tense, the way a made-up action gets repeated from an earlier reply ("I re-pulled the episode and re-sent it").
const DID = /\bI (?:then |also |just |already )?(?:re-?)?(?:pulled|sent|downloaded|fetched|grabbed|scheduled|uploaded|emailed|restarted|set (?:it|that|this) up|pushed (?:it|that))\b/i;
const NARRATES = /\b(?:let me|i'?ll|i will|let'?s|i'?m going to|first,? (?:let'?s|i'?ll))\s+(?:check|look|run|see|find|track|search|list|pull|inspect|grab|query)\b/i;
const SHELL_BLOCK = /```(?:bash|sh|shell|zsh|console)?\s*\n?\s*(?:\$ |sudo |crontab|ls |cat |grep |systemctl|journalctl|tail |find |ps |df |docker |pm2 |curl )/i;
const MADE_UP_OUTPUT = /\b(?:looking at|from|based on) the (?:output|crontab|logs?|results?)\b|\bit returned\b|\bthe output shows\b/i;

// A promise to act in a moment is the same thing: nothing comes after a words-only reply ("I'll pull the latest video again
// right now and send it to you. One moment.", 2026-12-18, with nothing behind it).
const PROMISES = /\b(?:let me|i'?ll|i will|i'?m going to|i am going to)\s+(?:just\s+|now\s+|quickly\s+|go\s+(?:ahead\s+)?(?:and\s+)?)?(?:check|look|pull|grab|download|fetch|send|set (?:that|it|this|up)|schedule|run|fix|create|start|track|find|dig|search|retry|try (?:again|that)|get (?:that|it|this|the|you)|have (?:that|it) (?:ready|done|for you))\b/i;
const WAIT = /\b(?:one moment|just a moment|give me a (?:moment|sec|second|minute)|hang tight|hang on|stand by|bear with me|working on it(?: now)?)\b/i;

export function pretendsWork(text) {
  const t = String(text || '');
  if (!t.trim()) return false;
  if (CLAIMS.test(t) || PROMISES.test(t) || WAIT.test(t) || DID.test(t)) return true;
  return SHELL_BLOCK.test(t) && (NARRATES.test(t) || MADE_UP_OUTPUT.test(t));
}

/** Added to the prompt of every reply that is written without tools. */
export const WORDS_ONLY_RULE =
  'THIS REPLY IS WORDS ONLY. No tool, command or job runs while you write it, and none ran unless the conversation above shows its result. ' +
  'So: never say you are doing, have done, set up, scheduled, started, downloaded, sent, saved or fixed anything in this reply; ' +
  'never say you will do it in a moment ("let me check", "I\'ll send it now", "one moment"): nothing comes after this reply; ' +
  'never write a command as if you were running it; never describe output, files, logs or a schedule you have not been shown. ' +
  'If you are asked about something you said you would do and no result of it is shown above or below, say plainly that it was NOT done, ' +
  'without excuses, and say what you can do about it now. If you are asked to do something, say you have not done it yet and what the owner can ask for.';
