import assert from 'node:assert/strict';
import test from 'node:test';
import {checkIdentity,workloadIdentity} from '../../aws/identity.mjs';
import {handler,runJob} from '../../aws/analysis.mjs';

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
      return Response.json(response,{status});
    },
  });
  return {authenticate,calls};
}

test('one STS issue and one restricted JWT exchange, with no user-selected audience or redirects',async()=>{
  const {authenticate,calls}=fixture();
  assert.deepEqual(await authenticate(),{token});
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
