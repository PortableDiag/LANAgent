import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  ReactionAck,
  REACTION_WORKING,
  REACTION_DONE,
  REACTION_FAILED,
  getWorkingEmoji,
  getDoneEmoji,
  getFailedEmoji,
  reactionsEnabled,
  shouldReact,
  startReactionAck,
} from '../../src/interfaces/telegram/reactionAck.js';
import { logger } from '../../src/utils/logger.js';

describe('ReactionAck.forMessage', () => {
  let originalDebug;

  before(() => {
    originalDebug = logger.debug;
    logger.debug = () => {};
  });

  after(() => {
    logger.debug = originalDebug;
  });

  it('should react to a specific message by chatId and messageId', async () => {
    const calls = [];
    const telegram = {
      setMessageReaction: (chatId, messageId, reactions) => {
        calls.push({ chatId, messageId, reactions });
        return Promise.resolve();
      }
    };
    const ack = ReactionAck.forMessage(telegram, 123, 456);
    assert.ok(ack instanceof ReactionAck);
    await ack.flush();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { chatId: 123, messageId: 456, reactions: [{ type: 'emoji', emoji: REACTION_WORKING }] });
    assert.deepEqual(ack.emojis, [REACTION_WORKING]);
    assert.equal(ack.settled, false);
  });

  it('should chain ok reaction after working', async () => {
    const calls = [];
    const telegram = {
      setMessageReaction: (chatId, messageId, reactions) => {
        calls.push({ chatId, messageId, reactions });
        return Promise.resolve();
      }
    };
    const ack = ReactionAck.forMessage(telegram, 123, 456);
    ack.ok();
    await ack.flush();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].reactions, [{ type: 'emoji', emoji: REACTION_WORKING }]);
    assert.deepEqual(calls[1].reactions, [{ type: 'emoji', emoji: REACTION_DONE }]);
    assert.deepEqual(ack.emojis, [REACTION_WORKING, REACTION_DONE]);
    assert.equal(ack.settled, true);
  });

  it('should handle reaction failures gracefully', async () => {
    const calls = [];
    const telegram = {
      setMessageReaction: (chatId, messageId, reactions) => {
        calls.push({ chatId, messageId, reactions });
        if (reactions[0].emoji === REACTION_WORKING) {
          return Promise.reject(new Error('rate limit'));
        }
        return Promise.resolve();
      }
    };
    const ack = ReactionAck.forMessage(telegram, 123, 456);
    ack.ok();
    const outcome = await ack.flush();
    assert.equal(calls.length, 2);
    assert.deepEqual(outcome.attemptedEmojis, [REACTION_WORKING, REACTION_DONE]);
    assert.deepEqual(outcome.emojis, [REACTION_DONE]);
    assert.deepEqual(outcome.failedPhases, ['working']);
    assert.equal(outcome.settled, true);
  });

  it('should only settle once', async () => {
    const calls = [];
    const telegram = {
      setMessageReaction: (chatId, messageId, reactions) => {
        calls.push({ chatId, messageId, reactions });
        return Promise.resolve();
      }
    };
    const ack = ReactionAck.forMessage(telegram, 123, 456);
    ack.ok();
    ack.fail();
    await ack.flush();
    assert.equal(calls.length, 2);
    assert.deepEqual(ack.emojis, [REACTION_WORKING, REACTION_DONE]);
  });
});

describe('getWorkingEmoji', () => {
  it('should return default when env not set', () => {
    assert.equal(getWorkingEmoji({}), REACTION_WORKING);
  });

  it('should return env value when set', () => {
    assert.equal(getWorkingEmoji({ TELEGRAM_REACTION_WORKING: '🔥' }), '🔥');
  });
});

describe('getDoneEmoji', () => {
  it('should return default when env not set', () => {
    assert.equal(getDoneEmoji({}), REACTION_DONE);
  });

  it('should return env value when set', () => {
    assert.equal(getDoneEmoji({ TELEGRAM_REACTION_DONE: '✅' }), '✅');
  });
});

describe('getFailedEmoji', () => {
  it('should return default when env not set', () => {
    assert.equal(getFailedEmoji({}), REACTION_FAILED);
  });

  it('should return env value when set', () => {
    assert.equal(getFailedEmoji({ TELEGRAM_REACTION_FAILED: '❌' }), '❌');
  });
});

describe('reactionsEnabled', () => {
  it('should default to true', () => {
    assert.equal(reactionsEnabled({}), true);
  });

  it('should return false when TELEGRAM_REACTIONS is "false"', () => {
    assert.equal(reactionsEnabled({ TELEGRAM_REACTIONS: 'false' }), false);
  });

  it('should return false for "FALSE"', () => {
    assert.equal(reactionsEnabled({ TELEGRAM_REACTIONS: 'FALSE' }), false);
  });

  it('should return false for " false " (trimmed)', () => {
    assert.equal(reactionsEnabled({ TELEGRAM_REACTIONS: ' false ' }), false);
  });

  it('should return true for other values', () => {
    assert.equal(reactionsEnabled({ TELEGRAM_REACTIONS: 'true' }), true);
    assert.equal(reactionsEnabled({ TELEGRAM_REACTIONS: '1' }), true);
    assert.equal(reactionsEnabled({ TELEGRAM_REACTIONS: 'yes' }), true);
  });
});

describe('shouldReact', () => {
  it('should return false for missing ctx', () => {
    assert.equal(shouldReact(null), false);
    assert.equal(shouldReact(undefined), false);
  });

  it('should return false for callbackQuery', () => {
    assert.equal(shouldReact({ callbackQuery: {}, chat: { id: 1 }, message: { message_id: 1, text: 'hi' } }), false);
  });

  it('should return false for missing chat id', () => {
    assert.equal(shouldReact({ message: { message_id: 1, text: 'hi' } }), false);
  });

  it('should return false for missing message', () => {
    assert.equal(shouldReact({ chat: { id: 1 } }), false);
  });

  it('should return false for missing message_id', () => {
    assert.equal(shouldReact({ chat: { id: 1 }, message: { text: 'hi' } }), false);
  });

  it('should return false for bot message', () => {
    assert.equal(shouldReact({ chat: { id: 1 }, message: { message_id: 1, text: 'hi', from: { is_bot: true } } }), false);
  });

  it('should return false for message without text or voice', () => {
    assert.equal(shouldReact({ chat: { id: 1 }, message: { message_id: 1, from: {} } }), false);
  });

  it('should return true for text message', () => {
    assert.equal(shouldReact({ chat: { id: 1 }, message: { message_id: 1, text: 'hi', from: {} } }), true);
  });

  it('should return true for voice message', () => {
    assert.equal(shouldReact({ chat: { id: 1 }, message: { message_id: 1, voice: {}, from: {} } }), true);
  });
});

describe('startReactionAck', () => {
  let originalDebug;

  before(() => {
    originalDebug = logger.debug;
    logger.debug = () => {};
  });

  after(() => {
    logger.debug = originalDebug;
  });

  it('should return NoopAck when reactions disabled', async () => {
    const ack = startReactionAck(
      { chat: { id: 1 }, message: { message_id: 1, text: 'hi', from: {} } },
      { env: { TELEGRAM_REACTIONS: 'false' } }
    );
    assert.equal(typeof ack.ok, 'function');
    assert.equal(typeof ack.fail, 'function');
    assert.equal(typeof ack.flush, 'function');
    assert.equal(ack.settled, false);
    ack.ok();
    assert.equal(ack.settled, true);
    const outcome = await ack.flush();
    assert.deepEqual(outcome.emojis, []);
    assert.deepEqual(outcome.attemptedEmojis, []);
  });

  it('should return NoopAck when ctx is not a reactable message', () => {
    const ack = startReactionAck({ callbackQuery: {} }, { env: {} });
    assert.equal(ack.settled, false);
    assert.equal(typeof ack.ok, 'function');
  });

  it('should return NoopAck when telegram.setMessageReaction is missing', () => {
    const ctx = { chat: { id: 1 }, message: { message_id: 1, text: 'hi', from: {} }, telegram: {} };
    const ack = startReactionAck(ctx, { env: {} });
    assert.equal(ack.settled, false);
  });

  it('should return ReactionAck for valid message', async () => {
    const calls = [];
    const telegram = {
      setMessageReaction: (chatId, messageId, reactions) => {
        calls.push({ chatId, messageId, reactions });
        return Promise.resolve();
      }
    };
    const ctx = { chat: { id: 1 }, message: { message_id: 1, text: 'hi', from: {} }, telegram };
    const ack = startReactionAck(ctx, { env: {} });
    assert.ok(ack instanceof ReactionAck);
    await ack.flush();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].reactions, [{ type: 'emoji', emoji: REACTION_WORKING }]);
  });

  it('should use custom emojis from process.env', async () => {
    const originalWorking = process.env.TELEGRAM_REACTION_WORKING;
    const originalDone = process.env.TELEGRAM_REACTION_DONE;
    process.env.TELEGRAM_REACTION_WORKING = '🔥';
    process.env.TELEGRAM_REACTION_DONE = '✅';
    try {
      const calls = [];
      const telegram = {
        setMessageReaction: (chatId, messageId, reactions) => {
          calls.push({ chatId, messageId, reactions });
          return Promise.resolve();
        }
      };
      const ctx = { chat: { id: 1 }, message: { message_id: 1, text: 'hi', from: {} }, telegram };
      const ack = startReactionAck(ctx);
      ack.ok();
      await ack.flush();
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].reactions, [{ type: 'emoji', emoji: '🔥' }]);
      assert.deepEqual(calls[1].reactions, [{ type: 'emoji', emoji: '✅' }]);
    } finally {
      if (originalWorking === undefined) delete process.env.TELEGRAM_REACTION_WORKING;
      else process.env.TELEGRAM_REACTION_WORKING = originalWorking;
      if (originalDone === undefined) delete process.env.TELEGRAM_REACTION_DONE;
      else process.env.TELEGRAM_REACTION_DONE = originalDone;
    }
  });
});

describe('ReactionAck with custom emojis from environment', () => {
  it('should use custom working emoji from process.env', async () => {
    const original = process.env.TELEGRAM_REACTION_WORKING;
    process.env.TELEGRAM_REACTION_WORKING = '🔥';
    try {
      const calls = [];
      const telegram = {
        setMessageReaction: (chatId, messageId, reactions) => {
          calls.push(reactions);
          return Promise.resolve();
        }
      };
      const ack = new ReactionAck(telegram, 1, 1).start();
      await ack.flush();
      assert.deepEqual(calls[0], [{ type: 'emoji', emoji: '🔥' }]);
    } finally {
      if (original === undefined) delete process.env.TELEGRAM_REACTION_WORKING;
      else process.env.TELEGRAM_REACTION_WORKING = original;
    }
  });

  it('should use custom done emoji from process.env', async () => {
    const original = process.env.TELEGRAM_REACTION_DONE;
    process.env.TELEGRAM_REACTION_DONE = '✅';
    try {
      const calls = [];
      const telegram = {
        setMessageReaction: (chatId, messageId, reactions) => {
          calls.push(reactions);
          return Promise.resolve();
        }
      };
      const ack = new ReactionAck(telegram, 1, 1).start();
      ack.ok();
      await ack.flush();
      assert.deepEqual(calls[1], [{ type: 'emoji', emoji: '✅' }]);
    } finally {
      if (original === undefined) delete process.env.TELEGRAM_REACTION_DONE;
      else process.env.TELEGRAM_REACTION_DONE = original;
    }
  });

  it('should use custom failed emoji from process.env', async () => {
    const original = process.env.TELEGRAM_REACTION_FAILED;
    process.env.TELEGRAM_REACTION_FAILED = '❌';
    try {
      const calls = [];
      const telegram = {
        setMessageReaction: (chatId, messageId, reactions) => {
          calls.push(reactions);
          return Promise.resolve();
        }
      };
      const ack = new ReactionAck(telegram, 1, 1).start();
      ack.fail();
      await ack.flush();
      assert.deepEqual(calls[1], [{ type: 'emoji', emoji: '❌' }]);
    } finally {
      if (original === undefined) delete process.env.TELEGRAM_REACTION_FAILED;
      else process.env.TELEGRAM_REACTION_FAILED = original;
    }
  });
});
