import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

test('inspection lists refetch on normal Back navigation and retain content on network failure', async () => {
  const state = [];
  let cursor = 0, focus, status = 'awaiting_confirmation', failed = false;
  const modules = {
    react: {
      useState(initial) { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }]; },
      useCallback: callback => callback,
    },
    'expo-router': { useFocusEffect: callback => { focus = callback; } },
    './client': { InspectionTrustError: Error },
    './provider': { useInspectionTrust: () => ({ listRequests: async () => { if (failed) throw new Error('offline'); return [{ id: 'own-request', status }]; } }) },
  };
  const exports = {};
  const compiled = ts.transpileModule(readFileSync('src/features/homes/inspection-trust/hooks.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  vm.runInNewContext(compiled, { exports, require: name => { assert.ok(modules[name], name); return modules[name]; }, AbortController });
  const render = () => { cursor = 0; return exports.useInspectionRequests(); };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  render(); assert.equal(typeof focus, 'function', 'the visible screen must reload when focused');
  let blur = focus(); await settle();
  assert.equal(render().data[0].status, 'awaiting_confirmation');
  blur(); status = 'confirmed';
  blur = focus(); await settle();
  assert.equal(render().data[0].status, 'confirmed', 'Back must show the booking made on the next screen');
  blur(); failed = true;
  focus(); await settle();
  const offline = render();
  assert.equal(offline.data[0].status, 'confirmed');
  assert.equal(offline.error.message, 'offline');
  assert.equal(typeof offline.retry, 'function');
});
