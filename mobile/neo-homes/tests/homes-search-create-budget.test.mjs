import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const golden = '1 bedroom flat in Jabi. It shouldn’t be more than 2m, it should be close to FMC.';
const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
function load(path, imports = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment',
  } }).outputText;
  const exports = {};
  new Function('exports', 'require', 'h', 'Fragment', js)(exports, name => {
    assert.ok(name in imports, `Unexpected import: ${name}`);
    return imports[name];
  }, h, 'Fragment');
  return exports;
}
const primitives = new Proxy({}, { get: (_, name) => name });
const money = load('../src/features/homes/listings/format.ts');
const format = load('../src/features/homes/search-flow/format.ts', { '../listings/format': money });
const cards = load('../src/features/homes/search-flow/cards.ts');
const steps = load('../src/features/homes/search-flow/create-steps.tsx', {
  '@/features/homes/listings/format': money, 'react-native': primitives,
  '@/components/homes/handoff': primitives, '@/components/ui': primitives,
  './format': format, './ui': primitives,
});
function find(node, predicate) {
  if (!node || typeof node !== 'object') return;
  if (predicate(node)) return node;
  for (const child of (node.children ?? []).flat(Infinity)) {
    const found = find(child, predicate);
    if (found) return found;
  }
}
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness() {
  let criteria = { searchId: 'captured-search', version: 1, referenceLocationSet: false, missingFields: [] };
  let budget = { searchId: criteria.searchId, version: 1, currency: 'NGN' };
  const screen = () => ({ cards: [
    { type: 'search_criteria_card', data: { ...criteria } },
    { type: 'budget_rent_fee_card', data: { ...budget } },
  ] });
  const calls = [];
  const agent = {
    screen: screen(),
    setScreen: value => { agent.screen = value; },
    clearError() {}, clearNotice() {},
    async capture(text) {
      assert.equal(text, golden);
      criteria = { ...criteria, version: 2, apartmentType: '1 bedroom', areaLabel: 'Jabi', preferences: 'Close to FMC' };
      budget = { ...budget, version: 2, unresolvedBudgetMinorUnits: 200000000 };
      agent.screen = screen();
      agent.plannerStatus = { status: 'ok' };
    },
  };
  const api = {
    async setCriteria(id, expectedVersion, payload) {
      calls.push({ type: 'criteria', id, expectedVersion, payload });
      criteria = { ...criteria, ...payload, version: expectedVersion + 1 };
      budget = { ...budget, version: criteria.version };
      return screen();
    },
    async setBudget(id, expectedVersion, payload) {
      calls.push({ type: 'budget', id, expectedVersion, payload });
      budget = { ...payload, searchId: id, version: expectedVersion + 1, currency: 'NGN' };
      criteria = { ...criteria, version: budget.version };
      return screen();
    },
  };
  const state = []; let cursor = 0;
  const useState = initial => {
    const index = cursor++;
    if (!(index in state)) state[index] = initial;
    return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
  };
  const Create = load('../src/app/homes/search-agent/create.tsx', {
    '@/features/homes/listings/format': money, 'expo-status-bar': primitives,
    'expo-router': { useRouter: () => ({}), useLocalSearchParams: () => ({}), useFocusEffect() {} },
    react: { useState, useCallback: fn => fn, useMemo: fn => fn() },
    'react-native': primitives, '@/components/homes/handoff': primitives, '@/components/ui': primitives,
    '@/features/homes/search-agent/api': { searchAgentApi: api },
    '@/features/homes/search-agent/use-search-agent': { useSearchAgent: () => agent },
    '@/features/homes/search-flow/cards': cards, '@/features/homes/search-flow/create-steps': steps,
  }).default;
  const step = name => {
    cursor = 0;
    const node = find(Create(), item => item.type === steps[name]);
    assert.ok(node, `Expected ${name}`);
    return node.props;
  };
  return {
    step, calls,
    async capture() { const props = step('DescribeStep'); props.onChangeDescription(golden); step('DescribeStep').onUseDescription(); await flush(); },
    choose(meaning) {
      const tree = steps.DetailsStep(step('DetailsStep'));
      const choice = find(tree, node => node.type === 'Button' && node.props.accessibilityLabel === (meaning === 'rent_only' ? 'Match using rent only' : 'Match using Total package'));
      assert.ok(choice);
      choice.props.onPress();
    },
    changeCapturedAmount(amount) { budget = { ...budget, unresolvedBudgetMinorUnits: amount }; agent.screen = screen(); },
  };
}

test('actual creation displays the unresolved amount alongside apartment, area and FMC capture', async () => {
  const ui = harness();
  await ui.capture();
  const chips = ui.step('DescribeStep').chips.map(chip => chip.label);
  for (const label of ['1 bedroom', 'Jabi', 'Close to FMC', '₦2,000,000, meaning to confirm']) assert.ok(chips.includes(label), label);
  ui.step('DescribeStep').onFillDetails();
  assert.equal(ui.step('DetailsStep').values.maxRent, '2000000');
  assert.equal(ui.step('DetailsStep').values.budgetMeaningConfirmed, false);
  ui.step('DetailsStep').onSave();
  await flush();
  assert.equal(ui.calls.length, 0, 'An unresolved meaning must block saving');
  assert.match(ui.step('DetailsStep').error, /Choose whether your captured budget means/);
});

for (const meaning of ['rent_only', 'rent_plus_disclosed_fees']) {
  test(`actual creation retains ${meaning} across back navigation and submits the captured amount`, async () => {
    const ui = harness();
    await ui.capture();
    ui.step('DescribeStep').onFillDetails();
    ui.choose(meaning);
    ui.step('DetailsStep').onBack();
    assert.ok(ui.step('DescribeStep').chips.some(chip => chip.label.startsWith('₦2,000,000')));
    ui.step('DescribeStep').onFillDetails();
    assert.equal(ui.step('DetailsStep').values.budgetMeaningConfirmed, true);
    assert.equal(ui.step('DetailsStep').values.feeTreatment, meaning);
    ui.step('DetailsStep').onSave();
    await flush();
    assert.equal(ui.step('DetailsStep').saved, true);
    const submitted = ui.calls.find(call => call.type === 'budget');
    assert.equal(submitted.expectedVersion, 3, 'Use the version returned by the criteria save');
    assert.equal(submitted.payload.feeTreatment, meaning);
    assert.equal(submitted.payload[meaning === 'rent_only' ? 'maxRentMinorUnits' : 'maxUpfrontMinorUnits'], 200000000);
    assert.equal(submitted.payload[meaning === 'rent_only' ? 'maxUpfrontMinorUnits' : 'maxRentMinorUnits'], undefined);
    ui.step('DetailsStep').onBack();
    ui.step('DescribeStep').onReview();
    const saved = ui.step('ReviewStep');
    assert.equal(saved.criteria.apartmentType, '1 bedroom');
    assert.equal(saved.criteria.areaLabel, 'Jabi');
    assert.equal(saved.criteria.preferences, 'Close to FMC');
    assert.equal(saved.budget.unresolvedBudgetMinorUnits, undefined);
    saved.onEditDetails();
    assert.equal(ui.step('DetailsStep').values.budgetMeaningConfirmed, true);
  });
}

test('a different captured amount requires its own meaning decision', async () => {
  const ui = harness();
  await ui.capture();
  ui.step('DescribeStep').onFillDetails();
  ui.choose('rent_plus_disclosed_fees');
  ui.step('DetailsStep').onBack();
  ui.changeCapturedAmount(300000000);
  ui.step('DescribeStep').onFillDetails();
  assert.equal(ui.step('DetailsStep').values.maxRent, '3000000');
  assert.equal(ui.step('DetailsStep').values.budgetMeaningConfirmed, false);
});

test('an unresolved captured amount takes priority over older saved limits', () => {
  const budget = { searchId: 'captured-search', version: 3, currency: 'NGN', maxRentMinorUnits: 400000000, maxUpfrontMinorUnits: 500000000, unresolvedBudgetMinorUnits: 200000000 };
  const values = steps.detailValuesFrom(undefined, budget);
  assert.equal(values.maxRent, '2000000');
  assert.equal(values.maxUpfront, '');
  assert.equal(values.budgetMeaningConfirmed, false);
  const chips = steps.capturedChips(undefined, budget).map(chip => chip.label);
  assert.ok(chips.includes('₦2,000,000, meaning to confirm'));
  assert.ok(!chips.some(chip => /4,000,000|5,000,000/.test(chip)));
});

test('budget meaning radio choices expose full labels without preselecting an unresolved answer', async () => {
  const ui = harness();
  await ui.capture();
  ui.step('DescribeStep').onFillDetails();
  const choice = label => find(steps.DetailsStep(ui.step('DetailsStep')), node => node.type === 'Button' && node.props.accessibilityLabel === label);
  for (const label of ['Match using rent only', 'Match using Total package']) {
    assert.equal(choice(label).props.accessibilityRole, 'radio');
    assert.equal(choice(label).props.accessibilityState.checked, false);
  }
  assert.equal(choice('Match using rent only').props.title, 'Rent only');
  assert.equal(choice('Match using Total package').props.title, 'Total package');
  ui.choose('rent_plus_disclosed_fees');
  assert.equal(choice('Match using Total package').props.accessibilityState.checked, true);
  assert.equal(ui.step('DetailsStep').values.maxUpfront, '2000000');
});

test('the actual My searches card and review use the selected Total package budget', () => {
  const budget = { searchId: 'package-search', version: 3, currency: 'NGN', maxUpfrontMinorUnits: 200000000, feeTreatment: 'rent_plus_disclosed_fees' };
  const rows = steps.reviewRows({ missingFields: [] }, budget);
  assert.ok(rows.some(row => row.label === 'Maximum Total package' && row.value === '₦2,000,000'));
  assert.ok(!rows.some(row => /Annual budget|Rent limit|Maximum rent/.test(row.label)));
  const { SearchesScreen } = load('../src/features/homes/search-flow/searches-screen.tsx', {
    'react-native': primitives, '@/components/homes/handoff': primitives, '@/components/ui': primitives, './format': format, './ui': primitives,
  });
  const group = { criteria: { searchId: 'package-search', apartmentType: '1 bedroom', areaLabel: 'Jabi' }, budget, status: { status: 'active', allowedActions: [] } };
  const tree = SearchesScreen({ groups: [group], loading: false, refreshing: false, deleteBusy: false,
    deleting: { title: '1 bedroom · Jabi', budgetRows: format.searchBudgetRows(budget) } });
  const card = find(tree, node => typeof node.type === 'function' && node.type.name === 'SearchCard');
  assert.ok(card);
  const content = card.type(card.props);
  assert.ok(find(content, node => node.type === 'Text' && node.children.includes('Maximum Total package')));
  assert.ok(find(content, node => node.type === 'Text' && node.children.includes('₦2,000,000')));
  assert.ok(find(tree, node => node.type === 'Text' && node.children.includes('Maximum Total package') && node.children.includes('₦2,000,000')));
  assert.equal(find(tree, node => node.type === 'Text' && node.children.some(child => typeof child === 'string' && /Rent limit|Maximum rent/.test(child))), undefined);
});

test('legacy combined-cost budget fields retain their Total package meaning', () => {
  assert.deepEqual(format.searchBudgetRows({ maxRentMinorUnits: 200000000, maxRentPeriod: 'annual', feeTreatment: 'rent_plus_disclosed_fees' }),
    [{ label: 'Maximum Total package', value: '₦2,000,000' }]);
});
