import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contactAvatarReset } from '../../src/services/avatar/moveRequest.js';

test('whose avatar goes back to normal', () => {
  for (const [t, who] of [['switch back to the normal assistant avatar for Jo', 'Jo'], ['Alice, please switch back to your default avatar for Pat Smith.', 'Pat Smith'],
    ['use the assistant avatar for Jo', 'Jo'], ["clear Jo's avatar", 'Jo'], ['reset the avatar for Jo please', 'Jo'], ['can you switch Jo back to the normal avatar?', 'Jo'],
    ["change Jo’s avatar back to the assistant avatar", 'Jo'], ['stop using the GLaDOS avatar for Jo', 'Jo']]) assert.equal(contactAvatarReset(t), who, t);
});

test('nothing else', () => {
  for (const t of ['use the glados avatar for Jo', 'use racer blue as your assistant avatar', 'stop using a separate assistant avatar', 'switch back to your normal avatar',
    'use the assistant avatar for videos', 'use the assistant avatar for me', 'stop using emojis for Jo', 'which avatar does Jo see', 'switch back to the normal avatar for everyone', '']) assert.equal(contactAvatarReset(t), null, t);
});
