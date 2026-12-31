import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

test('a foreground update waits for unsaved settings and in-flight requests',async()=>{
  const source=readFileSync(new URL('../../web/app.js',import.meta.url),'utf8');
  const logic=source.slice(source.indexOf("const revision="),source.indexOf('function settings()'));
  let reloads=0, version='abcdefabcdef';
  const info={};
  const context={document:{hidden:false,getElementById:()=>info},pending:false,sheet:{open:false},
    location:{reload:()=>reloads++},
    fetch:async (url,opts)=>{
      assert.equal(url,'/version.json');
      assert.equal(opts.cache,'no-store');
      assert.equal(opts.credentials,'omit');
      return {ok:true,json:async()=>({revision:version,releasedAt:'2026-12-31T12:00:00Z'})};
    }};
  runInNewContext(logic.replace('__TELLTAIL_BUILD__',version),context);
  await context.checkBuild();
  assert.match(info.textContent,/Build abcdefab · Deployed/);
  context.sheet.open=true;
  version='123456789abc';
  await context.checkBuild();
  context.pending=true;
  context.sheet.open=false;
  context.applyUpdate();
  assert.equal(reloads,0);
  context.pending=false;
  context.applyUpdate();
  context.applyUpdate();
  assert.equal(reloads,1);
  context.fetch=()=>Promise.reject(Error('offline'));
  await context.checkBuild();
  assert.equal(reloads,1);
});
