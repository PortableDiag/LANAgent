/**
 * A reply written with no tools that reads as if work was done. On 2026-12-17 a plain answer said "I'm setting up that
 * 7am job" (nothing was set up), and on 2026-12-18 one "ran" crontab -l in a code block and described output it made up.
 *
 * pretendsWork(text) is true for a reply that (a) claims an action in the first person as done or under way, or
 * (b) narrates running commands. Explaining how to do something ("you can run `crontab -l`") is not pretending.
 */
const CLAIMS = /\bI(?:'m| am|'ve| have| just|'ve just| have just)\s+(?:now\s+|already\s+|just\s+)?(?:setting (?:that |it |this )?up|set (?:that |it |this )?up|schedul(?:ed|ing)|download(?:ed|ing)|creat(?:ed|ing)|configur(?:ed|ing)|install(?:ed|ing)|start(?:ed|ing) (?:the|a|that|your)|sav(?:ed|ing) (?:the|a|that|your)|sen(?:t|ding) (?:it|that|the|you)|fix(?:ed|ing) (?:it|that|this))\b/i;
const NARRATES = /\b(?:let me|i'?ll|i will|let'?s|i'?m going to|first,? (?:let'?s|i'?ll))\s+(?:check|look|run|see|find|track|search|list|pull|inspect|grab|query)\b/i;
const SHELL_BLOCK = /```(?:bash|sh|shell|zsh|console)?\s*\n?\s*(?:\$ |sudo |crontab|ls |cat |grep |systemctl|journalctl|tail |find |ps |df |docker |pm2 |curl )/i;
const MADE_UP_OUTPUT = /\b(?:looking at|from|based on) the (?:output|crontab|logs?|results?)\b|\bit returned\b|\bthe output shows\b/i;

export function pretendsWork(text) {
  const t = String(text || '');
  if (!t.trim()) return false;
  if (CLAIMS.test(t)) return true;
  return SHELL_BLOCK.test(t) && (NARRATES.test(t) || MADE_UP_OUTPUT.test(t));
}

/** Added to the prompt of every reply that is written without tools. */
export const WORDS_ONLY_RULE =
  'THIS REPLY IS WORDS ONLY. No tool, command or job runs while you write it, and none ran unless the conversation above shows its result. ' +
  'So: never say you are doing, have done, set up, scheduled, started, downloaded, sent, saved or fixed anything in this reply; ' +
  'never write a command as if you were running it; never describe output, files, logs or a schedule you have not been shown. ' +
  'If you are asked about something you said you would do and no result of it is shown above or below, say plainly that it was NOT done, ' +
  'without excuses, and say what you can do about it now. If you are asked to do something, say you have not done it yet and what the owner can ask for.';
