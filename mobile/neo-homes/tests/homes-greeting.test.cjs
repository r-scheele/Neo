const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');
const { execFileSync } = require('node:child_process');
const compiled = ts.transpileModule(fs.readFileSync('src/lib/profile.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const exportsMock = {};
vm.runInNewContext(compiled, { exports: exportsMock, Date });
const { arrivalGreeting } = exportsMock;
for (const [hour, minute, expected] of [[0,0,'evening'],[4,59,'evening'],[5,0,'morning'],[11,59,'morning'],[12,0,'afternoon'],[16,59,'afternoon'],[17,0,'evening'],[23,59,'evening']]) {
  test(`device-local greeting at ${hour}:${minute}`, () => {
    assert.equal(arrivalGreeting({ firstName: ' Abdul ', fullName: 'Abdul Example' }, new Date(2026,10,5,hour,minute)), `Good ${expected}, Abdul.`);
  });
}
test('uses only supplied names and preserves long names for wrapping', () => {
  const now = new Date(2026,10,5,8);
  for (const user of [null, {}, { firstName: '  ', fullName: '' }, { firstName: '+2348000000000' }, { fullName: 'person@example.test' }]) assert.equal(arrivalGreeting(user, now), 'Good morning.');
  assert.equal(arrivalGreeting({ firstName: '', fullName: 'Ada Obi' }, now), 'Good morning, Ada Obi.');
  const name = 'Abdul'.repeat(10);
  assert.equal(arrivalGreeting({ firstName: name }, now), `Good morning, ${name}.`);
});
test('same instant follows device timezone instead of UTC/server time', () => {
  const code = `${compiled}\nprocess.stdout.write(exports.arrivalGreeting(null,new Date('2026-11-05T11:30:00Z')));`;
  for (const [TZ, greeting] of [['Africa/Lagos','Good afternoon.'], ['America/Toronto','Good morning.'], ['Asia/Tokyo','Good evening.']]) {
    assert.equal(execFileSync(process.execPath, ['-e',code], { env: { ...process.env, TZ }, encoding: 'utf8' }), greeting);
  }
});

test('Home recalculates on focus/foreground, uses updated account name, and removes the listener', () => {
  let hour = 4, name = 'Abdul', focus, foreground, removed = 0, cursor = 0;
  const slots = [];
  class DeviceDate extends Date { constructor(...args) { if (args.length) super(...args); else super(2026,10,5,hour); } }
  const react = { useState(value) { const i=cursor++; if (!(i in slots)) slots[i]=typeof value==='function'?value():value; return [slots[i], value=>{slots[i]=value;}]; }, useCallback: fn=>fn };
  const components = new Proxy({}, { get: (_,key)=>String(key) });
  const jsx = (type,props)=>({type,props});
  const requireMock = key => {
    if (key==='react') return react;
    if (key==='react/jsx-runtime') return { jsx,jsxs:jsx };
    if (key==='expo-router') return { useRouter:()=>({}), useFocusEffect:fn=>{focus=fn;} };
    if (key==='react-native') return { ...components, AppState:{addEventListener(event,fn) { assert.equal(event,'change');foreground=fn;return {remove(){removed++;}};}} };
    if (key==='react-native-safe-area-context') return {useSafeAreaInsets:()=>({top:0})};
    if (key==='@/lib/auth/local-session') return {useLocalAuth:()=>({user:{firstName:name},isLoaded:true})};
    if (key==='@/lib/profile') return {arrivalGreeting};
    return components;
  };
  const source = ts.transpileModule(fs.readFileSync('src/app/(app)/home.tsx','utf8'), { compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  const output={};
  vm.runInNewContext(source, {require:requireMock,exports:output,Date:DeviceDate});
  const render = ()=>{cursor=0;return output.default();};
  const text = tree=>JSON.stringify(tree);
  assert.match(text(render()), /Good evening, Abdul\./);
  const cleanup=focus();
  hour=5; foreground('active');
  assert.match(text(render()), /Good morning, Abdul\./);
  hour=12; foreground('background');
  assert.match(text(render()), /Good morning, Abdul\./);
  foreground('active');
  name='Ada';
  assert.match(text(render()), /Good afternoon, Ada\./);
  cleanup();assert.equal(removed,1);
  hour=17; focus();
  assert.match(text(render()), /Good evening, Ada\./);
});
