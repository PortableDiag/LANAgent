import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import sshRouter from '../../src/interfaces/web/ssh.js';

function getRouteHandler(router, method, path) {
  for (const layer of router.stack) {
    if (layer.route && layer.route.path === path && layer.route.methods[method]) {
      const handlers = layer.route.stack;
      return handlers[handlers.length - 1].handle;
    }
  }
  return null;
}

describe('GET /api/connections/:id', () => {
  let handler;
  before(() => {
    handler = getRouteHandler(sshRouter, 'get', '/api/connections/:id');
    if (!handler) throw new Error('Route handler not found');
  });

  it('should return connection details when found', async () => {
    // The shape listConnections() returns: no password or key, only has* flags.
    const connection = { id: 'conn1', name: 'test', host: 'localhost', hasPassword: true, hasPrivateKey: false };
    const calls = [];
    const req = {
      params: { id: 'conn1' },
      app: {
        locals: {
          agent: {
            apiManager: {
              executeAPI: async (plugin, method, params) => {
                calls.push(params);
                return { success: true, data: [{ id: 'other', name: 'x', host: 'h' }, connection] };
              }
            }
          }
        }
      }
    };
    let resStatus = 200;
    let resJson;
    const res = {
      status: (code) => { resStatus = code; return res; },
      json: (data) => { resJson = data; return res; }
    };

    await handler(req, res);

    assert.equal(resStatus, 200);
    assert.deepEqual(resJson, { success: true, data: connection });
    assert.deepEqual(calls, [{ action: 'list-connections' }]);
  });

  it('should return 404 when connection not found', async () => {
    const req = {
      params: { id: 'missing' },
      app: {
        locals: {
          agent: {
            apiManager: {
              executeAPI: async () => ({ success: true, data: [{ id: 'conn1', name: 'x', host: 'h' }] })
            }
          }
        }
      }
    };
    let resStatus = 200;
    let resJson;
    const res = {
      status: (code) => { resStatus = code; return res; },
      json: (data) => { resJson = data; return res; }
    };

    await handler(req, res);

    assert.equal(resStatus, 404);
    assert.deepEqual(resJson, { success: false, error: 'Connection not found' });
  });

  it('should return 500 on unexpected error', async () => {
    const req = {
      params: { id: 'err' },
      app: {
        locals: {
          agent: {
            apiManager: {
              executeAPI: async () => { throw new Error('Boom'); }
            }
          }
        }
      }
    };
    let resStatus = 200;
    let resJson;
    const res = {
      status: (code) => { resStatus = code; return res; },
      json: (data) => { resJson = data; return res; }
    };

    await handler(req, res);

    assert.equal(resStatus, 500);
    assert.equal(resJson.success, false);
    assert.ok(resJson.error.includes('Failed to get SSH connection'));
  });
});

describe('POST /api/connections/:id/execute', () => {
  let handler;
  before(() => {
    handler = getRouteHandler(sshRouter, 'post', '/api/connections/:id/execute');
    if (!handler) throw new Error('Route handler not found');
  });

  it('should pass timeout to executeAPI when provided', async () => {
    const calls = [];
    const req = {
      params: { id: 'conn1' },
      body: { command: 'ls', timeout: 10 },
      app: {
        locals: {
          agent: {
            apiManager: {
              executeAPI: async (plugin, method, params) => {
                calls.push(params);
                return { success: true, data: 'output' };
              }
            }
          }
        }
      }
    };
    let resStatus = 200;
    let resJson;
    const res = {
      status: (code) => { resStatus = code; return res; },
      json: (data) => { resJson = data; return res; }
    };

    await handler(req, res);

    assert.equal(resStatus, 200);
    assert.deepEqual(resJson, { success: true, data: 'output' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, 'execute');
    assert.equal(calls[0].connectionId, 'conn1');
    assert.equal(calls[0].command, 'ls');
    assert.equal(calls[0].timeout, 10);
  });

  it('should send no timeout when not provided', async () => {
    const calls = [];
    const req = {
      params: { id: 'conn1' },
      body: { command: 'ls' },
      app: {
        locals: {
          agent: {
            apiManager: {
              executeAPI: async (plugin, method, params) => {
                calls.push(params);
                return { success: true };
              }
            }
          }
        }
      }
    };
    let resStatus = 200;
    let resJson;
    const res = {
      status: (code) => { resStatus = code; return res; },
      json: (data) => { resJson = data; return res; }
    };

    await handler(req, res);

    assert.equal(resStatus, 200);
    assert.equal('timeout' in calls[0], false);
  });

  it('should send no timeout when invalid (negative)', async () => {
    const calls = [];
    const req = {
      params: { id: 'conn1' },
      body: { command: 'ls', timeout: -5 },
      app: {
        locals: {
          agent: {
            apiManager: {
              executeAPI: async (plugin, method, params) => {
                calls.push(params);
                return { success: true };
              }
            }
          }
        }
      }
    };
    let resStatus = 200;
    let resJson;
    const res = {
      status: (code) => { resStatus = code; return res; },
      json: (data) => { resJson = data; return res; }
    };

    await handler(req, res);

    assert.equal(resStatus, 200);
    assert.equal('timeout' in calls[0], false);
  });

  it('should send no timeout when invalid (zero)', async () => {
    const calls = [];
    const req = {
      params: { id: 'conn1' },
      body: { command: 'ls', timeout: 0 },
      app: {
        locals: {
          agent: {
            apiManager: {
              executeAPI: async (plugin, method, params) => {
                calls.push(params);
                return { success: true };
              }
            }
          }
        }
      }
    };
    let resStatus = 200;
    let resJson;
    const res = {
      status: (code) => { resStatus = code; return res; },
      json: (data) => { resJson = data; return res; }
    };

    await handler(req, res);

    assert.equal(resStatus, 200);
    assert.equal('timeout' in calls[0], false);
  });

  it('should send no timeout when invalid (non-numeric)', async () => {
    const calls = [];
    const req = {
      params: { id: 'conn1' },
      body: { command: 'ls', timeout: 'abc' },
      app: {
        locals: {
          agent: {
            apiManager: {
              executeAPI: async (plugin, method, params) => {
                calls.push(params);
                return { success: true };
              }
            }
          }
        }
      }
    };
    let resStatus = 200;
    let resJson;
    const res = {
      status: (code) => { resStatus = code; return res; },
      json: (data) => { resJson = data; return res; }
    };

    await handler(req, res);

    assert.equal(resStatus, 200);
    assert.equal('timeout' in calls[0], false);
  });

  it('should return 500 on unexpected error', async () => {
    const req = {
      params: { id: 'conn1' },
      body: { command: 'ls' },
      app: {
        locals: {
          agent: {
            apiManager: {
              executeAPI: async () => { throw new Error('Boom'); }
            }
          }
        }
      }
    };
    let resStatus = 200;
    let resJson;
    const res = {
      status: (code) => { resStatus = code; return res; },
      json: (data) => { resJson = data; return res; }
    };

    await handler(req, res);

    assert.equal(resStatus, 500);
    assert.equal(resJson.success, false);
    assert.ok(resJson.error.includes('Failed to execute SSH command'));
  });
});
