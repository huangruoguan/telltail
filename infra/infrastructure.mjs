import {Stack, aws_iam as iam, aws_lambda as lambda, aws_scheduler as scheduler} from 'aws-cdk-lib';
import {analysisName, clockGroup, clockName, functionArn, functionName} from './delivery.mjs';

// These are the most the infrastructure publisher can activate. Changing a
// maximum is a bootstrap change. Active policies live in the separate stack.
export function additionalGrants(stack, state, jobs) {
  const source = name => ({ArnEquals: {'lambda:SourceFunctionArn': functionArn(stack, name)}});
  const keys = {...source(functionName), Null: {'dynamodb:LeadingKeys': 'false'},
    'ForAllValues:StringLike': {'dynamodb:LeadingKeys': ['ANALYSIS#STATE', 'DIARY#????-??-??','NOTIFY#NEXT','NOTIFY#STATE']}};
  return {
    worker: [new iam.PolicyStatement({
      actions: ['lambda:InvokeFunction'], resources: [functionArn(stack, functionName)],
      conditions: source(analysisName),
    })],
    web: state && [
      // Check browser sessions without taking the household write lease.
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem'], resources: [state.tableArn],
        conditions: {...source(functionName), Null: {'dynamodb:LeadingKeys': 'false'},
          'ForAllValues:StringEquals': {'dynamodb:LeadingKeys': ['staging-v1']}},
      }),
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem'], resources: [state.tableArn], conditions: keys,
      }),
      new iam.PolicyStatement({
        actions: ['dynamodb:UpdateItem'], resources: [state.tableArn],
        conditions: {...keys, 'ForAnyValue:StringEquals': {'dynamodb:EnclosingOperation': ['TransactWriteItems']}},
      }),
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'], resources: [jobs.queueArn], conditions: source(functionName),
      }),
    ],
  };
}

export function boundary(stack, name, baseline, extra) {
  return new iam.ManagedPolicy(stack, name + 'Boundary', {
    document: new iam.PolicyDocument({statements: [...baseline, ...extra]}),
  });
}

export class InfrastructureStack extends Stack {
  constructor(scope, id, props, foundation) {
    super(scope, id, props);
    const {role, state, analysis} = foundation.resources;
    const available = additionalGrants(this, state, analysis.jobs);
    const grant = (name, target, statements) => new iam.CfnRolePolicy(this, name, {
      roleName: target.roleName, policyName: 'TelltailMealAnalysis',
      policyDocument: new iam.PolicyDocument({statements}),
    });
    // Keep the Phase 1 policies owned by their original stack. This stack
    // owns independent inline policies and cannot change role trust or limits.
    const web = grant('WebAccess', role, available.web);
    const worker = grant('WorkerAccess', analysis.role, available.worker);
    const mapping = new lambda.CfnEventSourceMapping(this, 'AnalysisTrigger', {
      functionName: functionArn(this, analysisName), eventSourceArn: analysis.jobs.queueArn,
      batchSize: 1, enabled: true, scalingConfig: {maximumConcurrency: 2},
      tags: [{key: 'TelltailStack', value: this.stackName}],
    });
    mapping.addResourceDependency(web);
    mapping.addResourceDependency(worker);
    const group = new scheduler.CfnScheduleGroup(this,'MealClockGroup',{name:clockGroup});
    const timer = new scheduler.CfnSchedule(this,'MealClock',{
      name:clockName, groupName:group.ref, state:'ENABLED',
      scheduleExpression:'rate(1 minute)', flexibleTimeWindow:{mode:'OFF'},
      target:{arn:functionArn(this,functionName),roleArn:foundation.resources.clock.roleArn,
        input:JSON.stringify({mealClock:'v1'}),retryPolicy:{maximumRetryAttempts:0,maximumEventAgeInSeconds:60}},
    });
    timer.addResourceDependency(web);
  }
}
