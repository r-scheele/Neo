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
  const responses = new Map();
  const tokens = [];
  const kept = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/lib/homes/last-browse.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports: kept, Date });
  const react = {
    createContext: () => ({ Provider: 'provider' }),
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }]; },
    useRef(initial) { const index = cursor++; if (!(index in slots)) slots[index] = { current: initial }; return slots[index]; },
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useEffect() {},
  };
  const api = {
    async apiJson(path) {
      if (deferred.has(path)) return new Promise(resolve => deferred.set(path, resolve));
      if (responses.has(path)) return responses.get(path);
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
    if (name === '@/lib/homes/last-browse') return kept;
    throw new Error('Unexpected import ' + name);
  };
  vm.runInNewContext(compiled, { require: requireMock, exports });
  function render() { cursor = 0; exports.LocalAuthProvider({ children: null }); return auth; }
  return { render, deferred, responses, tokens, kept };
}

const originalUser = { id: 'same-account', tenantId: 'homes', firstName: 'Old', lastName: 'Name', fullName: 'Old Name', location: 'Wuse', hasImage: true, imageUrl: '/api/homes/me/profile/photo?version=old' };
const payload = user => ({ user, session: user ? { participantId: user.id } : null, overview: user ? { displayName: user.fullName } : null });
async function signedInHarness() {
  const h = providerHarness();
  h.responses.set('/api/homes/auth/verify', payload(originalUser));
  await h.render().verifyWhatsAppChallenge({ challengeId: 'test', code: 'not-a-real-code' });
  return h;
}

for (const edit of ['photo', 'name']) test('a delayed same-account refresh preserves a successful ' + edit + ' edit', async () => {
  const h = await signedInHarness();
  const auth = h.render();
  h.deferred.set('/api/homes/auth/session', true);
  const pending = auth.refreshSession();
  if (edit === 'photo') {
    h.responses.set('/api/homes/me/profile/photo', { imageUrl: '/api/homes/me/profile/photo?version=new' });
    await auth.saveProfilePhoto({ contentType: 'image/jpeg', dataBase64: 'test' });
  } else {
    h.responses.set('/api/homes/me/profile', payload({ ...originalUser, firstName: 'Abdul', fullName: 'Abdul Name', location: 'Jabi' }));
    await auth.updateProfile('Abdul', 'Name', 'Jabi');
  }
  h.deferred.get('/api/homes/auth/session')(payload(originalUser));
  await pending;
  const current = h.render();
  assert.equal(current.user.firstName, edit === 'name' ? 'Abdul' : 'Old');
  assert.equal(current.user.fullName, edit === 'name' ? 'Abdul Name' : 'Old Name');
  assert.equal(current.user.location, edit === 'name' ? 'Jabi' : 'Wuse');
  assert.equal(current.user.imageUrl, '/api/homes/me/profile/photo?version=' + (edit === 'photo' ? 'new' : 'old'));
  assert.equal(current.user.hasImage, true);
  assert.equal(current.session.participantId, originalUser.id);
  assert.equal(current.overview.displayName, originalUser.fullName);
});

test('a delayed profile response keeps a newer photo and applies the saved name', async () => {
  const h = await signedInHarness();
  const auth = h.render();
  h.deferred.set('/api/homes/me/profile', true);
  const pending = auth.updateProfile('Abdul', 'Name', 'Jabi');
  h.responses.set('/api/homes/me/profile/photo', { imageUrl: '/api/homes/me/profile/photo?version=new' });
  await auth.saveProfilePhoto({ contentType: 'image/jpeg', dataBase64: 'test' });
  h.deferred.get('/api/homes/me/profile')(payload({ ...originalUser, firstName: 'Abdul', fullName: 'Abdul Name', location: 'Jabi' }));
  await pending;
  const current = h.render().user;
  assert.equal(current.firstName, 'Abdul');
  assert.equal(current.location, 'Jabi');
  assert.equal(current.imageUrl, '/api/homes/me/profile/photo?version=new');
});

test('a later photo response preserves a name saved while it was uploading', async () => {
  const h = await signedInHarness();
  const auth = h.render();
  h.deferred.set('/api/homes/me/profile/photo', true);
  const pending = auth.saveProfilePhoto({ contentType: 'image/jpeg', dataBase64: 'test' });
  h.responses.set('/api/homes/me/profile', payload({ ...originalUser, firstName: 'Abdul', fullName: 'Abdul Name' }));
  await auth.updateProfile('Abdul', 'Name', 'Wuse');
  h.deferred.get('/api/homes/me/profile/photo')({ imageUrl: '/api/homes/me/profile/photo?version=new' });
  await pending;
  assert.equal(h.render().user.firstName, 'Abdul');
  assert.equal(h.render().user.imageUrl, '/api/homes/me/profile/photo?version=new');
});

for (const revoked of [false, true]) test('profile revisions allow a subsequent authoritative refresh, revoked=' + revoked, async () => {
  const h = await signedInHarness();
  let auth = h.render();
  h.responses.set('/api/homes/me/profile/photo', { imageUrl: '/api/homes/me/profile/photo?version=new' });
  await auth.saveProfilePhoto({ contentType: 'image/jpeg', dataBase64: 'test' });
  auth = h.render();
  h.deferred.set('/api/homes/auth/session', true);
  const pending = auth.refreshSession();
  h.responses.set('/api/homes/me/profile', payload({ ...originalUser, firstName: 'Abdul' }));
  if (revoked) await auth.updateProfile('Abdul', 'Name', 'Wuse');
  h.deferred.get('/api/homes/auth/session')(payload(revoked ? null : { ...originalUser, firstName: 'Newer', imageUrl: '/api/homes/me/profile/photo?version=another-device' }));
  await pending;
  const current = h.render();
  assert.equal(current.isSignedIn, !revoked);
  assert.equal(current.user?.firstName ?? null, revoked ? null : 'Newer');
  assert.equal(current.user?.imageUrl ?? null, revoked ? null : '/api/homes/me/profile/photo?version=another-device');
});

for (const path of ['/api/homes/auth/session', '/api/homes/me/profile', '/api/homes/me/profile/photo']) {
  for (const signInAgain of [false, true]) {
    test('late ' + path + ' cannot restore a signed-out or replaced identity, new login=' + signInAgain, async () => {
      const h = providerHarness();
      let auth = h.render();
      await auth.verifyWhatsAppChallenge({ challengeId: 'test', code: 'not-a-real-code' });
      auth = h.render();
      h.deferred.set(path, true);
      const pending = path.endsWith('/photo') ? auth.saveProfilePhoto({ contentType: 'image/jpeg', dataBase64: 'test' }) : path.endsWith('/profile') ? auth.updateProfile('Old', 'Account', '') : auth.refreshSession();
      await auth.signOut();
      auth = h.render();
      assert.equal(auth.isSignedIn, false);
      if (signInAgain) {
        await auth.verifyWhatsAppChallenge({ challengeId: 'new', code: 'not-a-real-code' });
        auth = h.render();
      }
      h.deferred.get(path)(path.endsWith('/photo') ? { imageUrl: '/api/homes/me/profile/photo?version=old-account' } : { user: { id: 'old-account' }, session: { participantId: 'old-account' }, overview: {} });
      await pending;
      auth = h.render();
      assert.equal(auth.user?.id ?? null, signInAgain ? 'new-account' : null);
      if (path.endsWith('/photo')) {
        assert.equal(auth.user?.hasImage, undefined);
        assert.equal(auth.user?.imageUrl, undefined);
      }
      assert.equal(h.tokens.at(-1), signInAgain ? 'local-test-token' : null);
    });
  }
}

for (const path of ['/api/homes/me/profile', '/api/homes/me/profile/photo', '/api/homes/auth/session']) {
  for (const transition of ['revoked', 'account', 'tenant']) test('authoritative ' + transition + ' invalidates a pending ' + path + ' response', async () => {
    const h = await signedInHarness();
    const auth = h.render();
    h.deferred.set(path, true);
    const pending = path.endsWith('/photo') ? auth.saveProfilePhoto({ contentType: 'image/jpeg', dataBase64: 'test' }) : path.endsWith('/profile') ? auth.updateProfile('Old', 'Name', 'Wuse') : auth.refreshSession();
    const finish = h.deferred.get(path);
    h.deferred.delete(path);
    const next = transition === 'revoked' ? null : { ...originalUser, id: transition === 'account' ? 'other-account' : originalUser.id, tenantId: transition === 'tenant' ? 'other-tenant' : originalUser.tenantId, firstName: 'Another', fullName: 'Another User', imageUrl: '/api/homes/me/profile/photo?version=other' };
    h.responses.set('/api/homes/auth/session', payload(next));
    await auth.refreshSession();
    assert.equal(h.render().isSignedIn, !!next);
    finish(path.endsWith('/photo') ? { imageUrl: '/api/homes/me/profile/photo?version=old-account' } : payload(originalUser));
    await pending;
    const current = h.render();
    assert.equal(current.isSignedIn, !!next);
    assert.equal(current.user?.id ?? null, next?.id ?? null);
    assert.equal(current.user?.tenantId ?? null, next?.tenantId ?? null);
    assert.equal(current.user?.firstName ?? null, next?.firstName ?? null);
    assert.equal(current.user?.imageUrl ?? null, next?.imageUrl ?? null);
    assert.equal(current.session?.participantId ?? null, next?.id ?? null);
    assert.equal(current.overview?.displayName ?? null, next?.fullName ?? null);
  });
}

for (const transition of ['signed out', 'expired', 'account', 'tenant', 'same account']) test('the kept Search list after: ' + transition, async () => {
  const h = await signedInHarness();
  h.kept.keepBrowse({ account: 'homes:same-account', data: { listings: [] }, at: Date.now() });
  const next = transition === 'expired' ? null : { ...originalUser, ...(transition === 'account' ? { id: 'other-account' } : transition === 'tenant' ? { tenantId: 'other-tenant' } : { firstName: 'New' }) };
  h.responses.set('/api/homes/auth/session', payload(next));
  if (transition === 'signed out') await h.render().signOut();
  else await h.render().refreshSession();
  assert.equal(!!h.kept.lastBrowse(), transition === 'same account');
});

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
