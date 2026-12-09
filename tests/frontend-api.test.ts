import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../client/src/api.ts';

test('Tauri JSON mutation passes native object without stringify round trip', async () => {
  const previousWindow = (globalThis as { window?: unknown }).window;
  const calls: Array<{ command: string; args: unknown }> = [];
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {},
    __TAURI__: {
      core: {
        invoke: async (command: string, args: unknown) => {
          calls.push({ command, args });
          return { id: 7 };
        },
      },
    },
  };
  try {
    const body = { name: '原生对象', nested: { amount: 123 } };
    assert.deepEqual(await api.post('/projects', body), { id: 7 });
    assert.deepEqual(calls, [{ command: 'api_request', args: { method: 'POST', path: '/projects', body } }]);
  } finally {
    (globalThis as { window?: unknown }).window = previousWindow;
  }
});

test('Tauri mutation retains object identity even when JSON serialization would fail', async () => {
  const previousWindow = (globalThis as { window?: unknown }).window;
  let received: unknown;
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {},
    __TAURI__: {
      core: {
        invoke: async (_command: string, args: { body: unknown }) => {
          received = args.body;
          return { ok: true };
        },
      },
    },
  };
  try {
    const body = { toJSON: () => { throw new Error('must not stringify'); } };
    assert.deepEqual(await api.put('/projects/7', body), { ok: true });
    assert.equal(received, body);
  } finally {
    (globalThis as { window?: unknown }).window = previousWindow;
  }
});
