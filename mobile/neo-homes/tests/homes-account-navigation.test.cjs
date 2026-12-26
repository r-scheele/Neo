const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const test=require('node:test');
const ts=require('typescript');
const h=(type,props)=>({type,props});
const components=new Proxy({},{get:(_,name)=>String(name)});
function load(path,modules){const exports={};const code=ts.transpileModule(fs.readFileSync(path,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;vm.runInNewContext(code,{exports,require:name=>{assert.ok(modules[name],name);return modules[name];}});return exports;}
function nodes(tree){const out=[],pending=[tree];while(pending.length){const n=pending.shift();if(!n||typeof n!=='object')continue;out.push(n);pending.push(...[n.props?.children].flat(Infinity));}return out;}
const react={useEffect(){},useCallback:fn=>fn,useRef:initial=>({current:initial}),useState:initial=>[typeof initial==='function'?initial():initial,()=>{}]};
test('onboarding keeps branding and Browse while opening existing guest-safe Settings',()=>{
 const pushed=[];
 const screen=load('src/app/onboarding.tsx',{'expo-image':{Image:'Image'},'expo-router':{useLocalSearchParams:()=>({}),useRouter:()=>({push:path=>pushed.push(path)})},'expo-status-bar':components,react,'react-native':{...components,View:'View',ScrollView:'ScrollView',Pressable:'Pressable',useWindowDimensions:()=>({width:375,height:812})},nativewind:{styled:component=>component},'react-native-safe-area-context':{useSafeAreaInsets:()=>({top:47,bottom:34})},'@/components/brand/wordmark':{Wordmark:'Wordmark'},'@/components/onboarding/page-dots':components,'@/components/onboarding/slides':{slides:[]},'@/components/ui':components,'@/lib/cn':{cn:()=>''},'react/jsx-runtime':{jsx:h,jsxs:h}});
 const tree=nodes(screen.default());assert.equal(tree.filter(n=>n.type==='Wordmark').length,1);
 tree.find(n=>n.props.accessibilityLabel==='Settings').props.onPress();
 tree.find(n=>n.props.accessibilityLabel==='Browse apartments').props.onPress();
 assert.equal(pushed.join(','),'/settings,/browse');
});
for(const signedIn of [false,true])test('Search removes account actions and logo but keeps guest/signed-in Back, signedIn='+signedIn,()=>{
 const destinations=[];
 const screen=load('src/features/homes/search-flow/browse-screen.tsx',{'expo-router':{useFocusEffect(){},useRouter:()=>({canGoBack:()=>false,replace:path=>destinations.push(path)})},'expo-status-bar':components,react,'react-native':{View:'View',ScrollView:'ScrollView',RefreshControl:'RefreshControl',useWindowDimensions:()=>({fontScale:1}),Keyboard:{dismiss(){}}},'react-native-safe-area-context':{useSafeAreaInsets:()=>({top:47})},'@/components/ui':components,'@/lib/auth/local-session':{useLocalAuth:()=>({isSignedIn:signedIn})},'@/lib/local-api':{apiJson:async()=>{throw new Error('render must not save or fetch via an unintended effect');}},'@/lib/homes/format':{formatNairaMinorUnits:()=>''},'@/lib/homes/last-browse':{lastBrowse(){}},'react/jsx-runtime':{jsx:h,jsxs:h}});
 const tree=nodes(screen.default());assert.equal(tree.some(n=>['Wordmark','Avatar','AccountActions'].includes(n.type)),false);
 assert.equal(tree.some(n=>n.type==='IconButton'&&n.props.icon==='settings'),false);
 tree.find(n=>n.props.accessibilityLabel==='Back').props.onPress();
 assert.equal(destinations[0],signedIn?'/home':'/onboarding');
 assert.ok(tree.some(n=>n.type==='TextField'&&n.props.returnKeyType==='search'));
});

function helpHarness(signedIn, topics, canGoBack=false){
 const destinations=[],slots=[];let cursor=0;
 const state={useMemo:fn=>fn(),useState(initial){const index=cursor++;if(!(index in slots))slots[index]=initial;return[slots[index],value=>{slots[index]=typeof value==='function'?value(slots[index]):value;}];}};
 const screen=load('src/app/homes/privacy-notifications/help.tsx',{'expo-router':{useRouter:()=>({canGoBack:()=>canGoBack,back:()=>destinations.push('back'),replace:path=>destinations.push(path),push:path=>destinations.push(path)})},'expo-status-bar':components,react:state,'react-native':{View:'View',ScrollView:'ScrollView'},'@/components/homes/handoff':components,'@/components/ui':components,'@/features/homes/privacy-notifications/hooks':{useHomesHelp:()=>({data:{topics},loading:false})},'@/features/homes/privacy-flow/ui':components,'@/lib/auth/local-session':{useLocalAuth:()=>({isSignedIn:signedIn})},'react/jsx-runtime':{jsx:h,jsxs:h}});
 return{render(){cursor=0;return nodes(screen.default());},destinations};
}
for(const signedIn of [false,true]){
 test('Help article keeps private actions signed-in only and Back stays public for guests, signedIn='+signedIn,()=>{
  const topic={id:'listing',title:'Listing an apartment',summary:'Private draft',sections:[{heading:'Review',body:'Confirm publication.'}]};
  const screen=helpHarness(signedIn,[topic]);
  screen.render().find(n=>n.type==='PrivacyRow').props.onPress();
  let tree=screen.render();const matches=tree.find(n=>n.type==='Button'&&n.props.title==='My matches');
  assert.equal(!!matches,signedIn);
  if(matches){matches.props.onPress();assert.equal(screen.destinations.pop(),'/homes/search-agent/matches');}
  tree.find(n=>n.type==='NavBack').props.onPress();
  tree=screen.render();assert.ok(tree.some(n=>n.type==='PrivacyRow'));
  tree.find(n=>n.type==='NavBack').props.onPress();
  assert.equal(screen.destinations.at(-1),signedIn?'/homes/privacy-notifications':'/settings');
 });
 test('empty Help has a valid existing destination, signedIn='+signedIn,()=>{
  const screen=helpHarness(signedIn,[]);const action=screen.render().find(n=>n.type==='EmptyPanel').props.action;
  assert.equal(action.title,signedIn?'Back to profile':'Back to settings');action.onPress();
  assert.equal(screen.destinations[0],signedIn?'/profile':'/settings');
 });
}
test('Help retains normal history Back for guests',()=>{
 const screen=helpHarness(false,[],true);screen.render().find(n=>n.type==='NavBack').props.onPress();assert.equal(screen.destinations[0],'back');
});
