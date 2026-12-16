import test from 'node:test';
import assert from 'node:assert/strict';
import { MetricsUpdaterService } from '../../src/services/metricsUpdater.js';

test('start is idempotent and does not register duplicate cron tasks', () => {
  const service = new MetricsUpdaterService();

  try {
    service.start();

    assert.equal(service.isRunning, true);
    assert.equal(service.scheduledTasks.size, 2);

    const tasks = [...service.scheduledTasks.values()];
    service.start();

    assert.equal(service.scheduledTasks.size, 2);
    assert.deepEqual([...service.scheduledTasks.values()], tasks);
  } finally {
    service.stop();
  }
});

test('stop pauses tasks and restart resumes the same handles', () => {
  const service = new MetricsUpdaterService();
  let scheduleCalls = 0;
  const events = [];

  service.scheduleUpdates = () => {
    scheduleCalls++;
    for (const name of ['current', 'previous']) {
      service.scheduledTasks.set(name, {
        start() { events.push(`start:${name}`); },
        stop() { events.push(`stop:${name}`); }
      });
    }
  };

  try {
    service.start();
    const firstTasks = [...service.scheduledTasks.values()];

    service.stop();

    assert.equal(service.isRunning, false);
    assert.deepEqual(events, ['stop:current', 'stop:previous']);
    // Handles are kept: node-cron 3 cannot destroy a task.
    assert.equal(service.scheduledTasks.size, 2);

    service.stop();
    assert.equal(events.length, 2, 'second stop is a no-op');

    service.restart();

    assert.equal(service.isRunning, true);
    assert.equal(scheduleCalls, 1, 'no new cron tasks are created');
    assert.deepEqual([...service.scheduledTasks.values()], firstTasks);
    assert.deepEqual(events.slice(2), ['start:current', 'start:previous']);
  } finally {
    service.stop();
  }
});

test('backfillMetrics resumes scheduling afterwards, even on error', async () => {
  const service = new MetricsUpdaterService();
  service.scheduleUpdates = () => {
    service.scheduledTasks.set('current', { start() {}, stop() {} });
  };
  service.start();
  try {
    // startDate after endDate: no days processed, nothing touches the DB.
    assert.equal(await service.backfillMetrics(new Date('2026-01-02'), new Date('2026-01-01')), 0);
    assert.equal(service.isRunning, true);
    // A null start date throws inside the try block.
    await assert.rejects(() => service.backfillMetrics(null, new Date('2026-01-01')));
    assert.equal(service.isRunning, true);
  } finally {
    service.stop();
  }
});

test('start resumes existing task handles without scheduling duplicates', () => {
  const service = new MetricsUpdaterService();
  let scheduleCalls = 0;
  let starts = 0;

  service.scheduleUpdates = () => {
    scheduleCalls++;
    service.scheduledTasks.set('current', {
      start() {
        starts++;
      },
      stop() {},
      destroy() {}
    });
  };

  try {
    service.start();
    service.isRunning = false;
    service.start();

    assert.equal(scheduleCalls, 1);
    assert.equal(starts, 1);
    assert.equal(service.scheduledTasks.size, 1);
  } finally {
    service.stop();
  }
});

// ── Missing-day backfill ──
import { MetricsUpdaterService as ReconcileService } from '../../src/services/metricsUpdater.js';
import ImprovementMetricsModel from '../../src/models/ImprovementMetrics.js';

test('reconcileMissingDays recalculates only the local days with no record', async () => {
  const origRange = ImprovementMetricsModel.getMetricsForRange;
  const origUpdate = ImprovementMetricsModel.updateMetrics;
  const day = (y, m, d) => new Date(y, m - 1, d); // local midnight, as stored
  const updated = [];
  ImprovementMetricsModel.getMetricsForRange = async () => [{ date: day(2026, 3, 1) }, { date: day(2026, 3, 3) }];
  ImprovementMetricsModel.updateMetrics = async (d) => { updated.push(d.getDate()); };
  try {
    const r = await new ReconcileService().reconcileMissingDays({ startDate: day(2026, 3, 1), endDate: day(2026, 3, 4) });
    assert.deepEqual(r.examinedDates, ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04']);
    assert.deepEqual(r.recalculatedDates, ['2026-03-02', '2026-03-04']);
    assert.deepEqual(updated, [2, 4]);
  } finally {
    ImprovementMetricsModel.getMetricsForRange = origRange;
    ImprovementMetricsModel.updateMetrics = origUpdate;
  }
});

test('a lookback of 0 turns the backfill off; a failing day is reported, not thrown', async () => {
  const origRange = ImprovementMetricsModel.getMetricsForRange;
  const origUpdate = ImprovementMetricsModel.updateMetrics;
  ImprovementMetricsModel.getMetricsForRange = async () => [];
  ImprovementMetricsModel.updateMetrics = async () => { throw new Error('db down'); };
  try {
    const off = await new ReconcileService({ reconcileLookbackDays: 0 }).reconcileMissingDays();
    assert.equal(off.examinedDates.length, 0);
    const r = await new ReconcileService().reconcileMissingDays({ lookbackDays: 2 });
    assert.equal(r.failures.length, 2);
    assert.equal(r.failures[0].error, 'db down');
  } finally {
    ImprovementMetricsModel.getMetricsForRange = origRange;
    ImprovementMetricsModel.updateMetrics = origUpdate;
  }
});
