"""One-time Ohio enrollment. Packaged locally with shared change set helpers."""
import argparse
import secrets

PHASE1 = '7a3ea344809b9e84b067e6f0806188e833963f60d0e93a01821731302b4981e9'
BOUNDARIES = {'RuntimeRoleFD8790A4':'RuntimeRoleBoundaryCB7F4DD3',
              'AnalysisRoleB82598CC':'AnalysisRoleBoundary63A35D9E'}
EXTRA = {'InfraExecutionF08F8EEB':'AWS::IAM::Role', 'InfraGitHub84A2D7F6':'AWS::IAM::Role',
         **{v:'AWS::IAM::ManagedPolicy' for v in BOUNDARIES.values()}}
# The resource view can also report this exact chain of unchanged Fn::GetAtt
# references. Neither role is an intended edit. Never apply this to app CI.
DEPENDENCIES = {
    'ExecutionB02F1F83': {'RuntimeRoleFD8790A4.Arn', 'AnalysisRoleB82598CC.Arn'},
    'GitHub38B7EEC4': {'ExecutionB02F1F83.Arn'},
}
EXPORTS = {'ExportsOutputRefRuntimeRoleFD8790A4BB1F344E', 'ExportsOutputRefAnalysisRoleB82598CC7538199C',
           'ExportsOutputFnGetAttState1C20CC9AArnF70626CA', 'ExportsOutputRefAnalysisJobsF8F1C0051841D012',
           'ExportsOutputFnGetAttAnalysisJobsF8F1C005ArnB46D5193'}


def verify_transition(proposed):
    # Prove that reversing exactly the six planned changes recovers Phase 1.
    original = json.loads(json.dumps(proposed))
    for name, kind in EXTRA.items():
        require(original['Resources'].pop(name)['Type']==kind, 'Unexpected bootstrap additions.')
    for name, boundary_id in BOUNDARIES.items():
        props = original['Resources'][name]['Properties']
        require(props.pop('PermissionsBoundary')=={'Ref':boundary_id}, 'Wrong role boundary.')
    for name in EXPORTS:
        require(original['Outputs'].pop(name)['Export']['Name']==BASE+':'+name, 'Unexpected export.')
    require(fingerprint(original)==PHASE1, 'Proposal contains changes outside the approved transition.')


def check_enrollment_plan(plan, *, property_view=False):
    required = {**EXTRA, **{name:'AWS::IAM::Role' for name in BOUNDARIES}}
    allowed = {**required, **{name:'AWS::IAM::Role' for name in DEPENDENCIES}}
    require(not plan.get('NextToken'), 'Incomplete change set response.')
    # Also checks availability, unique IDs, resource types and replacement.
    check_plan(plan, allowed, False)
    rows = {c['ResourceChange']['LogicalResourceId']:c['ResourceChange'] for c in plan['Changes']}
    require(set(rows)==set(required) or (not property_view and set(rows)==set(allowed)),
            'Expected the six direct changes, optionally with both dependent roles in the resource view.')
    for name, row in rows.items():
        if name in EXTRA:
            require(row['Action']=='Add' and row.get('Replacement') in (None, 'False'),
                    'Expected an addition for '+name+'.')
            continue
        require(row['Action']=='Modify' and row.get('Scope')==['Properties'],
                'Expected an in-place property update for '+name+'.')
        details = row.get('Details') or []
        if name in BOUNDARIES:
            require(len(details)==2 and all(d['Target'].get('Name')=='PermissionsBoundary'
                                            for d in details),
                    'Expected only a boundary update for '+name+'.')
            # The property view can resolve a reference differently.
            if property_view:
                continue
            expected = {('Static', 'ResourceReference', BOUNDARIES[name]),
                        ('Dynamic', 'DirectModification', None)}
            prop = 'PermissionsBoundary'
        else:
            expected = {('Dynamic', 'ResourceAttribute', arn) for arn in DEPENDENCIES[name]}
            prop = 'Policies'
        require(len(details)==len(expected) and
                all(d['Target'].get('Attribute')=='Properties' and d['Target'].get('Name')==prop
                    and d['Target'].get('RequiresRecreation')=='Never' for d in details) and
                {(d.get('Evaluation'), d.get('ChangeSource'), d.get('CausingEntity'))
                 for d in details}==expected,
                'Unexpected change details for '+name+'.')


def check_foundation(account):
    require(re.fullmatch(r'\d{12}',account), 'Use the intended twelve-digit AWS account number.')
    row = describe(BASE, account)
    role = f'arn:aws:iam::{account}:role/CloudFormationRoleManager-us-east-2-stack'
    require(row['StackStatus']=='UPDATE_COMPLETE' and row.get('RoleARN')==role,
            'Unexpected stack status or foundation service role.')
    require({p['ParameterKey']:p['ParameterValue'] for p in row['Parameters']}=={'ReuseGitHubProvider':'false'},
            'Unexpected existing parameters.')
    return row, role


def enroll(account, proposed):
    verify_transition(proposed)
    stack, role = check_foundation(account)
    deployed = template(BASE)
    if deployed==proposed:
        print('Already enrolled. No change.')
        return
    require(fingerprint(deployed)==PHASE1, 'The deployed template differs from the approved Phase 1 baseline.')
    print('Verified Phase 1 in Ohio, account ending', account[-4:])
    name = 'telltail-bootstrap-'+secrets.token_hex(6)
    plan = preview(BASE, account, role, name, False, proposed,
                   '--parameters','ParameterKey=ReuseGitHubProvider,UsePreviousValue=true')
    print('Preview', name)
    require(plan['StackId']==stack['StackId'], 'Foundation identity changed after preflight.')
    check_enrollment_plan(plan)
    print('No data migration. Existing service role, trust and parameters preserved.')
    if input('Type APPLY to execute only this reviewed change set, or press Return to stop: ')!='APPLY':
        print('Stopped with preview unexecuted.')
        return
    require(template(BASE)==deployed, 'Foundation changed after preview.')
    execute(BASE, account, role, plan, proposed, False)


if __name__=='__main__':
    if 'PROPOSAL' not in globals():
        raise SystemExit('Use the standalone telltail-enroll.py built by Tools/package-enrollment.py.')
    parser = argparse.ArgumentParser()
    parser.add_argument('--account',required=True)
    try:
        enroll(parser.parse_args().account, PROPOSAL)
    except (Stop, KeyError, TypeError, ValueError, OSError, EOFError, subprocess.TimeoutExpired) as error:
        sys.exit(str(error) if isinstance(error, Stop) else 'Enrollment stopped. Verify stack status before retrying.')

