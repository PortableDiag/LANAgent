import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageLinkRequest, pageLinkAnswer } from '../../src/services/avatar/avatarx.js';

test('asking for the page', () => {
  for (const t of ['send me your link', "What's your page link?", 'what’s your address?', 'what is your URL', 'Alice, give me your page address please',
    'can you send me your AvatarX link', 'your page link?', 'hey, send me the link to your page', 'how do I open your page?', 'can I have your link', 'where is your web page', 'your link again']) {
    assert.equal(pageLinkRequest(t), true, t);
  }
});

test('other links and addresses are not the page', () => {
  for (const t of ["what's your email address?", 'what is your wallet address', 'what is your IP address', 'send me your meeting link', 'give me the link', 'send me the download link',
    'send me your phone number', "send Pat your link", 'what is on your page', 'send me your link to that article', "what's Orbit's link", 'read your page https://example.com', 'send 5 to your address', 'your address is wrong', '']) {
    assert.equal(pageLinkRequest(t), false, t);
  }
});

test('the link is on a line by itself; none without a page others can open', () => {
  assert.deepEqual(pageLinkAnswer('https://agent.example:8795/').split('\n')[1], 'https://agent.example:8795');
  for (const u of ['', undefined, 'nonsense', 'https://localhost:8795', 'http://127.0.0.1:8795', 'javascript:alert(1)']) assert.equal(pageLinkAnswer(u ?? ''), null);
});
