import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const h = (type, props, ...children) => typeof type === 'function' ? type({ ...props, children }) : { type, props: props ?? {}, children };
function load(path, imports = {}) {
  const exports = {};
  const source = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment',
  } }).outputText;
  new Function('exports', 'require', 'h', 'Fragment', source)(exports, name => {
    assert.ok(name in imports, `Unexpected import ${name}`);
    return imports[name];
  }, h, 'Fragment');
  return exports;
}
const money = load('../src/features/homes/listings/format.ts');
const connectionTypes = load('../src/features/homes/connections/types.ts', { '../listings/format': money });
const { formatRent } = connectionTypes;
const { homesFormatNaira } = load('../src/features/homes/maps-details/format.ts', { '../listings/format': money });
const { RentalCostBreakdownView } = load('../src/features/homes/rental-costs/cost-breakdown.tsx', {
  react: {}, 'react-native': { View: 'View' }, '@/components/ui': { Text: 'Text', Button: 'Button' },
  '@/features/homes/listings/format': money, './api': {},
});
function nodes(node) { return node && typeof node === 'object' ? [node, ...(node.children ?? []).flat(Infinity).flatMap(nodes)] : []; }
function text(node) { return typeof node === 'string' || typeof node === 'number' ? String(node) : node?.children?.flat(Infinity).map(text).join(' ') ?? ''; }
const fee = (feeTypeId, label, amountMinorUnits, inclusion = 'included') => ({ feeTypeId, label, feePolicyVersion: 1, amountMinorUnits, inclusion, paymentTiming: 'Before moving in', refundable: false, confirmedBy: 'Lister' });
const costs = {
  schemaVersion: 'homes-rental-costs-v1', listingVersion: 2, rentMinorUnits: 300000000, rentPeriod: 'annual', rentPeriods: 1,
  rentTotalMinorUnits: 300000000, calculatedTotalPackageMinorUnits: 385000000, enteredTotalPackageMinorUnits: 385000000,
  totalPackageMinorUnits: 385000000, complete: true, unknowns: [], errors: [],
  charges: [fee('service', 'Service charge', 10000000),
    { ...fee('agreement', 'Agreement and Legal', 75000000), percentageBasisPoints: 2500, calculationBase: 'rent', calculationBaseMinorUnits: 300000000 },
    { ...fee('inspection', 'Inspection fee', 1500000, 'separate'), paymentTiming: 'Before inspection' }],
};

test('the seeker breakdown keeps the percentage, separate inspection fee and owning thank-you amount distinct', () => {
  const original = structuredClone(costs);
  const thankYou = { schemaVersion: 'homes-mover-thank-you-status-v1', outsideTotalPackage: true, paymentAmountMinorUnits: 2500000,
    explanation: 'Only after successful handover.', seekerState: 'disclosure_accepted',
    disclosure: { neoAgentFeeMinorUnits: 0, recipient: 'The verified person moving out', due: 'After both people confirm handover',
      ifNoHandover: 'If handover does not happen, no thank-you is due.', thirdPartyFeesNotice: 'Third parties may charge their separately disclosed fees.' } };
  const view = RentalCostBreakdownView({ costs, thankYou });
  assert.deepEqual(costs, original);
  const labels = nodes(view).map(node => node.props.accessibilityLabel).filter(Boolean);
  assert.ok(labels.some(label => /Agreement and Legal.*25% of ₦3,000,000.*Included in Total package.*₦750,000/.test(label)));
  assert.ok(labels.some(label => /Inspection fee.*Paid separately.*Before inspection.*₦15,000/.test(label)));
  assert.ok(labels.some(label => /Outgoing occupant thank-you.*₦25,000/.test(label)));
  assert.match(text(view), /Total package ₦3,850,000/);
  assert.match(text(view), /No Neo agent fee applies to this mover-listed apartment/);
  assert.match(text(view), /Third parties may charge/);
});

test('unknown charges stay unknown and a mismatch points to a matching fee line', () => {
  const unknown = structuredClone(costs);
  unknown.complete = false; delete unknown.totalPackageMinorUnits; delete unknown.charges[0].amountMinorUnits;
  unknown.unknowns = ['Service charge: amount, lister to confirm'];
  const view = RentalCostBreakdownView({ costs: unknown });
  assert.match(text(view), /Total package not confirmed/);
  assert.ok(nodes(view).some(node => /^Service charge\./.test(node.props.accessibilityLabel ?? '') && node.props.accessibilityLabel.endsWith('Not yet confirmed')));
  const mismatch = { ...costs, enteredTotalPackageMinorUnits: 386500000, complete: false, totalPackageMinorUnits: undefined };
  assert.match(text(RentalCostBreakdownView({ costs: mismatch, review: true })), /difference matches\s+Inspection fee.*₦15,000.*paid separately/);
  assert.doesNotMatch(text(RentalCostBreakdownView({ costs, review: true })), /difference matches/);
});

test('a disclosed agency fee and long custom fee names keep their names and readable amounts', () => {
  const long = 'Estate waste collection and shared facilities maintenance for the first month';
  const view = RentalCostBreakdownView({ costs: { ...costs, charges: [...costs.charges, fee('agency', 'Agency fee', 20000000), fee('other', long, 12345)] } });
  assert.ok(nodes(view).some(node => node.props.accessibilityLabel?.startsWith('Agency fee.')));
  assert.ok(nodes(view).some(node => node.props.accessibilityLabel?.startsWith(`${long}.`) && node.props.accessibilityLabel.endsWith('₦123.45')));
  assert.doesNotMatch(text(view), /No Neo agent fee applies/);
});

test('rental display helpers retain the largest safe kobo value', () => {
  assert.equal(formatRent(Number.MAX_SAFE_INTEGER, null), '₦90,071,992,547,409.91');
  assert.equal(homesFormatNaira(Number.MAX_SAFE_INTEGER), '₦90,071,992,547,409.91');
});

test('Naira grouping survives Android runtimes without BigInt locale grouping', () => {
  const original = BigInt.prototype.toLocaleString;
  try {
    BigInt.prototype.toLocaleString = function () { return this.toString(); };
    assert.equal(money.formatNaira(385000000), '₦3,850,000');
    assert.equal(formatRent(Number.MAX_SAFE_INTEGER, null), '₦90,071,992,547,409.91');
    assert.match(text(RentalCostBreakdownView({ costs })), /Total package ₦3,850,000/);
  } finally { BigInt.prototype.toLocaleString = original; }
});

test('actual and legacy match cards distinguish annual rent, Total package and possible matches without losing kobo', () => {
  const ui = new Proxy({}, { get: (_, name) => name });
  const flow = load('../src/features/homes/search-flow/format.ts', { '../listings/format': money });
  const matchCards = load('../src/features/homes/search-agent/cards.tsx', {
    '@/features/homes/listings/format': money, '@/features/homes/search-flow/format': flow,
    react: {}, 'react-native': ui, '@/components/ui': ui, './card-schema': {},
  });
  const data = { matchId: 'match', searchId: 'search', status: 'eligible', apartmentType: 'one bedroom', areaLabel: 'Gwarinpa',
    annualTotalMinorUnits: 300000001, knownUpfrontMinorUnits: 385000001, costsComplete: true,
    costLines: [], costUnknowns: [], reasons: [], current: true, checks: [] };
  let activeCard = { id: 'match', type: 'match_explanation_card', title: 'Apartment match', actions: [], data };
  const legacy = text(matchCards.MatchExplanationCard({ card: activeCard, data }));
  assert.match(legacy, /Annual rent ₦3,000,000.01/);
  assert.match(legacy, /Total package ₦3,850,000.01/);
  assert.doesNotMatch(legacy, /Annual cost/);

  // Draws what the list would show: its header, then a card for every row or the empty view.
  const FlatList = ({ data, renderItem, ListHeaderComponent, ListEmptyComponent }) => h('FlatList', null, ListHeaderComponent,
    data.length ? data.map((item, index) => renderItem({ item, index })) : ListEmptyComponent);
  const Matches = load('../src/app/homes/search-agent/matches.tsx', {
    'expo-status-bar': ui, 'expo-router': { useRouter: () => ({}), useFocusEffect() {} },
    react: { useState: value => [value, () => {}], useCallback: fn => fn, useMemo: fn => fn() },
    'react-native': new Proxy({ FlatList }, { get: (list, name) => list[name] ?? name }), 'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0 }) },
    '@/components/homes/handoff': ui, '@/components/ui': ui, '@/features/homes/listings/format': money, '@/lib/cn': { cn: () => '' },
    '@/features/homes/search-agent/cards': matchCards,
    '@/features/homes/distance-reward/query': { useHomesWorkplaceComparisons: () => ({ comparisons: [], failure: null }) },
    '@/features/homes/distance-reward/workplace-distance': { HomesWorkplaceDistance: 'HomesWorkplaceDistance' },
    '@/features/homes/search-agent/use-search-agent': { useSearchAgent: () => ({ cards: [], screen: { state: 'ready', cards: [activeCard] }, loading: false }) },
  }).default;
  const confirmed = text(Matches());
  assert.match(confirmed, /Total package ₦3,850,000.01/);
  assert.match(confirmed, /Annual rent:\s+₦3,000,000\.01/);
  assert.doesNotMatch(confirmed, /Possible match\. Total package not confirmed/);
  for (const basis of ['Budget', 'Maximum Total package']) {
    activeCard = { ...activeCard, data: { ...data, costsComplete: false, knownUpfrontMinorUnits: 375000001,
      costUnknowns: ['Service charge: amount, lister to confirm'], checks: [{ label: basis, met: null, detail: 'Costs still to confirm' }] } };
    const possible = text(Matches());
    assert.match(possible, /Possible match\. Total package not confirmed/);
    assert.match(possible, /Known included charges: ₦3,750,000.01/);
    assert.match(possible, /Service charge: amount, lister to confirm/);
  }
});

test('cost and interest disclosures describe the lister without assuming they are moving out', () => {
  const primitives = new Proxy({}, { get: (_, name) => name });
  const listing = { apartmentType: 'one bedroom', areaLabel: 'Gwarinpa', rentMinorUnits: 300000000, rentPeriod: 'annual', reasons: [],
    rentalCosts: costs, upfront: { complete: true, knownMinorUnits: 385000000, unknowns: [], lines: [] } };
  const { ListingSummary } = load('../src/features/homes/connections/components/cards.tsx', {
    'react-native': primitives, '@/components/ui': primitives, '../types': connectionTypes,
  });
  const format = load('../src/features/homes/search-flow/format.ts', { '../listings/format': money });
  const { InterestConfirmSheet } = load('../src/features/homes/search-flow/interest-screen.tsx', {
    '@/features/homes/rental-costs/cost-breakdown': { RentalCostBreakdownView: 'RentalCostBreakdownView' },
    'react-native': primitives, '@/components/homes/handoff': primitives, '@/components/ui': primitives, './format': format, './ui': primitives,
  });
  assert.match(text(ListingSummary({ listing })), /as disclosed in this listing/);
  const consent = text(InterestConfirmSheet({ listing, expiresAt: null, busy: false, expired: false }));
  assert.match(consent, /only if the person who listed this apartment agrees/);
  assert.doesNotMatch(consent, /person moving out/);
});

function hookState() {
  const state = []; let cursor = 0;
  const useState = initial => {
    const index = cursor++;
    if (!(index in state)) state[index] = initial;
    return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
  };
  const react = {
    useState,
    useRef: initial => useState({ current: initial })[0],
    useEffect: (effect, deps) => {
      const index = cursor++;
      if (!state[index] || deps.some((value, i) => value !== state[index][i])) { state[index] = deps; effect(); }
    },
  };
  return { react, reset: () => { cursor = 0; } };
}
const primitives = new Proxy({}, { get: (_, name) => name });
const flush = () => new Promise(resolve => setImmediate(resolve));
const { RentalCostsApiError } = load('../src/features/homes/rental-costs/api.ts', { '@/lib/local-api': {} });
const servicePolicy = { id: 'service', version: 1, displayName: 'Service charge', aliases: [], acceptsFixed: true, acceptsPercentage: false,
  percentageBases: [], normallyIncluded: true, paymentStages: [{ id: 'before_move_in', label: 'Before moving in' }], defaultPaymentStage: 'before_move_in', active: true };
const percentagePolicy = { ...servicePolicy, id: 'agreement', displayName: 'Agreement and Legal', acceptsFixed: false, acceptsPercentage: true, percentageBases: ['rent'], maxPercentageBasisPoints: 10000 };
const emptyInput = { rent: '3m', rentPeriod: 'annual', rentPeriods: 1, charges: [], otherChargesConfirmed: true, enteredTotalPackage: '3m' };
function editor(initial = emptyInput, failReview) {
  const hooks = hookState(); const drafts = [], reviews = [];
  const api = {
    feeTypes: async () => ({ feeTypes: [servicePolicy, percentagePolicy] }),
    listing: async () => ({ input: structuredClone(initial), listingVersion: 1 }),
    extract: async description => ({ originalDescription: description, input: { rent: '3m', charges: [], originalDescription: description }, notices: [] }),
    draft: async (_id, _version, input) => { drafts.push(structuredClone(input)); },
    review: async (_id, _version, input, key) => {
      reviews.push({ input: structuredClone(input), key, version: _version });
      if (reviews.length === 1 && failReview) throw failReview;
      return { review: { id: 'review', input, breakdown: { ...costs, charges: [] }, expiresAt: '2099-01-01T00:00:00Z' } };
    },
  };
  const { RentalCostEditor } = load('../src/features/homes/rental-costs/cost-editor.tsx', {
    react: hooks.react, 'react-native': { ...primitives, View: 'View', Platform: { OS: 'android' } },
    'expo-router': { useRouter: () => ({}) }, '@/components/ui': primitives,
    '@/features/homes/listings/api': {}, '@/features/homes/listings/format': money,
    '@/features/homes/listings-flow/components/bits': primitives,
    './api': { rentalCostsApi: api, RentalCostsApiError }, './cost-breakdown': { RentalCostBreakdownView: 'RentalCostBreakdownView' },
  });
  const render = () => { hooks.reset(); return RentalCostEditor({ draft: { id: 'listing', version: 1, rentMinorUnits: 300000000, rentPeriod: 'annual', rentPeriodsDueUpfront: 1, apartmentType: 'one bedroom', areaLabel: 'Gwarinpa' }, onConfirmed: async () => {} }); };
  const control = (type, predicate) => { const found = nodes(render()).find(node => node.type === type && predicate(node.props)); assert.ok(found, `${type} control`); return found.props; };
  render();
  return { render, drafts, reviews, api,
    field: label => control('Field', props => props.label === label),
    button: title => control('Button', props => props.title === title),
  };
}

test('extracting a description preserves an already entered charge that the description omits', async () => {
  const ui = editor({ ...emptyInput, charges: [{ feeTypeId: 'service', feePolicyVersion: 1, amount: '100k', inclusion: 'included', paymentStage: 'before_move_in' }], enteredTotalPackage: '3.1m' });
  await flush();
  ui.field('Original listing description').onChangeText('Rent is 3m');
  ui.button('Extract costs for review').onPress(); await flush();
  assert.equal(ui.field('Service charge, amount (₦)').value, '100k');
  assert.equal(ui.drafts.at(-1).charges[0].amount, '100k');
  assert.equal(ui.drafts.at(-1).originalDescription, 'Rent is 3m');
  ui.button('Use extracted values').onPress(); await flush();
  assert.equal(ui.drafts.at(-1).charges[0].amount, '100k');
});

test('fee-only extraction preserves the entered rent periods and checked-charge answer', async () => {
  const initial = { ...emptyInput, rentPeriods: 2, enteredTotalPackage: '6m', otherChargesConfirmed: true };
  const ui = editor(initial); await flush();
  ui.api.extract = async description => ({ originalDescription: description, input: { originalDescription: description, charges: [{ feeTypeId: 'service', feePolicyVersion: 1, amount: '100k', inclusion: 'included', paymentStage: 'before_move_in' }] }, notices: [] });
  ui.field('Original listing description').onChangeText('Service charge is 100k');
  ui.button('Extract costs for review').onPress(); await flush();
  assert.equal(ui.field('Number of rent periods included').value, '2');
  assert.equal(ui.drafts.at(-1).rentPeriods, 2);
  assert.equal(ui.drafts.at(-1).otherChargesConfirmed, true);
  assert.equal(ui.drafts.at(-1).rent, '3m');
  assert.equal(ui.drafts.at(-1).enteredTotalPackage, '6m');
  ui.field('Number of rent periods included').onChangeText('3');
  ui.button('Use extracted values').onPress(); await flush();
  assert.equal(ui.drafts.at(-1).rentPeriods, 3, 'Unmentioned fields keep their latest edited value');
  assert.equal(ui.drafts.at(-1).otherChargesConfirmed, true);
  assert.equal(ui.drafts.at(-1).charges[0].amount, '100k');
});

test('a percentage-only database policy provides percentage entry and submits the allowed base', async () => {
  const ui = editor(); await flush();
  ui.button('Add Agreement and Legal').onPress();
  assert.equal(ui.field('Agreement and Legal, percentage of rent').value, '');
  ui.field('Agreement and Legal, percentage of rent').onChangeText('25%');
  ui.button('Review itemised costs').onPress(); await flush();
  assert.equal(ui.reviews[0].input.charges[0].percentage, '25%');
  assert.equal(ui.reviews[0].input.charges[0].calculationBase, 'rent');
  assert.equal(ui.reviews[0].input.charges[0].amount, undefined);
});

test('a conflicting extracted charge stays proposed until explicitly kept or applied', async () => {
  const entered = { feeTypeId: 'service', feePolicyVersion: 1, amount: '100k', inclusion: 'separate', paymentStage: 'before_move_in', refundable: true };
  const proposed = { ...entered, amount: '100k or 150k', inclusion: 'included', refundable: undefined };
  for (const choice of ['Keep entered values', 'Use extracted values']) {
    const ui = editor({ ...emptyInput, charges: [entered], enteredTotalPackage: '3m' }); await flush();
    ui.api.extract = async description => ({ originalDescription: description, input: { originalDescription: description, charges: [proposed] }, notices: [], clarification: { question: 'What exact Service charge amount do you mean?' } });
    ui.field('Original listing description').onChangeText('Service charge is 100k or 150k');
    ui.button('Extract costs for review').onPress(); await flush();
    assert.deepEqual(ui.drafts.at(-1).charges[0], entered);
    assert.equal(ui.field('Service charge, amount (₦)').value, '100k');
    assert.match(text(ui.render()), /Description suggests.*100k or 150k.*Included in Total package.*Refundability not yet confirmed/);
    assert.equal(ui.button('Review itemised costs').disabled, true);
    ui.button('Review itemised costs').onPress(); await flush();
    assert.equal(ui.reviews.length, 0);
    ui.button(choice).onPress(); await flush();
    assert.equal(ui.button('Review itemised costs').disabled, false);
    ui.button('Review itemised costs').onPress(); await flush();
    assert.deepEqual(ui.reviews[0].input.charges[0], choice === 'Keep entered values' ? entered : proposed);
  }
});

test('extracted rent and entered Total package never replace entered values before an explicit choice', async () => {
  for (const useExtracted of [false, true]) {
    const ui = editor({ ...emptyInput, enteredTotalPackage: '3.85m' }); await flush();
    ui.api.extract = async description => ({ originalDescription: description, input: { rent: '4m', enteredTotalPackage: '4.85m', charges: [], originalDescription: description }, notices: [] });
    ui.field('Original listing description').onChangeText('Rent is 4m\nTotal package is 4.85m');
    ui.button('Extract costs for review').onPress(); await flush();
    assert.equal(ui.field('Rent (₦)').value, '3m');
    assert.equal(ui.field('Entered Total package (₦)').value, '3.85m');
    assert.equal(ui.drafts.at(-1).rent, '3m');
    assert.equal(ui.drafts.at(-1).enteredTotalPackage, '3.85m');
    assert.match(text(ui.render()), /Entered values.*3m.*3.85m.*Description suggests.*4m.*4.85m/);
    assert.equal(ui.button('Review itemised costs').disabled, true);
    ui.button(useExtracted ? 'Use extracted values' : 'Keep entered values').onPress(); await flush();
    assert.equal(ui.field('Rent (₦)').value, useExtracted ? '4m' : '3m');
    assert.equal(ui.field('Entered Total package (₦)').value, useExtracted ? '4.85m' : '3.85m');
    assert.equal(ui.drafts.at(-1).rent, useExtracted ? '4m' : '3m');
  }
});

test('reviewing unchanged expired costs obtains a fresh key while a network retry preserves its key', async () => {
  const expired = editor(emptyInput, new RentalCostsApiError('Expired review', 409, 'Review')); await flush();
  expired.button('Review itemised costs').onPress(); await flush();
  assert.equal(expired.reviews.length, 2);
  assert.notEqual(expired.reviews[0].key, expired.reviews[1].key);
  const retry = editor(emptyInput, new Error('Connection failed')); await flush();
  retry.button('Review itemised costs').onPress(); await flush();
  retry.button('Review itemised costs').onPress(); await flush();
  assert.equal(retry.reviews.length, 2);
  assert.equal(retry.reviews[0].key, retry.reviews[1].key);
});

test('publication uses the staged itemised snapshot and blocks a missing snapshot', async () => {
  for (const snapshot of [undefined, costs]) {
    const hooks = hookState(); let published = 0;
    const data = { id: 'listing', version: 1, status: 'draft', missingFields: [], media: [], fees: [] };
    const { ReviewView } = load('../src/features/homes/listings-flow/components/review-view.tsx', {
      '@/features/homes/rental-costs/cost-breakdown': { RentalCostBreakdownView: 'RentalCostBreakdownView' },
      'expo-status-bar': primitives, 'expo-router': { useRouter: () => ({}) }, react: hooks.react, 'react-native': primitives,
      '@/components/homes/handoff': primitives, '@/components/load-error': primitives, '@/components/ui': primitives,
      '@/lib/local-api': { LocalApiError: class extends Error {} },
      '@/features/homes/listings/api': { stageReview: async () => ({ review: { confirmationToken: 'exact-token', rentalCosts: snapshot } }), publishListing: async () => { published += 1; return { draft: { ...data, status: 'published' } }; } },
      '@/features/homes/listings/use-homes-listings': { useListingDraft: () => ({ data, refresh: async () => {}, apply: value => Object.assign(data, value) }) },
      '../format': { REVIEW_ROWS: [], publishSummaryRows: () => [], listingTitle: () => 'Apartment', rentAmount: () => '₦3m', rentPeriodLabel: () => 'Annual', statusIcon: () => 'home', statusLabel: () => 'Draft', statusTone: () => 'neutral', availabilitySentence: () => '', stepNumber: () => 1 },
      './bits': { ...primitives, FlowSheet: 'FlowSheet', FlowButton: 'FlowButton', FlowAlert: 'FlowAlert', ScreenFooter: 'ScreenFooter', NavBack: 'NavBack', Photo: 'Photo', ReviewCheckRow: 'ReviewCheckRow', SummaryRows: 'SummaryRows' },
    });
    const render = () => { hooks.reset(); return ReviewView({ listingId: data.id }); };
    const footer = nodes(render()).find(node => node.type === 'ScreenFooter');
    nodes(footer).find(node => node.type === 'FlowButton' && node.props.title === 'Publish listing').props.onPress(); await flush();
    const sheet = () => nodes(render()).find(node => node.type === 'FlowSheet' && node.props.visible === true);
    assert.ok(sheet());
    if (snapshot) assert.ok(nodes(sheet()).some(node => node.type === 'RentalCostBreakdownView' && node.props.costs === snapshot));
    const checkbox = nodes(sheet()).find(node => node.props.accessibilityRole === 'checkbox');
    assert.equal(checkbox.props.disabled, !snapshot);
    checkbox.props.onPress();
    const publish = nodes(sheet()).find(node => node.type === 'FlowButton' && node.props.title === 'Publish listing');
    assert.equal(publish.props.disabled, !snapshot);
    publish.props.onPress(); await flush();
    assert.equal(published, snapshot ? 1 : 0);
    if (snapshot) assert.ok(nodes(render()).some(node => node.type === 'RentalCostBreakdownView' && node.props.costs === snapshot));
  }
});

test('refreshing a stale cost review keeps typed costs and uses the current listing version', async () => {
  const ui = editor(emptyInput, new RentalCostsApiError('Listing changed', 409, 'Listing')); await flush();
  ui.field('Rent (₦)').onChangeText('4m');
  ui.field('Entered Total package (₦)').onChangeText('4m');
  ui.button('Review itemised costs').onPress(); await flush();
  ui.api.listing = async () => ({ input: emptyInput, listingVersion: 5 });
  ui.button('Refresh cost review').onPress(); await flush();
  assert.equal(ui.field('Rent (₦)').value, '4m');
  assert.equal(ui.field('Entered Total package (₦)').value, '4m');
  ui.button('Review itemised costs').onPress(); await flush();
  assert.equal(ui.reviews.at(-1).version, 5);
  assert.equal(ui.reviews.at(-1).input.rent, '4m');
});
