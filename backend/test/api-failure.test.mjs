import {test} from 'node:test';
import assert from 'node:assert/strict';
import {apiFailure} from '../../Tools/api-failure.mjs';

const failure=(error,retry='10')=>apiFailure('analysis',
  Response.json({error:{message:'private data',...error}},
    {status:429,headers:{'retry-after':retry}}));

test('a specific billing limit takes precedence over insufficient_quota and never recommends retrying',async()=>{
  for(const code of ['credit_balance_exhausted','api_key_spend_limit_exceeded',
    'project_spend_limit_exceeded','organization_spend_limit_exceeded','organization_usage_limit_exceeded']){
    const message=await failure({code,type:'insufficient_quota'});
    assert.ok(message.includes(code));
    assert.doesNotMatch(message,/private|insufficient_quota|Wait|seconds/);
  }
  assert.match(await failure({type:'insufficient_quota'}),/insufficient_quota/);
});

test('only a rate limit permits a numeric wait time, never arbitrary error or header text',async()=>{
  const rate=await failure({code:'rate_limit_exceeded',type:'tokens'});
  assert.match(rate,/rate_limit_exceeded.*10 seconds/);
  assert.doesNotMatch(rate,/private/);
  for(const code of ['rate_limit_exceeded','sk-private','__proto__']) {
    const message=await failure({code,type:'private'},'private');
    assert.doesNotMatch(message,/private|__proto__|seconds/);
  }
  const opaque=await apiFailure('analysis',new Response('private',{status:429}));
  assert.match(opaque,/HTTP 429/);
  assert.doesNotMatch(opaque,/private/);
});
