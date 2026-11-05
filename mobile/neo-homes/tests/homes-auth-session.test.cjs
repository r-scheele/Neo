const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');

function providerHarness() {
  const slots = [];
  let cursor = 0;
  let auth;
  const deferred = new Map();
  const tokens = [];
  const react = {
    createContext: () => ({ Provider: 'provider' }),
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { slots[index] = value; }]; },
    useRef(initial) { const index = cursor++; if (!(index in slots)) slots[index] = { current: initial }; return slots[index]; },
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useEffect() {},
  };
  const api = {
    async apiJson(path) {
      if (deferred.has(path)) return new Promise(resolve => deferred.set(path, resolve));
      if (path.endsWith('/verify')) return { user: { id: 'new-account' }, session: { participantId: 'new-account' }, overview: {}, token: 'local-test-token' };
      return {};
    },
    async storeNativeToken(token) { tokens.push(token); },
    async restoreNativeToken() {},
  };
  const source = fs.readFileSync('src/lib/auth/local-session.tsx', 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  const requireMock = name => {
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime') return { jsx: (type, props) => { if (type === 'provider') auth = props.value; return null; } };
    if (name === 'react-native') return { Platform: { OS: 'ios' } };
    if (name === '@/lib/local-api') return api;
    throw new Error('Unexpected import ' + name);
  };
  vm.runInNewContext(compiled, { require: requireMock, exports });
  function render() { cursor = 0; exports.LocalAuthProvider({ children: null }); return auth; }
  return { render, deferred, tokens };
}

for (const path of ['/api/homes/auth/session', '/api/homes/me/profile']) {
  for (const signInAgain of [false, true]) {
    test('late ' + path + ' cannot restore a signed-out or replaced identity, new login=' + signInAgain, async () => {
      const h = providerHarness();
      let auth = h.render();
      await auth.verifyWhatsAppChallenge({ challengeId: 'test', code: 'not-a-real-code' });
      auth = h.render();
      h.deferred.set(path, true);
      const pending = path.endsWith('/profile') ? auth.updateProfile('Old', 'Account', '') : auth.refreshSession();
      await auth.signOut();
      auth = h.render();
      assert.equal(auth.isSignedIn, false);
      if (signInAgain) {
        await auth.verifyWhatsAppChallenge({ challengeId: 'new', code: 'not-a-real-code' });
        auth = h.render();
      }
      h.deferred.get(path)({ user: { id: 'old-account' }, session: { participantId: 'old-account' }, overview: {} });
      await pending;
      auth = h.render();
      assert.equal(auth.user?.id ?? null, signInAgain ? 'new-account' : null);
      assert.equal(h.tokens.at(-1), signInAgain ? 'local-test-token' : null);
    });
  }
}

function proxyHarness() {
  let fetchCalls = 0;
  let forwarded;
  const cache = {};
  function load(path) {
    if (cache[path]) return cache[path];
    const exports = {};
    cache[path] = exports;
    const compiled = ts.transpileModule(fs.readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    vm.runInNewContext(compiled, {
      exports, Request, Response, Headers, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, console, URL,
      process: { env: {} },
      require: name => load('src/lib/server/' + name.slice(2) + '.ts'),
      fetch: async (_url, init) => { fetchCalls += 1; forwarded = init; return Response.json({ ok: true }); },
    });
    return exports;
  }
  return { proxy: load('src/lib/server/homes-backend.ts').proxyHomesRequest, calls: () => fetchCalls, forwarded: () => forwarded };
}

test('proxy refuses an undeclared oversized JSON stream before contacting backend', async () => {
  const h = proxyHarness();
  let cancelled = false;
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(64 * 1024 + 1)); }, cancel() { cancelled = true; } });
  const request = new Request('http://localhost/api/homes/auth/challenge', { method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json' } });
  const response = await h.proxy(request, '/api/homes/auth/challenge');
  assert.equal(response.status, 413);
  assert.equal(h.calls(), 0);
  assert.equal(cancelled, true);
});

test('proxy limits only listing media to28MiB, preserving bytes and native authorization', async () => {
  const h = proxyHarness();
  const path = '/api/homes/listings/draft/local-test/media';
  const bytes = new Uint8Array([0, 255, 1, 128]);
  const response = await h.proxy(new Request('http://localhost' + path, { method: 'POST', body: bytes, headers: { authorization: 'Bearer local-test-only', 'x-roam-platform': 'native', 'content-type': 'video/mp4' } }), path);
  assert.equal(response.status, 200);
  assert.deepEqual(Array.from(new Uint8Array(h.forwarded().body)), Array.from(bytes));
  assert.equal(h.forwarded().headers.get('authorization'), 'Bearer local-test-only');
  assert.equal(h.forwarded().headers.get('x-roam-platform'), 'native');
  const over = new Request('http://localhost' + path, { method: 'POST', body: 'small', headers: { 'content-length': String(28 * 1024 * 1024 + 1) } });
  assert.equal((await h.proxy(over, path)).status, 413);
  assert.equal(h.calls(), 1);
});

test('proxy rejects cross-origin mutations before reading or forwarding body', async () => {
  const h = proxyHarness();
  const path = '/api/homes/auth/verify';
  const response = await h.proxy(new Request('http://localhost' + path, { method: 'POST', body: '{}', headers: { origin: 'https://attacker.example', 'content-type': 'application/json' } }), path);
  assert.equal(response.status, 403);
  assert.equal(h.calls(), 0);
});
