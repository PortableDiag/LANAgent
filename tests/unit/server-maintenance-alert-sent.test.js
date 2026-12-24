import test from 'node:test';
import assert from 'node:assert/strict';
import * as mod from '../../src/services/subagents/ServerMaintenanceAgent.js';

const Agent = mod.ServerMaintenanceAgent || mod.default;
const withTelegram = (sendNotification) => {
  const a = Object.create(Agent.prototype);
  a.mainAgent = { interfaces: new Map(sendNotification ? [['telegram', { sendNotification }]] : []) };
  return a;
};

test('an alert counts as sent only when Telegram took it', async () => {
  assert.equal(await withTelegram(async () => true).sendTelegramAlert('disk'), true);
  assert.equal(await withTelegram(async () => false).sendTelegramAlert('disk'), false);
  assert.equal(await withTelegram(async () => { throw new Error('down'); }).sendTelegramAlert('disk'), false);
  assert.equal(await withTelegram(null).sendTelegramAlert('disk'), false);
});
