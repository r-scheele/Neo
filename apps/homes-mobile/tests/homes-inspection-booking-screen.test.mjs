import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { canCancel, canDispute, inspectionDisputeReviewAlert } from '../src/features/homes/inspection-trust/state.ts';

const request = {
  id: 'request-own', listingId: 'listing-connected', requesterParticipantId: 'renter-own',
  agentId: 'inspector-approved', status: 'awaiting_confirmation', scope: 'Check water and power',
  quote: { feeMinorUnits: 0, scope: 'Recorded condition report only', quoteVersion: 2, cancellationWindowHours: 24, cancellationFeeMinorUnits: 0 },
};
const slot = { id: 'time-open', startsAt: '2027-01-01T16:15:00Z', endsAt: '2027-01-01T16:45:00Z', status: 'open' };

function screen(file, participantId, data = request, bundle = {}) {
  const state = [];
  let cursor = 0;
  let effects = [];
  const pushed = [];
  const calls = [];
  const element = (type, props) => ({ type, props });
  const client = {
    getRequest: async () => ({ request: data, slots: [slot] }),
    confirm: async input => { calls.push(input); return { request: { ...data, status: 'confirmed' }, booking: {} }; },
  };
  const components = new Proxy({}, { get: (_, name) => name });
  const modules = {
    react: {
      useState(initial) { const index = cursor++; if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial; return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }]; },
      useCallback: callback => callback,
      useEffect(callback) { effects.push(callback); },
    },
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'Fragment' },
    'react-native': components,
    'expo-router': { useFocusEffect() {}, useLocalSearchParams: () => ({ requestId: request.id }), useRouter: () => ({ push: next => pushed.push(next), replace: next => pushed.push(next), canGoBack: () => true, back() {} }) },
    'expo-status-bar': { StatusBar: 'StatusBar' },
    '@/components/ui': components,
    '@/lib/auth/local-session': { useLocalAuth: () => ({ session: { participantId } }) },
    '@/features/homes/inspection-trust/hooks': { useInspectionRequest: () => ({ data: { request: data, slots: [slot], evidence: [], ...bundle }, refresh: async () => {}, refreshing: false }), inspectionErrorMessage: error => error.message },
    '@/features/homes/inspection-trust/provider': { useInspectionTrust: () => client },
    '@/features/homes/inspection-trust/state': { cancellationOutcome: () => ({ feeMinorUnits: 0 }), canCancel, canDispute, inspectionDisputeReviewAlert, formatSlotTime: value => value },
    '@/features/homes/inspection-trust/client': { inspectionTrustErrorMessage: (_, fallback) => fallback },
    '@/features/homes/inspection-trust/components/quote-card': { QuoteCard: 'QuoteCard' },
    '@/features/homes/inspection-trust/components/slot-picker': { SlotPicker: 'SlotPicker' },
    '@/features/homes/inspection-trust/components/inspector-report-form': { InspectorReportForm: 'InspectorReportForm' },
    '@/features/homes/inspection-trust/components/report-card': { ReportCard: 'ReportCard' },
    '@/features/homes/trust-flow': { ...Object.fromEntries(['ErrorBanner','Field','FlowAlert','FlowButton','FlowSheet','PageHeading','PhotoThumb','SummaryRows','Timeline','TextLink','ScreenFooter'].map(name => [name,name])), naira: value => `NGN${value}`, dateTimeLabel: value => value, inspectionStatusAlert: () => null, inspectionTimeline: () => [] },
    '@/features/homes/trust-flow/inspection-ui': { ...Object.fromEntries(['EvidenceGrid','FactRows','ReportChecklist','ListingSummaryCard','QuotePanel'].map(name => [name,name])), useListingLookup: () => () => undefined, useAgentName: () => 'Ibrahim Bello', SCOPE_CHOICES: [] },
  };
  const exports = {};
  const compiled = ts.transpileModule(readFileSync(`src/app/homes/inspection-trust/${file}.tsx`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  vm.runInNewContext(compiled, { exports, require: name => { assert.ok(modules[name], name); return modules[name]; }, Date });
  function render() {
    cursor = 0; effects = [];
    const nodes = [], pending = [exports.default()];
    while (pending.length) { const node = pending.pop(); if (!node || typeof node !== 'object') continue; nodes.push(node); pending.push(...[node.props?.children].flat(Infinity)); }
    return nodes;
  }
  return { render, pushed, calls, async load() { render(); for (const effect of effects) effect(); await new Promise(resolve => setImmediate(resolve)); } };
}

test('only the requester can follow Quote ready to the visible quote review', () => {
  const own = screen('status', 'renter-own');
  const button = own.render().find(node => node.type === 'FlowButton' && node.props.title === 'Review quote and choose a time');
  assert.ok(button, 'the assigned request needs a next action');
  button.props.onPress();
  assert.equal(own.pushed[0].pathname, '/homes/inspection-trust/confirm');
  assert.equal(own.pushed[0].params.requestId, request.id);
  for (const other of ['inspector-approved', 'other-renter']) assert.equal(screen('status', other).render().some(node => node.props?.title === 'Review quote and choose a time'), false);
});

test('booking requires an explicit time, recorded scope and a separate confirmation', async () => {
  const own = screen('confirm', 'renter-own');
  await own.load();
  let nodes = own.render();
  assert.equal(nodes.find(node => node.type === 'QuoteCard').props.quote.scope, request.quote.scope);
  const picker = nodes.find(node => node.type === 'SlotPicker');
  assert.equal(picker.props.selectedSlotId, undefined, 'never silently choose the first time');
  assert.equal(nodes.find(node => node.props?.title === 'Review booking').props.disabled, true);
  picker.props.onSelect(slot);
  nodes = own.render();
  nodes.find(node => node.props?.title === 'Review booking').props.onPress();
  assert.equal(own.calls.length, 0, 'review alone must not book');
  nodes = own.render();
  const sheet = nodes.find(node => node.type === 'FlowSheet' && node.props.title === 'Confirm inspection');
  assert.equal(sheet.props.visible, true);
  await nodes.find(node => node.type === 'FlowButton' && node.props.title === 'Confirm inspection').props.onPress();
  assert.equal(own.calls.length, 1);
  assert.equal(own.calls[0].slotId, slot.id);
  assert.equal(own.calls[0].expectedQuoteVersion, 2);
});

test('paid quotes and other participants cannot confirm a booking', async () => {
  for (const [participant, data] of [['other-renter', request], ['renter-own', { ...request, quote: { ...request.quote, feeMinorUnits: 500000 } }]]) {
    const view = screen('confirm', participant, data); await view.load();
    view.render().find(node => node.type === 'SlotPicker')?.props.onSelect(slot);
    const nodes = view.render();
    assert.equal(nodes.find(node => node.props?.title === 'Review booking')?.props.disabled ?? true, true);
    assert.equal(view.calls.length, 0);
  }
});

test('only the assigned inspector has report controls for an open visit after its start', () => {
  const booking = { id: 'book-connected', status: 'confirmed', startsAt: new Date(Date.now() - 60000).toISOString(), scope: 'Recorded scope', feeMinorUnits: 0 };
  const visit = { ...request, status: 'confirmed' };
  const visible = screen('status', 'inspector-own', visit, { booking, canSubmitEvidence: true }).render();
  assert.ok(visible.some(node => node.type === 'InspectorReportForm'), 'an assigned inspector must be able to complete the visit');
  for (const extra of [
    { canSubmitEvidence: false },
    { booking: { ...booking, status: 'completed' } },
    { booking: { ...booking, status: 'cancelled' } },
    { booking: { ...booking, startsAt: new Date(Date.now() + 60000).toISOString() } },
    { report: { id: 'report-stored' } },
  ]) {
    const nodes = screen('status', 'inspector-own', visit, { booking, canSubmitEvidence: true, ...extra }).render();
    assert.equal(nodes.some(node => node.type === 'InspectorReportForm'), false);
  }
  const done = { ...booking, status: 'completed' };
  assert.equal(screen('status', 'inspector-own', { ...visit, status: 'completed' }, { booking: done, report: { checklist: {} } }).render().some(node => node.props?.label === 'Dispute this report'), false);
  assert.equal(screen('status', 'renter-own', { ...visit, status: 'completed' }, { booking: done, report: { checklist: {} } }).render().some(node => node.props?.label === 'Dispute this report'), true);
});

test('the status screen passes the full saved report and evidence notes to its report reader', () => {
  const report = { summary: 'Recorded summary', findings: 'Recorded detailed findings', checklist: { Water: 'Weak pressure' } };
  const evidence = [{ id: 'photo-private', kind: 'photo', notes: 'Rehearsal illustration only' }];
  const nodes = screen('status', 'renter-own', { ...request, status: 'completed' }, { report, evidence }).render();
  const reader = nodes.find(node => node.type === 'ReportCard');
  assert.ok(reader, 'full report sections must not be reduced to the checklist alone');
  assert.equal(reader.props.report, report);
  assert.equal(reader.props.evidence, evidence);
});
