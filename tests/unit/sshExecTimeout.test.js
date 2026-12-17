import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import SSHPlugin from '../../src/api/plugins/ssh.js';

function fakeConn({ endAfterMs = null } = {}) {
  const stream = new EventEmitter();
  stream.stderr = new EventEmitter();
  stream.closed = false;
  stream.close = () => { stream.closed = true; };
  return {
    stream,
    exec(command, cb) {
      cb(null, stream);
      stream.emit('data', Buffer.from('partial'));
      if (endAfterMs !== null) setTimeout(() => stream.emit('close', 0, null), endAfterMs);
    }
  };
}

function pluginWith(conn) {
  const plugin = Object.create(SSHPlugin.prototype);
  plugin.activeConnections = new Map([['c1', conn]]);
  return plugin;
}

describe('ssh plugin executeCommand timeout', () => {
  it('stops a command that outlives its timeout and keeps what it printed', async () => {
    const conn = fakeConn();
    const r = await pluginWith(conn).executeCommand('c1', 'sleep 999', 0.05);
    assert.equal(r.success, false);
    assert.match(r.error, /timed out/);
    assert.equal(r.data.timedOut, true);
    assert.equal(r.data.stdout, 'partial');
    assert.equal(conn.stream.closed, true);
  });

  it('answers normally when the command ends in time', async () => {
    const conn = fakeConn({ endAfterMs: 5 });
    const r = await pluginWith(conn).executeCommand('c1', 'true', 1);
    assert.equal(r.success, true);
    assert.equal(r.data.exitCode, 0);
    assert.equal(conn.stream.closed, false);
  });

  it('sets no timer without a timeout', async () => {
    const conn = fakeConn({ endAfterMs: 5 });
    const r = await pluginWith(conn).executeCommand('c1', 'true');
    assert.equal(r.success, true);
  });
});
