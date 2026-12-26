import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const h = (type, props, ...children) => ({ type, props: { ...props, children } });
const names = new Proxy({}, { get: (_, name) => name });
function load(path, imports) {
  const exports = {};
  const source = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment',
  } }).outputText;
  new Function('exports', 'require', 'h', 'Fragment', source)(exports, name => imports[name] ?? names, h, 'Fragment');
  return exports.default;
}
const cn = { cn: (...classes) => classes.filter(Boolean).join(' ') };

/** One screen whose state survives between draws, so a test can type, tap and draw again. */
function screen(path, imports) {
  const state = []; let cursor = 0;
  const react = {
    useState: initial => { const at = cursor++; if (!(at in state)) state[at] = initial; return [state[at], next => { state[at] = typeof next === 'function' ? next(state[at]) : next; }]; },
    useMemo: make => make(), useCallback: callback => callback,
  };
  const Screen = load(path, { react, 'expo-router': { useRouter: () => router, useFocusEffect() {} }, '@/lib/cn': cn, ...imports });
  return () => { cursor = 0; return Screen(); };
}
let pushed = [];
const router = { push: route => pushed.push(route), replace() {}, back() {}, canGoBack: () => true };

function nodes(node) {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!node || typeof node !== 'object') return [];
  // Rows come from data on demand, so only what the screen itself builds is counted.
  return [node, ...nodes(node.props.children), ...nodes(node.props.ListHeaderComponent), ...(node.props.data?.length ? [] : nodes(node.props.ListEmptyComponent))];
}
const find = (tree, type) => nodes(tree).filter(node => node.type === type);
const row = (tree, index) => tree.props.renderItem({ item: tree.props.data[index], index });

let mine;
const listings = () => screen('../src/app/homes/listings/index.tsx', {
  '@/features/homes/listings/use-homes-listings': { useMyListings: () => mine },
  '@/features/homes/listings/api': {}, '@/features/homes/listings-flow': {},
  '@/features/homes/listings-flow/components/bits': { FlowAlert: 'FlowAlert', FlowButton: 'FlowButton', CONNECTION_MESSAGE: 'offline', flowErrorMessage: () => 'refresh failed' },
});
const loaded = data => ({ data, loading: false, refreshing: false, error: undefined, refreshError: undefined, refresh() {} });
const homes = count => Array.from({ length: count }, (_, index) => ({ id: `l-${index}`, status: ['expired', 'published', 'draft'][index % 3] }));

test('My listings builds rows on demand, however many there are', () => {
  mine = loaded(homes(5)); const few = nodes(listings()()).length;
  mine = loaded(homes(200)); const tree = listings()();
  assert.equal(tree.type, 'FlatList');
  assert.equal(tree.props.data.length, 200);
  assert.equal(nodes(tree).length, few);
  assert.equal(find(tree, 'ListingRow').length, 0);
});

test('My listings keeps its order, its one bordered group and where each row leads', () => {
  mine = loaded(homes(6)); const tree = listings()();
  assert.deepEqual(tree.props.data.map(item => item.id), ['l-2', 'l-5', 'l-1', 'l-4', 'l-0', 'l-3']);
  const edges = tree.props.data.map((_, index) => row(tree, index).props.className);
  assert.ok(edges.every(name => name.includes('border-x')));
  assert.deepEqual(edges.map(name => /rounded-t-lg border-t/.test(name)), [true, false, false, false, false, false]);
  assert.deepEqual(edges.map(name => /rounded-b-lg border-b/.test(name)), [false, false, false, false, false, true]);
  assert.deepEqual(tree.props.data.map((_, index) => find(row(tree, index), 'ListingRow')[0].props.first), [true, false, false, false, false, false]);
  pushed = [];
  for (const index of [0, 2]) find(row(tree, index), 'ListingRow')[0].props.onPress();
  assert.deepEqual(pushed, ['/homes/listings/draft?listing=l-2', '/homes/listings/l-1']);
  mine = loaded(homes(1)); assert.match(row(listings()(), 0).props.className, /border-t.*border-b/);
});

test('My listings shows loading, empty, failed and stale states as before', () => {
  mine = { ...loaded(undefined), loading: true }; let tree = listings()();
  assert.deepEqual([tree.props.data.length, find(tree, 'Skeleton').length, find(tree, 'EmptyBlock').length, find(tree, 'FlowButton').length], [0, 16, 0, 1]);
  mine = loaded([]); tree = listings()();
  assert.deepEqual([find(tree, 'EmptyBlock').length, find(tree, 'FlowButton').length, find(tree, 'FlowAlert').length], [1, 0, 0]);
  mine = { ...loaded(undefined), error: new Error('offline') }; tree = listings()();
  assert.deepEqual([find(tree, 'EmptyBlock').length, find(tree, 'FlowAlert')[0].props.message, find(tree, 'FlowAlert')[0].props.action.label], [0, 'offline', 'Try again']);
  mine = { ...loaded(homes(3)), refreshError: new Error('offline') }; tree = listings()();
  assert.deepEqual([tree.props.data.length, find(tree, 'FlowAlert')[0].props.message], [3, 'refresh failed']);
});

let agent;
const matches = () => screen('../src/app/homes/search-agent/matches.tsx', {
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0 }) },
  '@/features/homes/listings/format': { formatNaira: String },
  '@/features/homes/distance-reward/query': { useHomesWorkplaceComparisons: () => ({ comparisons: [], failure: null }) },
  '@/features/homes/search-agent/use-search-agent': { useSearchAgent: () => agent },
});
const cards = count => Array.from({ length: count }, (_, index) => ({ id: `m-${index}`, type: 'match_explanation_card', actions: [{ id: 'details', index }, { id: 'decline', index }],
  data: { matchId: `m-${index}`, apartmentType: index % 2 ? 'Mini flat' : 'Duplex', areaLabel: 'Yaba', status: 'eligible', annualTotalMinorUnits: index, costsComplete: true, costUnknowns: [], checks: [{ label: 'Area', met: true, detail: 'Yaba' }] } }));
const found = (list, extra) => ({ cards: [], screen: { state: 'ready', cards: list }, loading: false, refreshing: false, runAction() {}, ...extra });

test('Matches builds cards on demand and keeps the search field outside them', () => {
  agent = found(cards(2)); const few = nodes(matches()()).length;
  agent = found(cards(50)); const draw = matches(); let tree = draw();
  assert.equal(tree.type, 'FlatList');
  assert.equal(nodes(tree).length, few);
  assert.equal(find(tree, 'PhotoSlot').length, 0);
  // An element, not a function: a function would remount the field and drop the keyboard on each letter.
  assert.equal(typeof tree.props.ListHeaderComponent, 'object');
  find(tree, 'TextInput')[0].props.onChangeText('mini'); tree = draw();
  assert.equal(find(tree, 'TextInput')[0].props.value, 'mini');
  assert.deepEqual([tree.props.data.length, tree.props.data[0].id], [25, 'm-49']);
  find(tree, 'Pressable').find(node => node.props.accessibilityLabel === 'Highest rent first').props.onPress();
  assert.equal(draw().props.data[0].id, 'm-1');
});

test('a match card opens its reasons and runs its own actions', () => {
  const ran = []; agent = found(cards(3), { runAction: action => ran.push(action) });
  const draw = matches(); let tree = draw();
  const reasons = () => find(row(draw(), 1), 'Text').some(node => node.props.children.flat().includes('Area'));
  assert.equal(reasons(), false);
  find(row(tree, 0), 'Pressable')[1].props.onPress(); assert.equal(reasons(), false);
  find(row(tree, 1), 'Pressable')[1].props.onPress(); assert.equal(reasons(), true);
  find(row(tree, 1), 'Button')[0].props.onPress(); find(row(tree, 1), 'Pressable')[0].props.onPress();
  assert.deepEqual(ran, [{ id: 'details', index: 1 }, { id: 'decline', index: 1 }]);
});

test('Matches shows loading, empty and failed refresh states as before', () => {
  const count = tree => [tree.props.data.length, ...['Skeleton', 'EmptyState', 'GenerativeScreenView', 'Alert'].map(type => find(tree, type).length)];
  agent = { ...found([]), screen: undefined, loading: true }; assert.deepEqual(count(matches()()), [0, 2, 0, 0, 0]);
  agent = found([], { screen: { state: 'empty', cards: [] } }); assert.deepEqual(count(matches()()), [0, 0, 1, 0, 0]);
  agent = found([{ id: 'other', type: 'notice_card', data: {} }]); assert.deepEqual(count(matches()()), [0, 0, 0, 1, 0]);
  agent = found(cards(3), { error: 'offline' }); assert.deepEqual(count(matches()()), [3, 0, 0, 0, 1]);
});

test('both lists keep every row drawn on Android, know rows by id and refresh when pulled', () => {
  let pulled = 0;
  mine = { ...loaded(homes(3)), refresh: () => { pulled++; } };
  agent = found(cards(3), { refreshMatches: async () => { pulled++; } });
  for (const [tree, id] of [[listings()(), 'l-2'], [matches()(), 'm-2']]) {
    // Android turns this on by default, which can leave rows blank after a fast scroll.
    assert.equal(tree.props.removeClippedSubviews, false);
    assert.ok(tree.props.data.map(tree.props.keyExtractor).includes(id));
    tree.props.refreshControl.props.onRefresh();
  }
  assert.equal(pulled, 2);
});
