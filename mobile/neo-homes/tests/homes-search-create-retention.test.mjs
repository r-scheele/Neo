import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import * as money from '../src/features/homes/listings/format.ts';
import { readCreateScreen } from '../src/features/homes/search-flow/cards.ts';

const criteria = { searchId: 'own-search', version: 2, apartmentType: '1 bedroom flat', areaLabel: 'Jabi', preferences: 'Close to FMC', missingFields: ['maximum rent', 'move-in date'] };
const budget = { searchId: 'own-search', version: 2, currency: 'NGN', unresolvedBudgetMinorUnits: 200000000 };
const element = (type, props) => ({ type, props });
const components = new Proxy({}, { get: (_, name) => name });
function load(path, modules) {
  const exports = {};
  const compiled = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  vm.runInNewContext(compiled, { exports, require: name => { assert.ok(modules[name], name); return modules[name]; } });
  return exports;
}
const format = load('src/features/homes/search-flow/format.ts', { '../listings/format': money });
const steps = load('src/features/homes/search-flow/create-steps.tsx', {
  'react/jsx-runtime': { jsx: element, jsxs: element }, 'react-native': components,
  '@/components/homes/handoff': components, '@/components/ui': components, './ui': components, './format': format,
  '@/features/homes/listings/format': money,
});
function nodes(tree) {
  const result = [], pending = [tree];
  while (pending.length) { const item = pending.pop(); if (!item || typeof item !== 'object') continue; result.push(item); pending.push(...[item.props?.children].flat(Infinity)); }
  return result;
}

test('capture shows the supplied budget and FMC and prefills the amount without guessing its meaning', () => {
  const chips = steps.capturedChips(criteria, budget).map(chip => chip.label);
  assert.ok(chips.includes('Close to FMC'));
  assert.ok(chips.some(chip => chip.includes('₦2,000,000')));
  const values = steps.detailValuesFrom(criteria, budget);
  assert.equal(values.areaLabel, 'Jabi');
  assert.equal(values.maxRent, '2000000');
  assert.equal(values.budgetMeaningConfirmed, false);
  assert.ok(steps.reviewRows(criteria, budget).some(row => row.value === 'Close to FMC'));
});

test('both captured-budget meanings move the supplied amount to the right existing field', () => {
  for (const [label, target] of [['Rent only', 'maxRent'], ['Total package', 'maxUpfront']]) {
    let values = steps.detailValuesFrom(criteria, budget);
    const tree = steps.DetailsStep({ values, onChange: patch => { values = { ...values, ...patch }; }, onSave() {}, onBack() {}, areaLabel: 'Jabi', saving: false });
    const button = nodes(tree).find(node => node.type === 'Button' && node.props.title === label);
    assert.ok(button, 'a visible choice must resolve the retained amount');
    button.props.onPress();
    assert.equal(values[target], '2000000');
    assert.equal(values[target === 'maxRent' ? 'maxUpfront' : 'maxRent'], '');
    assert.equal(values.budgetMeaningConfirmed, true);
  }
});

test('Back keeps the chosen meaning and saving sends the existing budget contract without retyping', async () => {
  const state = [], calls = [];
  let cursor = 0;
  const screen = { cards: [{ type: 'search_criteria_card', data: criteria }, { type: 'budget_rent_fee_card', data: budget }] };
  const agent = { screen, setScreen() {}, plannerStatus: { status: 'ok' }, clarification: 'Is this rent or total upfront?', notice: 'Is this rent or total upfront?', clearNotice() { this.notice = undefined; } };
  const route = load('src/app/homes/search-agent/create.tsx', {
    react: { useState(initial) { const index = cursor++; if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial; return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }]; }, useCallback: callback => callback, useMemo: callback => callback() },
    'react/jsx-runtime': { jsx: element, jsxs: element }, 'react-native': components, 'expo-status-bar': { StatusBar: 'StatusBar' },
    'expo-router': { useFocusEffect() {}, useLocalSearchParams: () => ({}), useRouter: () => ({ canGoBack: () => true, back() {}, push() {} }) },
    '@/components/homes/handoff': components, '@/components/ui': components,
    '@/features/homes/listings/format': money,
    '@/features/homes/search-agent/api': { searchAgentApi: { async setCriteria(...args) { calls.push(['criteria', ...args]); return screen; }, async setBudget(...args) { calls.push(['budget', ...args]); return screen; } } },
    '@/features/homes/search-agent/use-search-agent': { useSearchAgent: () => agent },
    '@/features/homes/search-flow/cards': { readCreateScreen },
    '@/features/homes/search-flow/create-steps': { ...steps, DescribeStep: 'DescribeStep', DetailsStep: 'DetailsStep', ReviewStep: 'ReviewStep' },
  });
  const render = () => { cursor = 0; return nodes(route.default()); };
  render().find(node => node.type === 'DescribeStep').props.onFillDetails();
  let details = render().find(node => node.type === 'DetailsStep').props;
  details.onSave(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0, 'an unresolved meaning must not save a guessed rent');
  details = render().find(node => node.type === 'DetailsStep').props;
  const choice = nodes(steps.DetailsStep(details)).find(node => node.type === 'Button' && node.props.title === 'Rent only');
  choice.props.onPress();
  render().find(node => node.type === 'DetailsStep').props.onBack();
  assert.equal(render().find(node => node.type === 'DescribeStep').props.notice, undefined, 'do not ask an answered budget question again');
  render().find(node => node.type === 'DescribeStep').props.onFillDetails();
  details = render().find(node => node.type === 'DetailsStep').props;
  assert.equal(details.values.budgetMeaningConfirmed, true);
  assert.equal(details.values.maxRent, '2000000');
  details.onSave(); await new Promise(resolve => setImmediate(resolve));
  const payload = calls.find(call => call[0] === 'budget')?.[3];
  assert.equal(payload.maxRentMinorUnits, 200000000);
  assert.equal(payload.maxRentPeriod, 'annual');
  assert.equal(payload.feeTreatment, 'rent_only');
});

test('search landing has a visible return action and refreshes saved counts on Back', async () => {
  const state = [];
  let cursor = 0, focus, count = 0, backCount = 0, canGoBack = true;
  const replaced = [];
  const route = load('src/app/homes/search-agent/index.tsx', {
    react: { useState(initial) { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }]; }, useCallback: callback => callback, useEffect() {} },
    'react/jsx-runtime': { jsx: element, jsxs: element }, 'react-native': components, 'expo-status-bar': { StatusBar: 'StatusBar' },
    'expo-router': { useFocusEffect: callback => { focus = callback; }, useRouter: () => ({ canGoBack: () => canGoBack, back() { backCount++; }, replace: path => replaced.push(path), push() {} }) },
    '@/components/homes/handoff': components, '@/components/ui': components, '@/components/homes/account-actions': components,
    '@/features/homes/search-agent/api': { searchAgentApi: { bootstrap: async () => ({ home: { searchesCount: count, activeCount: 0 } }) } },
  });
  const render = () => { cursor = 0; return nodes(route.default()); };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  render(); assert.equal(typeof focus, 'function');
  const blur = focus(); await settle();
  assert.ok(render().some(node => node.props?.children === '0 searches · 0 active'));
  blur(); count = 1; focus(); await settle();
  let rendered = render();
  assert.ok(rendered.some(node => node.props?.children === '1 search · 0 active'));
  rendered.find(node => node.props?.accessibilityLabel === 'Back').props.onPress();
  assert.equal(backCount, 1);
  canGoBack = false; rendered = render();
  rendered.find(node => node.props?.accessibilityLabel === 'Back').props.onPress();
  assert.equal(replaced[0], '/home');
});
