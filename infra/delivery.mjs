import {
  ArnFormat, Aws, CfnCondition, CfnOutput, CfnParameter, Duration, Fn, RemovalPolicy,
  aws_iam as iam, aws_s3 as s3,
} from 'aws-cdk-lib';

export const region = 'us-east-2';
export const service = 'telltail-staging';
export const functionName = service + '-web';
export const analysisName = service + '-analysis';
export const bucketPattern = 'telltail-1517973494-${AWS::AccountId}-${AWS::Region}';
const subject = 'repo:huangruoguan@2547877/telltail@1517973494:ref:refs/heads/main';
const workflow = 'huangruoguan/telltail/.github/workflows/deploy.yml@refs/heads/main';
const issuer = 'token.actions.githubusercontent.com';

const allow = (actions, resources, conditions) => new iam.PolicyStatement({actions, resources, conditions});
const pass = (roles, service) => allow(['iam:PassRole'], roles.map(role => role.roleArn),
  {StringEquals: {'iam:PassedToService': service}});
const policy = statements => new iam.PolicyDocument({statements});
export const functionArn = (stack, name) => stack.formatArn({
  service: 'lambda', resource: 'function', resourceName: name, arnFormat: ArnFormat.COLON_RESOURCE_NAME,
});

// Created once by the account owner. The workflow cannot edit its own trust,
// grant IAM permissions or deploy another CloudFormation stack.
export function addDelivery(stack, api, runtime, analysisRole) {
  const reuse = new CfnParameter(stack, 'ReuseGitHubProvider', {
    type: 'String', default: 'false', allowedValues: ['false', 'true'],
    description: 'Choose true if this account already has the GitHub Actions OIDC provider for sts.amazonaws.com.',
  });
  const create = new CfnCondition(stack, 'CreateProvider', {
    expression: Fn.conditionEquals(reuse.valueAsString, 'false'),
  });
  const provider = new iam.CfnOIDCProvider(stack, 'Provider', {
    url: 'https://' + issuer, clientIdList: ['sts.amazonaws.com'],
  });
  provider.cfnOptions.condition = create;
  provider.applyRemovalPolicy(RemovalPolicy.RETAIN);
  const existing = 'arn:' + Aws.PARTITION + ':iam::' + Aws.ACCOUNT_ID + ':oidc-provider/' + issuer;
  const providerArn = Fn.conditionIf(create.logicalId, provider.ref, existing).toString();

  const bucket = new s3.Bucket(stack, 'Releases', {
    bucketName: Fn.sub(bucketPattern),
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    encryption: s3.BucketEncryption.S3_MANAGED,
    enforceSSL: true, versioned: true,
    objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
    lifecycleRules: [{noncurrentVersionExpiration: Duration.days(30)}],
    removalPolicy: RemovalPolicy.RETAIN,
  });
  const zip = bucket.arnForObjects('*.zip');
  const web = functionArn(stack, functionName);
  const functions = [web, functionArn(stack, analysisName)];
  const apiRoot = 'arn:' + Aws.PARTITION + ':apigateway:' + stack.region + '::/apis/' + api.apiId;
  const execution = new iam.Role(stack, 'Execution', {
    roleName: service + '-cloudformation',
    assumedBy: new iam.ServicePrincipal('cloudformation.amazonaws.com'),
    inlinePolicies: {ApplyService: policy([
      pass([runtime, analysisRole], 'lambda.amazonaws.com'),
      allow(['s3:GetObject'], [zip]),
      allow(['lambda:CreateFunction', 'lambda:GetFunction', 'lambda:GetFunctionConfiguration',
        'lambda:UpdateFunctionCode', 'lambda:UpdateFunctionConfiguration', 'lambda:DeleteFunction',
        'lambda:ListTags', 'lambda:TagResource', 'lambda:UntagResource'], functions),
      // Only the receiver has an API Gateway invocation policy.
      allow(['lambda:GetPolicy', 'lambda:RemovePermission'], [web]),
      allow(['lambda:AddPermission'], [web], {StringEquals: {'lambda:Principal': 'apigateway.amazonaws.com'}}),
      allow(['apigateway:GET', 'apigateway:POST', 'apigateway:PATCH', 'apigateway:DELETE'],
        ['routes', 'integrations', 'stages'].flatMap(path => [apiRoot + '/' + path, apiRoot + '/' + path + '/*'])),
      // CreateStage authorizes tags against the API's stages collection.
      allow(['apigateway:TagResource'], [apiRoot + '/stages']),
    ])},
  });
  const target = stack.formatArn({service: 'cloudformation', resource: 'stack', resourceName: service + '/*'});
  const github = new iam.Role(stack, 'GitHub', {
    roleName: service + '-github',
    assumedBy: new iam.WebIdentityPrincipal(providerArn, {StringEquals: {
      [issuer + ':aud']: 'sts.amazonaws.com', [issuer + ':sub']: subject,
      [issuer + ':job_workflow_ref']: workflow,
    }}),
    inlinePolicies: {Publish: policy([
      pass([execution], 'cloudformation.amazonaws.com'),
      allow(['s3:PutObject'], [zip], {Null: {'s3:if-none-match': 'false'}}),
      allow(['lambda:GetFunctionConfiguration'], functions),
      allow(['cloudformation:CreateStack', 'cloudformation:UpdateStack'], [target], {
        ArnEquals: {'cloudformation:RoleArn': execution.roleArn},
        Null: {'cloudformation:ResourceTypes': 'false'},
        'ForAllValues:StringEquals': {'cloudformation:ResourceTypes': [
          'AWS::Lambda::Function', 'AWS::Lambda::Permission', 'AWS::ApiGatewayV2::Route',
          'AWS::ApiGatewayV2::Stage', 'AWS::ApiGatewayV2::Integration',
        ]},
      }),
      allow(['cloudformation:DescribeStacks'], [target]),
    ])},
  });
  new CfnOutput(stack, 'GitHubRoleArn', {value: github.roleArn});
  new CfnOutput(stack, 'ReleaseBucket', {value: bucket.bucketName});
}
