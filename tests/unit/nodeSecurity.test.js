import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unpatchedNodeWarning, isDebuggerEnabled, debuggerWarning } from '../../src/utils/nodeSecurity.js';

test('end-of-life and unpatched Node.js versions are flagged; patched ones are not', () => {
  for (const v of ['v20.20.2', 'v18.20.0', 'v25.1.0', 'v23.11.0']) assert.match(unpatchedNodeWarning(v), /end-of-life/, v);
  for (const v of ['v22.17.1', 'v24.12.0', 'v24.22.0', 'v26.12.0']) assert.match(unpatchedNodeWarning(v), /predates the 2026-10-21 security release/, v);
  for (const v of ['v22.23.4', 'v24.22.1', 'v24.23.0', 'v26.12.1', 'v26.13.0']) assert.equal(unpatchedNodeWarning(v), null, v);
});

test('isDebuggerEnabled: a live inspector url, inspect flags, or NODE_OPTIONS flags', () => {
  const off = { url: () => undefined, execArgv: [], nodeOptions: '' };
  assert.equal(isDebuggerEnabled(off), false);
  assert.equal(isDebuggerEnabled({ ...off, url: () => 'ws://127.0.0.1:9229/x' }), true, 'opened at runtime');
  for (const f of ['--inspect', '--inspect-brk', '--inspect=0.0.0.0:9229', '--inspect-brk=9229', '--inspect-wait']) {
    assert.equal(isDebuggerEnabled({ ...off, execArgv: [f] }), true, f);
  }
  assert.equal(isDebuggerEnabled({ ...off, nodeOptions: '--max-old-space-size=4096 --inspect' }), true, 'NODE_OPTIONS');
  for (const f of ['--no-inspect', '--inspect-port=9229', '--max-old-space-size=4096']) {
    assert.equal(isDebuggerEnabled({ ...off, execArgv: [f] }), false, f);
  }
});

test('debuggerWarning names the inspector address, null when off', () => {
  assert.equal(debuggerWarning({ url: () => undefined, execArgv: [], nodeOptions: '' }), null);
  assert.match(debuggerWarning({ url: () => 'ws://0.0.0.0:9229/x', execArgv: [], nodeOptions: '' }), /inspector is enabled \(ws:\/\/0\.0\.0\.0:9229\/x\)/);
});

test('this test process has no inspector', () => {
  assert.equal(isDebuggerEnabled(), false);
});
