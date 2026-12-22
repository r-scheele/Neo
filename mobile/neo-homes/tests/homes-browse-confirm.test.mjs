import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/features/homes/search-flow/browse-screen.tsx', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.React, jsxFactory: 'h', module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
const find = (node, matches) => !node || typeof node !== 'object' ? undefined : matches(node) ? node : (node.children ?? []).flat(Infinity).map(child => find(child, matches)).find(Boolean);

function browse(answer) {
  const state = [], requests = [];
  let cursor = 0, load;
  const useState = initial => { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }]; };
  const components = Object.fromEntries(['Alert', 'Button', 'IconButton', 'Skeleton', 'Text', 'TextField'].map(name => [name, name]));
  const modules = {
    react: { useState, useRef: value => ({ current: value }), useCallback: callback => callback },
    'expo-router': { useFocusEffect: callback => { load = callback; }, useRouter: () => ({}) }, 'expo-status-bar': { StatusBar: 'StatusBar' },
    'react-native': { Keyboard: { dismiss() {} }, RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', View: 'View', useWindowDimensions: () => ({ fontScale: 1 }) },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0 }) }, '@/components/ui': components,
    '@/lib/auth/local-session': { useLocalAuth: () => ({ isSignedIn: true }) }, '@/lib/homes/format': { formatNairaMinorUnits: String },
    '@/lib/local-api': { apiJson: async path => { requests.push(new URL(path, 'http://app').searchParams.get('text')); return answer(requests.at(-1)); } },
  };
  const module = { exports: {} };
  new Function('exports', 'require', 'h', js)(module.exports, name => modules[name], h);
  const render = () => { cursor = 0; return module.exports.default(); };
  return {
    requests, shown: () => find(render(), node => node.type === 'Alert')?.props.message, typed: () => find(render(), node => node.type === 'TextField').props.value,
    async search(text) {
      find(render(), node => node.type === 'TextField').props.onChangeText(text);
      find(render(), node => node.type === 'Button' && node.props.title === 'Search apartments').props.onPress();
      render(); load(); await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('a yes on the browse screen repeats the search with the amount as the budget', async () => {
  const question = 'Is ₦500,000 a year your limit?', confirmText = 'studio in Wuse, I pay 500k yearly now, budget ₦500,000 a year';
  const screen = browse(text => text.startsWith('studio') && text !== confirmText ? { listings: [], clarification: question, confirmText } : { listings: [] });
  await screen.search('studio in Wuse, I pay 500k yearly now');
  assert.equal(screen.shown(), question);
  await screen.search('Yes');
  assert.equal(screen.requests.at(-1), confirmText);
  assert.equal(screen.typed(), confirmText);
  assert.equal(screen.shown(), undefined);
  // With nothing to confirm, the words are sent as typed.
  await screen.search('yes');
  assert.equal(screen.requests.at(-1), 'yes');
});
