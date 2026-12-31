import {strict as assert} from 'node:assert';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'telltail-deploy-'));
after(() => rmSync(dir, {recursive: true, force: true}));
const deploy = fileURLToPath(new URL('../../.github/scripts/deploy.sh', import.meta.url));
const key = 'a'.repeat(64) + '.zip';
const workerKey = 'b'.repeat(64) + '.zip';
const code = Buffer.from('synthetic release');
const workerCode = Buffer.from('synthetic worker');
const digest = createHash('sha256').update(code).digest('base64');
const workerDigest = createHash('sha256').update(workerCode).digest('base64');
writeFileSync(join(dir, 'asset.' + key), code);
writeFileSync(join(dir, 'asset.' + workerKey), workerCode);
// Repeated CDK synths can leave older ZIPs alongside the two referenced by this release.
writeFileSync(join(dir, 'asset.' + 'd'.repeat(64) + '.zip'), 'unreferenced');
const lambda = (name, S3Key) => ({
  Type: 'AWS::Lambda::Function', Properties: {FunctionName: 'telltail-staging-' + name, Code: {S3Key}},
});

// Exercise the real script with a clean environment and a fake AWS control plane.
writeFileSync(join(dir, 'aws'), `#!/bin/bash
echo "$*" >> "$TRACE"
reject() {
  printf '\\nAn error occurred (%s) when calling the %s operation: %s\\n' "$1" "$2" "$3" >&2
  exit 254
}
case "$1 $2" in
  's3api put-object')
    case "$SCENARIO" in
      retry|recreate) reject PreconditionFailed PutObject 'Already present' ;;
      denied) reject AccessDenied PutObject "$PRIVATE" ;;
    esac ;;
  'cloudformation describe-stacks')
    if [[ "$*" == *WebhookURL* ]]; then
      if [[ "$SCENARIO" == output-error ]]; then reject AccessDenied DescribeStacks "$PRIVATE"; fi
      echo https://test123.execute-api.us-east-2.amazonaws.com/ring/webhook
    elif [[ "$SCENARIO" == create || "$SCENARIO" == recreate ]]; then
      reject ValidationError DescribeStacks 'Stack with id telltail-staging does not exist'
    elif [[ "$SCENARIO" == enhanced ]]; then
      echo 'aws: [ERROR]: An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id telltail-staging does not exist' >&2
      printf '\\nAdditional error details:\\nType: Sender\\n' >&2
      exit 254
    elif [[ "$SCENARIO" == other-stack ]]; then
      reject ValidationError DescribeStacks 'Stack with id telltail-infrastructure does not exist'
    elif [[ "$SCENARIO" == ambiguous ]]; then
      reject ValidationError DescribeStacks "Stack with id telltail-staging does not exist $PRIVATE"
    elif [[ "$SCENARIO" == describe-denied ]]; then
      reject AccessDenied DescribeStacks "Stack with id telltail-staging does not exist $PRIVATE"
    elif [[ "$SCENARIO" == malformed ]]; then
      echo "$PRIVATE"
    elif [[ "$SCENARIO" == rolled-back ]]; then
      echo ROLLBACK_COMPLETE
    elif [[ "$SCENARIO" == busy ]]; then
      echo UPDATE_IN_PROGRESS
    else
      echo CREATE_COMPLETE
    fi ;;
  'cloudformation update-stack')
    if [[ "$SCENARIO" == retry ]]; then
      reject ValidationError UpdateStack 'No updates are to be performed.'
    elif [[ "$SCENARIO" == update-error ]]; then
      reject "$PRIVATE" UpdateStack "$PRIVATE"
    fi ;;
  'cloudformation create-stack'|'cloudformation wait')
    if [[ "$SCENARIO" == wait-error ]]; then reject AccessDenied DescribeStacks "$PRIVATE"; fi ;;
  'lambda get-function-configuration')
    if [[ "$SCENARIO" == hash-error ]]; then reject AccessDenied GetFunctionConfiguration "$PRIVATE"; fi
    case "$4" in
      telltail-staging-web) echo "$DEPLOYED_HASH" ;;
      telltail-staging-analysis) echo "$WORKER_HASH" ;;
      *) echo 'Unexpected Lambda'; exit 1 ;;
    esac ;;
  *) echo 'Unexpected AWS API'; exit 1 ;;
esac
`, {mode: 0o755});
writeFileSync(join(dir, 'curl'), `#!/bin/bash
echo "$*" >> "$TRACE"
if [[ "$*" == *version.json* ]]; then
  if [[ "$SCENARIO" == stale ]]; then echo '{}'; else echo '{"revision":"abcdef123456","releasedAt":"2026-12-31T00:00:00Z"}'; fi
else echo "$RESPONSE"; fi
`, {mode: 0o755});

function simulate(scenario) {
  const trace = join(dir, scenario + '-trace');
  writeFileSync(trace, '');
  // List analysis first to ensure deploy matches by function name.
  const Resources = {Analysis: lambda('analysis', workerKey), Web: lambda('web', key)};
  if (scenario === 'missing') delete Resources.Analysis;
  if (scenario === 'extra') Resources.Other = lambda('other', key);
  if (scenario === 'wrong-name') Resources.Analysis = lambda('other', workerKey);
  if (scenario === 'duplicate') Resources.Analysis = lambda('analysis', key);
  if (scenario === 'missing-zip') Resources.Analysis = lambda('analysis', 'c'.repeat(64) + '.zip');
  writeFileSync(join(dir, 'telltail-staging.template.json'), JSON.stringify({Resources}));
  const result = spawnSync('/bin/bash', [deploy, dir], {encoding: 'utf8', timeout: 5000, env: {
    PATH: dir + ':/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    GITHUB_SHA: 'abcdef123456', GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    TARGET_ACCOUNT: '123456789012', AWS_REGION: 'us-east-2', PRIVATE:'private.example.invalid/123456789012',
    TRACE: trace, SCENARIO: scenario, RESPONSE: scenario === 'open' ? '200' : '401',
    DEPLOYED_HASH: scenario === 'tampered' ? 'different' : digest,
    WORKER_HASH: scenario === 'tampered-worker' ? 'different' : workerDigest,
  }});
  assert.ifError(result.error);
  return {...result, calls: readFileSync(trace, 'utf8')};
}

for (const scenario of ['missing', 'extra', 'wrong-name', 'duplicate', 'missing-zip']) {
  test('deployment rejects ' + scenario + ' before contacting AWS', () => {
    const {status, calls} = simulate(scenario);
    assert.equal(status, 1);
    assert.equal(calls, '');
  });
}

test('a failed initial stack requires operator recovery and cannot be deleted by the publisher', () => {
  const {status, stderr, calls} = simulate('rolled-back');
  assert.equal(status, 1);
  assert.match(stderr, /Refusing deployment while telltail-staging is ROLLBACK_COMPLETE/);
  const operations = calls.split('\n').filter(line => line.startsWith('cloudformation '));
  assert.deepEqual(operations.map(line => line.split(' ')[1]), ['describe-stacks']);
});

for (const scenario of ['create', 'update', 'retry', 'recreate', 'enhanced']) {
  test('deployment ' + scenario + ' uses the restricted role and verifies Lambda and HTTPS', () => {
    const {status, stderr, calls} = simulate(scenario);
    assert.equal(status, 0, stderr);
    const uploads = calls.split('\n').filter(line => line.startsWith('s3api put-object'));
    assert.equal(uploads.length, 2);
    for (const [name, hash] of [[key, digest], [workerKey, workerDigest]]) {
      assert.ok(uploads.some(line => line.includes('--key ' + name + ' --body asset.' + name)
        && line.includes('--checksum-sha256 ' + hash + ' --if-none-match *')));
    }
    const mode = ['create', 'recreate', 'enhanced'].includes(scenario) ? 'create' : 'update';
    assert.ok(calls.includes(mode + '-stack --stack-name telltail-staging'));
    assert.ok(calls.includes('--role-arn arn:aws:iam::123456789012:role/telltail-staging-cloudformation --parameters ParameterKey=ReleasedAt'));
    assert.equal(calls.includes('wait stack-' + mode + '-complete'), scenario !== 'retry');
    assert.match(calls, /get-function-configuration --function-name telltail-staging-web/);
    assert.match(calls, /get-function-configuration --function-name telltail-staging-analysis/);
    assert.doesNotMatch(calls, /lambda invoke|secretsmanager|sqs /);
    assert.match(calls, /\/ring\/webhook/);
  });
}

for (const [scenario, error] of [
  ['denied', 'AccessDenied'], ['busy', 'UPDATE_IN_PROGRESS'],
  ['describe-denied', 'AccessDenied'], ['other-stack', 'ValidationError'],
  ['ambiguous', 'ValidationError'], ['malformed', 'unexpected stack status'],
  ['update-error', 'AWS CLI error'], ['wait-error', 'AccessDenied'],
  ['hash-error', 'AccessDenied'], ['output-error', 'AccessDenied'],
  ['tampered', 'digest differs'], ['tampered-worker', 'analysis package digest differs'],
  ['stale', 'Unexpected live web revision'], ['open', 'accepted an unsigned webhook'],
]) {
  test('deployment stops on ' + scenario, () => {
    const {status, stderr, stdout, calls} = simulate(scenario);
    assert.equal(status, 1);
    assert.ok(stderr.includes(error), stderr);
    assert.doesNotMatch(stdout+stderr, /private\.example|123456789012/);
    if (['busy','denied','describe-denied','other-stack','ambiguous','malformed'].includes(scenario)) {
      assert.doesNotMatch(calls, /(?:update|create)-stack/);
    }
    if (scenario.startsWith('tampered')) assert.doesNotMatch(calls, /\/ring\/webhook/);
  });
}
