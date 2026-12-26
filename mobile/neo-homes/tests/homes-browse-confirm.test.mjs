import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/features/homes/search-flow/browse-screen.tsx', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.React, jsxFactory: 'h', module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
const find = (node, matches) => !node || typeof node !== 'object' ? undefined : matches(node) ? node : (node.children ?? []).flat(Infinity).map(child => find(child, matches)).find(Boolean);

function browse(answer) {
  const state = [], requests = [], navigations = [];
  let cursor = 0, load;
  const useState = initial => { const index = cursor++; if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial; return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }]; };
  const components = Object.fromEntries(['Alert', 'Button', 'IconButton', 'Skeleton', 'Text', 'TextField'].map(name => [name, name]));
  const modules = {
    react: { useState, useRef: value => ({ current: value }), useCallback: callback => callback },
    'expo-router': { useFocusEffect: callback => { load = callback; }, useRouter: () => ({ push: route => navigations.push(route) }) }, 'expo-status-bar': { StatusBar: 'StatusBar' },
    'react-native': { Keyboard: { dismiss() {} }, RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', View: 'View', useWindowDimensions: () => ({ fontScale: 1 }) },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0 }) }, '@/components/ui': components,
    '@/lib/auth/local-session': { useLocalAuth: () => ({ isSignedIn: true }) }, '@/lib/homes/format': { formatNairaMinorUnits: String },
    '@/lib/homes/last-browse': { lastBrowse() {}, keepBrowse() {}, recentEnough: () => true },
    '@/lib/local-api': { apiJson: async path => { requests.push(Object.fromEntries(new URL(path, 'http://app').searchParams)); return answer(requests.at(-1)); } },
  };
  const module = { exports: {} };
  new Function('exports', 'require', 'h', js)(module.exports, name => modules[name], h);
  const render = () => { cursor = 0; return module.exports.default(); };
  return {
    requests, navigations, shown: () => find(render(), node => node.type === 'Alert')?.props.message, typed: () => find(render(), node => node.type === 'TextField').props.value,
    save: () => find(render(), node => node.type === 'Button' && node.props.title === 'Save a request and enable matching alerts').props.onPress(),
    async submit(text, budget = false) {
      const field = budget ? 'Budget reply' : 'Area, apartment type and budget';
      const button = budget ? 'Apply budget reply' : 'Search apartments';
      find(render(), node => node.type === 'TextField' && node.props.accessibilityLabel === field).props.onChangeText(text);
      find(render(), node => node.type === 'Button' && node.props.title === button).props.onPress();
      render(); load(); await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('browse carries budget replies separately from the original description', async () => {
  const description = 'Studio in Wuse; I earned 1.2m. '.padEnd(600, 'x');
  const question = 'Is ₦1,200,000 your limit?';
  const meaning = 'Is it rent per year or Total package?';
  const screen = browse(({ text, budgetConfirmation, budgetAnswer, budgetMeaning }) => {
    if (text !== description) return { listings: [] };
    if (budgetAnswer === '800k' && !budgetMeaning) return { listings: [], clarification: meaning, budgetStep: 'meaning' };
    if (budgetAnswer) return { listings: [], budgetApplied: true };
    if (budgetConfirmation?.toLowerCase() === 'no') return { listings: [], clarification: 'What is your budget?', budgetStep: 'replace' };
    return budgetConfirmation
      ? { listings: [], clarification: meaning, budgetStep: 'meaning' }
      : { listings: [], clarification: question, budgetStep: 'confirm' };
  });
  await screen.submit(description);
  assert.equal(screen.shown(), question);
  await screen.submit('Yes', true);
  assert.deepEqual(screen.requests.at(-1), { text: description, sort: 'newest', budgetConfirmation: 'Yes' });
  assert.equal(screen.shown(), meaning);
  await screen.submit('rent ₦1,200,000 per year', true);
  assert.deepEqual(screen.requests.at(-1), { text: description, sort: 'newest', budgetConfirmation: 'Yes', budgetAnswer: 'rent ₦1,200,000 per year' });
  assert.equal(screen.typed(), description);
  assert.equal(screen.shown(), undefined);
  screen.save();
  assert.deepEqual(screen.navigations.at(-1), { pathname: '/homes/search-agent/create', params: { description, budgetConfirmation: 'Yes', budgetAnswer: 'rent ₦1,200,000 per year' } });
  await screen.submit(description);
  await screen.submit('No', true);
  assert.equal(screen.shown(), 'What is your budget?');
  await screen.submit('800k', true);
  assert.equal(screen.shown(), meaning);
  await screen.submit('yearly', true);
  assert.deepEqual(screen.requests.at(-1), { text: description, sort: 'newest', budgetConfirmation: 'no', budgetAnswer: '800k', budgetMeaning: 'yearly' });
  screen.save();
  assert.deepEqual(screen.navigations.at(-1), { pathname: '/homes/search-agent/create', params: {
    description, budgetConfirmation: 'no', budgetAnswer: '800k', budgetMeaning: 'yearly',
  } });
  await screen.submit('Duplex in Maitama');
  assert.deepEqual(screen.requests.at(-1), { text: 'Duplex in Maitama', sort: 'newest' });
});
