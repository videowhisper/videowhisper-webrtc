'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const {normalizeStreamingProperties:normalize}=require('../modules/stream-properties.cjs');
const {LifecycleReader}=require('../modules/lifecycle-reader.cjs');
for(const [name,input,expected] of [
 ['canonical',{frameRate:30},30],['legacy',{framerate:15},15],
 ['canonical lower',{frameRate:15,framerate:30},15],['legacy lower',{frameRate:30,framerate:15},15],
 ['canonical zero does not erase legacy cap',{frameRate:0,framerate:15},15],
 ['legacy zero does not erase canonical cap',{frameRate:15,framerate:0},15],
 ['numeric strings and fractional rates',{frameRate:'29.97',framerate:'15.5'},'15.5'],
 ['invalid canonical retains valid legacy',{frameRate:'bad',framerate:15},15],
 ['hex is not a numeric plan grant',{frameRate:'0x10',framerate:20},20],
 ['legacy unlimited',{framerate:0},0]
])test(`canonical plan normalization: ${name}`,()=>{
 const before=JSON.stringify(input),result=normalize({...input,unrelated:{kept:true}});
 assert.equal(result.frameRate,expected);assert.equal(Object.hasOwn(result,'framerate'),false);assert.deepEqual(result.unrelated,{kept:true});assert.equal(JSON.stringify(input),before);
});
test('native active and suspended lookup decoding has one canonical plan key',()=>{
 const reader=new LifecycleReader({});
 const result=reader.decode({id:1,properties:'{}',plan:'{"frameRate":30,"framerate":15,"width":640}'},null,null);
 assert.deepEqual(result.plan,{frameRate:15,width:640});
});
// Optional private modules do not belong in the public Free export. This regression runs only when installed.
const privateModule=require('node:path').join(__dirname,'../modules/restream.js');
if(fs.existsSync(privateModule))test('actual restream validator applies canonical, old and conflicting plan limits',()=>{
 const source=fs.readFileSync(privateModule,'utf8');
 const expression=source.match(/  const validateRestreamAgainstPlan = ([\s\S]*?\n  \});/)[1];
 const restreams={owned:{stream:{streamInfo:{frameRate:20}}}};
 const validate=vm.runInNewContext('('+expression+')',{restreams,trialBudget:require('../modules/restream-trial.cjs'),normalizeStreamingProperties:normalize});
 for(const plan of[{frameRate:15},{framerate:15},{frameRate:30,framerate:15},{frameRate:15,framerate:30}]){
  const result=validate('owned','stream',{plan,properties:{}});assert.equal(result.valid,false);assert.equal(result.issues[0].type,'frameRate');assert.equal(result.issues[0].limit,15);
 }
 assert.equal(validate('owned','stream',{plan:{frameRate:30},properties:{}}).valid,true);
});

test('version-one compatibility mirror derives from one stricter canonical value',()=>{
 const {legacyStreamProperties}=require('../modules/stream-properties.cjs');const original={frameRate:30,framerate:15};const result=legacyStreamProperties(original);assert.deepEqual(result,{frameRate:15,framerate:15});assert.deepEqual(original,{frameRate:30,framerate:15});
});
const nginxModule=require('node:path').join(__dirname,'../modules/nginx.js');
if(fs.existsSync(nginxModule))test('actual NGINX quality decision uses the same conservative canonical ceiling',()=>{
 const source=fs.readFileSync(nginxModule,'utf8');const code=source.match(/const frameRateLimit = normalizeStreamingProperties\(accountInfo.plan\).frameRate;\n\s*if \(frameRateLimit[^\n]+/)[0];
 for(const [plan,denied]of[[{frameRate:15},true],[{framerate:15},true],[{frameRate:30,framerate:15},true],[{frameRate:15,framerate:30},true],[{frameRate:30},false]]){
  const result=vm.runInNewContext('const issues=[];'+code+';issues',{accountInfo:{plan},streamInfo:{frameRate:20},normalizeStreamingProperties:normalize});assert.equal(result.includes('frameRate'),denied);
 }
});
