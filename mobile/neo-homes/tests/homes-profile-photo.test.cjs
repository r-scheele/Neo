const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');

function picker(result) {
  const exports = {};
  const compiled = ts.transpileModule(fs.readFileSync('src/lib/profile-photo.ts','utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
  const mock = {UIImagePickerPreferredAssetRepresentationMode:{Compatible:'compatible'}, async launchImageLibraryAsync(options) {
    assert.equal(options.base64,true);assert.equal(options.exif,false);assert.equal(options.mediaTypes.join(','),'images');return result;
  }};
  vm.runInNewContext(compiled,{exports,require:()=>mock});
  return exports.pickProfilePhoto;
}
test('selection uses the actual encoded bytes when iOS keeps the original PNG MIME label', async()=>{
  const selected = await picker({canceled:false,assets:[{mimeType:'image/png',base64:'/9j/AA==',fileSize:100}]})();
  assert.equal(selected.contentType,'image/jpeg');assert.equal(selected.dataBase64,'/9j/AA==');
});
test('web PNG and WebP bytes retain their upload types', async()=>{
  for(const [base64,type] of [['iVBORw0KGgoAAA==','image/png'],['UklGRgAAAAAAV0VCUA==','image/webp']]) {
    assert.equal((await picker({canceled:false,assets:[{base64}]})()).contentType,type);
  }
});
test('cancel, unsupported bytes and encoded size are handled before upload', async()=>{
  assert.equal(await picker({canceled:true,assets:[]})(),null);
  await assert.rejects(picker({canceled:false,assets:[{base64:'aGVsbG8='}]}),/JPG, PNG or WebP/);
  await assert.rejects(picker({canceled:false,assets:[{base64:'/9j/'+'A'.repeat(6_666_668),fileSize:1}]}),/5 MB/);
});
