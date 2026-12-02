// Plain light commands are read without a model, against the owner's real Govee device names (2026-11-09).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLightCommand } from '../../src/services/govee/lightCommand.js';
import { GoveeEnhancements } from '../../src/api/plugins/govee-enhancements.js';

const names = ['Master Toilet', 'TVBars', 'Living Room Left', 'Living Room Right', 'Kitchen Strip'];
const colors = Object.keys(GoveeEnhancements.colorNames);
const read = (s) => parseLightCommand(s, names, colors);

test('the sentences that failed on 2026-11-09 run at once', () => {
  assert.deepEqual(read("Alice change my Master Toilet light so it's bright white"), { device: 'Master Toilet', action: 'color', params: { device: 'Master Toilet', color: 'bright white' } });
  assert.equal(read('Alice change my Master Toilet light so the Master Toilet light is bright white.').device, 'Master Toilet');
});

test('on, off, colours, whites, brightness, kelvin', () => {
  assert.deepEqual(read('turn off the toilet light'), { device: 'Master Toilet', action: 'power', params: { device: 'Master Toilet', state: 'off' } });
  assert.equal(read('turn the toilet light on').params.state, 'on');
  assert.equal(read('make the toilet light red').params.color, 'red');
  assert.equal(read('set the kitchen strip to 30%').params.level, 30);
  assert.equal(read('set the toilet light to 4000k').params.kelvin, 4000);
  assert.equal(read('warm white in the master toilet').params.color, 'warm white');
  assert.equal(read('turn on the toilet light and make it blue').params.color, 'blue', 'a colour switches the light on first anyway');
  assert.equal(read('turn off all the lights').device, 'all');
});

test('anything unsure goes to the model', () => {
  assert.equal(read('make the toilet light red at night'), null, 'a schedule');
  assert.equal(read('is the toilet light on?'), null, 'a question');
  assert.equal(read('what colour is the toilet light'), null);
  assert.equal(read('make the living room left and living room right blue'), null, 'two devices');
  assert.equal(read('Still waiting, please retry'), null, 'no device');
  assert.equal(read('I cycled the power'), null);
  assert.equal(read('make the toilet light nice'), null, 'no setting');
  assert.equal(read('make the living room blue'), null, 'two devices match "living"');
});

// 2026-11-10: three asks for one light. Complaints repeat the last command; questions about it do not.
import { isLightComplaint } from '../../src/services/govee/lightCommand.js';
test('a complaint about the light repeats it; a question about it does not', () => {
  for (const yes of ["No, it didn't im sitting in the dark, fix the light", 'Make the damn like bright whole already', 'try again', 'still dark', 'it didnt work', 'hurry up', 'nothing happened'])
    assert.equal(isLightComplaint(yes), true, yes);
  for (const no of ['Why did I have to ask 3 times', 'I asked more than twice', 'Finally', 'Assume if I have to ask more than once, you\'ve failed', 'what lights do I have?'])
    assert.equal(isLightComplaint(no), false, no);
});

test('2026-11-11 follow-ups: pushes repeat, "prove it" reads back, an unnamed light is the one just used', async () => {
  const { isLightComplaint, isLightCheck, parseLightCommand } = await import('../../src/services/govee/lightCommand.js');
  for (const t of ['Do it now', 'Lies', 'NOW NOW', 'do it already!']) assert.equal(isLightComplaint(t), true, t);
  for (const t of ['PROVE IT', 'is it on?', 'did it work?']) assert.equal(isLightCheck(t), true, t);
  assert.equal(isLightCheck('prove the theorem'), false);
  const names = ['Master Toilet', 'TVBars', 'Wifi Thermometer', 'Kitchen Bar 1'];
  const r = parseLightCommand("I'm asking you for the second time to turn the fucking bathroom light on, Alice.", names, [], { recentDevice: 'Master Toilet' });
  assert.equal(r.device, 'Master Toilet');
  assert.equal(r.action, 'power');
  assert.equal(parseLightCommand('turn the kitchen bar light on', names, [], { recentDevice: 'Master Toilet' }).device, 'Kitchen Bar 1');
  assert.equal(parseLightCommand('turn the bathroom light on', names, []), null);
});

// 2026-11-25, 00:02 to 00:05: "a nice dim color" only dimmed, "pick a color other than White" found no light, and
// "a nice dim color other than White" set WHITE.
test('a colour ruled out is never set; one left to the agent is picked, dim with it, on the light just used', async () => {
  const { parseLightCommand, findSetting } = await import('../../src/services/govee/lightCommand.js');
  const names = ['Master Toilet', 'TVBars', 'Kitchen Bar 1'], colors = ['red', 'blue', 'white', 'amber', 'purple', 'pink', 'green', 'warm white'];
  const picked = (t, o) => parseLightCommand(t, names, colors, o);
  for (let i = 0; i < 30; i++) {
    const a = picked('Make the Master Toilet light a nice dim color other than White'); assert.equal(a.action, 'color'); assert.notEqual(a.params.color, 'white'); assert.ok(colors.includes(a.params.color)); assert.equal(a.params.alsoBrightness, 20);
    const b = picked('Pick a color other than White', { recentDevice: 'Master Toilet', recentColor: 'amber' }); assert.equal(b.device, 'Master Toilet'); assert.ok(!['white', 'amber'].includes(b.params.color));
    const c = picked('Make the Master Toilet light a nice dim color'); assert.equal(c.action, 'color'); assert.equal(c.params.alsoBrightness, 20);
    assert.ok(!['white', 'red', 'blue'].includes(picked('make the toilet light a color, not white or red or blue').params.color));
  }
  assert.equal(picked('Pick a color other than White'), null, 'no light was just used');
  assert.deepEqual(picked('make the toilet light a dim red').params, { device: 'Master Toilet', color: 'red', alsoBrightness: 20 });
  assert.deepEqual(picked('toilet light blue at 30%').params, { device: 'Master Toilet', color: 'blue', alsoBrightness: 30 });
  assert.deepEqual(picked('make the toilet light blue, not white').params, { device: 'Master Toilet', color: 'blue' });
  assert.deepEqual(findSetting('make it white', colors), { action: 'color', params: { color: 'white' } });
  assert.deepEqual(findSetting('dim the toilet light', colors), { action: 'brightness', params: { level: 20 } });
});

test('a question about light schedules is read from the schedules; anything else is not one', async () => {
  const { scheduleQuestion, schedulesInWords } = await import('../../src/services/govee/lightCommand.js');
  const names = ['Master Toilet', 'TVBars'];
  assert.deepEqual(scheduleQuestion('Do you have any schedules for that light?', names, 'Master Toilet'), { device: 'Master Toilet' });
  assert.deepEqual(scheduleQuestion('Is there a schedule for the toilet?', names), { device: 'Master Toilet' });
  assert.deepEqual(scheduleQuestion('what light schedules do I have', names), { device: null });
  for (const t of ['Every morning at 7am make the Master Toilet light bright White', 'delete the schedule for the toilet light', 'what is on my schedule today?', 'do you have any schedules for that?', 'cancel the light schedule', 'what meetings are scheduled?']) assert.equal(scheduleQuestion(t, names, 'Master Toilet'), null, t);
  assert.equal(schedulesInWords([{ deviceName: 'Master Toilet', action: 'color', settings: { color: 'bright white' }, when: 'every day at 7:00 AM' }], 'Master Toilet'), 'One schedule:\n- Master Toilet: set to bright white, every day at 7:00 AM');
  assert.equal(schedulesInWords([], 'Master Toilet'), 'There is no schedule for Master Toilet.');
});

test('toggle, warmer/cooler and spoken brightness fractions are read directly', () => {
  assert.deepEqual(read('toggle the Master Toilet light'), { device: 'Master Toilet', action: 'power', params: { device: 'Master Toilet', state: 'toggle' } });
  assert.deepEqual(read('make the Master Toilet light warmer'), { device: 'Master Toilet', action: 'color', params: { device: 'Master Toilet', color: 'warm white' } });
  assert.equal(read('make the kitchen strip cooler').params.color, 'cool white');
  assert.equal(read('set the kitchen strip to half').params.level, 50);
  assert.equal(read('kitchen strip half brightness').params.level, 50);
  assert.equal(read('set the kitchen strip to a quarter').params.level, 25);
  // A fraction that is not a level is not read as one; a relative step with no current level goes to the model.
  assert.equal(read('turn on half the kitchen strip').action, 'power');
  assert.equal(read('make the kitchen strip brighter'), null);
  // Existing readings are unchanged.
  assert.equal(read('set the kitchen strip to 30%').params.level, 30);
  assert.equal(read('turn off the kitchen strip').params.state, 'off');
});
