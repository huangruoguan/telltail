"""Release the Telltail foundation and infrastructure stacks, from the tested artifact."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

REGION = 'us-east-2'
BASE = 'telltail-foundation'
INFRA = 'telltail-infrastructure'
APP = 'telltail-staging'
RESOURCES = {'WebAccess': 'AWS::IAM::RolePolicy', 'WorkerAccess': 'AWS::IAM::RolePolicy',
             'MealClockGroup':'AWS::Scheduler::ScheduleGroup','MealClock':'AWS::Scheduler::Schedule',
             'AnalysisTrigger': 'AWS::Lambda::EventSourceMapping'}
STABLE = {'CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'}


class Stop(Exception):
    pass


def require(value, reason):
    if not value:
        raise Stop(reason)


def fingerprint(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def cli_error(operation, stderr):
    # Request structured errors. Older CLIs may still emit legacy or enhanced text.
    try:
        data = json.loads(stderr)
    except ValueError:
        api = ''.join(word.title() for word in operation.split('-'))
        line = stderr.strip().partition('\n\nAdditional error details:\n')[0]
        match = re.fullmatch(r'(?:aws: \[ERROR\]: )?An error occurred \((\w+)\) when calling the '
                             +re.escape(api)+r' operation: (.*)', line)
        return match.groups() if match else (None,None)
    if isinstance(data,dict) and isinstance(data.get('Code'),str):
        return data['Code'],data.get('Message')
    return None,None


def aws(operation, *args, missing=None):
    # Never log AWS payloads, command arguments, stack outputs or credentials.
    try:
        result = subprocess.run(['aws', 'cloudformation', operation, *args, '--region', REGION, '--output', 'json'],
                                capture_output=True, text=True, timeout=90,
                                env={**os.environ, 'AWS_PAGER':'', 'AWS_CLI_ERROR_FORMAT':'json'})
    except subprocess.TimeoutExpired:
        raise Stop(operation+' timed out.') from None
    except (OSError,UnicodeError):
        raise Stop(operation+' failed (AWS CLI unavailable or unreadable).') from None
    if result.returncode:
        code, message = cli_error(operation,result.stderr)
        if (operation=='describe-stacks' and missing in (APP,INFRA) and args==('--stack-name',missing)
                and code=='ValidationError' and message==f'Stack with id {missing} does not exist'):
            return None
        if code not in ('AccessDenied','AccessDeniedException','ValidationError','ExpiredToken',
                        'InvalidClientTokenId','Throttling','ThrottlingException','ChangeSetNotFound',
                        'AlreadyExistsException','TokenAlreadyExistsException','InsufficientCapabilitiesException'):
            code = 'AWS CLI error'
        raise Stop(f'{operation} failed ({code}, exit {result.returncode}).')
    if not result.stdout.strip():  # Some successful writes have no response body.
        return {}
    try:
        data = json.loads(result.stdout)
    except ValueError:
        raise Stop(operation+' returned an invalid response.') from None
    require(isinstance(data,dict),operation+' returned an invalid response.')
    return data


def template(stack, change=None):
    opts = ['--change-set-name', change] if change else []
    body = aws('get-template', '--stack-name', stack, '--template-stage', 'Original', *opts)['TemplateBody']
    return json.loads(body) if isinstance(body, str) else body


def describe(stack, account, optional=False):
    response = aws('describe-stacks', '--stack-name', stack, missing=stack if optional else None)
    if response is None:
        return None
    rows = response.get('Stacks')
    require(isinstance(rows,list) and len(rows)==1 and isinstance(rows[0],dict)
            and isinstance(rows[0].get('StackId'),str), 'describe-stacks returned an invalid response.')
    row = rows[0]
    require(row['StackId'].startswith(f'arn:aws:cloudformation:{REGION}:{account}:stack/{stack}/'),
            'Unexpected stack identity.')
    return row


def check_plan(plan, expected, creating):
    require(plan['Status']=='CREATE_COMPLETE' and plan['ExecutionStatus']=='AVAILABLE',
            'Change set is unavailable.')
    found = set()
    for change in plan['Changes']:
        require(change['Type']=='Resource', 'Unexpected change category.')
        r = change['ResourceChange']
        name, action = r['LogicalResourceId'], r['Action']
        require(name not in found and expected.get(name)==r['ResourceType'], 'Unexpected resource in change set.')
        require(action=='Add' or (not creating and action=='Modify' and r.get('Replacement')=='False'),
                'Removal, import or potential replacement blocked.')
        found.add(name)
        print(action, name, r['ResourceType'])
    require(found and (not creating or found==set(expected)), 'Incomplete change set.')


def preview(stack, account, role, name, creating, body, *extra):
    encoded = json.dumps(body, separators=(',', ':'))
    require(len(encoded.encode())<=51200, 'Template exceeds the inline size limit.')
    result = aws('create-change-set', '--stack-name', stack, '--change-set-name', name,
                 '--change-set-type', 'CREATE' if creating else 'UPDATE', '--role-arn', role,
                 '--capabilities', 'CAPABILITY_NAMED_IAM', '--template-body', encoded, *extra)
    require(result['Id'].startswith(f'arn:aws:cloudformation:{REGION}:{account}:changeSet/{name}/')
            and result['StackId'].startswith(f'arn:aws:cloudformation:{REGION}:{account}:stack/{stack}/'),
            'Unexpected change set identity.')
    for _ in range(60):
        plan = aws('describe-change-set', '--stack-name', stack, '--change-set-name', name)
        require(plan['StackId']==result['StackId'] and plan['ChangeSetId']==result['Id'],
                'Change set identity changed.')
        if plan['Status'] in ('CREATE_PENDING','CREATE_IN_PROGRESS'):
            time.sleep(4)
            continue
        require(plan['Status']=='CREATE_COMPLETE', 'Change set creation failed. Review CloudFormation events.')
        require(template(stack, name)==body, 'Change set template differs from tested template.')
        return plan
    raise Stop('Preview timed out. No execution attempted.')


def execute(stack, account, role, plan, body, creating):
    # Use the immutable ID that was previewed. Never submit a different template.
    aws('execute-change-set', '--stack-name', stack, '--change-set-name', plan['ChangeSetId'])
    for _ in range(100):
        row = describe(stack, account)
        require(row['StackId']==plan['StackId'], 'Stack was replaced.')
        status = row['StackStatus']
        if status==('CREATE_COMPLETE' if creating else 'UPDATE_COMPLETE'):
            if row.get('ChangeSetId')!=plan['ChangeSetId']:
                # ChangeSetId is optional. Distinguish the previous stack
                # version from this exact change set finishing execution.
                latest = aws('describe-change-set', '--stack-name', stack, '--change-set-name', plan['ChangeSetId'])
                if latest.get('ExecutionStatus')!='EXECUTE_COMPLETE':
                    require(latest.get('ExecutionStatus') in ('AVAILABLE','EXECUTE_IN_PROGRESS'),
                            'Change set did not execute successfully.')
                    time.sleep(5)
                    continue
            require(row['RoleARN']==role and template(stack)==body, 'Deployed role or template mismatch.')
            print(stack, status, 'verified')
            return
        if status not in ('CREATE_COMPLETE','REVIEW_IN_PROGRESS','CREATE_IN_PROGRESS',
                          'UPDATE_IN_PROGRESS','UPDATE_COMPLETE_CLEANUP_IN_PROGRESS'):
            if status in ('CREATE_FAILED','UPDATE_FAILED','ROLLBACK_IN_PROGRESS','ROLLBACK_FAILED',
                          'ROLLBACK_COMPLETE','UPDATE_ROLLBACK_IN_PROGRESS','UPDATE_ROLLBACK_FAILED',
                          'UPDATE_ROLLBACK_COMPLETE','UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS'):
                if status.endswith('_IN_PROGRESS'):
                    time.sleep(5)
                    continue
                # A subsequent update may briefly observe the previous rollback.
                if status=='UPDATE_ROLLBACK_COMPLETE' and row.get('ChangeSetId')!=plan['ChangeSetId']:
                    active=aws('describe-change-set','--stack-name',stack,'--change-set-name',plan['ChangeSetId'])
                    if active.get('ExecutionStatus') in ('AVAILABLE','EXECUTE_IN_PROGRESS'):
                        time.sleep(5)
                        continue
                diagnostic(stack)
                raise Stop('Deployment stopped at '+status)
            raise Stop('Deployment stopped at an unexpected stack status.')
        time.sleep(5)
    raise Stop('Deployment verification timed out. Inspect the stack before retrying.')


def diagnostic(stack):
    # Extract only a logical ID, status and denied IAM action from CFN failure events.
    try:
        events=aws('describe-stack-events','--stack-name',stack,'--max-items','30')['StackEvents']
        for event in events:
            status=event.get('ResourceStatus','')
            key=event.get('LogicalResourceId','')
            if key==stack and status in ('UPDATE_IN_PROGRESS','CREATE_IN_PROGRESS'):
                break
            rollback = key==stack and status in ('UPDATE_ROLLBACK_IN_PROGRESS','ROLLBACK_IN_PROGRESS')
            failed = status in ('UPDATE_FAILED','CREATE_FAILED','DELETE_FAILED') and re.fullmatch('[A-Za-z0-9]+',key)
            if rollback or failed:
                action=re.search(r'(?i)perform:?\s+([a-z0-9-]+:[a-z0-9]+)\b', event.get('ResourceStatusReason',''))
                print(stack,key,status,action[1] if action else '',file=sys.stderr)
    except (Stop,KeyError,ValueError):
        print('No event diagnostics available.',file=sys.stderr)


def validate_infra(body, foundation):
    require(set(body)=={'Resources'}, 'Unexpected infrastructure template sections.')
    resources = body['Resources']
    require({k:v['Type'] for k,v in resources.items()}==RESOURCES, 'Unexpected infrastructure resources.')
    for name,resource in resources.items():
        require(set(resource)<= {'Type','Properties','Metadata','DependsOn'}, 'Unexpected resource options.')
        if resource['Type']=='AWS::IAM::RolePolicy':
            require(set(resource['Properties'])=={'PolicyDocument','PolicyName','RoleName'},
                    'Unexpected role policy properties.')
    exports = {o['Export']['Name']:o['Value'] for o in foundation['Outputs'].values() if 'Export' in o}

    def resolve(item):
        if isinstance(item, list):
            return [resolve(v) for v in item]
        if isinstance(item, dict):
            if set(item)=={'Fn::ImportValue'}:
                return exports[item['Fn::ImportValue']]
            return {k:resolve(v) for k,v in item.items()}
        return item

    for name, role_id in [('WebAccess','RuntimeRoleFD8790A4'), ('WorkerAccess','AnalysisRoleB82598CC')]:
        props = resolve(resources[name]['Properties'])
        require(props['RoleName']=={'Ref':role_id} and props['PolicyName']=='TelltailMealAnalysis',
                'Unexpected role or policy name.')
        role = foundation['Resources'][role_id]['Properties']
        limit = foundation['Resources'][role['PermissionsBoundary']['Ref']]['Properties']['PolicyDocument']
        existing = role['Policies'][0]['PolicyDocument']['Statement']
        statements = props['PolicyDocument']['Statement']
        require(statements and all(s in limit['Statement'] and s not in existing for s in statements),
                'Unapproved runtime permissions.')
    trigger = resolve(resources['AnalysisTrigger']['Properties'])
    group = APP+'-meals'
    require(resources['MealClockGroup']['Properties']=={'Name':group}, 'Unexpected meal schedule group.')
    require(resolve(resources['MealClock']['Properties'])=={
        'FlexibleTimeWindow':{'Mode':'OFF'}, 'GroupName':{'Ref':'MealClockGroup'},
        'Name':APP+'-meal-clock', 'ScheduleExpression':'rate(1 minute)', 'State':'ENABLED',
        'Target':{'Arn':{'Fn::Join':['',['arn:aws:lambda:us-east-2:',{'Ref':'AWS::AccountId'},
                                        ':function:telltail-staging-web']]},
                  'Input':'{"mealClock":"v1"}', 'RoleArn':{'Fn::GetAtt':['MealClockRoleF3C22F02','Arn']},
                  'RetryPolicy':{'MaximumEventAgeInSeconds':60,'MaximumRetryAttempts':0}}},
        'Unexpected meal schedule, invocation role or payload.')
    require(isinstance(trigger.get('Enabled'),bool), 'Expected an explicit mapping state.')
    require(trigger=={
        'BatchSize':1, 'Enabled':trigger['Enabled'], 'ScalingConfig':{'MaximumConcurrency':2},
        'Tags':[{'Key':'TelltailStack','Value':INFRA}],
        'EventSourceArn':{'Fn::GetAtt':['AnalysisJobsF8F1C005','Arn']},
        'FunctionName':{'Fn::Join':['',['arn:aws:lambda:us-east-2:',{'Ref':'AWS::AccountId'},
                                       ':function:telltail-staging-analysis']]}},
        'Unexpected event source or worker configuration.')


EXECUTOR = BASE + '-cloudformation'
ADMIN = 'CloudFormationRoleManager-us-east-2-stack'
HANDOFF = '62a10a875df1c7bde80e0ae6db30919d8fee46b42eccc9d41859376aff456f65'
BASE_TYPES = {
    'AWS::IAM::Role', 'AWS::IAM::ManagedPolicy', 'AWS::IAM::OIDCProvider',
    'AWS::ApiGatewayV2::Api','AWS::SQS::Queue','AWS::SQS::QueuePolicy',
    'AWS::SecretsManager::Secret','AWS::Logs::LogGroup','AWS::DynamoDB::Table',
    'AWS::S3::Bucket','AWS::S3::BucketPolicy','AWS::SNS::Topic','AWS::Events::Rule',
}


def validate_base(body, old=None):
    resources = body['Resources']
    require('Transform' not in body and 'Fn::Transform' not in json.dumps(body), 'Transforms are disabled.')
    require(len(json.dumps(body, separators=(',', ':')).encode())<=51200, 'Foundation exceeds inline limit.')
    for key, item in resources.items():
        kind, props = item['Type'], item.get('Properties', {})
        require(kind in BASE_TYPES, 'Unsupported foundation resource type.')
        if kind in ('AWS::DynamoDB::Table','AWS::SecretsManager::Secret','AWS::S3::Bucket'):
            require(item.get('DeletionPolicy')==item.get('UpdateReplacePolicy')=='Retain',
                    'Persistent resources must be retained.')
        if kind=='AWS::S3::Bucket':
            flags = props.get('PublicAccessBlockConfiguration', {})
            require(all(flags.get(k) is True for k in ('BlockPublicAcls','IgnorePublicAcls',
                    'BlockPublicPolicy','RestrictPublicBuckets')), 'Bucket public access must stay blocked.')
        if kind=='AWS::DynamoDB::Table':
            require(props.get('BillingMode')=='PAY_PER_REQUEST' and 'ResourcePolicy' not in props,
                    'Unexpected table cost or sharing configuration.')
        if kind=='AWS::SecretsManager::Secret':
            require(not {'SecretString','GenerateSecretString'}.intersection(props), 'No secret values in CDK.')
        if kind=='AWS::IAM::Role':
            require('ManagedPolicyArns' not in props, 'Use scoped inline policies.')
        if kind=='AWS::Logs::LogGroup':
            require(props.get('RetentionInDays', 99) in (1,3,5,7,14,30), 'Bound log retention.')
    if old is None:
        return
    for key, item in old['Resources'].items():
        new = resources.get(key,{})
        require(new.get('Type')==item['Type'] and new.get('Condition')==item.get('Condition'),
                'Foundation removal or type change blocked.')
        if item['Type'] in ('AWS::IAM::OIDCProvider','AWS::S3::BucketPolicy','AWS::SQS::QueuePolicy'):
            require(new['Properties']==item['Properties'], 'Protected provider or resource policy changed.')
        if item['Type']=='AWS::IAM::Role':
            for field in ('AssumeRolePolicyDocument','PermissionsBoundary','RoleName'):
                require(new['Properties'].get(field)==item['Properties'].get(field),
                        'Unexpected role trust, boundary attachment or name change.')
    require(old.get('Conditions')==body.get('Conditions'), 'Unexpected foundation condition change.')
    for key in resources.keys()-old['Resources'].keys():
        require(resources[key]['Type'] in ('AWS::SQS::Queue','AWS::Logs::LogGroup','AWS::DynamoDB::Table',
                'AWS::IAM::Role','AWS::SNS::Topic','AWS::Events::Rule'), 'Unsupported resource addition.')


def parameters(row):
    return {p['ParameterKey']:p['ParameterValue'] for p in row['Parameters']}


def cleanup(stack, row, run):
    # Only abandoned standard UPDATE previews from an older serialized run.
    result = aws('list-change-sets','--stack-name',stack)
    for item in result['Summaries']:
        name = item['ChangeSetName']
        if not (re.fullmatch(r'telltail-ci-[0-9]+-[0-9]+', name) and
                tuple(map(int,name[12:].split('-'))) < tuple(map(int,run.split('-'))) and
                item.get('ExecutionStatus')=='AVAILABLE' and item.get('Status')=='CREATE_COMPLETE'):
            continue
        change = item['ChangeSetId']
        plan = aws('describe-change-set','--stack-name',stack,'--change-set-name',change)
        if (plan.get('StackId')==row['StackId'] and plan.get('ChangeSetId')==change and
                plan.get('ChangeSetName')==name and not plan.get('ParentChangeSetId') and
                plan.get('ExecutionStatus')=='AVAILABLE' and plan.get('Status')=='CREATE_COMPLETE'):
            aws('delete-change-set','--stack-name',stack,'--change-set-name',change)
            print('Removed stale CI preview', name)


def release_foundation(folder, account, run):
    desired = json.loads((folder/(BASE+'.template.json')).read_text())
    validate_base(desired)
    current = describe(BASE,account)
    live = template(BASE)
    role = f'arn:aws:iam::{account}:role/'+EXECUTOR
    bridge = current.get('RoleARN')==f'arn:aws:iam::{account}:role/'+ADMIN and fingerprint(live)==HANDOFF
    require(current['StackStatus'] in STABLE and (current.get('RoleARN')==role or bridge),
            'Unexpected foundation service role, handoff or stack state.')
    validate_base(desired, live)
    before = parameters(current)
    require(set(before)==set(desired['Parameters']), 'Provide an explicit parameter migration.')
    if desired==live:
        require(not bridge, 'Foundation service role handoff still pending.')
        print('Foundation already matches.')
        return
    cleanup(BASE,current,run)
    plan = preview(BASE,account,role,'telltail-ci-'+run,False,desired,
                   '--parameters',*[f'ParameterKey={k},UsePreviousValue=true' for k in sorted(before)])
    require(plan['StackId']==current['StackId'] and not plan.get('NextToken'), 'Incomplete foundation preview.')
    check_plan(plan,{k:v['Type'] for k,v in desired['Resources'].items()},False)
    require(template(BASE)==live, 'Foundation changed during deployment.')
    execute(BASE,account,role,plan,desired,False)
    require(parameters(describe(BASE,account))==before, 'Foundation parameters changed.')


def deploy(folder, pass_name):
    account = os.environ['TARGET_ACCOUNT']
    run = os.environ['GITHUB_RUN_ID']+'-'+os.environ['GITHUB_RUN_ATTEMPT']
    require(re.fullmatch(r'\d{12}',account) and os.environ['AWS_REGION']==REGION and
            re.fullmatch(r'\d+-\d+',run) and pass_name in ('before','after'), 'Invalid deployment context.')
    role = f'arn:aws:iam::{account}:role/{INFRA}-cloudformation'
    foundation, body = (json.loads((folder/(s+'.template.json')).read_text()) for s in (BASE, INFRA))
    validate_infra(body, foundation)
    require(template(BASE)==foundation, 'Foundation verification failed.')
    app = describe(APP, account, optional=True)
    current = describe(INFRA, account, optional=True)
    if app is None:
        require(pass_name=='before' and current is None, 'Service missing outside first installation.')
        print('Fresh installation. Connect the trigger after the first service deployment.')
        return 'deferred'
    require(app['StackStatus'] in STABLE, 'Service is not ready for an infrastructure release.')
    if current:
        require(current['StackStatus'] in STABLE and current.get('RoleARN')==role,
                'Unexpected infrastructure state or service role.')
        if template(INFRA)==body:
            print('Infrastructure already matches. No change set needed.')
            return 'current'
        cleanup(INFRA,current,run)
    plan = preview(INFRA, account, role, 'telltail-ci-'+run, not current, body)
    check_plan(plan, RESOURCES, not current)
    execute(INFRA, account, role, plan, body, not current)
    return 'verified'


if __name__=='__main__':
    try:
        if sys.argv[2]=='validate':
            folder = Path(sys.argv[1])
            validate_base(json.loads((folder/(BASE+'.template.json')).read_text()))
            validate_infra(*(json.loads((folder/(s+'.template.json')).read_text()) for s in (INFRA, BASE)))
            sys.exit(0)
        if sys.argv[2]=='foundation':
            account = os.environ['TARGET_ACCOUNT']
            run = os.environ['GITHUB_RUN_ID']+'-'+os.environ['GITHUB_RUN_ATTEMPT']
            require(re.fullmatch(r'\d{12}',account) and os.environ['AWS_REGION']==REGION and
                    re.fullmatch(r'\d+-\d+',run), 'Invalid foundation context.')
            release_foundation(Path(sys.argv[1]),account,run)
            sys.exit(0)
        status = deploy(Path(sys.argv[1]), sys.argv[2])
        with open(os.environ['GITHUB_OUTPUT'],'a') as out:
            print('status='+status,file=out)
        with open(os.environ['GITHUB_STEP_SUMMARY'],'a') as out:
            print('Telltail infrastructure in Ohio · '+status+' · '+os.environ['GITHUB_SHA'],file=out)
    except (Stop, KeyError, ValueError, OSError, subprocess.TimeoutExpired) as error:
        sys.exit(str(error) if isinstance(error, Stop) else 'Infrastructure verification failed.')

