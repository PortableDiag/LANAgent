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
