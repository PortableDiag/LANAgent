/**
 * Repeating reminders: the repeat read from a request, the anchor day/time, and the next occurrence.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRepeat, repeatFromText, timeFromText, resolveAnchor, anchorOf, nextOccurrence, firstRun, describeRepeat } from '../../src/services/reminderRecurrence.js';

test('the repeat comes from the parameter or the sentence', () => {
  assert.equal(normalizeRepeat('Monthly'), 'monthly');
  assert.equal(normalizeRepeat('every week'), 'weekly');
  assert.equal(normalizeRepeat('soon'), null);
  assert.equal(repeatFromText('remind me monthly starting today to clean the vacuum bags'), 'monthly');
  assert.equal(repeatFromText('remind me every Friday to call mom'), 'weekly');
  assert.equal(repeatFromText('remind me to stretch in 20 minutes'), null);
});

test('times are read only when they are times', () => {
  assert.deepEqual(timeFromText('at 7pm'), { hour: 19, minute: 0 });
  assert.deepEqual(timeFromText('every day 9:30 am'), { hour: 9, minute: 30 });
  assert.equal(timeFromText('on the 15th of each month'), null);
  assert.equal(timeFromText('clean 2 vacuum bags'), null);
});

test('the anchor defaults to 9:00 today, or tomorrow when asked', () => {
  const now = new Date(2026, 9, 29, 10, 40);
  const a = resolveAnchor({ text: 'monthly starting today', now });
  assert.equal(a.getDate(), 29); assert.equal(a.getHours(), 9);
  assert.equal(resolveAnchor({ text: 'starting tomorrow at 8pm', now }).getDate(), 30);
});

test('a monthly reminder keeps its day, falling back to the last day of short months', () => {
  const anchor = anchorOf(new Date(2026, 0, 31, 9, 0));
  let d = new Date(2026, 0, 31, 10, 0);
  const days = [];
  for (let i = 0; i < 3; i++) { d = nextOccurrence(d, 'monthly', anchor); days.push(`${d.getMonth() + 1}/${d.getDate()}`); }
  assert.deepEqual(days, ['2/28', '3/31', '4/30']);
});

test('weekly, daily and yearly occurrences are strictly after the run', () => {
  const thu = new Date(2026, 9, 29, 19, 0);
  assert.equal(nextOccurrence(thu, 'weekly', anchorOf(thu)).getDate(), 5);
  assert.equal(nextOccurrence(thu, 'daily', anchorOf(thu)).getDate(), 30);
  const leap = anchorOf(new Date(2028, 1, 29, 9, 0));
  assert.equal(nextOccurrence(new Date(2028, 1, 29, 10), 'yearly', leap).getDate(), 28);
});

test('"starting today" after the anchor time sends the first one now, not next month', () => {
  const now = new Date(2026, 9, 29, 10, 40);
  const anchorAt = new Date(2026, 9, 29, 9, 0);
  assert.ok(firstRun(anchorAt, 'monthly', now) - now <= 60 * 1000);
  const later = new Date(2026, 9, 29, 18, 0);
  assert.equal(firstRun(later, 'monthly', now).getTime(), later.getTime());
});

test('weekday repeat type is recognized and skips weekends', () => {
  // normalizeRepeat accepts weekday variants
  assert.equal(normalizeRepeat('weekday'), 'weekday');
  assert.equal(normalizeRepeat('weekdays'), 'weekday');
  assert.equal(normalizeRepeat('every weekday'), 'weekday');

  // repeatFromText detects weekday phrases
  assert.equal(repeatFromText('remind me every weekday to stand up'), 'weekday');
  assert.equal(repeatFromText('remind me weekdays at 3pm'), 'weekday');
  assert.equal(repeatFromText('mon to fri'), 'weekday');
  assert.equal(repeatFromText('Monday to Friday'), 'weekday');

  const anchor = { hour: 9, minute: 0 };

  // Friday 10:00 → next weekday is Monday 9:00
  const fri = new Date(2026, 9, 30, 10, 0);
  const next = nextOccurrence(fri, 'weekday', anchor);
  assert.equal(next.getDay(), 1);
  assert.equal(next.getDate(), 2);
  assert.equal(next.getHours(), 9);

  // Saturday → Monday
  const sat = new Date(2026, 9, 31, 10, 0);
  const next2 = nextOccurrence(sat, 'weekday', anchor);
  assert.equal(next2.getDay(), 1);
  assert.equal(next2.getDate(), 2);

  // Sunday → Monday
  const sun = new Date(2026, 10, 1, 10, 0);
  const next3 = nextOccurrence(sun, 'weekday', anchor);
  assert.equal(next3.getDay(), 1);
  assert.equal(next3.getDate(), 2);

  // Monday before the anchor time → same Monday
  const mon = new Date(2026, 10, 2, 8, 0);
  const next4 = nextOccurrence(mon, 'weekday', anchor);
  assert.equal(next4.getDay(), 1);
  assert.equal(next4.getDate(), 2);
  assert.equal(next4.getHours(), 9);

  // Monday after the anchor time → Tuesday
  const monAfter = new Date(2026, 10, 2, 10, 0);
  const next5 = nextOccurrence(monAfter, 'weekday', anchor);
  assert.equal(next5.getDay(), 2);
  assert.equal(next5.getDate(), 3);

  // describeRepeat for weekday
  assert.equal(describeRepeat('weekday', anchor), 'every weekday at 9:00 AM');
});

test('"every monday to friday" is a weekday reminder, not a Monday one', () => {
  assert.equal(repeatFromText('remind me every monday to friday at 8am to log hours'), 'weekday');
  assert.equal(repeatFromText('remind me every monday to take the bins out'), 'weekly');
});

test('a weekday reminder set on a weekend first goes out on Monday', () => {
  // Saturday 2026-10-31, 10:40; the anchor is 9:00 that same Saturday (already past).
  const now = new Date(2026, 9, 31, 10, 40);
  const anchorAt = new Date(2026, 9, 31, 9, 0);
  const first = firstRun(anchorAt, 'weekday', now);
  assert.equal(first.getDay(), 1);
  assert.equal(first.getDate(), 2);
  assert.equal(first.getHours(), 9);
  // Saturday 8:00 with a 9:00 anchor later that day: still Monday, not Saturday 9:00.
  const early = firstRun(anchorAt, 'weekday', new Date(2026, 9, 31, 8, 0));
  assert.equal(early.getDay(), 1);
  // A weekday anchor earlier the same day still goes out at once.
  const wed = new Date(2026, 9, 28, 10, 40);
  assert.equal(firstRun(new Date(2026, 9, 28, 9, 0), 'weekday', wed).getTime(), wed.getTime() + 60000);
});
