"""Package the one-time migration from the reviewed workload-identity revision."""
import hashlib
import json
from pathlib import Path
import runpy
import sys

root = Path(__file__).resolve().parents[1]
script = root/'.github/scripts/infrastructure.py'
ctx = runpy.run_path(str(script))
old = json.loads((root/'infra/test/fixtures/pre-automation.json').read_text())
next_base = json.loads((root/'infra/cdk.out/telltail-foundation.template.json').read_text())
# Leave the harmless role description change to the first GitHub release.
del next_base['Resources']['InfraExecutionF08F8EEB']['Properties']['Description']
role_id = 'FoundationExecutionA6502C49'
publisher = 'InfraGitHub84A2D7F6'
expected = json.loads(json.dumps(old))
expected['Resources'][role_id] = next_base['Resources'][role_id]
expected['Resources'][publisher]['Properties']['Policies'] = next_base['Resources'][publisher]['Properties']['Policies']
if expected!=next_base or ctx['fingerprint'](next_base)!=ctx['HANDOFF']:
    sys.exit('This checkout does not match the one-time enrollment.')
source = script.read_text().split("if __name__=='__main__':")[0]
source += '\nORIGINAL = '+repr(ctx['fingerprint'](old))+'\n'
source += 'PROPOSED = '+repr(next_base)+'\n'
source += '''
def enroll():
    import secrets
    account = sys.argv[1]
    require(re.fullmatch(r'[0-9]{12}',account) and os.environ.get('AWS_REGION')==REGION,'Wrong region or account.')
    role = f'arn:aws:iam::{account}:role/'+ADMIN
    row = describe(BASE,account)
    if row.get('RoleARN')==role and row['StackStatus']=='UPDATE_COMPLETE' and fingerprint(template(BASE))==HANDOFF:
        print('Enrollment already verified.')
        return
    require(row['StackStatus']=='UPDATE_COMPLETE' and row.get('RoleARN')==role, 'Wrong foundation state or role.')
    require(fingerprint(template(BASE))==ORIGINAL and fingerprint(PROPOSED)==HANDOFF,'Unexpected template.')
    before = parameters(row)
    require(set(before)==set(PROPOSED['Parameters']) and before['ReuseGitHubProvider']=='false','Unexpected parameters.')
    for stack in (INFRA,APP):
        require(describe(stack,account)['StackStatus'] in STABLE,'Dependent stack busy.')
    require(not any(c.get('ExecutionStatus')=='AVAILABLE' for c in
                aws('list-change-sets','--stack-name',BASE)['Summaries']), 'Other foundation preview pending.')
    print('PASS original WIF template, account, service role, settings and stable stacks.',flush=True)
    if len(sys.argv)==2:
        return
    require(sys.argv[2:] == ['--enroll'], 'Invalid option.')
    name = 'telltail-automation-'+secrets.token_hex(5)
    plan = preview(BASE,account,role,name,False,PROPOSED,'--parameters',
                   *[f'ParameterKey={k},UsePreviousValue=true' for k in sorted(before)])
    expected = {'FoundationExecutionA6502C49':'Add','InfraGitHub84A2D7F6':'Modify'}
    require(plan['StackId']==row['StackId'] and not plan.get('NextToken'),'Incomplete preview.')
    check_plan(plan,{k:'AWS::IAM::Role' for k in expected},False)
    changes = [c['ResourceChange'] for c in plan['Changes']]
    require({r['LogicalResourceId']:r['Action'] for r in changes}==expected,'Unexpected change set.')
    print('PASS two-role enrollment, no replacements. Enter APPLY to execute or press Return to stop.',flush=True)
    if input().strip()!='APPLY':
        return
    check = describe(BASE,account)
    require(check['StackId']==row['StackId'] and check['RoleARN']==role and check['StackStatus']=='UPDATE_COMPLETE'
            and parameters(check)==before and fingerprint(template(BASE))==ORIGINAL,'Stack changed.')
    require(template(BASE,plan['ChangeSetId'])==PROPOSED,'Preview changed.')
    execute(BASE,account,role,plan,PROPOSED,False)
    require(parameters(describe(BASE,account))==before,'Parameters changed.')
    print('PASS preserved parameters and enrolled the infrastructure publisher.')

try:
    enroll()
except (Stop,KeyError,ValueError,OSError) as exc:
    sys.exit(str(exc) if isinstance(exc,Stop) else 'Enrollment validation failed.')
'''
compile(source,'enroll-delivery','exec')
out=Path(sys.argv[1])
out.write_text(source)
print(hashlib.sha256(out.read_bytes()).hexdigest(),out)
