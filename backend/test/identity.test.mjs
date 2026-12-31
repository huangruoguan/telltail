import assert from 'node:assert/strict';
import test from 'node:test';
import {checkIdentity,workloadIdentity} from '../../aws/identity.mjs';
import {handler,runJob} from '../../aws/analysis.mjs';
import {rejection} from '../../aws/openai-error.mjs';

const env={OPENAI_IDENTITY_PROVIDER_ID:'idp_example',OPENAI_SERVICE_ACCOUNT_ID:'user-example'};
const jwt='synthetic.subject.token';
const seconds=1_900_000_000;
const token='short-lived.test.token';
const scope='api.files.read api.files.write api.responses.read api.responses.write';
const result={token_type:'Bearer',access_token:token,expires_at:seconds+298,scope};
function fixture({response=result,status=200,failAt,config=env}={}) {
  const calls=[];
  const authenticate=()=>workloadIdentity({
    env:config,now:()=>seconds*1000,
    async issue(options) {
      calls.push(['sts',options]);
      if(failAt==='sts') throw Error(jwt);
      return failAt==='invalid'?'invalid':jwt;
    },
    async request(url,options) {
      calls.push([url,options]);
      if(failAt==='exchange') throw Error(token);
      if(failAt==='timeout') throw new DOMException(token,'TimeoutError');
      if(failAt==='network') throw new TypeError(token);
      return Response.json(response,{status});
    },
  });
  return {authenticate,calls};
}

test('one STS issue and one restricted JWT exchange, with no user-selected audience or redirects',async()=>{
  const {authenticate,calls}=fixture();
  assert.deepEqual(await authenticate(),{token,expiresAt:result.expires_at*1000});
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],['sts',{SigningAlgorithm:'ES384',Audience:['https://api.openai.com/v1'],DurationSeconds:300}]);
  const [url,opts]=calls[1];
  assert.equal(url,'https://auth.openai.com/oauth/token');
  assert.equal(opts.method,'POST');
  assert.equal(opts.redirect,'error');
  assert.equal(opts.cache,'no-store');
  assert.deepEqual(opts.headers,{'Content-Type':'application/json'});
  assert.deepEqual(JSON.parse(opts.body),{
    grant_type:'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token_type:'urn:ietf:params:oauth:token-type:jwt',
    subject_token:jwt,identity_provider_id:env.OPENAI_IDENTITY_PROVIDER_ID,
    service_account_id:env.OPENAI_SERVICE_ACCOUNT_ID,
  });
});

test('the token exchange has 30 seconds and reports a timeout separately from a permission denial',async t=>{
  const deadlines=[];
  t.mock.method(AbortSignal,'timeout',ms=>{deadlines.push(ms);return new AbortController().signal});
  const probe=fixture({failAt:'timeout'});
  assert.deepEqual(await checkIdentity(probe.authenticate),{authenticated:false,stage:'exchange-timeout'});
  assert.deepEqual(deadlines,[30000]);
  assert.equal(probe.calls.length,2);
  for(const [options,expected] of [
    [{failAt:'timeout'},{failure:'exchange-timeout',code:'authTimeout',delayMs:5000}],
    [{failAt:'network'},{failure:'exchange',code:'authUnavailable',delayMs:5000}],
    [{status:502},{failure:'exchange',code:'authUnavailable',delayMs:5000}],
    [{status:403},{failure:'exchange-403',code:'credentials'}],
    [{status:429},{failure:'exchange-429',code:'quota'}],
  ]) assert.deepEqual(await fixture(options).authenticate(),expected);
});

test('only explicit transient rejections provide a retry delay and error details are stripped',async()=>{
  const rate={type:'rate_limit_error',message:token};
  const check=(headers,fields={})=>rejection(Response.json({error:rate,...fields},{status:429,headers}),false,()=>seconds*1000);
  for(const [headers,delayMs] of [
    [{},5000],[{'retry-after':'0'},5000],[{'retry-after-ms':'6012'},6012],
    [{'retry-after':new Date((seconds+15)*1000).toUTCString()},15000],
    [{'retry-after':'-1'},null],[{'retry-after-ms':'bad'},null],[{'x-should-retry':'false'},null],
  ]) assert.deepEqual(await check(headers),{code:'rateLimit',delayMs});
  for(const fields of [{error:{code:'insufficient_quota'}},{error:{type:'insufficient_quota',code:'rate_limit_exceeded'}},
    {id:'response'},{usage:{}},{output:[]}]) assert.deepEqual(await check({},fields),{code:'quota'});
});

test('authentication probe returns only a fixed result and never accepts a queue message or supplied endpoint',async()=>{
  const {authenticate,calls}=fixture();
  assert.deepEqual(await checkIdentity(authenticate),{authenticated:true});
  assert.equal(calls.length,2);
  for(const event of [{Records:[]},{url:'https://example.invalid'},{id:'a'}]) {
    await assert.rejects(handler({checkWorkloadIdentity:true,...event}),{message:'Analysis job unavailable.'});
  }
});

test('redacted diagnostic fails closed on missing configuration, malformed credentials and excess permissions',async()=>{
  for(const [opts,stage,n] of [
    [{config:{}},'configuration',0],
    [{config:{...env,OPENAI_SERVICE_ACCOUNT_ID:'sk-invalid'}},'configuration',0],
    [{failAt:'sts'},'sts',1],[{failAt:'invalid'},'sts',1],[{failAt:'exchange'},'exchange',2],
    [{status:403},'exchange-403',2],[{status:429},'exchange-429',2],
    ...[{access_token:'bad\nheader'},{token_type:'other'},{expires_at:seconds+5},{expires_at:seconds+600},
      {expires_at:null}].map(fields=>[{response:{...result,...fields}},'token',2]),
    ...[undefined,'','api.responses.write',scope+' api.model.request',scope+' api.admin.write']
      .map(value=>[{response:{...result,scope:value}},'permissions',2]),
  ]) {
    const {authenticate,calls}=fixture(opts);
    assert.deepEqual(await checkIdentity(authenticate),{authenticated:false,stage});
    assert.equal(calls.length,n);
  }
});

test('failed workload authentication settles once before download, upload or paid calls',async()=>{
  const {authenticate,calls}=fixture({failAt:'exchange'});
  const messages=[];
  let network=0;
  await runJob('example',{remaining:()=>420000,authenticate,
    async call(m){messages.push(m);return {action:'download',attempt:'one'}},
    async request(){network++;throw Error('unexpected')}});
  assert.equal(calls.length,2);
  assert.equal(network,0);
  assert.deepEqual(messages,[{step:'prepare',id:'example'},
    {step:'finish',id:'example',attempt:'one',failure:'credentials'}]);
});
