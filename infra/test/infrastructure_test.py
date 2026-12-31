"""Offline integration tests for the CDK assembly. Never call the real CLI."""
from copy import deepcopy
from pathlib import Path
import json
import os
import runpy
import sys
from unittest.mock import patch

folder, bundle = Path(sys.argv[1]), Path(sys.argv[2])
base, infra, app = 'telltail-foundation', 'telltail-infrastructure', 'telltail-staging'
account = '123456789012'
prefix = 'arn:aws:cloudformation:us-east-2:'+account+':'
iam = 'arn:aws:iam::'+account+':role/'
role = iam+infra+'-cloudformation'
admin = iam+'CloudFormationRoleManager-us-east-2-stack'
deploy = runpy.run_path(str(Path(__file__).resolve().parents[2]/'.github/scripts/infrastructure.py'))['deploy']
enroll = runpy.run_path(str(bundle))['enroll']
foundation, workload = (json.loads((folder/(s+'.template.json')).read_text()) for s in (base, infra))
observed = json.loads(Path(__file__).with_name('fixtures').joinpath('foundation-changes.json').read_text())
os.environ.update(TARGET_ACCOUNT=account,AWS_REGION='us-east-2',GITHUB_RUN_ID='125',GITHUB_RUN_ATTEMPT='1')


def scenario(case, bootstrap=False):
    target = base if bootstrap else infra
    fn = enroll if bootstrap else deploy
    ctx = fn.__globals__
    error = ctx['Stop']
    calls = []
    plan = {}
    old = deepcopy(foundation)
    if bootstrap and case!='current':
        for name in ctx['EXTRA']:
            del old['Resources'][name]
        for name in ctx['BOUNDARIES']:
            del old['Resources'][name]['Properties']['PermissionsBoundary']
        for name in ctx['EXPORTS']:
            del old['Outputs'][name]
    if case=='drift':
        old['Resources']['ApiF70053CD']['Properties']['Name']='different'
    creating = case in ('create','first','deferred')
    executed = False

    def fake(op, *args, missing=None):
        nonlocal executed
        calls.append(op)
        value = lambda flag:args[args.index(flag)+1]
        name = value('--stack-name')
        assert name in [base,infra,app]
        stack_id = prefix+'stack/'+name+'/fixture'
        if op=='get-template':
            if '--change-set-name' in args or executed:
                body = foundation if bootstrap else workload
                if case=='tamper':
                    body = {}
            elif name==base:
                body = old
            else:
                body = workload if case=='current' else {}
            return {'TemplateBody':json.dumps(body)}
        if op=='describe-stacks':
            if (name==app and case=='deferred') or (name==infra and creating and not executed):
                assert missing==name
                return None
            row = {'StackId':stack_id,'StackStatus':'UPDATE_COMPLETE','RoleARN':admin if name==base else role,
                   'Parameters':[{'ParameterKey':'ReuseGitHubProvider','ParameterValue':'false'}]}
            if executed:
                row['ChangeSetId']=plan['ChangeSetId']
                row['StackStatus']='CREATE_COMPLETE' if creating else 'UPDATE_COMPLETE'
                if case=='rollback':
                    row['StackStatus']='UPDATE_ROLLBACK_COMPLETE'
            elif name==target and case=='busy':
                row['StackStatus']='UPDATE_IN_PROGRESS'
            elif name==target and case=='bad-role':
                row['RoleARN']=iam+'unrelated'
            return {'Stacks':[row]}
        assert name==target
        if op=='create-change-set':
            assert value('--role-arn')==(admin if bootstrap else role)
            assert value('--change-set-type')==('CREATE' if creating else 'UPDATE')
            assert value('--capabilities')=='CAPABILITY_NAMED_IAM'
            assert json.loads(value('--template-body'))==(foundation if bootstrap else workload)
            cs=value('--change-set-name')
            if bootstrap:
                assert value('--parameters')=='ParameterKey=ReuseGitHubProvider,UsePreviousValue=true'
                changes = deepcopy(observed['Changes'])
            else:
                assert cs=='telltail-ci-125-1'
                changes = [{'Type':'Resource','ResourceChange':{'LogicalResourceId':key,'ResourceType':kind,
                            'Action':'Add' if creating else 'Modify','Replacement':'False'}}
                           for key,kind in ctx['RESOURCES'].items()]
            bad = changes[-1]['ResourceChange']
            if case=='replace':
                bad['Replacement']='Conditional'
            if case=='delete':
                bad['Action']='Remove'
            if case=='extra':
                bad['LogicalResourceId']='Other'
            plan.update(StackId=stack_id,ChangeSetId=prefix+'changeSet/'+cs+'/approved',
                        Changes=changes,Status='CREATE_COMPLETE',ExecutionStatus='AVAILABLE')
            return {'Id':plan['ChangeSetId'],'StackId':stack_id}
        if op=='describe-change-set':
            assert '--change-set-name' in args
            return plan if case!='swapped' else {**plan,'ChangeSetId':plan['ChangeSetId']+'-other'}
        assert op=='execute-change-set' and value('--change-set-name')==plan['ChangeSetId'] and not executed
        executed = True
        return {}

    ctx['aws']=fake
    failures = {'drift','busy','bad-role','replace','delete','extra','swapped','tamper','rollback'}
    with patch('builtins.input',return_value='' if case=='decline' else 'APPLY'), patch('builtins.print'):
        try:
            if bootstrap:
                enroll(account,foundation)
            else:
                outcome = deploy(folder,'after' if case=='first' else 'before')
                assert outcome==(case if case in ('deferred','current') else 'verified')
            assert case not in failures, case
        except error:
            assert case in failures, case
    assert executed==(case in ('create','update','first','rollback')),case
    if case in ('deferred','current','drift','busy','bad-role'):
        assert 'create-change-set' not in calls


with patch('subprocess.run',side_effect=AssertionError('External commands forbidden')), patch('time.sleep'):
    for test in ['current','update','drift','busy','bad-role','replace','delete','extra','swapped','tamper','rollback']:
        scenario(test)
        scenario(test,True)
    for test in ['create','deferred','first']:
        scenario(test)
    scenario('decline',True)
    marker = {'Key':'TelltailStack', 'Value':infra}
    for prop,value in [
        ('BatchSize',2), ('FunctionName','different'), ('EventSourceArn','wrong'),
        ('Tags',[]), ('Tags',[{**marker,'Value':'other-stack'}]),
        ('Tags',[{**marker,'Key':'telltailstack'}]),
        ('Tags',[marker,{'Key':'Other','Value':'extra'}]),
        # System tags are supplied by CloudFormation, never by the release artifact.
        ('Tags',[marker,{'Key':'aws:cloudformation:stack-name','Value':infra}]),
    ]:
        wrong=deepcopy(workload)
        wrong['Resources']['AnalysisTrigger']['Properties'][prop]=value
        try:
            deploy.__globals__['validate_infra'](wrong,foundation)
            raise AssertionError('Unapproved mapping')
        except deploy.__globals__['Stop']:
            pass
