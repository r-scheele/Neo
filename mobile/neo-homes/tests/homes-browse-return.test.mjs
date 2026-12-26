import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';

const compile = path => ts.transpileModule(readFileSync(new URL('../src/' + path, import.meta.url), 'utf8'), { compilerOptions: { jsx: ts.JsxEmit.React, jsxFactory: 'h', module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const screenJs = compile('features/homes/search-flow/browse-screen.tsx');
const keptJs = compile('lib/homes/last-browse.ts');
const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
const all = node => !node || typeof node !== 'object' ? [] : [node, ...(node.children ?? []).flat(Infinity).flatMap(all)];
const words = node => node === null || node === undefined || node === false ? '' : typeof node === 'object' ? (node.children ?? []).flat(Infinity).map(words).join('') : String(node);
const settle = () => new Promise(resolve => setImmediate(resolve));
const home = (id, rentMinorUnits = 100) => ({ id, apartmentType: `Home ${id}`, rentMinorUnits, rentPeriod: 'annual', availabilityDate: '2027-01-15' });
const REFRESH_FAILED = /^Could not refresh this list\./;
const abuja = { id: 'person-1', tenantId: 'homes' };

function app(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const kept = {};
  new Function('exports', keptJs)(kept);
  const state = { user: abuja };
  const requests = [];
  function open() {
    const slots = [];
    let cursor = 0, focused, running, cleanup;
    const slot = initial => { const index = cursor++; if (!(index in slots)) slots[index] = initial(); return index; };
    const components = Object.fromEntries(['Alert', 'Button', 'IconButton', 'Skeleton', 'Text', 'TextField'].map(name => [name, name]));
    const modules = {
      react: {
        useState: initial => { const index = slot(() => typeof initial === 'function' ? initial() : initial); return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }]; },
        useRef: initial => slots[slot(() => ({ current: initial }))], useCallback: (callback, deps) => { const memo = slots[slot(() => ({}))]; if (!memo.deps || deps.some((dep, index) => !Object.is(dep, memo.deps[index]))) Object.assign(memo, { callback, deps }); return memo.callback; },
      },
      'expo-router': { useFocusEffect: callback => { focused = callback; }, useRouter: () => ({}) }, 'expo-status-bar': { StatusBar: 'StatusBar' },
      'react-native': { Keyboard: { dismiss() {} }, RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', View: 'View', useWindowDimensions: () => ({ fontScale: 1 }) },
      'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0 }) }, '@/components/ui': components,
      '@/lib/auth/local-session': { useLocalAuth: () => ({ isSignedIn: !!state.user, user: state.user }) }, '@/lib/homes/format': { formatNairaMinorUnits: String },
      '@/lib/homes/last-browse': kept,
      '@/lib/local-api': { apiJson: (path, { signal }) => new Promise((resolve, reject) => { requests.push({ params: Object.fromEntries(new URL(path, 'http://app').searchParams), signal, answer: listings => resolve({ listings }), fail: () => reject(new Error('offline')) }); }) },
    };
    const module = { exports: {} };
    new Function('exports', 'require', 'h', screenJs)(module.exports, name => modules[name], h);
    const draw = () => { cursor = 0; return all(module.exports.default()); };
    // Like the real focus effect: while the screen is open, a changed callback runs again.
    const render = () => {
      const nodes = draw();
      if (!running || running === focused) return nodes;
      cleanup?.(); running = focused; cleanup = running();
      return draw();
    };
    const press = title => render().find(node => node.type === 'Button' && node.props.title === title).props.onPress();
    const screen = {
      homes: () => render().filter(node => node.type === 'Text' && node.props.variant === 'title').map(words),
      lines: () => render().filter(node => node.type === 'Text').map(words),
      alert: () => render().find(node => node.type === 'Alert')?.props.message,
      waiting: () => render().some(node => node.type === 'Skeleton'),
      typed: () => render().find(node => node.type === 'TextField').props.value,
      spinning: () => render().find(node => node.type === 'ScrollView').props.refreshControl.props.refreshing,
      pull: () => render().find(node => node.type === 'ScrollView').props.refreshControl.props.onRefresh(),
      focus() { draw(); running = focused; cleanup = running(); }, blur() { cleanup?.(); running = undefined; }, press,
      type: text => render().find(node => node.type === 'TextField').props.onChangeText(text),
    };
    screen.firstFrame = screen.homes();
    screen.focus();
    return screen;
  }
  return { open, requests, state, kept, tick: ms => t.mock.timers.tick(ms) };
}
async function visited(t) {
  const phone = app(t);
  const screen = phone.open();
  phone.requests[0].answer([home('a'), home('b')]);
  await settle();
  screen.blur();
  return phone;
}

test('going back to Search shows the last list at once while the same request still runs', async t => {
  const phone = await visited(t);
  const screen = phone.open();
  assert.deepEqual(screen.homes(), ['Home a', 'Home b']);
  assert.equal(screen.waiting(), false);
  assert.equal(screen.typed(), '');
  assert.equal(screen.spinning(), false);
  assert.deepEqual(phone.requests.map(request => request.params), [{ text: '', sort: 'newest' }, { text: '', sort: 'newest' }]);
  // Home a was withdrawn and home b costs more: neither may look like a confirmed offer yet.
  assert.equal(screen.lines().filter(line => line === 'Checking price and availability…').length, 2);
  assert.equal(screen.lines().some(line => line.startsWith('Available:')), false);
  screen.press('View costs');
  assert.ok(screen.lines().includes('Checking price and availability…'));
  phone.requests[1].answer([home('b', 250)]);
  await settle();
  assert.deepEqual(screen.homes(), ['Home b']);
  assert.ok(screen.lines().includes('Rent: 250 a year'));
  assert.ok(screen.lines().includes('Available: 2027-01-15'));
  phone.tick(15_000);
  assert.equal(screen.alert(), undefined);
});

test('a failed refresh keeps the list and says so, a first load without a list keeps its own message', async t => {
  const phone = await visited(t);
  const screen = phone.open();
  phone.requests[1].fail();
  await settle();
  assert.deepEqual(screen.homes(), ['Home a', 'Home b']);
  assert.match(screen.alert(), REFRESH_FAILED);
  assert.equal(screen.lines().filter(line => line === 'Price and availability not confirmed').length, 2);
  screen.press('Search apartments');
  assert.equal(screen.alert(), undefined);
  phone.requests[2].answer([home('c')]);
  await settle();
  assert.deepEqual(screen.homes(), ['Home c']);
  phone.kept.dropBrowse();
  const first = phone.open();
  phone.requests[3].fail();
  await settle();
  assert.equal(first.alert(), 'Could not load available apartments. Please try again.');
  assert.deepEqual(first.homes(), []);
});

test('a refresh that never answers is reported after 15 seconds, and a late answer still counts', async t => {
  const phone = await visited(t);
  const screen = phone.open();
  phone.tick(14_999);
  assert.equal(screen.alert(), undefined);
  phone.tick(1);
  assert.match(screen.alert(), REFRESH_FAILED);
  assert.ok(screen.lines().includes('Price and availability not confirmed'));
  phone.requests[1].answer([home('c')]);
  await settle();
  assert.equal(screen.alert(), undefined);
  assert.deepEqual(screen.homes(), ['Home c']);
});

test('a slow first load keeps waiting as before', async t => {
  const phone = app(t);
  const screen = phone.open();
  phone.tick(60_000);
  assert.equal(screen.waiting(), true);
  assert.equal(screen.alert(), undefined);
});

test('the kept list is never shown to another account, tenant or guest', async t => {
  for (const user of [{ ...abuja, id: 'person-2' }, { ...abuja, tenantId: 'other' }, null]) {
    const phone = await visited(t);
    phone.state.user = user;
    const screen = phone.open();
    assert.deepEqual([screen.firstFrame, screen.homes()], [[], []]);
    assert.equal(screen.waiting(), true);
    t.mock.timers.reset();
  }
});

test('an account change on the open screen hides the previous account list, and guests keep nothing', async t => {
  const phone = await visited(t);
  const screen = phone.open();
  assert.equal(screen.homes().length, 2);
  phone.state.user = null;
  assert.deepEqual(screen.homes(), []);
  // The open screen asks again for the new account and drops the request of the old one.
  assert.equal(phone.requests.length, 3);
  assert.equal(phone.requests[1].signal.aborted, true);
  screen.blur();
  phone.kept.dropBrowse();
  const guest = phone.open();
  phone.requests[3].answer([home('a')]);
  await settle();
  assert.deepEqual(guest.homes(), ['Home a']);
  guest.blur();
  assert.deepEqual(phone.open().homes(), []);
});

test('an older answer never replaces a newer one', async t => {
  const phone = await visited(t);
  const left = phone.open();
  left.blur();
  const screen = phone.open();
  assert.equal(phone.requests[1].signal.aborted, true);
  phone.requests[2].answer([home('new')]);
  await settle();
  phone.requests[1].answer([home('old')]);
  await settle();
  assert.deepEqual(screen.homes(), ['Home new']);
  assert.deepEqual(left.homes(), ['Home a', 'Home b']);
  screen.blur();
  assert.deepEqual(phone.open().homes(), ['Home new']);
});

test('only the list that matches the empty box and newest first is kept', async t => {
  const phone = await visited(t);
  const screen = phone.open();
  phone.requests[1].answer([home('a')]);
  await settle();
  screen.press('Sort: newest');
  assert.deepEqual(screen.homes(), []);
  phone.requests[2].answer([home('cheap')]);
  await settle();
  assert.deepEqual(screen.homes(), ['Home cheap']);
  screen.type('Studio in Wuse');
  screen.press('Search apartments');
  assert.deepEqual(screen.homes(), []);
  phone.requests[3].answer([home('studio')]);
  await settle();
  assert.deepEqual(screen.homes(), ['Home studio']);
  assert.deepEqual(phone.requests.slice(2).map(request => request.params), [{ text: '', sort: 'rent_asc' }, { text: 'Studio in Wuse', sort: 'rent_asc' }]);
  screen.blur();
  const back = phone.open();
  assert.equal(back.typed(), '');
  assert.deepEqual(back.homes(), ['Home a']);
});

test('a list older than ten minutes is not shown, in a new or a still open screen', async t => {
  const phone = await visited(t);
  phone.tick(10 * 60_000 - 1);
  const screen = phone.open();
  assert.equal(screen.homes().length, 2);
  screen.blur();
  phone.tick(1);
  screen.focus();
  assert.deepEqual(screen.homes(), []);
  assert.equal(screen.waiting(), true);
  assert.deepEqual(phone.open().firstFrame, []);
});

test('a list is not shown when the phone clock went back', async t => {
  const phone = await visited(t);
  phone.tick(1);
  const screen = phone.open();
  phone.requests[1].answer([home('a')]);
  await settle();
  screen.blur();
  t.mock.timers.setTime(0);
  assert.deepEqual(phone.open().firstFrame, []);
});

test('an empty last list is not repeated as a finding', async t => {
  const phone = await visited(t);
  phone.open();
  phone.requests[1].answer([]);
  await settle();
  const screen = phone.open();
  assert.equal(screen.waiting(), true);
  assert.equal(screen.lines().some(line => line.startsWith('No suitable')), false);
});

test('only a pull shows the pull spinner, and it stops when the refresh is late', async t => {
  const phone = await visited(t);
  const screen = phone.open();
  assert.equal(screen.spinning(), false);
  screen.pull();
  assert.equal(screen.spinning(), true);
  assert.equal(screen.homes().length, 2);
  phone.tick(15_000);
  assert.equal(screen.spinning(), false);
});
