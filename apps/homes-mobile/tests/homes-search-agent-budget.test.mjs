import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
const options = { jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment', module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };
const source = readFileSync(new URL('../src/features/homes/search-agent/cards.tsx', import.meta.url), 'utf8');
const body = source.slice(source.indexOf('export function BudgetCard('), source.indexOf('export function AlertConsentCard(')).replace(/^export /, '');
const js = ts.transpileModule(body, { compilerOptions: options }).outputText;
const formatSource = readFileSync(new URL('../src/features/homes/listings/format.ts', import.meta.url), 'utf8');
const formatModule = { exports: {} };
new Function('exports', ts.transpileModule(formatSource, { compilerOptions: options }).outputText)(formatModule.exports);
const { parseRentToMinorUnits, formatMinorUnitsForInput, formatNaira } = formatModule.exports;
const flowFormat = {};
new Function('exports', 'require', ts.transpileModule(readFileSync(new URL('../src/features/homes/search-flow/format.ts', import.meta.url), 'utf8'), { compilerOptions: options }).outputText)(flowFormat, () => formatModule.exports);
const names = ['CardShell', 'View', 'Row', 'Text', 'TextField', 'SegmentedControl', 'Button', 'ActionRow', 'Fragment'];
const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
function walk(node, predicate) { if (!node || typeof node !== 'object') return; if (predicate(node)) return node; for (const child of (node.children ?? []).flat(Infinity)) { const found = walk(child, predicate); if (found) return found; } }
function harness(data) {
  const state = []; let cursor = 0, submitted;
  const useState = initial => { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }]; };
  const BudgetCard = new Function('useState', 'h', 'formatNaira', 'parseRentToMinorUnits', 'formatMinorUnitsForInput', 'searchBudgetRows', ...names, js + ';return BudgetCard;')(useState, h, formatNaira, parseRentToMinorUnits, formatMinorUnitsForInput, flowFormat.searchBudgetRows, ...names);
  const action = { action: { actionType: 'homes.search.set_budget' } };
  const render = () => { cursor = 0; return BudgetCard({ card: { title: 'Budget', actions: [action] }, data, onAction: (_, value) => { submitted = value; } }); };
  render(); walk(render(), node => node.type === 'ActionRow').props.onAction(action);
  return { render, button: title => { const found = walk(render(), node => node.type === 'Button' && node.props.title === title); assert.ok(found, title); return found.props; }, submitted: () => submitted };
}
test('a package-only budget card shows the selected limit without a missing rent limit', () => {
  const ui = harness({ searchId: 'package-search', version: 2, currency: 'NGN', maxUpfrontMinorUnits: 200000000, feeTreatment: 'rent_plus_disclosed_fees' });
  assert.equal(walk(ui.render(), node => node.type === 'Row' && node.props.label === 'Maximum Total package').props.value, '₦2,000,000');
  assert.equal(walk(ui.render(), node => node.type === 'Row' && /Rent limit|Maximum rent/.test(node.props.label)), undefined);
});

test('opening and saving a rent budget preserves every kobo', () => {
  for (const minorUnits of [12345, 999, 101, 400000000, Number.MAX_SAFE_INTEGER]) {
    const ui = harness({ searchId: 'rent-search', version: 1, currency: 'NGN', maxRentMinorUnits: minorUnits, maxRentPeriod: 'monthly', feeTreatment: 'rent_only' });
    const input = walk(ui.render(), node => node.type === 'TextField' && node.props.label === 'Maximum rent (₦)');
    assert.equal(parseRentToMinorUnits(input.props.value), minorUnits);
    ui.button('Save budget').onPress();
    assert.equal(ui.submitted().maxRentMinorUnits, minorUnits);
    assert.equal(ui.submitted().maxUpfrontMinorUnits, undefined);
  }
});
test('captured budget meaning uses the supplied amount without typing it again', () => {
  for (const basis of ['rent only', 'Total package']) {
    const ui = harness({ searchId: 'captured-search', version: 1, currency: 'NGN', unresolvedBudgetMinorUnits: 200000000 });
    assert.equal(walk(ui.render(), node => node.type === 'TextField'), undefined);
    ui.button(`Match using ${basis}`).onPress(); ui.button('Save budget').onPress();
    assert.equal(ui.submitted()[basis === 'rent only' ? 'maxRentMinorUnits' : 'maxUpfrontMinorUnits'], 200000000);
    assert.equal(ui.submitted()[basis === 'rent only' ? 'maxUpfrontMinorUnits' : 'maxRentMinorUnits'], undefined);
  }
});
test('Total package budget and incomplete-cost permission remain explicit', () => {
  const ui = harness({ searchId: 'package-search', version: 2, currency: 'NGN', maxUpfrontMinorUnits: 385000000, feeTreatment: 'rent_plus_disclosed_fees' });
  ui.button('Allow possible matches with incomplete costs').onPress(); ui.button('Save budget').onPress();
  assert.equal(ui.submitted().maxUpfrontMinorUnits, 385000000); assert.equal(ui.submitted().allowIncompleteCosts, true);
});
