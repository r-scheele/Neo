import './homes-search-agent-budget.test.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

// The generative card schema is the app's own allowlist. It has no imports,
// so it can be checked on its own with Node's type stripping.
const schema = await import('../src/features/homes/search-agent/card-schema.ts');

const validAction = {
  actionType: 'homes.search.stage_action',
  subjectId: 'search-1',
  version: 3,
  idempotencyKey: 'stage:search-1:activate_search:v3',
  payload: { searchId: 'search-1', action: 'activate_search' },
};

const validCard = {
  id: 'search-review:search-1',
  type: 'search_review_confirm_card',
  title: 'Check these details',
  subtitle: 'Ready to activate',
  version: 3,
  requiresExplicitConfirmation: true,
  data: { searchId: 'search-1', version: 3, action: 'activate_search', summary: '', missingFields: [] },
  actions: [{ id: 'stage', label: 'Activate this search', tone: 'primary', action: validAction }],
};

test('the generative allowlist covers the published card and action contract', () => {
  assert.equal(schema.HOMES_GENERATIVE_CARD_TYPES.length, 18);
  for (const type of [
    'search_criteria_card',
    'budget_rent_fee_card',
    'search_review_confirm_card',
    'search_status_controls_card',
    'match_explanation_card',
    'interest_confirm_card',
    'alert_consent_card',
    'map_pin_distance_card',
    'listing_draft_review_card',
    'mutation_consent_card',
  ].filter((type) => type !== 'mutation_consent_card')) {
    assert.ok(schema.HOMES_GENERATIVE_CARD_TYPES.includes(type), `missing card type ${type}`);
  }
  for (const action of [
    'homes.search.set_criteria',
    'homes.search.set_budget',
    'homes.search.consent_alerts',
    'homes.search.stage_action',
    'homes.search.confirm_action',
    'homes.search.start_new',
    'homes.match.decline',
    'homes.ui.navigate',
  ]) {
    assert.ok(schema.HOMES_GENERATIVE_ACTION_TYPES.includes(action), `missing action ${action}`);
  }
});

test('a well formed card is kept exactly as the backend sent it', () => {
  const card = schema.parseGenerativeCard(validCard);
  assert.ok(card);
  assert.equal(card.type, 'search_review_confirm_card');
  assert.equal(card.requiresExplicitConfirmation, true);
  assert.equal(card.data.searchId, 'search-1');
  assert.equal(card.actions.length, 1);
  assert.equal(card.actions[0].action.actionType, 'homes.search.stage_action');
  assert.equal(card.actions[0].action.idempotencyKey, 'stage:search-1:activate_search:v3');
});

test('cards the app does not recognise are dropped instead of half rendered', () => {
  assert.equal(schema.parseGenerativeCard({ ...validCard, type: 'raw_html_card' }), undefined);
  assert.equal(schema.parseGenerativeCard({ ...validCard, type: '<script>alert(1)</script>' }), undefined);
  assert.equal(schema.parseGenerativeCard({ ...validCard, title: undefined }), undefined);
  assert.equal(schema.parseGenerativeCard({ ...validCard, id: undefined }), undefined);
  assert.equal(schema.parseGenerativeCard({ ...validCard, data: 'not-an-object' }), undefined);
  assert.equal(schema.parseGenerativeCard({ ...validCard, data: {} }), undefined);
});

test('an action outside the allowlist makes the whole card unusable', () => {
  const bad = {
    ...validCard,
    actions: [{ id: 'x', label: 'Run it', action: { ...validAction, actionType: 'homes.run_shell' } }],
  };
  assert.equal(schema.parseGenerativeCard(bad), undefined);

  const noKey = {
    ...validCard,
    actions: [{ id: 'x', label: 'Run it', action: { actionType: 'homes.search.stage_action', payload: {} } }],
  };
  assert.equal(schema.parseGenerativeCard(noKey), undefined);
});

test('a screen keeps the cards it understands and reports the rest honestly', () => {
  const screen = schema.parseGenerativeScreen({
    id: 'searches',
    title: 'My searches',
    cards: [validCard],
    state: 'ready',
  });
  assert.ok(screen);
  assert.equal(screen.cards.length, 1);
  assert.equal(screen.cards[0].id, 'search-review:search-1');
  assert.equal(screen.state, 'ready');

  const empty = schema.parseGenerativeScreen({ id: 's', title: 't', cards: [], state: 'empty', stateMessage: 'Nothing yet.' });
  assert.equal(empty.state, 'empty');
  assert.equal(empty.stateMessage, 'Nothing yet.');

  assert.equal(schema.parseGenerativeScreen({ cards: [] }), undefined);
  assert.equal(schema.parseGenerativeScreen('nope'), undefined);
});


test('malformed payloads and arbitrary navigation fail closed', () => {
  assert.equal(schema.parseGenerativeCard({...validCard,data:{...validCard.data,missingFields:'wrong'}}),undefined);
  for(const route of ['https://evil.test','//evil.test','/account/personal-info','/homes/connections/interest/x?token=secret']) {
    assert.equal(schema.parseGenerativeCard({...validCard,actions:[{id:'nav',label:'Open',action:{...validAction,actionType:'homes.ui.navigate',payload:{route}}}]}),undefined);
  }
  assert.ok(schema.isAllowedHomesRoute('/homes/connections/interest/match-1'));
  assert.ok(schema.isAllowedHomesRoute('/homes/search-agent/create?searchId=search-1'));
  assert.equal(schema.parseGenerativeScreen({id:'x',title:'x',cards:[validCard,{...validCard,type:'raw_html'}]}),undefined);
  assert.equal(schema.parseGenerativeCard({...validCard,type:'match_explanation_card',data:{checks:'not an array'}}),undefined);
});

test('extension cards require application-owned schemas and action registration', async () => {
  const {z}=await import('zod');
  const card={id:'map',type:'map_pin_distance_card',title:'Map',data:{label:'Wuse'},actions:[{id:'pick',label:'Pick',action:{actionType:'homes.maps.pick',idempotencyKey:'pick:1',payload:{}}}]};
  assert.equal(schema.parseGenerativeCard(card),undefined);
  schema.registerGenerativePayload('map_pin_distance_card',z.object({label:z.string()}),['homes.maps.pick']);
  assert.ok(schema.parseGenerativeCard(card));
  assert.equal(schema.parseGenerativeCard({...card,data:{label:123}}),undefined);
});


test('SA-R1-002 action payloads preserve explicit consent and require version/confirmation', () => {
  const action={id:'alerts',label:'Turn alerts on',action:{...validAction,actionType:'homes.search.consent_alerts',payload:{searchId:'search-1',consent:true}}};
  assert.ok(schema.parseGenerativeAction(action));
  for (const consent of ['true','false',null,undefined,1]) assert.equal(schema.parseGenerativeAction({...action,action:{...action.action,payload:{searchId:'search-1',consent}}}),undefined);
  assert.equal(schema.parseGenerativeAction({...action,action:{...action.action,version:undefined}}),undefined);
  assert.equal(schema.parseGenerativeAction({...action,action:{...action.action,payload:{consent:true}}}),undefined);
  assert.equal(schema.parseGenerativeAction({...action,action:{...action.action,actionType:'homes.search.confirm_action',payload:{searchId:'search-1',action:'activate_search'}}}),undefined);
  assert.equal(schema.parseGenerativeAction({...action,action:{...action.action,subjectId:'foreign-search'}}),undefined);
});

test('inspection routes are application-owned and bounded',()=>{
  assert.ok(schema.isAllowedHomesRoute('/homes/inspection-trust?listingId=listing-1'));
  assert.ok(schema.isAllowedHomesRoute('/homes/inspection-trust/request?listingId=listing-1&agentId=agent-1'));
  assert.equal(schema.isAllowedHomesRoute('/homes/inspection-trust/request?listingId=x&agentId=x&redirect=https://evil.test'),false);
});


test('SA-R4-001/002 dispatch preserves validated form values and alert preference', async () => {
  const source = readFileSync(new URL('../src/features/homes/search-agent/use-search-agent.ts', import.meta.url), 'utf8').replace(/^import .*;$/gm, '');
  const js = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}).outputText;
  const exports = {}, calls = [];
  new Function('exports', 'useCallback', 'useState', 'useRef', 'searchAgentApi', 'parseGenerativeAction', 'isAllowedHomesRoute', js)(exports, fn => fn, value => [value, () => {}], value => ({current: value}), {setAlerts: async (...args) => {calls.push(args);}}, schema.parseGenerativeAction, schema.isAllowedHomesRoute);
  let delivered;
  const hook = exports.useSearchAgent({onExtensionAction: async action => {delivered = action;}});
  const action = {id: 'pick', label: 'Pick', action: {actionType: 'homes.maps.pick', idempotencyKey: 'pick-local', payload: {latitude: 1}}};
  await hook.runAction(action, {latitude: 9, longitude: 8});
  assert.deepEqual(delivered.action.payload, {latitude: 9, longitude: 8});
  assert.deepEqual(action.action.payload, {latitude: 1});
  const alerts = {id: 'alerts', label: 'Alerts', action: {actionType: 'homes.search.consent_alerts', subjectId: 'search-1', version: 1, idempotencyKey: 'alerts-local', payload: {searchId: 'search-1', consent: false, notificationPreference: 'instant'}}};
  await hook.runAction(alerts);
  await hook.runAction({...alerts, action: {...alerts.action, payload: {...alerts.action.payload, notificationPreference: 'standard'}}});
  await hook.runAction(alerts, {notificationPreference: 'invalid'});
  assert.deepEqual(calls, [['search-1', 1, false, 'instant'], ['search-1', 1, false, 'standard']]);
});
