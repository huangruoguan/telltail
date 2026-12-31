import {strict as assert} from 'node:assert';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {Template} from 'aws-cdk-lib/assertions';
import {createStaging} from '../staging-stack.mjs';
import {packageStaging} from '../../Tools/package-staging.mjs';

const outdir = mkdtempSync(join(tmpdir(), 'telltail-cdk-'));
after(() => rmSync(outdir, {recursive: true, force: true}));
const {app, foundation, stack} = createStaging(outdir);
const assembly = app.synth();
const base = assembly.getStackArtifact(foundation.artifactId).template;
const release = assembly.getStackArtifact(stack.artifactId).template;
// Resolve only explicit cross-stack exports, so every reference is checked.
const linked = JSON.parse(JSON.stringify(release), (_, value) => {
  const name = value?.['Fn::ImportValue'];
  if (!name) return value;
  const output = Object.values(base.Outputs).find(o => o.Export?.Name === name);
  assert.ok(output, 'unresolved export ' + name);
  return output.Value;
});
const template = Template.fromJSON({Resources: {...base.Resources, ...linked.Resources}, Outputs: linked.Outputs});
const single = type => {
  template.resourceCountIs(type, 1);
  const [[id, resource]] = Object.entries(template.findResources(type));
  return {id, ...resource.Properties, ref: {Ref: id}, attr: name => ({'Fn::GetAtt': [id, name]})};
};
const api = single('AWS::ApiGatewayV2::Api');
const web = single('AWS::Lambda::Function');
const table = single('AWS::DynamoDB::Table');
const config = single('AWS::SecretsManager::Secret');
const logs = single('AWS::Logs::LogGroup');
function getRole(name) {
  const [id, resource] = Object.entries(template.findResources('AWS::IAM::Role'))
    .find(([id]) => id.startsWith(name));
  return {...resource.Properties, attr: key => ({'Fn::GetAtt': [id, key]})};
}
const role = getRole('RuntimeRole');
const github = getRole('GitHub');
const execution = getRole('Execution');

function grants(identity, expected) {
  assert.equal(identity.ManagedPolicyArns, undefined);
  assert.equal(identity.Policies.length, 1);
  const actions = {};
  for (const statement of identity.Policies[0].PolicyDocument.Statement) {
    assert.equal(statement.Effect, 'Allow');
    assert.ok(statement.Resource);
    assert.ok(![statement.Resource].flat().includes('*'));
    for (const action of [statement.Action].flat()) {
      assert.ok(!actions[action]);
      actions[action] = statement;
    }
  }
  assert.deepEqual(Object.keys(actions).sort(), expected.sort());
  return actions;
}

test('OIDC accepts only the immutable repository identity on main through the release workflow', () => {
  template.resourceCountIs('AWS::IAM::Role', 3);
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
  for (const [identity, service] of [[execution, 'cloudformation'], [role, 'lambda']]) {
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
  assert.deepEqual(Object.values(release.Resources).map(r => r.Type).sort(), [...types].sort());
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
  assert.deepEqual(allowed['lambda:GetFunctionConfiguration'].Resource['Fn::Join'][1], [
    'arn:aws:lambda:us-east-2:', {Ref: 'AWS::AccountId'}, ':function:telltail-staging-web',
  ]);
});

test('CloudFormation can pass only the runtime role and modify only the designated function and API', () => {
  const allowed = grants(execution, ['iam:PassRole', 's3:GetObject', 'lambda:CreateFunction',
    'lambda:GetFunction', 'lambda:GetFunctionConfiguration', 'lambda:UpdateFunctionCode',
    'lambda:UpdateFunctionConfiguration', 'lambda:DeleteFunction', 'lambda:ListTags', 'lambda:TagResource',
    'lambda:UntagResource', 'lambda:GetPolicy', 'lambda:RemovePermission', 'lambda:AddPermission',
    'apigateway:GET', 'apigateway:POST', 'apigateway:PATCH', 'apigateway:DELETE', 'apigateway:TagResource']);
  assert.deepEqual(allowed['iam:PassRole'].Resource, role.attr('Arn'));
  assert.deepEqual(allowed['iam:PassRole'].Condition, {StringEquals: {'iam:PassedToService': 'lambda.amazonaws.com'}});
  assert.deepEqual(allowed['s3:GetObject'].Resource, {'Fn::Join': ['', [single('AWS::S3::Bucket').attr('Arn'), '/*.zip']]});
  assert.deepEqual(allowed['lambda:AddPermission'].Condition, {StringEquals: {'lambda:Principal': 'apigateway.amazonaws.com'}});
  // Run #5 failed on the collection ARN. Keep tagging separate from the broader CRUD paths.
  assert.deepEqual(allowed['apigateway:TagResource'], {
    Effect: 'Allow', Action: 'apigateway:TagResource',
    Resource: {'Fn::Join': ['', ['arn:', {Ref: 'AWS::Partition'}, ':apigateway:us-east-2::/apis/', api.ref, '/stages']]},
  });
  for (const [action, policy] of Object.entries(allowed)) {
    if (action.startsWith('lambda:')) assert.deepEqual(policy.Resource['Fn::Join'][1], [
      'arn:aws:lambda:us-east-2:', {Ref: 'AWS::AccountId'}, ':function:telltail-staging-web',
    ]);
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
  assert.equal(config.SecretString, undefined);
  assert.equal(config.GenerateSecretString, undefined);
  assert.deepEqual(web.Environment.Variables, {
    PILOT_TABLE: table.ref, PILOT_SECRET: config.ref, PILOT_ORIGIN: api.attr('ApiEndpoint'),
  });
  assert.equal(web.Handler, 'aws/index.handler');
  assert.equal(web.Runtime, 'nodejs24.x');
  assert.deepEqual(web.Architectures, ['arm64']);
  assert.equal(table.BillingMode, 'PAY_PER_REQUEST');
  assert.deepEqual(table.KeySchema, [{AttributeName: 'pk', KeyType: 'HASH'}]);
  assert.equal(logs.RetentionInDays, 7);
  for (const {id} of [table, config]) {
    assert.equal(template.toJSON().Resources[id].DeletionPolicy, 'Retain');
  }
  template.resourceCountIs('AWS::S3::Bucket', 1);
  template.resourceCountIs('AWS::Events::Rule', 0);
});

test('runtime can only read one secret, update the pilot item and write its own logs', () => {
  assert.deepEqual(web.Role, role.attr('Arn'));
  assert.equal(role.ManagedPolicyArns, undefined);
  template.resourceCountIs('AWS::IAM::Policy', 0);
  assert.equal(role.Policies.length, 1);
  assert.deepEqual(role.Policies[0].PolicyDocument.Statement, [
    {Effect: 'Allow', Action: 'secretsmanager:GetSecretValue', Resource: config.ref},
    {Effect: 'Allow', Action: 'dynamodb:UpdateItem', Resource: table.attr('Arn'),
      Condition: {Null: {'dynamodb:LeadingKeys': 'false'},
        'ForAllValues:StringEquals': {'dynamodb:LeadingKeys': ['staging-v1']}}},
    {Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: logs.attr('Arn')},
  ]);
});

test('CDK stages one reproducible application ZIP, without local files or tooling', () => {
  const zips = readdirSync(outdir).filter(path => path.endsWith('.zip'));
  assert.deepEqual(zips, ['asset.' + web.Code.S3Key]);
  const archive = join(outdir, zips[0]);
  const entries = execFileSync('/usr/bin/unzip', ['-Z1', archive], {encoding: 'utf8'}).trim().split('\n');
  assert.equal(new Set(entries).size, 32);
  assert.ok(entries.includes('backend/household.mjs'));
  assert.ok(entries.includes('backend/recording-check.mjs'));
  assert.ok(entries.includes('backend/ring-clip.mjs'));
  assert.ok(!entries.includes('backend/video.mjs') && !entries.includes('backend/motion.mjs'));
  for (const path of entries.filter(p => p.endsWith('.mjs'))) {
    const source = execFileSync('/usr/bin/unzip', ['-p', archive, path], {encoding:'utf8'});
    assert.doesNotMatch(source, /api\.openai\.com|OPENAI_API_KEY|input_video_reference/);
  }
  for (const path of entries) {
    assert.match(path, /^(?:aws\/(?:index|staging)\.mjs|backend\/[a-z-]+\.mjs|web\/(?:assets\/)?[\w-]+\.(?:html|js|css|webmanifest|svg|png)|web\/assets\/(?:portrait|wordmark|paper|mealtime|journal)\.webp|web\/assets\/LUCIDE-LICENSE)$/);
  }
  assert.ok(entries.includes('aws/index.mjs'));
  assert.ok(entries.includes('web/index.html'));
  assert.deepEqual(readFileSync(archive), readFileSync(packageStaging()));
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
  const send = (method, rawPath) => handle({
    version: '2.0', rawPath, headers: {host},
    requestContext: {domainName: host, http: {method}},
  });
  assert.equal((await send('POST', '/ring/webhook')).statusCode, 401);
  assert.equal(reads, 0);
  const page = await send('GET', '/');
  assert.equal(page.statusCode, 200);
  assert.deepEqual(Buffer.from(page.body, page.isBase64Encoded ? 'base64' : 'utf8'),
    readFileSync(join(unpacked, 'web/index.html')));
  for (const name of ['portrait', 'wordmark', 'paper', 'mealtime', 'journal']) {
    const path = '/assets/' + name + '.webp';
    const image = await send('GET', path);
    assert.equal(image.statusCode, 200);
    assert.equal(image.headers['content-type'], 'image/webp');
    assert.equal(image.isBase64Encoded, true);
    assert.deepEqual(Buffer.from(image.body, 'base64'), readFileSync(join(unpacked, 'web', path)));
  }
  assert.equal((await send('GET', '/assets/unknown.webp')).statusCode, 404);
});
