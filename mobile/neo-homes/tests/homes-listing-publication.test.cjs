const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');
const element = (type,props)=>({type,props});
function load(path,modules){const exports={};const code=ts.transpileModule(fs.readFileSync(path,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;vm.runInNewContext(code,{exports,require:name=>{assert.ok(modules[name],name);return modules[name];}});return exports;}
function nodes(tree){const out=[],pending=[tree];while(pending.length){const node=pending.shift();if(!node||typeof node!=='object')continue;out.push(node);pending.push(...[node.props?.children].flat(Infinity));}return out;}
const flush=()=>new Promise(setImmediate);
class ApiError extends Error {}
const published={id:'own-listing',status:'published',version:5,missingFields:[],media:[]};
function harness(responses){
  const state=[],calls=[];let cursor=0,draft={...published,status:'review'};
  const components=new Proxy({},{get:(_,name)=>String(name)});
  const screen=load('src/features/homes/listings-flow/components/review-view.tsx',{
    react:{useState(initial){const i=cursor++;if(!(i in state))state[i]=initial;return[state[i],value=>{state[i]=typeof value==='function'?value(state[i]):value;}];}},
    'react/jsx-runtime':{jsx:element,jsxs:element},'react-native':components,'expo-status-bar':components,
    'expo-router':{useRouter:()=>({replace(){},canGoBack:()=>false})},
    '@/features/homes/rental-costs/cost-breakdown':components,'@/components/homes/handoff':components,'@/components/load-error':components,'@/components/ui':components,
    '@/lib/local-api':{LocalApiError:ApiError},
    '@/features/homes/listings/use-homes-listings':{useListingDraft:()=>({data:draft,loading:false,refresh:async()=>{},apply:value=>{draft=value;}})},
    '@/features/homes/listings/api':{keepListingPrivate:async()=>{},stageReview:async()=>({review:{confirmationToken:'same-reviewed-token',rentalCosts:{},summary:'Controlled review'}}),publishListing:async(...args)=>{calls.push(args);const next=responses.shift();if(next instanceof Error)throw next;return next;}},
    '../format':{REVIEW_ROWS:[],availabilitySentence:()=>'',listingTitle:()=>'',rentAmount:()=>'',rentPeriodLabel:()=>'',statusLabel:value=>value,statusTone:()=>'',statusIcon:()=>''},
    './bits':{...components,CONNECTION_MESSAGE:'Connection failed',FlowAlert:'FlowAlert',FlowButton:'FlowButton',FlowSheet:'FlowSheet',ScreenFooter:'ScreenFooter',NavBack:'NavBack',Photo:'Photo',flowErrorMessage:()=> 'Connection failed'},
  });
  const render=()=>{cursor=0;return screen.ReviewView({listingId:'own-listing'});};
  const sheet=tree=>nodes(tree).find(node=>node.type==='FlowSheet'&&node.props.visible);
  async function confirm(){nodes(render()).find(n=>n.type==='FlowButton'&&n.props.title==='Publish listing').props.onPress();await flush();const confirmation=sheet(render());nodes(confirmation).find(n=>n.props.accessibilityRole==='checkbox').props.onPress();nodes(sheet(render())).find(n=>n.type==='FlowButton'&&n.props.title==='Publish listing').props.onPress();await flush();}
  return{render,sheet,confirm,calls};
}
test('publish API preserves the server warning beside its authoritative draft',async()=>{
  const response={draft:published,matchingWarning:'Published; matching unavailable.'};
  const api=load('src/features/homes/listings/api.ts',{'@/lib/local-api':{apiJson:async(path,init)=>{assert.equal(path,'/publish/own-listing');assert.equal(init.method,'POST');return response;}},'./paths':{listingsPaths:{publish:id=>'/publish/'+id}}});
  assert.equal(await api.publishListing('own-listing',{confirmationToken:'token'}),response);
});
test('matching warning and retry failure stay visible, and retry uses the same completed publication',async()=>{
  const warning='Your apartment is published. Retry matching.';
  const h=harness([{draft:published,matchingWarning:warning},new Error('offline'),{draft:published}]);
  await h.confirm();
  let success=h.sheet(h.render());assert.ok(nodes(success).some(n=>n.type==='FlowAlert'&&n.props.message===warning));
  nodes(success).find(n=>n.type==='FlowButton'&&n.props.title==='Retry matching').props.onPress();await flush();
  success=h.sheet(h.render());assert.ok(nodes(success).some(n=>n.type==='FlowAlert'&&n.props.message==='Connection failed'));
  nodes(success).find(n=>n.type==='FlowButton'&&n.props.title==='Retry matching').props.onPress();await flush();
  assert.equal(h.calls.length,3);assert.equal(JSON.stringify(h.calls[0]),JSON.stringify(h.calls[2]));
  assert.equal(nodes(h.sheet(h.render())).some(n=>n.props.title==='Retry matching'),false);
});
test('a current withdrawal cannot be presented as a successful publication',async()=>{
  const h=harness([{draft:{...published,status:'withdrawn'}}]);await h.confirm();
  assert.equal(h.sheet(h.render()),undefined);
  assert.ok(nodes(h.render()).some(n=>n.type==='Pill'&&n.props.label==='withdrawn'));
  assert.ok(nodes(h.render()).some(n=>n.type==='FlowAlert'&&/no longer published/.test(n.props.message)));
});
