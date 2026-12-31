"""Read-only entry point bundled with the enrollment checks and a template hash."""
import getpass


def review_existing(change_id):
    match = re.fullmatch(r'arn:aws:cloudformation:us-east-2:(\d{12}):changeSet/'
                         r'(telltail-bootstrap-[a-f0-9]{12})/[a-zA-Z0-9-]+', change_id)
    require(match, 'Expected the full Ohio enrollment change set ARN.')
    account, name = match.groups()
    stack, role = check_foundation(account)
    require(fingerprint(template(BASE))==PHASE1, 'Deployed template no longer matches Phase 1.')
    proposed = template(BASE, change_id)
    require(fingerprint(proposed)==PROPOSAL_SHA256, 'Preview template differs from the reviewed proposal.')
    verify_transition(proposed)
    print('PASS - deployed Phase 1 and reviewed enrollment templates match their fingerprints.')

    for property_view in (False, True):
        option = '--include-property-values' if property_view else '--no-include-property-values'
        plan = aws('describe-change-set', '--stack-name', BASE, '--change-set-name', change_id, option)
        require(plan['StackId']==stack['StackId'] and plan['ChangeSetId']==change_id
                and plan['ChangeSetName']==name, 'Unexpected stack or change set identity.')
        require(plan.get('RoleARN',role)==role and plan.get('Capabilities')==['CAPABILITY_NAMED_IAM']
                and not plan.get('ImportExistingResources') and not plan.get('IncludeNestedStacks')
                and not plan.get('DeploymentMode'), 'Unexpected change set options.')
        param, = plan['Parameters']
        require(param['ParameterKey']=='ReuseGitHubProvider' and
                (param.get('ParameterValue')=='false' or
                 (param.get('UsePreviousValue') is True and 'ParameterValue' not in param)),
                'Unexpected preview parameter.')
        check_enrollment_plan(plan, property_view=property_view)
        print('PASS -', 'property' if property_view else 'resource', 'view:', len(plan['Changes']), 'rows')
    print('PASS - existing preview CREATE_COMPLETE / AVAILABLE. Read-only review finished.')


if __name__=='__main__':
    if 'PROPOSAL_SHA256' not in globals():
        raise SystemExit('Use the standalone reviewer built with --review-only.')
    try:
        review_existing(getpass.getpass('Existing change set ARN (hidden): ').strip())
    except (Stop, KeyError, TypeError, ValueError, OSError, EOFError, subprocess.TimeoutExpired) as error:
        sys.exit(str(error) if isinstance(error, Stop) else 'Review stopped. Unexpected response or input.')
