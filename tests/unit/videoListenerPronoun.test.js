import test from 'node:test';
import assert from 'node:assert/strict';
import { listenerDidIt, namePeople, videoPerspective } from '../../src/api/plugins/botsandborgs.js';

test('what the listener did is not claimed by the speaker', () => {
  const asked = "Send Jo a video message explaining he's completed the science testing and you hope he likes your normal avatar.";
  assert.equal(listenerDidIt('Hi Jo. I’ve completed the science testing, and I hope you like my normal avatar.', asked), "Hi Jo. You've completed the science testing, and I hope you like my normal avatar.");
  assert.equal(listenerDidIt('I have finally finished the course.', 'tell her she has finished the course'), "You've finally finished the course.");
  const right = "You've completed the science testing.";
  assert.equal(listenerDidIt(right, asked), right);
});

test('what the agent did stays the agent\'s', () => {
  const line = "I've finished the report.";
  assert.equal(listenerDidIt(line, "send Jo a video saying you've finished the report"), line);
  assert.equal(listenerDidIt(line, "say you've finished the report and she has finished the course"), line);
  assert.equal(listenerDidIt(line, 'send Jo a video saying hello'), line);
});

test('the listener is named in the rule only when there is one', () => {
  assert.match(videoPerspective('Bot', 'Pat', 'Jo'), /mean Jo, the person you are talking to/);
  assert.doesNotMatch(videoPerspective('Bot', 'Pat'), /person you are talking to/);
});

test('the people in the request are named for the model', () => {
  const n = (a) => namePeople(a, 'Jo', 'Robin');
  assert.equal(n("Send Jo a video message explaining he's completed the testing and you hope he likes your avatar."), 'Send Jo a video message explaining Jo has completed the testing and you hope Jo likes your avatar.');
  assert.equal(n("send Jo a video saying she's late and she'll be missed"), "send Jo a video saying Jo is late and Jo'll be missed");
  assert.equal(n("send Jo a video saying you've finished the report"), 'send Jo a video saying you (Robin) have finished the report');
  const sam = "send Jo a video saying Sam finished his exams and he's coming over tonight";
  assert.equal(n(sam), sam, 'he may be Sam');
  const ask = 'send Jo a video asking if you have finished the course';
  assert.equal(n(ask), ask, 'a question is put to Jo');
});

test('the owner\'s "I" is named too, except inside quotation marks', () => {
  assert.equal(namePeople("send Jo a video saying you've finished the report and I'll call tomorrow", 'Jo', 'Robin', 'Pat'), 'send Jo a video saying you (Robin) have finished the report and Pat will call tomorrow');
  const quoted = 'send Jo a video saying "I will be late"';
  assert.equal(namePeople(quoted, 'Jo', 'Robin', 'Pat'), quoted);
});
