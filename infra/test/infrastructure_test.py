"""Offline integration tests for the CDK assembly. Never call the real CLI."""
from copy import deepcopy
from pathlib import Path
import json
import os
import runpy
import subprocess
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
cli_adapter = deploy.__globals__['aws']
enroll = runpy.run_path(str(bundle))['enroll']
current_foundation, workload = (json.loads((folder/(s+'.template.json')).read_text()) for s in (base, infra))
observed = json.loads(Path(__file__).with_name('fixtures').joinpath('foundation-changes.json').read_text())
os.environ.update(TARGET_ACCOUNT=account,AWS_REGION='us-east-2',GITHUB_RUN_ID='125',GITHUB_RUN_ATTEMPT='1')


def check_cli():
    # Exercise the real CLI adapter before scenario() substitutes the control plane.
    ctx = deploy.__globals__
    describe, stop = ctx['describe'], ctx['Stop']
    msg = 'Stack with id '+infra+' does not exist'
    legacy = 'An error occurred (ValidationError) when calling the DescribeStacks operation: '+msg
    private = 'private.example.invalid/'+account

    def call(stderr, *, stack=infra, optional=True, stdout='', exit_code=254):
        reply = subprocess.CompletedProcess([],exit_code,stdout,stderr)
        with patch('subprocess.run',return_value=reply) as cli:
            try:
                return describe(stack,account,optional)
            except stop as exc:
                return str(exc)
            finally:
                cli.assert_called_once()

    for stderr in [legacy, '\naws: [ERROR]: '+legacy+'\n\nAdditional error details:\nType: Sender\n',
                   json.dumps({'Code':'ValidationError','Message':msg, 'Type':'Sender'})]:
        assert call(stderr) is None
    assert call(legacy.replace(infra,app),stack=app) is None
    validation = 'describe-stacks failed (ValidationError, exit 254).'
    assert call(legacy,optional=False)==validation
    assert call(legacy.replace(infra,base),stack=base)==validation
    for rejected in [legacy.replace(infra,app), legacy+' in '+private, legacy.replace(msg,'Bad parameter'),
                     json.dumps({'Code':'ValidationError','Message':private})]:
        assert call(rejected)==validation
    for stderr in [legacy.replace('ValidationError','AccessDenied')+' '+private,
                   json.dumps({'Code':'AccessDenied','Message':msg, 'RequestId':private})]:
        assert call(stderr)=='describe-stacks failed (AccessDenied, exit 254).'
    for stderr in ['('+account+') '+private, json.dumps({'Code':account,'Message':msg}),
                   legacy.replace('DescribeStacks','CreateStack'), 'unrelated error\n'+legacy, '']:
        assert call(stderr,exit_code=255)=='describe-stacks failed (AWS CLI error, exit 255).'
    for body in ['', 'null', 'not JSON '+private, '{"Stacks":[]}']:
        assert call('',stdout=body,exit_code=0)=='describe-stacks returned an invalid response.'
    with patch('subprocess.run',side_effect=subprocess.TimeoutExpired([private],90)) as cli:
        try:
            describe(infra,account,True)
            raise AssertionError('Timeout accepted as an absent stack')
        except stop as exc:
            assert str(exc)=='describe-stacks timed out.'
        cli.assert_called_once()


def scenario(case, bootstrap=False):
    foundation = enroll.__globals__['PROPOSAL'] if bootstrap else current_foundation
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
    creating = case in ('create','first','deferred','describe-denied')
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
                if case=='unknown-status':
                    row['StackStatus']='sensitive data'
            elif name==target and case=='busy':
                row['StackStatus']='UPDATE_IN_PROGRESS'
            elif name==target and case=='pending-preview':
                row['StackStatus']='REVIEW_IN_PROGRESS'
            elif name==target and case=='bad-role':
                row['RoleARN']=iam+'unrelated'
            return {'Stacks':[row]}
        if op=='list-change-sets':
            return {'Summaries':[]}
        if op=='describe-stack-events':
            return {'StackEvents':[]}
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
            if case=='describe-denied':
                assert value('--change-set-name')=='telltail-ci-125-1'
                denial = json.dumps({'Code':'AccessDenied', 'Message':'Denied for '+stack_id})
                with patch('subprocess.run',return_value=subprocess.CompletedProcess([],254,'',denial)):
                    return cli_adapter(op,*args)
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
            assert case not in failures | {'describe-denied','pending-preview','unknown-status'}, case
        except error as exc:
            if case=='describe-denied':
                assert str(exc)=='describe-change-set failed (AccessDenied, exit 254).'
            elif case=='pending-preview':
                assert str(exc)=='Unexpected infrastructure state or service role.'
            elif case=='unknown-status':
                assert str(exc)=='Deployment stopped at an unexpected stack status.'
            else:
                assert case in failures, case
    assert executed==(case in ('create','update','first','rollback','unknown-status')),case
    if case in ('deferred','current','drift','busy','bad-role'):
        assert 'create-change-set' not in calls
    if case in ('describe-denied','pending-preview'):
        expected=['get-template','describe-stacks','describe-stacks']
        if case=='describe-denied':
            expected+=['create-change-set','describe-change-set']
        assert calls==expected, calls  # No retry, execution, deletion or adoption of a pending plan.


with patch('subprocess.run',side_effect=AssertionError('External commands forbidden')), patch('time.sleep'):
    check_cli()
    for test in ['current','update','drift','busy','bad-role','replace','delete','extra','swapped','tamper','rollback']:
        scenario(test)
        scenario(test,True)
    for test in ['create','deferred','first','describe-denied','pending-preview','unknown-status']:
        scenario(test)
    scenario('decline',True)
    for prop,value in [('ScheduleExpression','rate(2 minutes)'),('GroupName','default'),
                       ('Target',{'Input':'{}'}),('State','DISABLED')]:
        wrong=deepcopy(workload)
        wrong['Resources']['MealClock']['Properties'][prop]=value
        try:
            deploy.__globals__['validate_infra'](wrong,current_foundation)
            raise AssertionError('Unapproved timer')
        except deploy.__globals__['Stop']:
            pass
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
            deploy.__globals__['validate_infra'](wrong,current_foundation)
            raise AssertionError('Unapproved mapping')
        except deploy.__globals__['Stop']:
            pass


def foundation_case(case):
    ctx = deploy.__globals__
    release, stop = ctx['release_foundation'], ctx['Stop']
    live=deepcopy(current_foundation)
    if case!='same':
        del live['Resources']['InfraExecutionF08F8EEB']['Properties']['Description']
    if case=='wrong-baseline':
        live['Outputs']={}
    sid=prefix+'stack/'+base+'/fixture'
    change=prefix+'changeSet/telltail-ci-125-1/new'
    role=iam+ctx['EXECUTOR']
    executed=False
    params=[{'ParameterKey':k,'ParameterValue':'prior'} for k in live['Parameters']]

    def fake(op,*args,missing=None):
        nonlocal executed
        val=lambda k:args[args.index(k)+1]
        assert val('--stack-name')==base
        if op=='describe-stacks':
            return {'Stacks':[dict(StackId=sid,Parameters=params,
                StackStatus='UPDATE_COMPLETE' if executed or case=='same' else 'UPDATE_ROLLBACK_COMPLETE',
                RoleARN=admin if case=='wrong-baseline' else role,ChangeSetId=change)]}
        if op=='get-template':
            return {'TemplateBody':current_foundation if executed or '--change-set-name' in args else live}
        if op=='list-change-sets':
            return {'Summaries':[]}
        if op=='create-change-set':
            assert val('--role-arn')==role and val('--change-set-type')=='UPDATE'
            assert set(args[args.index('--parameters')+1:])=={
                'ParameterKey='+k+',UsePreviousValue=true' for k in live['Parameters']}
            return dict(Id=change,StackId=sid)
        if op=='describe-change-set':
            resource=dict(LogicalResourceId='InfraExecutionF08F8EEB',ResourceType='AWS::IAM::Role',
                          Action='Modify',Replacement='True' if case=='replace' else 'False')
            return dict(StackId=sid,ChangeSetId=change,Status='CREATE_COMPLETE',
                        ExecutionStatus='AVAILABLE',Changes=[dict(Type='Resource',ResourceChange=resource)])
        assert op=='execute-change-set' and val('--change-set-name')==change and not executed
        executed=True

    ctx['aws']=fake
    try:
        release(folder,account,'125-1')
        assert case in ('success','same')
    except stop:
        assert case in ('wrong-baseline','replace')
    assert executed==(case=='success')


with patch('subprocess.run',side_effect=AssertionError('Real AWS forbidden')):
    for test in ('success','same','wrong-baseline','replace'):
        foundation_case(test)
    for key,field,value in [('Config','SecretString','prohibited'),('State1C20CC9A','BillingMode','PROVISIONED'),
                            ('ReleasesE6BA3EBF','PublicAccessBlockConfiguration',{}),
                            ('RuntimeRoleFD8790A4','AssumeRolePolicyDocument',{})]:
        wrong=deepcopy(current_foundation)
        wrong['Resources'][key]['Properties'][field]=value
        try:
            deploy.__globals__['validate_base'](wrong,current_foundation)
            raise AssertionError(field)
        except deploy.__globals__['Stop']:
            pass

def stale_previews():
    ctx=deploy.__globals__
    removed=[]
    def entry(name):
        return dict(ChangeSetName=name,ChangeSetId='arn:'+name,StackId='expected',
                    Status='CREATE_COMPLETE',ExecutionStatus='AVAILABLE')
    def fake(op,*args):
        if op=='list-change-sets':
            return {'Summaries':[entry(x) for x in ['manual','telltail-ci-124-2','telltail-ci-125-1',
                    'telltail-ci-125-2','telltail-ci-999-1','telltail-ci-123-1']]}
        if op=='describe-change-set':
            return {**entry(args[-1][4:]),'ParentChangeSetId':'nested' if '123' in args[-1] else None}
        assert op=='delete-change-set'
        removed.append(args[-1])
    ctx['aws']=fake
    ctx['cleanup'](base,{'StackId':'expected'},'125-1')
    assert removed==['arn:telltail-ci-124-2']
stale_previews()


def rollback_diagnostic():
    import io
    ctx=deploy.__globals__
    ctx['aws']=lambda *args:{'StackEvents':[
        dict(LogicalResourceId=base,ResourceStatus='UPDATE_ROLLBACK_IN_PROGRESS',
             ResourceStatusReason='User: private is not authorized to perform: apigateway:GET on resource: private'),
        dict(LogicalResourceId=base,ResourceStatus='UPDATE_IN_PROGRESS'),
        dict(LogicalResourceId='EarlierFailure',ResourceStatus='UPDATE_FAILED')]}
    with patch('sys.stderr',new_callable=io.StringIO) as log:
        ctx['diagnostic'](base)
        assert log.getvalue().strip()==base+' '+base+' UPDATE_ROLLBACK_IN_PROGRESS apigateway:GET'
rollback_diagnostic()
