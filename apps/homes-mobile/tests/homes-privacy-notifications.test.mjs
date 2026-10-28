import assert from 'node:assert/strict';
import test from 'node:test';

// The pure parts of the Homes privacy and notification client. They carry no
// React Native import, so they run on plain node.
const { homesPushDecision, homesPushOutcomeMessage } = await import(
  '../src/features/homes/privacy-notifications/push-state.ts'
);

test('a refused phone notification permission is never asked again and the app stays usable', () => {
  const denied = homesPushDecision('denied', false);
  assert.equal(denied.shouldAsk, false);
  assert.equal(denied.canRegister, false);
  assert.equal(denied.appStaysUsable, true);
  assert.match(denied.description, /phone settings/);

  const askedAlready = homesPushDecision('unknown', true);
  assert.equal(askedAlready.shouldAsk, false);
  assert.equal(askedAlready.appStaysUsable, true);
  assert.match(askedAlready.description, /already declined/);
});

test('a build without a push module stays usable and never pretends to register', () => {
  const unsupported = homesPushDecision('unsupported', false);
  assert.equal(unsupported.shouldAsk, false);
  assert.equal(unsupported.canRegister, false);
  assert.equal(unsupported.appStaysUsable, true);
  assert.match(unsupported.description, /inside the app/);
  assert.match(homesPushOutcomeMessage('unsupported', null), /inside the app/);
});

test('the permission is asked once and a granted permission registers the phone', () => {
  const first = homesPushDecision('unknown', false);
  assert.equal(first.shouldAsk, true);
  assert.equal(first.canRegister, true);

  const granted = homesPushDecision('granted', true);
  assert.equal(granted.shouldAsk, false);
  assert.equal(granted.canRegister, true);
  assert.match(homesPushOutcomeMessage('granted', 'ExponentPushToken[abc]'), /registered/);
  assert.match(homesPushOutcomeMessage('granted', null), /could not be registered/);
});

const { canSubmitHomesReport } = await import('../src/features/homes/privacy-notifications/report-state.ts');
test('reports accept required evidence and allow optional evidence to be omitted', () => {
  const required = {requiresEvidence:true,evidenceKinds:['text']};
  const input = {listingId:'fixture-listing',reason:required,evidenceKind:null,evidenceNote:''};
  assert.equal(canSubmitHomesReport(input),false);
  assert.equal(canSubmitHomesReport({...input,evidenceKind:'text',evidenceNote:'Asked me to send money for a code'}),true);
  assert.equal(canSubmitHomesReport({...input,evidenceKind:'text',evidenceNote:'  '}),false);
  assert.equal(canSubmitHomesReport({...input,evidenceKind:'unknown',evidenceNote:'Evidence'}),false);
  assert.equal(canSubmitHomesReport({...input,reason:{...required,requiresEvidence:false}}),true);
  assert.equal(canSubmitHomesReport({...input,listingId:undefined}),false);
});

// Execute the actual preparation module with only native storage replaced.
// This is an isolated adapter check, not proof of OS permission or delivery.
test('supported permission preparation retries registration without prompting again', async () => {
  const { readFile } = await import('node:fs/promises');
  const { stripTypeScriptTypes } = await import('node:module');
  const modulePath=new URL('../src/features/homes/privacy-notifications/push.ts',import.meta.url);
  const statePath=new URL('../src/features/homes/privacy-notifications/push-state.ts',import.meta.url);
  let source=await readFile(modulePath,'utf8');
  source=source.replace('import * as SecureStore from "expo-secure-store";',`
    export const testStore={value:null,fail:false};
    const SecureStore={
      async getItemAsync(){if(testStore.fail)throw new Error('unavailable');return testStore.value;},
      async setItemAsync(_key,value){if(testStore.fail)throw new Error('unavailable');testStore.value=value;}
    };
  `).replace('"./push-state"',JSON.stringify(statePath.href));
  const runtime=await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`);
  let asks=0,tokenReads=0;
  runtime.configureHomesPushAdapter({name:'recording-supported',supported:true,
    async getPermission(){return 'granted';},async requestPermission(){asks++;return 'granted';},
    async getToken(){tokenReads++;return tokenReads===1?null:'ExponentPushToken[isolated]';}});
  assert.deepEqual(await runtime.prepareHomesPushRegistration(),{permission:'granted',token:null,refused:true});
  assert.deepEqual(await runtime.prepareHomesPushRegistration(),{permission:'granted',token:'ExponentPushToken[isolated]',refused:false});
  assert.equal(asks,0);
  runtime.configureHomesPushAdapter({name:'recording-denied',supported:true,
    async getPermission(){return 'denied';},async requestPermission(){asks++;return 'granted';},
    async getToken(){throw new Error('denied permission must never read a token');}});
  assert.equal((await runtime.prepareHomesPushRegistration()).permission,'denied');
  assert.equal((await runtime.prepareHomesPushRegistration()).permission,'denied');
  assert.equal(asks,0);
  runtime.testStore.fail=true;
  runtime.configureHomesPushAdapter({name:'recording-unknown',supported:true,
    async getPermission(){return 'unknown';},async requestPermission(){asks++;return 'denied';},
    async getToken(){throw new Error('refusal must never read a token');}});
  await runtime.prepareHomesPushRegistration();
  await runtime.prepareHomesPushRegistration();
  assert.equal(asks,1,'storage failure must not repeat permission prompt during this run');
});
