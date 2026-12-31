import {
  App, BootstraplessSynthesizer, CfnOutput, CfnParameter, CliCredentialsStackSynthesizer, Duration, Fn, RemovalPolicy, Stack,
  aws_apigatewayv2 as gateway, aws_apigatewayv2_integrations as integrations,
  aws_dynamodb as dynamodb, aws_iam as iam, aws_lambda as lambda,
  aws_logs as logs, aws_secretsmanager as secrets, aws_sqs as sqs,
} from 'aws-cdk-lib';
import flags from 'aws-cdk-lib/recommended-feature-flags.json' with {type: 'json'};
import {packageAnalysis, packageStaging} from '../Tools/package-staging.mjs';
import {InfrastructureStack, additionalGrants, boundary} from './infrastructure.mjs';
import {addDelivery, infrastructureName, analysisName, bucketPattern, functionArn, functionName, region, service} from './delivery.mjs';

const analysisTimeout = Duration.minutes(7);

export function createStaging(outdir) {
  const app = new App({outdir, analyticsReporting: false, context: {
    ...flags, '@aws-cdk/core:defaultCrossStackReferences': 'strong', 'aws:cdk:enable-path-metadata': true,
  }});
  const foundation = new FoundationStack(app, 'telltail-foundation', {
    env: {region}, synthesizer: new BootstraplessSynthesizer(),
  });
  const infrastructure = new InfrastructureStack(app, infrastructureName, {
    env: {region}, synthesizer: new BootstraplessSynthesizer(),
  }, foundation);
  const stack = new StagingStack(app, service, {
    env: {region}, synthesizer: new CliCredentialsStackSynthesizer({fileAssetsBucketName: bucketPattern}),
  }, foundation);
  return {app, foundation, infrastructure, stack};
}

function analysisResources(stack) {
  const secret = new secrets.CfnSecret(stack, 'OpenAI', {
    description: 'Telltail staging analysis project key. Leave empty until approved.',
  });
  secret.applyRemovalPolicy(RemovalPolicy.RETAIN);
  new CfnOutput(stack, 'OpenAISecretArn', {value: secret.ref});
  // The preceding staging revision still imports this export during rollout.
  // Keep the empty resource intact without granting the worker access.
  stack.exportValue(secret.ref);
  for (const key of ['OpenAIIdentityProviderId', 'OpenAIServiceAccountId']) {
    const id = new CfnParameter(stack, key, {
      type: 'String', allowedPattern: '(?!sk-)[A-Za-z0-9_-]{6,128}',
      description: 'Non-secret OpenAI workload identity ID. Never supply an API key.',
    });
    new CfnOutput(stack, key + 'Output', {value: id.valueAsString, exportName: stack.stackName + ':' + key});
  }

  // Each job contains a random UUID only.
  const queueOptions = {encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true, maxMessageSizeBytes: 4096};
  const queueName = analysisName + '-jobs';
  // Use the fixed source ARN to avoid a circular dependency between the two queues.
  const source = sqs.Queue.fromQueueArn(stack, 'JobSource', stack.formatArn({service: 'sqs', resource: queueName}));
  const failures = new sqs.Queue(stack, 'AnalysisFailures', {
    ...queueOptions, queueName: analysisName + '-failures', retentionPeriod: Duration.days(2),
    redriveAllowPolicy: {sourceQueues: [source]},
  });
  const jobs = new sqs.Queue(stack, 'AnalysisJobs', {
    ...queueOptions, queueName, retentionPeriod: Duration.days(1),
    visibilityTimeout: Duration.seconds(6 * analysisTimeout.toSeconds()),
    deadLetterQueue: {queue: failures, maxReceiveCount: 5},
    redriveAllowPolicy: {redrivePermission: sqs.RedrivePermission.DENY_ALL},
  });
  const logGroup = new logs.LogGroup(stack, 'AnalysisLogs', {
    logGroupName: '/aws/lambda/' + analysisName,
    retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY,
  });
  const baseline = [
    new iam.PolicyStatement({
      // STS does not expose a resource ARN for this action. Pin every audience.
      actions: ['sts:GetWebIdentityToken'], resources: ['*'],
      conditions: {
        ArnEquals: {'lambda:SourceFunctionArn': functionArn(stack, analysisName)},
        StringEquals: {'aws:RequestedRegion': region, 'sts:SigningAlgorithm': 'ES384', 'sts:SubjectMode': 'AWSIdentity'},
        Null: {'sts:IdentityTokenAudience': 'false'},
        'ForAllValues:StringEquals': {'sts:IdentityTokenAudience': ['https://api.openai.com/v1']},
        NumericLessThanEquals: {'sts:DurationSeconds': 300},
      },
    }),
    new iam.PolicyStatement({
      actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes'], resources: [jobs.queueArn],
    }),
    new iam.PolicyStatement({
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.logGroupArn],
    }),
  ];
  const role = new iam.Role(stack, 'AnalysisRole', {
    permissionsBoundary: boundary(stack, 'AnalysisRole', baseline, additionalGrants(stack).worker),
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    inlinePolicies: {
      Analysis: new iam.PolicyDocument({statements: baseline}),
    },
  });
  return {role, logGroup, jobs};
}

class FoundationStack extends Stack {
  constructor(scope, id, props) {
    super(scope, id, props);

    const api = new gateway.HttpApi(this, 'Api', {
      apiName: service, createDefaultStage: false,
    });
    const state = new dynamodb.Table(this, 'State', {
      partitionKey: {name: 'pk', type: dynamodb.AttributeType.STRING},
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // Leave the value unset until the callback URLs and OAuth clients are ready.
    const config = new secrets.CfnSecret(this, 'Config', {
      description: 'Telltail Ring staging, Google OAuth and pilot encryption key. Set separately.',
    });
    config.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: '/aws/lambda/' + functionName,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const analysis = analysisResources(this);
    const baseline = [
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'], resources: [config.ref],
      }),
      new iam.PolicyStatement({
        actions: ['dynamodb:UpdateItem'], resources: [state.tableArn],
        conditions: {Null: {'dynamodb:LeadingKeys': 'false'},
          'ForAllValues:StringEquals': {'dynamodb:LeadingKeys': ['staging-v1']}},
      }),
      new iam.PolicyStatement({
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.logGroupArn],
      }),
    ];
    const role = new iam.Role(this, 'RuntimeRole', {
      permissionsBoundary: boundary(this, 'RuntimeRole', baseline, additionalGrants(this, state, analysis.jobs).web),
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: {
        TelltailPilot: new iam.PolicyDocument({statements: baseline}),
      },
    });

    const clock=addDelivery(this, api, role, analysis.role);
    this.resources = {api, role, state, config, logGroup, analysis, clock};
    new CfnOutput(this, 'ConfigArn', {value: config.ref});
  }
}

export class StagingStack extends Stack {
  constructor(scope, id, props, foundation) {
    super(scope, id, props);
    const {api, role, state, config, logGroup, analysis} = foundation.resources;
    const releasedAt = new CfnParameter(this, 'ReleasedAt', {
      type:'String', default:'local', allowedPattern:'local|[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z',
      description:'UTC time when GitHub submitted this web deployment.',
    });
    const web = new lambda.Function(this, 'Web', {
      functionName, role, logGroup,
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'aws/index.handler',
      code: lambda.Code.fromAsset(packageStaging()),
      memorySize: 512,
      timeout: Duration.seconds(27),
      environment: {
        RELEASED_AT: releasedAt.valueAsString,
        PILOT_TABLE: state.tableName,
        PILOT_SECRET: config.ref,
        PILOT_ORIGIN: api.apiEndpoint,
        JOBS_URL: analysis.jobs.queueUrl,
      },
    });

    new lambda.Function(this, 'Analysis', {
      functionName: analysisName, role: analysis.role, logGroup: analysis.logGroup,
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'aws/analysis.handler',
      code: lambda.Code.fromAsset(packageAnalysis()),
      memorySize: 512, timeout: analysisTimeout,
      environment: {
        OPENAI_IDENTITY_PROVIDER_ID: Fn.importValue(foundation.stackName + ':OpenAIIdentityProviderId'),
        OPENAI_SERVICE_ACCOUNT_ID: Fn.importValue(foundation.stackName + ':OpenAIServiceAccountId'),
        JOBS_ARN: analysis.jobs.queueArn, WEB_ARN: functionArn(this, functionName),
      },
    });

    const route = new gateway.HttpRoute(this, 'Proxy', {
      httpApi: api, routeKey: gateway.HttpRouteKey.DEFAULT,
      integration: new integrations.HttpLambdaIntegration('Receiver', web, {
        payloadFormatVersion: gateway.PayloadFormatVersion.VERSION_2_0,
        timeout: Duration.seconds(29),
      }),
    });
    const stage = new gateway.HttpStage(this, 'Stage', {
      httpApi: api, stageName: '$default', autoDeploy: true,
      throttle: {rateLimit: 5, burstLimit: 20},
    });
    stage.node.addDependency(route);

    for (const [name, path] of Object.entries({
      StagingOrigin: '', TokenExchangeURL: '/ring/token', AccountLinkURL: '/ring/link',
      WebhookURL: '/ring/webhook', AppHomepageURL: '/', GoogleRedirectURI: '/auth/callback',
    })) {
      new CfnOutput(this, name, {value: api.apiEndpoint + path});
    }
  }
}
