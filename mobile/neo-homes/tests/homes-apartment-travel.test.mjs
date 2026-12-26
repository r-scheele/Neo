import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const settle = () => new Promise(resolve => setImmediate(resolve));

function load(file, modules, globals = {}) {
  const exports = {};
  const compiled = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  vm.runInNewContext(compiled, { exports, require: name => { assert.ok(modules[name], name); return modules[name]; }, ...globals });
  return exports;
}

const estimate = (travelMode, status = 'ok') => ({ status, travelMode, routeDistanceKm: status === 'ok' ? 4.2 : null, durationMinutes: status === 'ok' ? 9 : null, observedAt: '2026-12-26T10:00:00.000Z' });
const routesOf = status => ({ driving: estimate('driving', status), walking: estimate('walking', status), transit: estimate('transit', 'unavailable') });
const placesOf = (status, names = []) => ({ status, items: names.map(name => ({ id: name, name })) });
const apartment = id => ({
  matchId: id, apartmentType: 'Two-bedroom flat', areaLabel: 'Gwarinpa', availableFrom: null, matchStatus: 'eligible', current: true, approvedMedia: [],
  costs: { knownUpfrontMinorUnits: 100, complete: true, fees: [], rentUpfront: { amountMinorUnits: 100, periods: 1, period: 'annual' } },
  publicLocationViewport: { areaLabel: 'Gwarinpa', approximateCenter: {}, privacyRadiusMeters: 8000, privacyNotice: '' },
});

/** The real hook, with the screen's focus and every request under the test's control. */
function openScreen(matchId = 'match-a') {
  const slots = []; let cursor = 0, focused = true, effects = [], timers = [];
  const slot = make => { const index = cursor++; if (!(index in slots)) slots[index] = make(); return slots[index]; };
  const same = (left, right) => left?.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const requests = [];
  const ask = name => (id, _option, signal) => new Promise((resolve, reject) => {
    requests.push({ name, id, resolve, reject });
    signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const hooks = load('src/features/homes/maps-details/hooks.ts', {
    react: {
      useState(initial) { const cell = slot(() => ({ value: initial })); return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next; }]; },
      useRef: initial => slot(() => ({ current: initial })),
      useCallback(callback, deps) { const cell = slot(() => ({})); if (!same(cell.deps, deps)) Object.assign(cell, { deps, callback }); return cell.callback; },
    },
    'expo-router': { useFocusEffect(callback) { effects.push([slot(() => ({})), callback]); } },
    './api': { homesApartmentDetail: ask('apartment'), homesRouteEstimate: ask('routes'), homesNearbyAmenities: ask('places') },
  }, { Error, AbortController, setTimeout: (run, ms) => { timers.push({ run, ms }); return timers.at(-1); }, clearTimeout: timer => { timers = timers.filter(entry => entry !== timer); } });
  const render = () => {
    cursor = 0; effects = [];
    const view = hooks.useHomesApartmentDetail(matchId);
    for (const [cell, callback] of effects) {
      if (cell.callback === callback && cell.focused === focused) continue;
      cell.cleanup?.(); Object.assign(cell, { callback, focused, cleanup: focused ? callback() : undefined });
    }
    return view;
  };
  return {
    requests, render,
    timers: () => timers,
    async show() { render(); await settle(); render(); await settle(); return render(); },
    waiting: () => requests.filter(request => !request.done).map(request => request.name),
    async answer(name, value) { const request = requests.find(entry => entry.name === name && !entry.done); assert.ok(request, name); request.done = true; if (value instanceof Error) request.reject(value); else request.resolve(value); await settle(); return this.show(); },
    async focus(next) { focused = next; return this.show(); },
    /** What is drawn first for another apartment, before anything is asked. */
    switchTo(id) { matchId = id; return render(); },
  };
}

test('the apartment shows as soon as it answers, and each travel part arrives by itself', async () => {
  const screen = openScreen();
  let view = await screen.show();
  assert.deepEqual(screen.waiting(), ['apartment'], 'no map service is asked about a home before the server allows it');
  assert.equal(view.data, undefined);
  view = await screen.answer('apartment', { apartment: apartment('match-a') });
  assert.equal(view.data.matchId, 'match-a');
  assert.equal(view.loading, false);
  assert.deepEqual([view.routes.loading, view.routes.data, view.places.loading, view.places.data], [true, undefined, true, undefined]);
  assert.deepEqual(screen.waiting(), ['routes', 'places'], 'both parts are asked for at the same time');
  view = await screen.answer('places', { amenities: placesOf('ok', ['Clinic']) });
  assert.equal(view.places.data.items[0].name, 'Clinic');
  assert.equal(view.routes.loading, true);
  view = await screen.answer('routes', { routesByMode: routesOf('ok') });
  assert.equal(view.routes.data.driving.durationMinutes, 9);
  assert.equal(screen.requests.length, 3);
  assert.equal(screen.timers().length, 0);
});

test('a refused apartment asks for no routes and no places', async () => {
  const screen = openScreen();
  await screen.show();
  const view = await screen.answer('apartment', new Error('Record unavailable.'));
  assert.equal(view.error.message, 'Record unavailable.');
  void view.refresh(); await settle();
  assert.deepEqual(screen.requests.map(request => request.name), ['apartment', 'apartment']);
});

test('a failed part keeps the page, says so and can be retried alone; a dead connection ends the wait', async () => {
  const screen = openScreen();
  await screen.show();
  await screen.answer('apartment', { apartment: apartment('match-a') });
  let view = await screen.answer('routes', new Error('offline'));
  assert.deepEqual([view.error, view.data.matchId, view.routes.loading, view.routes.error.message], [null, 'match-a', false, 'offline']);
  void view.routes.refresh(); view = await screen.show();
  assert.deepEqual([view.routes.loading, view.routes.error], [true, null]);
  assert.deepEqual(screen.waiting(), ['places', 'routes']);
  view = await screen.answer('routes', { estimate: estimate('driving') });
  assert.ok(view.routes.error, 'an answer without every travel mode is a failure, not an empty route');
  assert.equal(screen.timers().length, 1);
  assert.ok(screen.timers()[0].ms > 32_000, 'the server itself can wait 32 seconds');
  screen.timers()[0].run(); await settle(); view = await screen.show();
  assert.deepEqual([view.places.loading, view.places.error.message], [false, 'aborted']);
});

test('leaving the screen drops late answers, coming back asks again and keeps what was shown', async () => {
  const screen = openScreen();
  await screen.show();
  await screen.answer('apartment', { apartment: apartment('match-a') });
  await screen.focus(false);
  let view = await screen.answer('routes', { routesByMode: routesOf('unavailable') });
  assert.equal(view.routes.data, undefined);
  view = await screen.answer('places', new Error('late failure'));
  assert.equal(view.places.error, null);
  await screen.focus(true);
  assert.deepEqual(screen.waiting().sort(), ['apartment', 'places', 'routes']);
  view = await screen.answer('routes', { routesByMode: routesOf('ok') });
  await screen.focus(false);
  view = await screen.focus(true);
  assert.equal(view.routes.data.driving.status, 'ok');
  assert.equal(view.data.matchId, 'match-a');
});

test('another apartment never shows the routes or places of the one before', async () => {
  const screen = openScreen();
  await screen.show();
  await screen.answer('apartment', { apartment: apartment('match-a') });
  await screen.answer('routes', { routesByMode: routesOf('ok') });
  let view = screen.switchTo('match-b'); await screen.show();
  assert.deepEqual([view.data, view.routes.data, view.places.data], [undefined, undefined, undefined]);
  view = await screen.answer('places', { amenities: placesOf('ok', ['Clinic of A']) });
  assert.deepEqual([view.data, view.routes.data, view.places.data], [undefined, undefined, undefined]);
  view = await screen.answer('apartment', { apartment: apartment('match-b') });
  assert.deepEqual([view.data.matchId, view.routes.data, view.places.data], ['match-b', undefined, undefined]);
  assert.deepEqual(screen.requests.slice(-2).map(request => request.id), ['match-b', 'match-b']);
});

test('a server that still sends everything at once is used as it is', async () => {
  const screen = openScreen();
  await screen.show();
  const view = await screen.answer('apartment', { apartment: { ...apartment('match-a'), distanceComparison: { routesByMode: routesOf('ok') }, nearbyAmenities: placesOf('ok', ['Clinic']) } });
  assert.equal(view.routes.data.walking.status, 'ok');
  assert.equal(view.places.data.items[0].name, 'Clinic');
  assert.deepEqual([view.routes.loading, view.places.loading, screen.requests.length], [false, false, 1]);
});

/** The real page body, flattened to its elements. */
function body(routes, places, props = {}) {
  const element = (type, value) => ({ type, props: value });
  const components = new Proxy({}, { get: (_, name) => name });
  const format = load('src/features/homes/maps-details/format.ts', { '../listings/format': { formatNaira: String } }, { Date });
  const { ApartmentBody } = load('src/features/homes/search-flow/apartment-body.tsx', {
    react: { useState: initial => [initial, () => {}] },
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'Fragment' },
    'react-native': { Linking: {}, Pressable: 'Pressable', ScrollView: 'ScrollView', View: 'View', useWindowDimensions: () => ({ width: 390, fontScale: 1 }) },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0 }) },
    'expo-image': components, '@/components/homes/handoff': components, '@/components/ui': components, './ui': components,
    '@/features/homes/rental-costs/cost-breakdown': components,
    '@/features/homes/maps-details': { ...format, homesPrepareMedia: () => {}, HomesMapView: 'HomesMapView' },
    './format': { formatDateShort: () => null, formatNaira: String, formatRentPeriodWord: String },
  });
  const nodes = [], hidden = [], walk = node => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (typeof node.type === 'function') return walk(node.type(node.props));
    if (node.props?.['aria-hidden']) return void hidden.push(node);
    nodes.push(node); walk(node.props?.children);
  };
  walk(ApartmentBody({ detail: apartment('match-a'), routes, places, mode: 'driving', ...props }));
  const words = nodes.filter(node => node.type === 'Text').map(node => [node.props.children].flat().filter(part => typeof part === 'string').join(''));
  const actions = nodes.filter(node => node.type === 'TextAction').map(node => node.props);
  const heights = nodes.map(node => node.props.style?.minHeight ?? node.props.style?.height).filter(Boolean);
  return { nodes, hidden, words, actions, heights, says: pattern => words.some(word => pattern.test(word)) };
}

const part = (data, state = {}) => ({ data, error: null, loading: false, refresh() { this.asked = true; }, ...state });

test('while travel loads the page says it is checking, never that there is no route or nothing nearby', () => {
  const view = body(part(undefined, { loading: true }), part(undefined, { loading: true }));
  assert.ok(view.says(/Two-bedroom flat/));
  assert.ok(view.says(/Checking the route/));
  assert.equal(view.says(/unavailable|not available|did not load|no nearby|No travel evidence|Not observed/i), false);
  assert.ok(view.nodes.some(node => node.props.accessibilityLabel === 'Loading nearby places' && node.props.accessible));
  assert.deepEqual(view.actions.map(action => [action.title, action.disabled]), [['Refresh travel evidence', true]]);
});

test('every state of both cards keeps the same height', () => {
  const states = [
    [part(undefined, { loading: true }), part(undefined, { loading: true })],
    [part(undefined, { error: new Error('offline') }), part(undefined, { error: new Error('offline') })],
    [part(routesOf('ok')), part(placesOf('ok', ['A', 'B', 'C', 'D', 'E', 'F', 'G']))],
    [part(routesOf('unavailable')), part(placesOf('unavailable'))],
    [part(routesOf('provider_error')), part(placesOf('provider_error'))],
    [part(routesOf('missing_coordinates')), part(placesOf('missing_coordinates'))],
    [part(routesOf('ok'), { loading: true }), part(placesOf('empty'))],
    [part({ ...routesOf('ok'), driving: { ...estimate('driving'), durationMinutes: 1425, routeDistanceKm: 1200 } }, { error: new Error('offline') }), part(placesOf('ok', ['A']), { error: new Error('offline') })],
  ].map(([routes, places]) => body(routes, places));
  for (const view of states) {
    assert.deepEqual(view.heights, []);
    // The unseen longest answer sets the room for each part, at any width or text size.
    const [placesRoom, room] = view.hidden; assert.equal(view.hidden.length, 2);
    for (const { props } of view.hidden) { assert.match(props.className, /opacity-0/); assert.equal(props.importantForAccessibility, 'no-hide-descendants'); assert.equal(props.accessibilityElementsHidden, true); }
    const [placesMessage] = placesRoom.props.children.map(node => node.props.children);
    for (const word of view.words.filter(text => /^(No n|N)earby places/.test(text))) assert.ok(word.length <= placesMessage.length, word);
    assert.equal(view.nodes.some(node => node.type === 'Text' && node.props.numberOfLines), false, 'no message is cut off');
    const lines = room.props.children.map(node => String(node.props.children));
    const shown = view.nodes.find(node => node.props.className === 'absolute inset-x-0 top-0');
    assert.equal(lines.length, 3); assert.equal(shown.props.children.length, 3);
    shown.props.children.forEach((node, index) => { if (node?.type === 'Text') assert.ok(String(node.props.children).length <= lines[index].length, String(node.props.children)); });
    assert.equal(view.nodes.some(node => node.type === 'Notice'), false, 'a late notice would push the page down');
  }
});

test('failed, missing and found answers each say what is true and offer the right action', () => {
  const failedRoutes = part(undefined, { error: new Error('offline') }), failedPlaces = part(undefined, { error: new Error('offline') });
  const failed = body(failedRoutes, failedPlaces);
  assert.ok(failed.says(/The route did not load/)); assert.ok(failed.says(/Nearby places did not load/));
  assert.deepEqual(failed.actions.map(action => action.title), ['Try again', 'Try again']);
  const announced = view => view.nodes.filter(node => node.props.accessibilityLiveRegion === 'polite').map(node => [node.props.children].flat().join(''));
  assert.deepEqual(announced(failed), ['Nearby places did not load.', 'The route did not load.'], 'Android reads these out');
  for (const action of failed.actions) action.onPress();
  assert.equal(failedRoutes.asked && failedPlaces.asked, true);

  const none = body(part(routesOf('missing_coordinates')), part(placesOf('empty')));
  assert.ok(none.says(/No travel evidence is recorded yet/)); assert.ok(none.says(/No nearby places were found/));
  assert.deepEqual(none.actions.map(action => action.title), ['Refresh travel evidence']);

  const down = body(part(routesOf('provider_error')), part(placesOf('unavailable')));
  assert.ok(down.says(/Real route time is unavailable from this provider/)); assert.ok(down.says(/Nearby places are not available/));
  assert.equal(down.nodes.find(node => node.type === 'Segments').props.disabled, true);

  const found = body(part(routesOf('ok'), { loading: true }), part(placesOf('ok', ['A', 'B', 'C', 'D', 'E', 'F', 'G']), { loading: true }));
  assert.ok(found.says(/4\.2 km by driving, about 9 min/));
  assert.deepEqual(found.words.filter(word => /^[A-G]$/.test(word)), ['A', 'B', 'C', 'D', 'E', 'F'], 'a reload keeps what was shown');
  assert.equal(found.actions[0].disabled, false);
});

test('the app asks for the apartment without travel, and lets the two travel requests be ended', () => {
  const calls = [], signal = {};
  const api = load('src/features/homes/maps-details/api.ts', { '@/lib/local-api': { apiJson: (path, options) => calls.push([path, options?.signal]) } });
  api.homesApartmentDetail('m 1'); api.homesRouteEstimate('m 1', undefined, signal); api.homesNearbyAmenities('m 1', undefined, signal);
  assert.deepEqual(calls, [
    ['/api/homes/maps-details/apartment?matchId=m%201&travel=separate', undefined],
    ['/api/homes/routes/estimate?matchId=m%201', signal],
    ['/api/homes/amenities/nearby?matchId=m%201', signal],
  ]);
});

test('a page refresh asks for the routes and places again, and says whether fresh ones came', async () => {
  const screen = openScreen();
  await screen.show();
  await screen.answer('apartment', { apartment: apartment('match-a') });
  await screen.answer('routes', { routesByMode: routesOf('ok') });
  let view = await screen.answer('places', { amenities: placesOf('ok', ['Clinic']) });

  let result = view.refresh(); await screen.show();
  assert.deepEqual(screen.waiting(), ['apartment', 'routes', 'places']);
  await screen.answer('apartment', { apartment: apartment('match-a') });
  await screen.answer('routes', { routesByMode: { ...routesOf('ok'), driving: { ...estimate('driving'), durationMinutes: 12 } } });
  view = await screen.answer('places', new Error('offline'));
  assert.equal(await result, true);
  assert.equal(view.routes.data.driving.durationMinutes, 12);
  assert.deepEqual([view.places.data.items[0].name, view.places.error.message], ['Clinic', 'offline']);

  result = view.refresh(); await screen.show();
  await screen.answer('apartment', { apartment: apartment('match-a') });
  view = await screen.answer('routes', new Error('offline'));
  await screen.answer('places', { amenities: placesOf('ok', ['Clinic']) });
  assert.equal(await result, false, 'old routes are not fresh ones');
  assert.deepEqual([view.data.matchId, view.routes.data.driving.durationMinutes, view.routes.error.message], ['match-a', 12, 'offline']);
});

test('values kept after a failed reload are called old and can be asked for again', () => {
  const routes = part(routesOf('ok'), { error: new Error('offline') }), places = part(placesOf('ok', ['Clinic']), { error: new Error('offline') });
  const view = body(routes, places);
  assert.ok(view.says(/4\.2 km by driving/)); assert.ok(view.says(/^Reload failed\. Observed /));
  assert.ok(view.says(/^Clinic$/)); assert.ok(view.says(/^Reload failed\. Older places:$/));
  assert.deepEqual(view.actions.map(action => action.title), ['Try again', 'Try again']);
  for (const action of view.actions) action.onPress();
  assert.equal(routes.asked && places.asked, true);
  assert.ok(body(part(routesOf('ok')), part(placesOf('empty'), { error: new Error('offline') })).says(/Nearby places did not load/));
  assert.equal(body(part(routesOf('ok')), part(placesOf('ok', ['Clinic']))).says(/failed/), false);
});

/** The real apartment screen around a stand-in for its data. */
function apartmentScreen(detail, refreshEvidence = async () => ({ evidenceId: 'evidence-1' })) {
  const slots = [], went = []; let cursor = 0;
  const element = (type, value) => ({ type, props: value });
  const components = new Proxy({}, { get: (_, name) => name });
  const connections = readFileSync('src/features/homes/connections/use-connections.ts', 'utf8');
  const signIn = {}; vm.runInNewContext(ts.transpileModule(connections.slice(connections.indexOf('export function needsSignIn')), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports: signIn, Error });
  const Screen = load('src/app/homes/maps-details/apartment/[matchId].tsx', {
    react: { useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], next => { slots[index] = next; }]; } },
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'Fragment' },
    'react-native': components, 'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0 }) }, 'expo-status-bar': components,
    'expo-router': { useRouter: () => ({ replace: path => went.push(path) }), useLocalSearchParams: () => ({ matchId: 'match-a' }) },
    '@/components/ui': components, '@/components/homes/handoff': components, '@/features/homes/search-flow/ui': components,
    '@/features/homes/search-flow/apartment-body': components, '@/features/homes/distance-reward/workplace-distance': components, '@/features/homes/distance-reward/thank-you-entry': components,
    '@/features/homes/connections': signIn,
    '@/features/homes/maps-details': { homesRefreshTravelEvidence: refreshEvidence, useHomesApartmentDetail: () => detail, useHomesMapsConfig: () => ({}) },
  }, { Error }).default;
  const find = type => {
    cursor = 0; const found = [], walk = node => { if (Array.isArray(node)) return node.forEach(walk); if (!node || typeof node !== 'object') return; if (node.type === type) found.push(node.props); walk(node.props?.children); };
    walk(Screen()); return found;
  };
  return { find, went, notices: () => find('Notice').map(notice => [notice.tone, notice.message]), async refreshTravel() { find('ApartmentBody')[0].onRefreshTravel(); await settle(); } };
}
const loaded = (over = {}) => ({ ...part(apartment('match-a')), routes: part(routesOf('ok')), places: part(placesOf('ok', ['Clinic'])), refresh: async () => true, ...over });
const expired = () => Object.assign(new Error('unauthenticated'), { status: 401 });

test('the page claims fresh travel evidence only when it was recorded and loaded', async () => {
  const good = apartmentScreen(loaded()); await good.refreshTravel();
  assert.deepEqual(good.notices(), [['success', 'Fresh travel evidence was recorded for this home and search.']]);
  const answers = [true, false], lost = apartmentScreen(loaded({ refresh: async () => answers.shift() }));
  await lost.refreshTravel(); await lost.refreshTravel();
  assert.deepEqual(lost.notices(), [], 'the earlier success does not stay over a failed reload');
  const none = apartmentScreen(loaded(), async () => ({ evidenceId: null })); await none.refreshTravel();
  assert.deepEqual(none.notices(), [['danger', 'Neo could not record fresh travel evidence just now. Please try again.']]);
});

test('an expired session in any of the calls asks for sign-in instead of another try', async () => {
  for (const name of ['page', 'routes', 'places']) {
    const screen = apartmentScreen(loaded(name === 'page' ? { error: expired() } : { [name]: part(undefined, { error: expired() }) }));
    assert.deepEqual([screen.find('ApartmentBody').length, screen.find('Notice').length, screen.find('Button').length], [0, 0, 0], name);
    const [block] = screen.find('EmptyBlock'); assert.equal(block.title, 'Sign in to use Homes');
    block.action.onPress(); assert.deepEqual(screen.went, ['/home']);
  }
  const lost = apartmentScreen(loaded({ routes: part(undefined, { error: Object.assign(new Error('offline'), { status: 500 }) }) }));
  assert.deepEqual([lost.find('EmptyBlock').length, lost.find('ApartmentBody').length], [0, 1]);

  const detail = loaded({ refresh: async () => { detail.error = expired(); return false; } });
  const late = apartmentScreen(detail, async () => { throw expired(); }); await late.refreshTravel();
  assert.deepEqual([late.find('EmptyBlock').length, late.find('Notice').length], [1, 0]);
});
