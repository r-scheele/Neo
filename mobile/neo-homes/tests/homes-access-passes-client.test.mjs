import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';

// Keep native modules out of Node while exercising the real client methods.
const sharedCalls = [];
globalThis.__accessPassSharedFetch = async (path, init) => {
  sharedCalls.push({ path, init });
  return Response.json({ checkout: { id: 'checkout' }, offers: [], checkouts: [] });
};
const clientUrl = new URL('../src/features/homes/access-passes/client.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/lib/local-api') {
      return { url: 'data:text/javascript,export const apiFetch = globalThis.__accessPassSharedFetch;', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === clientUrl) {
      return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText };
    }
    return nextLoad(url, context);
  },
});
const { createAccessPassClient, AccessPassApiError } = await import(clientUrl);
delete process.env.EXPO_PUBLIC_HOMES_ACCESS_PASSES_API_URL;

test('all default operations use the shared signed-in transport', async () => {
  const client = createAccessPassClient();
  await client.overview();
  await client.history();
  assert.equal((await client.checkout('one/two')).id, 'checkout');
  await client.startCheckout('offer');
  await client.activate('one/two');
  assert.deepEqual(sharedCalls.map(({ path }) => path), [
    '/api/homes/access-passes/', '/api/homes/access-passes/history',
    '/api/homes/access-passes/checkouts/one%2Ftwo', '/api/homes/access-passes/checkouts',
    '/api/homes/access-passes/checkouts/one%2Ftwo/activate',
  ]);
  assert.equal(sharedCalls[3].init.method, 'POST');
  assert.deepEqual(JSON.parse(sharedCalls[3].init.body), { offerId: 'offer' });
  assert.equal(sharedCalls[4].init.method, 'POST');
});

test('an explicit preview endpoint and injected token remain supported', async () => {
  const calls = [];
  const client = createAccessPassClient({
    baseUrl: 'http://127.0.0.1:9097/',
    getToken: async () => 'test-token',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return Response.json({ checkout: { id: 'preview' } });
    },
  });
  assert.equal((await client.startCheckout('offer')).id, 'preview');
  assert.equal(calls[0].url, 'http://127.0.0.1:9097/api/homes/access-passes/checkouts');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-token');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
});

test('denied and non-JSON errors preserve the server status', async () => {
  for (const [response, message] of [
    [Response.json({ error: 'Not found' }, { status: 404 }), 'Not found'],
    [new Response('Unavailable', { status: 503 }), 'Request failed (503)'],
  ]) {
    const client = createAccessPassClient({ fetchImpl: async () => response });
    await assert.rejects(client.history(), (error) => {
      assert.ok(error instanceof AccessPassApiError);
      assert.equal(error.status, response.status);
      assert.equal(error.message, message);
      return true;
    });
  }
});
