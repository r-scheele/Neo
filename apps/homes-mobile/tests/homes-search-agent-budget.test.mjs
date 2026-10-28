import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import ts from 'typescript';

const source=readFileSync(new URL('../src/features/homes/search-agent/cards.tsx',import.meta.url),'utf8');
const body=source.slice(source.indexOf('export function BudgetCard('),source.indexOf('export function AlertConsentCard(')).replace(/^export /,'');
const js=ts.transpileModule(body,{compilerOptions:{jsx:ts.JsxEmit.React,jsxFactory:'h',module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const names=['CardShell','View','Row','Text','TextField','SegmentedControl','Button','ActionRow'];
const h=(type,props,...children)=>({type,props:props??{},children});
function walk(node,predicate){if(!node||typeof node!=='object')return;if(predicate(node))return node;for(const child of(node.children??[]).flat(Infinity)){const found=walk(child,predicate);if(found)return found;}}

test('SA-R3-001 opening and saving a budget preserves every kobo',()=>{
 for(const minorUnits of [12345,999,101,400000000]){
  let call=0,submitted;
  const useState=initial=>[call++===0?true:initial,()=>{}];
  const BudgetCard=new Function('useState','h','formatNaira',...names,js+';return BudgetCard;')(useState,h,String,...names);
  const tree=BudgetCard({card:{title:'Budget',actions:[{action:{actionType:'homes.search.set_budget'}}]},data:{searchId:'test-search',version:1,currency:'NGN',maxRentMinorUnits:minorUnits,maxRentPeriod:'monthly',feeTreatment:'rent_only'},onAction:(_,payload)=>{submitted=payload;}});
  const input=walk(tree,node=>node.type==='TextField'&&node.props.label==='Maximum rent (₦)');
  assert.equal(input.props.value,String(minorUnits/100));
  walk(tree,node=>node.type==='Button'&&node.props.title==='Save').props.onPress();
  assert.equal(submitted?.maxRentMinorUnits,minorUnits);
 }
});
