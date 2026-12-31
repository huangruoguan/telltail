import {Aws, aws_iam as iam} from 'aws-cdk-lib';

// Only CloudFormation assumes this role. No data APIs, account administration,
// edits to the OIDC provider, or permission to pass arbitrary IAM roles.
export function foundationExecution(stack, api) {
  const regional = service => 'arn:aws:'+service+':'+stack.region+':'+Aws.ACCOUNT_ID+':';
  const iamArn = 'arn:aws:iam::'+Aws.ACCOUNT_ID+':';
  const roles = ['telltail-foundation-*','telltail-staging-cloudformation',
    'telltail-staging-github','telltail-infrastructure-cloudformation',
    'telltail-infrastructure-github'].map(name=>iamArn+'role/'+name);
  const resources = [];
  function grant(service, names, ...arns) {
    resources.push(new iam.PolicyStatement({
      actions: names.split(/\s+/).map(name=>service+':'+name), resources:arns,
    }));
  }
  grant('iam', 'GetRole GetRolePolicy ListRolePolicies ListAttachedRolePolicies ListRoleTags '+
    'PutRolePolicy DeleteRolePolicy UpdateRole UpdateRoleDescription PutRolePermissionsBoundary TagRole UntagRole',
    ...roles);
  grant('iam','CreateRole DeleteRole',iamArn+'role/telltail-foundation-task-*');
  grant('iam','GetPolicy GetPolicyVersion ListPolicyVersions ListPolicyTags CreatePolicyVersion '+
    'DeletePolicyVersion SetDefaultPolicyVersion TagPolicy UntagPolicy',iamArn+'policy/telltail-foundation-*');
  grant('logs','CreateLogGroup PutRetentionPolicy TagResource UntagResource ListTagsForResource',
    regional('logs')+'log-group:/aws/lambda/telltail-staging-*');
  // List API requires a wildcard. Never grant permission to read log events.
  resources.push(new iam.PolicyStatement({actions:['logs:DescribeLogGroups'], resources:['*'],
    conditions:{StringEquals:{'aws:RequestedRegion':stack.region}}}));
  // Even an IAM-only update re-resolves the exported ApiEndpoint.
  grant('apigateway','GET','arn:aws:apigateway:'+stack.region+'::/apis/'+api.apiId);
  grant('sqs','CreateQueue GetQueueAttributes SetQueueAttributes GetQueueUrl ListQueueTags TagQueue UntagQueue',
    regional('sqs')+'telltail-staging-*');
  grant('dynamodb','CreateTable DescribeTable UpdateTable DescribeTimeToLive UpdateTimeToLive '+
    'ListTagsOfResource TagResource UntagResource',regional('dynamodb')+'table/telltail-foundation-*');
  grant('secretsmanager','DescribeSecret TagResource UntagResource',regional('secretsmanager')+'secret:telltail-foundation-*');
  const bucket='arn:aws:s3:::telltail-1517973494-'+Aws.ACCOUNT_ID+'-'+stack.region;
  grant('s3','GetBucketLocation GetBucketPublicAccessBlock GetBucketTagging PutBucketTagging '+
    'GetLifecycleConfiguration PutLifecycleConfiguration GetBucketVersioning GetEncryptionConfiguration',bucket);
  grant('sns','CreateTopic GetTopicAttributes ListTagsForResource TagResource UntagResource',
    regional('sns')+'telltail-staging-*');
  grant('events','DescribeRule PutRule ListTargetsByRule ListTagsForResource TagResource UntagResource',
    regional('events')+'rule/telltail-staging-*');
  return new iam.Role(stack, 'FoundationExecution', {
    roleName:'telltail-foundation-cloudformation',
    assumedBy:new iam.ServicePrincipal('cloudformation.amazonaws.com'),
    inlinePolicies:{ApplyFoundation:new iam.PolicyDocument({statements:resources})},
  });
}
