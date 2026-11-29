'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const path=require('node:path');
const root=path.resolve(__dirname,'../modules');
const {LifecycleReader}=require(path.join(root,'lifecycle-reader.cjs'));
const {createAuthentication}=require(path.join(root,'auth.cjs'));
const {DEFAULTS,DAY}=require(path.join(root,'lifecycle.cjs'));
const now=1800000000;
const policy={...DEFAULTS,enabled:true};
const row={id:1,name:'example.com',token:'vws-secret',properties:'{"loginURL":"https://example.com/login"}',plan:'{}',planId:1,contactId:111,lastActivityAt:now-40*DAY};
const ledger={object_id:1,plan_id:1,contact_id:111,starts_at:now-60*DAY,expires_at:now-1,renewals:0,verified_at:now-60*DAY,self_paused:0,domain:'example.com',policy:JSON.stringify(policy)};
function db({missing=false, enabled=1, paid=false}={}) { return {calls:[],async query(sql,args){this.calls.push([sql,args]);if(sql.startsWith('SELECT version')){if(missing)throw Object.assign(new Error(),{code:'ER_NO_SUCH_TABLE'});return[{version:1,enabled}];}if(sql.startsWith('SELECT UNIX'))return[{now}];if(sql.includes('FROM vws_lifecycle_records'))return[ledger];if(sql.startsWith('SELECT a.'))return[{...row,planId:paid?2:1}];return[];}};}
function socket(auth){const {EventEmitter}=require('node:events');const s=new EventEmitter();s.id=String(Math.random());s.handshake={auth};s.nsp={name:'/'};s.conn=new EventEmitter();s.conn.readyState='open';return s;}
async function auth(options,credentials){let result;const a=createAuthentication({getAccounts:()=>({}),getAccountsByName:()=>({}),staticToken:'',callback:async()=>({login:true,site:'https://example.com/'}),...options});await a.authenticate(socket(credentials),e=>{result=e});return result;}
test('unprepared and deployment-gated installs remain legacy; manual suspended rows never enter cache',async()=>{for(const input of [{missing:true},{enabled:0},{}]){const reader=new LifecycleReader(db(input),{clock:()=>now,enforce:false});assert.equal(Object.keys(await reader.load()).length,1);}const d=db({missing:true});d.query=async sql=>{if(sql.startsWith('SELECT version'))throw Object.assign(new Error(),{code:'ER_NO_SUCH_TABLE'});return[{...row,properties:'{"suspended":true}'}];};assert.equal(Object.keys(await new LifecycleReader(d).load()).length,0);});
test('expired trial excluded; paid upgrade retained; no runtime DDL',async()=>{for(const paid of [false,true]){const d=db({paid});const r=new LifecycleReader(d,{enforce:true,clock:()=>now});assert.equal(Object.keys(await r.load()).length,paid?1:0);assert.equal(d.calls.some(([sql])=>/CREATE|ALTER|INSERT|UPDATE/.test(sql)),false);}});
test('suspended detail requires valid token or successful callback, never guessed name/PIN',async()=>{const r=new LifecycleReader(db(),{enforce:true,clock:()=>now});await r.load();const opt={resolveAccount:(k,v)=>r.resolve(k,v),accountState:a=>r.state(a),domainAllowed:(a,s)=>r.domainAllowed(a,s)};const guessed=await auth({...opt,callback:async()=>({login:false})},{account:'example.com',user:'x',pin:'wrong'});assert.equal(guessed.data,undefined);const known=await auth(opt,{account:'example.com',user:'x',pin:'correct'});assert.equal(known.data.code,'account_paused');const token=await auth(opt,{token:'vws-secret'});assert.equal(token.data.code,'account_paused');});
test('lookups use fixed exact identifiers and bounded cache; failures do not disclose diagnostics',async()=>{const d=db();const r=new LifecycleReader(d,{enforce:true,clock:()=>now,capacity:2});await r.load();for(const v of ['vws-secret','x','y'])await r.resolve('token',v);assert.equal(r.cache.size,2);assert.ok(d.calls.some(([sql,args])=>sql.includes('BINARY a.token=BINARY ?')&&args[0]==='vws-secret'));assert.equal(await r.resolve('unknown','x'),null);});
test('domain check needs callback site proof; legacy/static path remains compatible',async()=>{const r=new LifecycleReader(db({paid:true}),{enforce:true,clock:()=>now});const accounts=await r.load();const a=accounts['vws-secret'];assert.equal(r.domainAllowed(a,'https://foreign.com/'),true);a.planId=1;a.lifecycle.expires_at=now+DAY;a.lifecycle.last_activity_at=now;assert.equal(r.domainAllowed(a,'https://foreign.com/'),false);assert.equal(r.domainAllowed(a,'https://www.example.com/'),true);const error=await auth({staticToken:'fixture-static'}, {token:'fixture-static'});assert.equal(error,undefined);});

test('explicit owner pause survives disabled trial enforcement and paid upgrades', async()=>{
 const d=db({enabled:0,paid:true});const original=d.query.bind(d);d.query=async(sql,args)=>sql.startsWith('SELECT account_id,contact_id,paused')?[{account_id:1,contact_id:111,paused:1}]:original(sql,args);
 const r=new LifecycleReader(d,{enforce:false,clock:()=>now});assert.equal(Object.keys(await r.load()).length,0);const a=await r.resolve('token','vws-secret');assert.equal(r.state(a).reason,'self_paused');
});
test('legacy empty PHP property arrays remain usable without inventing permissions', async()=>{
 const d=db({missing:true});const original=d.query.bind(d);d.query=async(sql,args)=>sql.startsWith('SELECT a.')?[{...row,properties:'[]',plan:'[]'}]:original(sql,args);
 assert.equal(Object.keys(await new LifecycleReader(d,{enforce:false,clock:()=>now}).load()).length,1);
});
