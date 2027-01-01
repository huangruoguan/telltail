import {strict as assert} from 'node:assert';
import {execFileSync} from 'node:child_process';
import {randomBytes,createECDH} from 'node:crypto';
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {Template} from 'aws-cdk-lib/assertions';
import {createStaging} from '../staging-stack.mjs';
import {packageAnalysis, packageStaging} from '../../Tools/package-staging.mjs';

const outdir = mkdtempSync(join(tmpdir(), 'telltail-cdk-'));
after(() => rmSync(outdir, {recursive: true, force: true}));
const {app, foundation, infrastructure, stack} = createStaging(outdir);
const assembly = app.synth();
const base = assembly.getStackArtifact(foundation.artifactId).template;
const release = assembly.getStackArtifact(stack.artifactId).template;
const infra = assembly.getStackArtifact(infrastructure.artifactId).template;
// Resolve only explicit cross-stack exports, so every reference is checked.
const linked = JSON.parse(JSON.stringify({...release,Resources:{...release.Resources,...infra.Resources}}), (_, value) => {
  const name = value?.['Fn::ImportValue'];
  if (!name) return value;
  const output = Object.values(base.Outputs).find(o => o.Export?.Name === name);
  assert.ok(output, 'unresolved export ' + name);
  return output.Value;
});
const template = Template.fromJSON({Resources: {...base.Resources, ...linked.Resources}, Outputs: linked.Outputs});
const single = (type, match = () => true) => {
  const entries = Object.entries(template.findResources(type)).filter(([id, r]) => match(r.Properties, id));
  assert.equal(entries.length, 1, type);
  const [[id, resource]] = entries;
  return {id, ...resource.Properties, ref: {Ref: id}, attr: name => ({'Fn::GetAtt': [id, name]})};
};
const api = single('AWS::ApiGatewayV2::Api');
const web = single('AWS::Lambda::Function', p => p.FunctionName === 'telltail-staging-web');
const worker = single('AWS::Lambda::Function', p => p.FunctionName === 'telltail-staging-analysis');
const functionARN = f => ({'Fn::Join': ['', [
  'arn:aws:lambda:us-east-2:', {Ref: 'AWS::AccountId'}, ':function:' + f.FunctionName,
]]});
const functionARNs = [functionARN(worker), functionARN(web)];
const table = single('AWS::DynamoDB::Table');
const config = single('AWS::SecretsManager::Secret', (_, id) => id === 'Config');
const openAI = single('AWS::SecretsManager::Secret', (_, id) => id === 'OpenAI');
const logs = single('AWS::Logs::LogGroup', p => p.LogGroupName === '/aws/lambda/' + web.FunctionName);
const workerLogs = single('AWS::Logs::LogGroup', p => p.LogGroupName === '/aws/lambda/' + worker.FunctionName);
const jobs = single('AWS::SQS::Queue', p => p.QueueName === 'telltail-staging-analysis-jobs');
const failures = single('AWS::SQS::Queue', p => p.QueueName === 'telltail-staging-analysis-failures');
function getRole(name) {
  const [id, resource] = Object.entries(template.findResources('AWS::IAM::Role'))
    .find(([id]) => id.startsWith(name));
  return {...resource.Properties, ref: {Ref:id}, attr: key => ({'Fn::GetAtt': [id, key]})};
}
const role = getRole('RuntimeRole');
const analysisRole = getRole('AnalysisRole');
const github = getRole('GitHub');
const execution = getRole('Execution');
const publisher = getRole('InfraGitHub');
const apply = getRole('InfraExecution');

function grants(identity, expected) {
  assert.equal(identity.ManagedPolicyArns, undefined);
  assert.equal(identity.Policies.length, 1);
  const actions = {};
  for (const statement of identity.Policies[0].PolicyDocument.Statement) {
    assert.equal(statement.Effect, 'Allow');
    assert.ok(statement.Resource);
    if ([statement.Resource].flat().includes('*')) {
      assert.equal(identity, analysisRole);
      assert.equal(statement.Action, 'sts:GetWebIdentityToken');
    }
    for (const action of [statement.Action].flat()) {
      assert.ok(!actions[action]);
      actions[action] = statement;
    }
  }
  assert.deepEqual(Object.keys(actions).sort(), expected.sort());
  return actions;
}

test('OIDC accepts only the immutable repository identity on main through the release workflow', () => {
  template.resourceCountIs('AWS::IAM::Role', 8);
  const provider = single('AWS::IAM::OIDCProvider');
  assert.equal(provider.Url, 'https://token.actions.githubusercontent.com');
  assert.deepEqual(provider.ClientIdList, ['sts.amazonaws.com']);
  const statements = github.AssumeRolePolicyDocument.Statement;
  assert.equal(statements.length, 1);
  const [trust] = statements;
  assert.equal(trust.Action, 'sts:AssumeRoleWithWebIdentity');
  assert.equal(trust.Effect, 'Allow');
  assert.deepEqual(Object.keys(trust.Principal), ['Federated']);
  const [condition, created, existing] = trust.Principal.Federated['Fn::If'];
  assert.equal(condition, 'CreateProvider');
  assert.deepEqual(created, provider.ref);
  assert.match(JSON.stringify(existing), /oidc-provider\/token\.actions\.githubusercontent\.com/);
  assert.deepEqual(trust.Condition, {StringEquals: {
    'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
    'token.actions.githubusercontent.com:sub': 'repo:huangruoguan@2547877/telltail@1517973494:ref:refs/heads/main',
    'token.actions.githubusercontent.com:job_workflow_ref':
      'huangruoguan/telltail/.github/workflows/deploy.yml@refs/heads/main',
  }});
  for (const [identity, service] of [[execution, 'cloudformation'], [apply, 'cloudformation'], [role, 'lambda'], [analysisRole, 'lambda']]) {
    assert.deepEqual(identity.AssumeRolePolicyDocument.Statement, [{
      Action: 'sts:AssumeRole', Effect: 'Allow', Principal: {Service: service + '.amazonaws.com'},
    }]);
  }
});

test('GitHub can publish a new ZIP and apply exactly one stack with the dedicated execution role', () => {
  const allowed = grants(github, ['iam:PassRole', 's3:PutObject', 'lambda:GetFunctionConfiguration',
    'cloudformation:CreateStack', 'cloudformation:UpdateStack', 'cloudformation:DescribeStacks']);
  assert.deepEqual(allowed['iam:PassRole'].Resource, execution.attr('Arn'));
  assert.deepEqual(allowed['iam:PassRole'].Condition, {StringEquals: {'iam:PassedToService': 'cloudformation.amazonaws.com'}});
  const types = ['AWS::Lambda::Function', 'AWS::Lambda::Permission', 'AWS::ApiGatewayV2::Route',
    'AWS::ApiGatewayV2::Stage', 'AWS::ApiGatewayV2::Integration'];
  assert.deepEqual(Object.values(release.Resources).map(r => r.Type).sort(), [...types, 'AWS::Lambda::Function'].sort());
  for (const action of ['CreateStack', 'UpdateStack', 'DescribeStacks']) {
    const policy = allowed['cloudformation:' + action];
    assert.deepEqual(policy.Resource['Fn::Join'][1], [
      'arn:aws:cloudformation:us-east-2:', {Ref: 'AWS::AccountId'}, ':stack/telltail-staging/*',
    ]);
    if (action !== 'DescribeStacks') assert.deepEqual(policy.Condition, {
      ArnEquals: {'cloudformation:RoleArn': execution.attr('Arn')},
      Null: {'cloudformation:ResourceTypes': 'false'},
      'ForAllValues:StringEquals': {'cloudformation:ResourceTypes': types},
    });
  }
  const bucket = single('AWS::S3::Bucket');
  assert.deepEqual(Object.values(bucket.PublicAccessBlockConfiguration), [true, true, true, true]);
  assert.equal(bucket.VersioningConfiguration.Status, 'Enabled');
  const put = allowed['s3:PutObject'];
  assert.deepEqual(put.Resource, {'Fn::Join': ['', [bucket.attr('Arn'), '/*.zip']]});
  assert.deepEqual(put.Condition, {Null: {'s3:if-none-match': 'false'}});
  assert.deepEqual(allowed['lambda:GetFunctionConfiguration'].Resource, functionARNs);
});

test('CloudFormation can manage exactly two functions and pass only their roles, with API access confined to web', () => {
  const allowed = grants(execution, ['iam:PassRole', 's3:GetObject', 'lambda:CreateFunction',
    'lambda:GetFunction', 'lambda:GetFunctionConfiguration', 'lambda:UpdateFunctionCode',
    'lambda:UpdateFunctionConfiguration', 'lambda:DeleteFunction', 'lambda:ListTags', 'lambda:TagResource',
    'lambda:UntagResource', 'lambda:GetPolicy', 'lambda:RemovePermission', 'lambda:AddPermission',
    'apigateway:GET', 'apigateway:POST', 'apigateway:PATCH', 'apigateway:DELETE', 'apigateway:TagResource']);
  assert.deepEqual(allowed['iam:PassRole'].Resource, [analysisRole.attr('Arn'), role.attr('Arn')]);
  assert.deepEqual(allowed['iam:PassRole'].Condition, {StringEquals: {'iam:PassedToService': 'lambda.amazonaws.com'}});
  assert.deepEqual(allowed['s3:GetObject'].Resource, {'Fn::Join': ['', [single('AWS::S3::Bucket').attr('Arn'), '/*.zip']]});
  assert.deepEqual(allowed['lambda:AddPermission'].Condition, {StringEquals: {'lambda:Principal': 'apigateway.amazonaws.com'}});
  // Run #5 failed on the collection ARN. Keep tagging separate from the broader CRUD paths.
  assert.deepEqual(allowed['apigateway:TagResource'], {
    Effect: 'Allow', Action: 'apigateway:TagResource',
    Resource: {'Fn::Join': ['', ['arn:', {Ref: 'AWS::Partition'}, ':apigateway:us-east-2::/apis/', api.ref, '/stages']]},
  });
  for (const [action, policy] of Object.entries(allowed)) {
    if (action.startsWith('lambda:')) {
      const webOnly = ['lambda:AddPermission', 'lambda:RemovePermission', 'lambda:GetPolicy'].includes(action);
      assert.deepEqual(policy.Resource, webOnly ? functionARN(web) : functionARNs, action);
    }
    if (action.startsWith('apigateway:')) for (const resource of [policy.Resource].flat()) {
      const parts = resource['Fn::Join'][1];
      assert.deepEqual(parts.slice(0, 4), ['arn:', {Ref: 'AWS::Partition'}, ':apigateway:us-east-2::/apis/', api.ref]);
      assert.match(parts[4], /^\/(routes|stages|integrations)(\/\*)?$/);
    }
  }
});

test('one throttled HTTP proxy invokes only the staging handler', () => {
  assert.equal(api.ProtocolType, 'HTTP');
  assert.equal(api.CorsConfiguration, undefined);
  const stage = single('AWS::ApiGatewayV2::Stage');
  assert.deepEqual(stage.ApiId, api.ref);
  assert.equal(stage.StageName, '$default');
  assert.equal(stage.AutoDeploy, true);
  assert.deepEqual(stage.DefaultRouteSettings, {ThrottlingBurstLimit: 20, ThrottlingRateLimit: 5});
  const route = single('AWS::ApiGatewayV2::Route');
  assert.equal(route.RouteKey, '$default');
  const proxy = single('AWS::ApiGatewayV2::Integration');
  assert.equal(proxy.IntegrationType, 'AWS_PROXY');
  assert.equal(proxy.PayloadFormatVersion, '2.0');
  assert.deepEqual(proxy.IntegrationUri, web.attr('Arn'));
  assert.ok(web.Timeout * 1000 < proxy.TimeoutInMillis);
  const permission = single('AWS::Lambda::Permission');
  assert.equal(permission.Principal, 'apigateway.amazonaws.com');
  assert.deepEqual(permission.FunctionName, web.attr('Arn'));
  assert.ok(permission.SourceArn['Fn::Join'][1].some(part => part.Ref === api.id));
});

test('callback outputs use the same origin as the deployed app', () => {
  const origin = api.attr('ApiEndpoint');
  const outputs = {StagingOrigin: {Value: origin}};
  assert.deepEqual(base.Outputs.ConfigArn.Value, config.ref);
  for (const [key, path] of Object.entries({
    TokenExchangeURL: '/ring/token', AccountLinkURL: '/ring/link', WebhookURL: '/ring/webhook',
    AppHomepageURL: '/', GoogleRedirectURI: '/auth/callback',
  })) {
    outputs[key] = {Value: {'Fn::Join': ['', [origin, path]]}};
  }
  assert.deepEqual(template.toJSON().Outputs, outputs);
});

test('configuration stays out of the template and Lambda environment', () => {
  template.resourceCountIs('AWS::SecretsManager::Secret', 2);
  template.resourceCountIs('AWS::Logs::LogGroup', 2);
  for (const secret of [config, openAI]) {
    assert.equal(secret.SecretString, undefined);
    assert.equal(secret.GenerateSecretString, undefined);
    assert.equal(base.Resources[secret.id].UpdateReplacePolicy, 'Retain');
  }
  assert.deepEqual(base.Outputs.OpenAISecretArn.Value, openAI.ref);
  assert.deepEqual(web.Environment.Variables, {
    RELEASED_AT: {Ref:'ReleasedAt'},
    PILOT_TABLE: table.ref, PILOT_SECRET: config.ref, PILOT_ORIGIN: api.attr('ApiEndpoint'), JOBS_URL: jobs.ref,
  });
  assert.equal(web.Handler, 'aws/index.handler');
  assert.equal(web.Runtime, 'nodejs24.x');
  assert.deepEqual(web.Architectures, ['arm64']);
  assert.equal(table.BillingMode, 'PAY_PER_REQUEST');
  assert.deepEqual(table.KeySchema, [{AttributeName: 'pk', KeyType: 'HASH'}]);
  assert.equal(logs.RetentionInDays, 7);
  for (const {id} of [table, config, openAI]) {
    assert.equal(template.toJSON().Resources[id].DeletionPolicy, 'Retain');
  }
  template.resourceCountIs('AWS::S3::Bucket', 1);
  template.resourceCountIs('AWS::Events::Rule', 0);
});

test('web can read the exact household key, transact on diary, budget and notification keys and enqueue jobs', () => {
  assert.deepEqual(web.Role, role.attr('Arn'));
  assert.equal(role.ManagedPolicyArns, undefined);
  template.resourceCountIs('AWS::IAM::Policy', 0);
  assert.equal(role.Policies.length, 1);
  const source = {ArnEquals: {'lambda:SourceFunctionArn': functionARN(web)}};
  const keys = {...source, Null: {'dynamodb:LeadingKeys': 'false'},
    'ForAllValues:StringLike': {'dynamodb:LeadingKeys': ['ANALYSIS#STATE', 'DIARY#????-??-??','NOTIFY#NEXT','NOTIFY#STATE']}};
  const webPolicy = linked.Resources.WebAccess.Properties;
  assert.deepEqual(webPolicy.RoleName, role.ref);
  assert.deepEqual(role.Policies[0].PolicyDocument.Statement, [
    {Effect: 'Allow', Action: 'secretsmanager:GetSecretValue', Resource: config.ref},
    {Effect: 'Allow', Action: 'dynamodb:UpdateItem', Resource: table.attr('Arn'),
      Condition: {Null: {'dynamodb:LeadingKeys': 'false'},
        'ForAllValues:StringEquals': {'dynamodb:LeadingKeys': ['staging-v1']}}},
    {Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: logs.attr('Arn')},
  ]);
  assert.deepEqual(webPolicy.PolicyDocument.Statement, [
    {Effect: 'Allow', Action: 'dynamodb:GetItem', Resource: table.attr('Arn'),
      Condition: {...source, Null: {'dynamodb:LeadingKeys': 'false'},
        'ForAllValues:StringEquals': {'dynamodb:LeadingKeys': ['staging-v1']}}},
    {Effect: 'Allow', Action: 'dynamodb:GetItem', Resource: table.attr('Arn'), Condition: keys},
    {Effect: 'Allow', Action: 'dynamodb:UpdateItem', Resource: table.attr('Arn'),
      Condition: {...keys, 'ForAnyValue:StringEquals': {'dynamodb:EnclosingOperation': ['TransactWriteItems']}}},
    {Effect: 'Allow', Action: 'sqs:SendMessage', Resource: jobs.attr('Arn'), Condition: source},
  ]);
});

test('one mapping in infrastructure, no public worker or database and config permissions', () => {
  template.resourceCountIs('AWS::Lambda::Function', 2);
  const trigger = single('AWS::Lambda::EventSourceMapping');
  assert.equal(base.Resources[trigger.id], undefined);
  assert.deepEqual(infra.Resources[trigger.id].DependsOn, ['WebAccess','WorkerAccess']);
  assert.deepEqual(linked.Resources[trigger.id].Properties, {BatchSize:1, Enabled:true, EventSourceArn:jobs.attr('Arn'),
    Tags:[{Key:'TelltailStack',Value:'telltail-infrastructure'}],
    FunctionName:functionARN(worker), ScalingConfig:{MaximumConcurrency:2}});
  for (const type of ['AWS::Lambda::Url',
    'AWS::SecretsManager::ResourcePolicy']) template.resourceCountIs(type, 0);
  assert.deepEqual(worker.Role, analysisRole.attr('Arn'));
  assert.deepEqual(worker.Environment.Variables, {
    OPENAI_IDENTITY_PROVIDER_ID: {Ref:'OpenAIIdentityProviderId'},
    OPENAI_SERVICE_ACCOUNT_ID: {Ref:'OpenAIServiceAccountId'},
    JOBS_ARN: jobs.attr('Arn'), WEB_ARN:functionARN(web),
  });
  for (const id of ['OpenAIIdentityProviderId','OpenAIServiceAccountId']) {
    assert.equal(base.Parameters[id].Default, undefined);
    const pattern = new RegExp('^' + base.Parameters[id].AllowedPattern + '$');
    assert.ok(pattern.test('idp_synthetic') && !pattern.test('sk-synthetic'));
    assert.deepEqual(base.Outputs[id+'Output'], {Value:{Ref:id}, Export:{Name:'telltail-foundation:'+id}});
  }
  assert.equal(worker.Handler, 'aws/analysis.handler');
  assert.equal(worker.Runtime, 'nodejs24.x');
  assert.deepEqual(worker.Architectures, ['arm64']);
  assert.deepEqual(worker.LoggingConfig, {LogGroup: workerLogs.ref});
  assert.equal(workerLogs.RetentionInDays, 7);
  const allowed = grants(analysisRole, ['sts:GetWebIdentityToken', 'sqs:ReceiveMessage', 'sqs:DeleteMessage',
    'sqs:GetQueueAttributes', 'logs:CreateLogStream', 'logs:PutLogEvents']);
  const workerPolicy=linked.Resources.WorkerAccess.Properties;
  assert.deepEqual(workerPolicy.RoleName,analysisRole.ref);
  assert.deepEqual(workerPolicy.PolicyDocument.Statement,[{Effect:'Allow', Action:'lambda:InvokeFunction',
    Resource:functionARN(web),Condition:{ArnEquals: {'lambda:SourceFunctionArn': functionARN(worker)}}}]);
  assert.deepEqual(allowed['sts:GetWebIdentityToken'].Condition, {
    ArnEquals: {'lambda:SourceFunctionArn': functionARN(worker)},
    StringEquals: {'aws:RequestedRegion':'us-east-2','sts:SigningAlgorithm':'ES384','sts:SubjectMode':'AWSIdentity'},
    Null: {'sts:IdentityTokenAudience':'false'},
    'ForAllValues:StringEquals': {'sts:IdentityTokenAudience':['https://api.openai.com/v1']},
    NumericLessThanEquals: {'sts:DurationSeconds':300},
  });
  for (const [action, policy] of Object.entries(allowed)) {
    const target = action.startsWith('sqs:') ? jobs.attr('Arn') :
      action.startsWith('logs:') ? workerLogs.attr('Arn') : '*';
    assert.deepEqual(policy.Resource, target, action);
  }
});

test('the foundation owns two short-lived encrypted queues with TLS denials and restricted dead-letter routing', () => {
  template.resourceCountIs('AWS::SQS::Queue', 2);
  template.resourceCountIs('AWS::SQS::QueuePolicy', 2);
  for (const queue of [jobs, failures]) {
    assert.equal(queue.MaximumMessageSize, 4096);
    assert.equal(queue.SqsManagedSseEnabled, true);
    const policy = single('AWS::SQS::QueuePolicy', p => p.Queues[0].Ref === queue.id);
    assert.deepEqual(policy.Queues, [queue.ref]);
    assert.deepEqual(policy.PolicyDocument.Statement, [{
      Action: 'sqs:*', Effect: 'Deny', Condition: {Bool: {'aws:SecureTransport': 'false'}},
      Principal: {AWS: '*'}, Resource: queue.attr('Arn'),
    }]);
  }
  assert.equal(worker.Timeout, 420);
  assert.equal(jobs.VisibilityTimeout, 6 * worker.Timeout);
  assert.equal(jobs.MessageRetentionPeriod, 86400);
  assert.equal(failures.MessageRetentionPeriod, 172800);
  assert.deepEqual(jobs.RedriveAllowPolicy, {redrivePermission: 'denyAll'});
  assert.deepEqual(jobs.RedrivePolicy, {deadLetterTargetArn: failures.attr('Arn'), maxReceiveCount: 5});
  assert.deepEqual(failures.RedriveAllowPolicy, {redrivePermission: 'byQueue', sourceQueueArns: [
    {'Fn::Join': ['', ['arn:aws:sqs:us-east-2:', {Ref: 'AWS::AccountId'}, ':' + jobs.QueueName]]},
  ]});
});

test('CDK stages two reproducible, separate ZIPs, without local files or tooling', () => {
  const zips = readdirSync(outdir).filter(path => path.endsWith('.zip'));
  assert.deepEqual(zips.sort(), [web, worker].map(f => 'asset.' + f.Code.S3Key).sort());
  const workerArchive = join(outdir, 'asset.' + worker.Code.S3Key);
  assert.deepEqual(readFileSync(workerArchive), readFileSync(packageAnalysis()));
  assert.deepEqual(execFileSync('/usr/bin/unzip', ['-Z1', workerArchive], {encoding: 'utf8'}).trim().split('\n'),
    ['aws/analysis.mjs','aws/identity.mjs','aws/openai-error.mjs','backend/analysis.mjs','backend/auth.mjs','backend/feeding.mjs','backend/ring-download.mjs','backend/ring-clip.mjs','backend/video.mjs']);
  const archive = join(outdir, 'asset.' + web.Code.S3Key);
  const entries = execFileSync('/usr/bin/unzip', ['-Z1', archive], {encoding: 'utf8'}).trim().split('\n');
  assert.equal(new Set(entries).size, 45);
  for(const path of ['camera-connection','meal-clock','notifications','ring-coverage','warnings','web-push'])
    assert.ok(entries.includes('backend/'+path+'.mjs'));
  assert.ok(entries.includes('aws/push-vendor.cjs'));
  assert.ok(entries.includes('web/assets/ring.jpg'));
  assert.ok(entries.includes('web/theme.js'));
  assert.ok(entries.includes('web/assets/theme.m4a'));
  assert.ok(entries.includes('backend/household.mjs'));
  assert.ok(entries.includes('backend/recording.mjs'));
  assert.ok(entries.includes('backend/ring-download.mjs'));
  assert.ok(!entries.includes('backend/recording-check.mjs') && !entries.includes('backend/ring-clip.mjs'));
  assert.ok(!entries.includes('backend/video.mjs') && !entries.includes('backend/motion.mjs'));
  for (const path of entries.filter(p => p.endsWith('.mjs'))) {
    const source = execFileSync('/usr/bin/unzip', ['-p', archive, path], {encoding:'utf8'});
    assert.doesNotMatch(source, /api\.openai\.com|OPENAI_API_KEY|input_video_reference/);
  }
  for (const path of entries) {
    if(path==='aws/push-vendor.cjs' || path==='web/assets/theme.m4a') continue;
    assert.match(path, /^(?:aws\/(?:index|staging)\.mjs|backend\/[a-z-]+\.mjs|web\/(?:assets\/)?[\w-]+\.(?:html|js|css|webmanifest|svg|png)|web\/assets\/(?:portrait|wordmark|paper|mealtime|journal)\.webp|web\/assets\/ring\.jpg|web\/assets\/LUCIDE-LICENSE)$/);
  }
  assert.ok(entries.includes('aws/index.mjs'));
  assert.ok(entries.includes('web/index.html'));
  assert.deepEqual(readFileSync(archive), readFileSync(packageStaging()));
});

test('the packaged worker rejects malformed deliveries without reading secrets or logging events', async () => {
  const unpacked = join(outdir, 'analysis');
  execFileSync('/usr/bin/unzip', ['-q', join(outdir, 'asset.' + worker.Code.S3Key), '-d', unpacked]);
  const path = join(unpacked, 'aws/analysis.mjs');
  for (const file of [path,join(unpacked,'aws/identity.mjs'),join(unpacked,'aws/openai-error.mjs')]) {
    assert.doesNotMatch(readFileSync(file,'utf8'), /console\.|PILOT_SECRET|OPENAI_SECRET|OPENAI_API_KEY|client-secrets-manager|client-dynamodb|client-sqs/);
  }
  const {handler} = await import(pathToFileURL(path).href);
  await assert.rejects(handler({Records:[]}), {message: 'Analysis job unavailable.'});
  await assert.rejects(handler({checkWorkloadIdentity:true,Records:[]}), {message:'Analysis job unavailable.'});
});

test('the packaged receiver serves the PWA and rejects unsigned motion before reading configuration', async () => {
  const unpacked = join(outdir, 'unpacked');
  execFileSync('/usr/bin/unzip', ['-q', join(outdir, 'asset.' + web.Code.S3Key), '-d', unpacked]);
  const {stagingHandler} = await import(pathToFileURL(join(unpacked, 'aws/staging.mjs')).href);
  const host = 'staging.example.org';
  let reads = 0;
  const handle = stagingHandler({
    origin: 'https://' + host,
    configuration: async () => {
      reads++;
      return {clientID: 'test', clientSecret: 'test', secret: Buffer.alloc(32).toString('base64')};
    },
  });
  const send = (method, rawPath, rawQueryString='') => handle({
    version: '2.0', rawPath, rawQueryString, headers: {host},
    requestContext: {domainName: host, http: {method}},
  });
  assert.equal((await send('POST', '/ring/webhook')).statusCode, 401);
  for(const path of ['/api/v1/ring/check-recording','/api/v1/ring/check-hostname']) {
    assert.equal((await send('POST',path)).statusCode,404);
    assert.equal((await send('GET',path)).statusCode,404);
  }
  for(const path of ['web/app.js','web/client.js']) {
    assert.doesNotMatch(readFileSync(join(unpacked,path),'utf8'),/check-recording|check-hostname|reviewCheck|runCheck|runHostname/);
  }
  assert.equal(reads, 0);
  const build = await send('GET','/version.json');
  assert.equal(build.headers['cache-control'],'no-store');
  assert.equal(JSON.parse(build.body).revision,process.env.TELLTAIL_REVISION?.slice(0,12) || '__TELLTAIL_BUILD__');
  const guest=await send('GET','/api/v1/session');
  assert.equal(guest.statusCode,200);
  assert.deepEqual(JSON.parse(guest.body),{signedIn:false,demo:false});
  assert.equal((await send('GET','/api/v1/diary')).statusCode,401);
  assert.equal(reads,0);
  const page = await send('GET', '/');
  assert.equal(page.statusCode, 200);
  assert.deepEqual(Buffer.from(page.body, page.isBase64Encoded ? 'base64' : 'utf8'),
    readFileSync(join(unpacked, 'web/index.html')));
  const imageTypes={jpg:'image/jpeg',webp:'image/webp',png:'image/png'};
  for (const name of ['portrait.webp', 'wordmark.webp', 'paper.webp', 'mealtime.webp', 'journal.webp', 'meal-icons.png', 'ring.jpg']) {
    const path = '/assets/' + name;
    const image = await send('GET', path);
    assert.equal(image.statusCode, 200);
    assert.equal(image.headers['content-type'],imageTypes[name.split('.').at(-1)]);
    assert.equal(image.isBase64Encoded, true);
    assert.deepEqual(Buffer.from(image.body, 'base64'), readFileSync(join(unpacked, 'web', path)));
  }
  assert.equal((await send('GET', '/assets/unknown.webp')).statusCode, 404);
  assert.equal((await send('GET', '/assets/unknown.jpg')).statusCode, 404);
  const cache=readFileSync(join(unpacked, 'web/sw.js'), 'utf8');
  for(const version of ['test-v1','camera-v2']) {
    const worker=await send('GET','/sw.js','push='+version);
    assert.equal(worker.statusCode,200);
    assert.equal(worker.headers['content-type'],'text/javascript');
    assert.equal(Buffer.from(worker.body,worker.isBase64Encoded?'base64':'utf8').toString(),cache);
  }
  assert.match(cache,/Camera connection restored/);
  assert.match(cache,/Telltail test/);
  assert.match(cache, /'\/assets\/ring\.jpg'/);
  assert.match(cache, /'\/assets\/meal-icons\.png'/);
});

test('the packaged Web Push sender signs and encrypts an alert for a synthetic subscription',async()=>{
  const dir=join(outdir,'push');
  execFileSync('/usr/bin/unzip',['-q',join(outdir,'asset.'+web.Code.S3Key),'-d',dir]);
  const {default:library}=await import(pathToFileURL(join(dir,'aws/push-vendor.cjs')).href);
  const {webPush}=await import(pathToFileURL(join(dir,'backend/web-push.mjs')).href);
  const endpoint='https://web.push.apple.com/test';
  const key=createECDH('prime256v1');
  const device={endpoint,keys:{p256dh:key.generateKeys('base64url'),auth:randomBytes(16).toString('base64url')}};
  const message={tag:'z'.repeat(32),day:'2027-01-02',meal:'Breakfast'};
  let calls=0;
  const sender=webPush(library,async (url,opts)=>{
    calls++;
    assert.equal(url,endpoint);
    assert.equal(opts.redirect,'error');
    assert.equal(opts.method,'POST');
    assert.equal(opts.headers.TTL,300);
    assert.equal(opts.headers.Topic,message.tag);
    assert.equal(opts.headers['Content-Encoding'],'aes128gcm');
    assert.match(opts.headers.Authorization,/^vapid t=.+, k=/);
    assert.ok(opts.body.length>JSON.stringify(message).length);
    assert.ok(!opts.body.includes('Breakfast'));
    return new Response(null,{status:201});
  });
  const keys=sender.keys();
  assert.equal(await sender.send('https://example.org',keys,device,message),201);
  for(const url of ['http://web.push.apple.com/token','https://web.push.apple.com.evil.invalid/test',
    'https://web.push.apple.com@127.0.0.1/','https://web.push.apple.com:8080/x','https://127.0.0.1/push',
    'https://fcm.googleapis.com/unrelated','https://example.org/path','https://web.push.apple.com/x?redirect=1'])
    await assert.rejects(sender.send('https://example.org',keys,{...device,endpoint:url},message),{status:422});
  await assert.rejects(sender.send('https://example.org',keys,{endpoint,keys:{}},message),{status:422});
  assert.equal(calls,1);
});

test('infrastructure workflow pins both stacks to separate service roles and CI previews', () => {
  const deployer=getRole('FoundationExecution');
  assert.equal(deployer.RoleName,'telltail-foundation-cloudformation');
  assert.deepEqual(deployer.AssumeRolePolicyDocument,apply.AssumeRolePolicyDocument);
  assert.equal(publisher.RoleName,'telltail-infrastructure-github');
  const trust=structuredClone(github.AssumeRolePolicyDocument);
  trust.Statement[0].Condition.StringEquals['token.actions.githubusercontent.com:job_workflow_ref'] =
    'huangruoguan/telltail/.github/workflows/infrastructure.yml@refs/heads/main';
  assert.deepEqual(publisher.AssumeRolePolicyDocument,trust);
  const statements=publisher.Policies[0].PolicyDocument.Statement;
  const rules=action=>statements.filter(s=>[s.Action].flat().includes(action));
  const target=name=>({'Fn::Join':['',['arn:aws:cloudformation:us-east-2:',{Ref:'AWS::AccountId'},':stack/telltail-'+name+'/*']]});
  const names={'cloudformation:ChangeSetName':['telltail-ci-*',{'Fn::Join':['',[
    'arn:aws:cloudformation:us-east-2:',{Ref:'AWS::AccountId'},':changeSet/telltail-ci-*/*']]}]};
  assert.deepEqual(statements.flatMap(s=>s.Action).sort(),['iam:PassRole',...['GetTemplate','DescribeStacks',
    'ListChangeSets','DescribeStackEvents','CreateChangeSet','CreateChangeSet','ExecuteChangeSet',
    'DescribeChangeSet','DeleteChangeSet'].map(x=>'cloudformation:'+x)].sort());
  const [pass]=rules('iam:PassRole');
  assert.deepEqual(new Set(pass.Resource),new Set([apply.attr('Arn'),deployer.attr('Arn')]));
  assert.deepEqual(pass.Condition,{StringEquals:{'iam:PassedToService':'cloudformation.amazonaws.com'}});
  for(const [name,role] of [['foundation',deployer],['infrastructure',apply]]){
    const rule=rules('cloudformation:CreateChangeSet').find(s=>JSON.stringify(s.Resource)===JSON.stringify(target(name)));
    assert.deepEqual(rule.Condition,{StringLike:{'cloudformation:ChangeSetName':'telltail-ci-*'},
      ArnEquals:{'cloudformation:RoleArn':role.attr('Arn')},
      Null:{'cloudformation:TemplateUrl':'true','cloudformation:ImportResourceTypes':'true'}});
  }
  for(const op of ['DescribeChangeSet','ExecuteChangeSet','DeleteChangeSet']){
    const [rule]=rules('cloudformation:'+op);
    assert.deepEqual(rule.Resource,['foundation','infrastructure'].map(target));
    assert.deepEqual(rule.Condition,{[op==='DescribeChangeSet'?'StringLikeIfExists':'StringLike']:names});
  }
  const grants=deployer.Policies[0].PolicyDocument.Statement;
  assert.deepEqual(grants.flatMap(s=>s.Action).filter(a=>a.startsWith('apigateway:')),['apigateway:GET']);
  for(const s of grants){
    assert.equal(s.Effect,'Allow');
    assert.doesNotMatch(JSON.stringify(s.Action),/\*|PassRole|SecretValue|Item|Query|Scan|GetObject|AssumeRole|InvokeFunction|DeleteTable|UpdateAssumeRolePolicy|GetLogEvents/);
    if(s.Action==='apigateway:GET'){
      assert.deepEqual(s.Resource,{'Fn::Join':['',['arn:aws:apigateway:us-east-2::/apis/',api.ref]]});
    } else if(s.Resource==='*'){
      assert.equal(s.Action,'logs:DescribeLogGroups');
      assert.equal(s.Condition.StringEquals['aws:RequestedRegion'],'us-east-2');
    } else for(const arn of [s.Resource].flat())assert.match(JSON.stringify(arn),/telltail-/);
  }
});

test('only two runtime roles have boundaries, each exactly covering the baseline and approved supplement',()=>{
  template.resourceCountIs('AWS::IAM::ManagedPolicy',2);
  for(const [identity,key] of [[role,'WebAccess'],[analysisRole,'WorkerAccess']]){
    const limit=base.Resources[identity.PermissionsBoundary.Ref];
    assert.equal(limit.Type,'AWS::IAM::ManagedPolicy');
    assert.equal(limit.Properties.Roles,undefined);
    assert.deepEqual(limit.Properties.PolicyDocument.Statement,[
      ...identity.Policies[0].PolicyDocument.Statement,
      ...linked.Resources[key].Properties.PolicyDocument.Statement
    ]);
  }
  for(const identity of [github,execution,publisher,apply]) assert.equal(identity.PermissionsBoundary,undefined);
});

const timerRole=getRole('MealClockRole');
const schedulerArn=path=>({'Fn::Join':['',['arn:aws:scheduler:us-east-2:',{Ref:'AWS::AccountId'},':'+path]]});
const groupArn=schedulerArn('schedule-group/telltail-staging-meals');
test('one minute clock can only invoke web from the dedicated group and account',()=>{
  const group=single('AWS::Scheduler::ScheduleGroup');
  const timer=single('AWS::Scheduler::Schedule');
  assert.equal(group.Name,'telltail-staging-meals');
  assert.equal(timer.Name,'telltail-staging-meal-clock');
  assert.equal(timer.ScheduleExpression,'rate(1 minute)');
  assert.deepEqual(timer.GroupName,group.ref);
  assert.deepEqual(timer.Target,{Arn:functionARN(web),RoleArn:timerRole.attr('Arn'),Input:'{"mealClock":"v1"}',
    RetryPolicy:{MaximumRetryAttempts:0,MaximumEventAgeInSeconds:60}});
  assert.equal(timerRole.RoleName,'telltail-foundation-task-meal-clock');
  assert.deepEqual(timerRole.AssumeRolePolicyDocument.Statement,[{
    Action:'sts:AssumeRole',Effect:'Allow',Principal:{Service:'scheduler.amazonaws.com'},
    Condition:{StringEquals:{'aws:SourceAccount':{Ref:'AWS::AccountId'},'aws:SourceArn':groupArn}},
  }]);
  const allowed=grants(timerRole,['lambda:InvokeFunction']);
  assert.deepEqual(allowed['lambda:InvokeFunction'].Resource,functionARN(web));
});

test('infrastructure execution is restricted to bounded role policies, the worker mapping and the meal clock',()=>{
  assert.equal(apply.RoleName,'telltail-infrastructure-cloudformation');
  const statements=apply.Policies[0].PolicyDocument.Statement;
  assert.equal(apply.Policies.length,1);
  assert.equal(apply.ManagedPolicyArns,undefined);
  const mapping={'Fn::Join':['',['arn:aws:lambda:us-east-2:',{Ref:'AWS::AccountId'},':event-source-mapping:*']]};
  const fn={ArnEquals:{'lambda:FunctionArn':functionARN(worker)}};
  const marker={'aws:RequestTag/TelltailStack':'telltail-infrastructure'};
  const existing={'aws:ResourceTag/TelltailStack':'telltail-infrastructure'};
  const stack={
    'aws:ResourceTag/aws:cloudformation:stack-name':'telltail-infrastructure',
    'aws:ResourceTag/aws:cloudformation:logical-id':'AnalysisTrigger',
  };
  const request={
    'aws:RequestTag/aws:cloudformation:stack-name':'telltail-infrastructure',
    'aws:RequestTag/aws:cloudformation:logical-id':'AnalysisTrigger',
  };
  const writeKeys={
    Null:{'aws:TagKeys':'false'},
    'ForAllValues:StringEquals':{'aws:TagKeys':['TelltailStack','aws:cloudformation:stack-id',
      'aws:cloudformation:stack-name','aws:cloudformation:logical-id']},
  };
  assert.deepEqual(statements,[
    {Action:'iam:PassRole',Effect:'Allow',Resource:timerRole.attr('Arn'),
      Condition:{StringEquals:{'iam:PassedToService':'scheduler.amazonaws.com'}}},
    {Action:['scheduler:CreateScheduleGroup','scheduler:DeleteScheduleGroup','scheduler:GetScheduleGroup',
      'scheduler:ListTagsForResource','scheduler:TagResource','scheduler:UntagResource'],Effect:'Allow',Resource:groupArn},
    {Action:['scheduler:CreateSchedule','scheduler:DeleteSchedule','scheduler:GetSchedule','scheduler:UpdateSchedule'],
      Effect:'Allow',Resource:schedulerArn('schedule/telltail-staging-meals/telltail-staging-meal-clock')},
    {Action:'iam:GetRolePolicy', Effect:'Allow',Resource:[analysisRole.attr('Arn'),role.attr('Arn')]},
    ...[role,analysisRole].map(identity=>({Action:['iam:DeleteRolePolicy','iam:PutRolePolicy'],Effect:'Allow',
      Resource:identity.attr('Arn'),Condition:{ArnEquals:{'iam:PermissionsBoundary':identity.PermissionsBoundary}}})),
    {Action:'lambda:CreateEventSourceMapping', Effect:'Allow', Resource:'*',
      Condition:{...fn,...writeKeys,StringEquals:{...marker,'aws:RequestedRegion':'us-east-2'},
        StringEqualsIfExists:request}},
    {Action:['lambda:DeleteEventSourceMapping','lambda:GetEventSourceMapping','lambda:UpdateEventSourceMapping'],
      Effect:'Allow',Resource:mapping,Condition:{...fn,StringEquals:existing,StringEqualsIfExists:stack}},
    {Action:'lambda:TagResource',Effect:'Allow',Resource:mapping,
      Condition:{...writeKeys,StringEquals:marker,StringEqualsIfExists:{...existing,...stack,...request}}},
    {Action:'lambda:ListTags',Effect:'Allow',Resource:mapping,
      Condition:{StringEquals:existing,StringEqualsIfExists:stack}},
    {Action:'lambda:UntagResource',Effect:'Allow',Resource:mapping,Condition:{
      StringEquals:{...existing,...stack},Null:{'aws:TagKeys':'false'},
      'ForAllValues:StringEquals':{'aws:TagKeys':['TelltailStack']}}},
  ]);
});

// The original enrollment handoff must keep rejecting any changes beyond
// Phase 1. Replay it against its original schema, never against the live WIF
// proposal. Its pinned Phase 1 digest also catches unrelated bootstrap edits.
function legacyEnrollment() {
  const legacy=JSON.parse(readFileSync(new URL('./fixtures/pre-automation.json',import.meta.url)));
  for (const name of ['OpenAIIdentityProviderId','OpenAIServiceAccountId']) {
    delete legacy.Parameters[name];
    delete legacy.Outputs[name+'Output'];
  }
  const role=legacy.Resources[analysisRole.ref.Ref].Properties;
  for(const policy of [role.Policies[0],legacy.Resources[role.PermissionsBoundary.Ref].Properties]) {
    const rules=policy.PolicyDocument.Statement;
    assert.equal(rules[0].Action,'sts:GetWebIdentityToken');
    rules[0]={Action:'secretsmanager:GetSecretValue',Effect:'Allow',Resource:openAI.ref,
      Condition:{ArnEquals:{'lambda:SourceFunctionArn':functionARN(worker)}}};
  }
  const folder=mkdtempSync(join(outdir,'legacy-'));
  const file=join(folder,'telltail-foundation.template.json');
  writeFileSync(file,JSON.stringify(legacy));
  return {folder,file};
}

test('deployment and one-time enrollment scripts work against the synthesized assembly with a fake control plane',()=>{
  const opts={encoding:'utf8',timeout:10000,env:{TMPDIR:tmpdir(),PATH:'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin'}};
  const artifact=join(outdir,'enroll.py');
  execFileSync('python3',['-B',join(import.meta.dirname,'../../Tools/package-enrollment.py'),
    legacyEnrollment().file,artifact],opts);
  execFileSync('python3',['-B',join(import.meta.dirname,'infrastructure_test.py'),outdir,artifact],opts);
});

test('read-only enrollment reviewer accepts only the observed dependency chain and the six property changes',()=>{
  const opts={encoding:'utf8',timeout:10000,env:{TMPDIR:tmpdir(),PATH:'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin'}};
  const reviewer=join(outdir,'review.py');
  const legacy=legacyEnrollment();
  execFileSync('python3',['-B',join(import.meta.dirname,'../../Tools/package-enrollment.py'),
    legacy.file,reviewer,'--review-only'],opts);
  assert.doesNotMatch(readFileSync(reviewer,'utf8'),/create-change-set|execute-change-set|delete-change-set|\bAPPLY\b/);
  execFileSync('python3',['-B',join(import.meta.dirname,'review_enrollment_test.py'),legacy.folder,reviewer],opts);
});
