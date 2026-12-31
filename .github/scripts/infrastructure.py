"""Release only the bounded Telltail infrastructure stack, from the tested artifact."""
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
             'AnalysisTrigger': 'AWS::Lambda::EventSourceMapping'}
STABLE = {'CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'}


class Stop(Exception):
    pass


def require(value, reason):
    if not value:
        raise Stop(reason)


def fingerprint(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def aws(operation, *args, missing=None):
    # Never log AWS payloads, command arguments, stack outputs or credentials.
    result = subprocess.run(['aws', 'cloudformation', operation, *args, '--region', REGION, '--output', 'json'],
                            capture_output=True, text=True, timeout=90, env={**os.environ, 'AWS_PAGER': ''})
    if result.returncode:
        if missing and '(ValidationError)' in result.stderr and 'Stack with id '+missing+' does not exist' in result.stderr:
            return None
        code = re.search(r'\(([A-Za-z0-9.]+)\)', result.stderr)
        raise Stop(operation+' failed ('+(code.group(1) if code else 'AWS CLI error')+').')
    return json.loads(result.stdout) if result.stdout.strip() else {}


def template(stack, change=None):
    opts = ['--change-set-name', change] if change else []
    body = aws('get-template', '--stack-name', stack, '--template-stage', 'Original', *opts)['TemplateBody']
    return json.loads(body) if isinstance(body, str) else body


def describe(stack, account, optional=False):
    response = aws('describe-stacks', '--stack-name', stack, missing=stack if optional else None)
    if response is None:
        return None
    row, = response['Stacks']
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
        require(status in ('CREATE_COMPLETE','REVIEW_IN_PROGRESS','CREATE_IN_PROGRESS',
                'UPDATE_IN_PROGRESS','UPDATE_COMPLETE_CLEANUP_IN_PROGRESS'), 'Deployment stopped at '+status)
        time.sleep(5)
    raise Stop('Deployment verification timed out. Inspect the stack before retrying.')


def validate_infra(body, foundation):
    require(set(body)=={'Resources'}, 'Unexpected infrastructure template sections.')
    resources = body['Resources']
    require({k:v['Type'] for k,v in resources.items()}==RESOURCES, 'Unexpected infrastructure resources.')
    for name,resource in resources.items():
        require(set(resource)<= {'Type','Properties','Metadata','DependsOn'}, 'Unexpected resource options.')
        if name!='AnalysisTrigger':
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
    require(isinstance(trigger.get('Enabled'),bool), 'Expected an explicit mapping state.')
    require(trigger=={
        'BatchSize':1, 'Enabled':trigger['Enabled'], 'ScalingConfig':{'MaximumConcurrency':2},
        'Tags':[{'Key':'TelltailStack','Value':INFRA}],
        'EventSourceArn':{'Fn::GetAtt':['AnalysisJobsF8F1C005','Arn']},
        'FunctionName':{'Fn::Join':['',['arn:aws:lambda:us-east-2:',{'Ref':'AWS::AccountId'},
                                       ':function:telltail-staging-analysis']]}},
        'Unexpected event source or worker configuration.')


def deploy(folder, pass_name):
    account = os.environ['TARGET_ACCOUNT']
    run = os.environ['GITHUB_RUN_ID']+'-'+os.environ['GITHUB_RUN_ATTEMPT']
    require(re.fullmatch(r'\d{12}',account) and os.environ['AWS_REGION']==REGION and
            re.fullmatch(r'\d+-\d+',run) and pass_name in ('before','after'), 'Invalid deployment context.')
    role = f'arn:aws:iam::{account}:role/{INFRA}-cloudformation'
    foundation, body = (json.loads((folder/(s+'.template.json')).read_text()) for s in (BASE, INFRA))
    validate_infra(body, foundation)
    require(template(BASE)==foundation, 'Bootstrap differs. Stop for a separate administrator review.')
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
    plan = preview(INFRA, account, role, 'telltail-ci-'+run, not current, body)
    check_plan(plan, RESOURCES, not current)
    execute(INFRA, account, role, plan, body, not current)
    return 'verified'


if __name__=='__main__':
    try:
        if sys.argv[2]=='validate':
            folder = Path(sys.argv[1])
            validate_infra(*(json.loads((folder/(s+'.template.json')).read_text()) for s in (INFRA, BASE)))
            sys.exit(0)
        status = deploy(Path(sys.argv[1]), sys.argv[2])
        with open(os.environ['GITHUB_OUTPUT'],'a') as out:
            print('status='+status,file=out)
        with open(os.environ['GITHUB_STEP_SUMMARY'],'a') as out:
            print('Telltail infrastructure in Ohio · '+status+' · '+os.environ['GITHUB_SHA'],file=out)
    except (Stop, KeyError, ValueError, OSError, subprocess.TimeoutExpired) as error:
        sys.exit(str(error) if isinstance(error, Stop) else 'Infrastructure verification failed.')

