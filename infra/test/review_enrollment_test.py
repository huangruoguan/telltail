"""Offline replay of the sanitized enrollment preview. No live CLI calls."""
from copy import deepcopy
from pathlib import Path
import json
import runpy
import sys
from unittest.mock import patch

folder, bundle = map(Path, sys.argv[1:])
review = runpy.run_path(str(bundle))['review_existing']
ctx = review.__globals__
check = ctx['check_enrollment_plan']
observed = json.loads((Path(__file__).parent/'fixtures/foundation-changes.json').read_text())
properties = deepcopy(observed)
del properties['Changes'][2:4]  # Property view omits Execution and GitHub.


def reject(fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except ctx['Stop']:
        return
    raise AssertionError('Unsafe preview accepted')


def validate_records():
    assert len(observed['Changes'])==8 and len(properties['Changes'])==6
    check(observed)
    check(properties)
    check(properties, property_view=True)
    reject(check, observed, property_view=True)
    shuffled = deepcopy(observed)
    shuffled['Changes'][2]['ResourceChange']['Details'].reverse()
    shuffled['Changes'].reverse()
    check(shuffled)
    for index in range(8):
        altered = deepcopy(observed)
        del altered['Changes'][index]
        reject(check, altered)
    for index in (2,3):
        for key,value in [
            ('Action','Add'), ('Action','Remove'), ('Action','Import'),
            ('Replacement','True'), ('Replacement','Conditional'), ('Replacement',None),
            ('Scope',['Properties','Tags']), ('LogicalResourceId','OtherRole'),
            ('ResourceType','AWS::IAM::ManagedPolicy'), ('Details',[]),
        ]:
            altered = deepcopy(observed)
            altered['Changes'][index]['ResourceChange'][key] = value
            reject(check, altered)
        duplicate = deepcopy(observed)
        duplicate['Changes'].append(duplicate['Changes'][index])
        reject(check, duplicate)
        for detail in range(len(observed['Changes'][index]['ResourceChange']['Details'])):
            for key,value in [
                ('Evaluation','Static'), ('ChangeSource','DirectModification'),
                ('CausingEntity','Other.Arn'), ('CausingEntity',None),
                ('Name','AssumeRolePolicyDocument'), ('Attribute','Metadata'),
                ('RequiresRecreation','Conditionally'),
            ]:
                altered = deepcopy(observed)
                item = altered['Changes'][index]['ResourceChange']['Details'][detail]
                (item if key in item else item['Target'])[key] = value
                reject(check, altered)
    for mode in ('duplicate','missing','extra'):
        altered = deepcopy(observed)
        details = altered['Changes'][2]['ResourceChange']['Details']
        if mode!='extra':
            details.pop()
        if mode!='missing':
            details.append(details[0])
        reject(check, altered)
    for field,value in [('Status','FAILED'),('ExecutionStatus','OBSOLETE'),('NextToken','more')]:
        reject(check, {**observed,field:value})
    altered = deepcopy(properties)
    altered['Changes'][0]['ResourceChange']['Details'][0]['Target']['Name']='Policies'
    reject(check, altered, property_view=True)


def validate_reader():
    base = 'telltail-foundation'
    prefix = 'arn:aws:cloudformation:us-east-2:123456789012:'
    stack_id = prefix+'stack/'+base+'/fixture'
    name = 'telltail-bootstrap-123456abcdef'
    arn = prefix+'changeSet/'+name+'/fixture'
    stack = dict(StackId=stack_id, StackStatus='UPDATE_COMPLETE',
                 RoleARN='arn:aws:iam::123456789012:role/CloudFormationRoleManager-us-east-2-stack',
                 Parameters=[dict(ParameterKey='ReuseGitHubProvider', ParameterValue='false')])
    meta = dict(StackId=stack_id, ChangeSetId=arn, ChangeSetName=name,
                Capabilities=['CAPABILITY_NAMED_IAM'], Parameters=stack['Parameters'])
    proposed = json.loads((folder/'telltail-foundation.template.json').read_text())
    original = deepcopy(proposed)
    for key in ctx['EXTRA']:
        del original['Resources'][key]
    for key in ctx['BOUNDARIES']:
        del original['Resources'][key]['Properties']['PermissionsBoundary']
    for key in ctx['EXPORTS']:
        del original['Outputs'][key]
    calls = []

    def read(op,*args,missing=None):
        assert missing is None
        assert args[args.index('--stack-name')+1]==base
        calls.append(op)
        if '--change-set-name' in args:
            assert args[args.index('--change-set-name')+1]==arn
        if op=='describe-stacks':
            return {'Stacks':[stack]}
        if op=='get-template':
            body = proposed if '--change-set-name' in args else original
            return {'TemplateBody':json.dumps(body)}
        assert op=='describe-change-set' and '--change-set-name' in args
        assert args[-1] in ('--include-property-values','--no-include-property-values')
        return {**meta, **(properties if args[-1]=='--include-property-values' else observed)}

    with patch.dict(ctx,aws=read):
        reject(review, name)
        reject(review, arn.replace('us-east-2','us-east-1'))
        assert not calls
        review(arn)
        assert calls==['describe-stacks','get-template','get-template',
                       'describe-change-set','describe-change-set']
        for key,value in [('ChangeSetId',arn+'-other'),('StackId',stack_id+'-other'),
                          ('ChangeSetName','other'),('ImportExistingResources',True),
                          ('Parameters',[dict(ParameterKey='ReuseGitHubProvider',ParameterValue='true')])]:
            with patch.dict(meta,{key:value}):
                reject(review, arn)
        for body in (original,proposed):
            with patch.dict(body['Resources']['ExecutionB02F1F83']['Properties'],Policies=[]):
                reject(review, arn)
        with patch.dict(properties,Changes=observed['Changes']):
            reject(review, arn)


with patch('subprocess.run',side_effect=AssertionError('External commands forbidden')), patch('builtins.print'):
    validate_records()
    validate_reader()
