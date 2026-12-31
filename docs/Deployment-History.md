# Deployment history

These are records of completed transitions on older revisions. Their commands and resource counts assume earlier templates. Do not replay them against an enrolled installation. For current deployments, use [continuous delivery](AWS-Staging.md).

## Foundation service role handoff

The one-time transition from `5385da9` uses `Tools/package-delivery.py` at commit `1999ac9` after synthesis. It accepts only the frozen WIF baseline plus an execution role and a change to the infrastructure publisher's inline policy. It preserves all three parameters. The first main release recognizes this exact handoff and applies a description change using `telltail-foundation-cloudformation`. Subsequent changes require that service role. The enrollment script is historical and is never a CI step.

## One-time transition from Phase 1

**Historical only.** The following enrollment steps and the preview reviewer apply to the pre-federation template at `a488bcc`. The handoff is pinned to that earlier resource layout. Current releases publish the foundation template and no longer ship that migration script. CI still tests both historical enrollment validators offline.

The previous application publisher cannot grant itself these permissions. Use a previously authorized AWS administration environment with Python 3 and AWS CLI v2 for this one transition. No console wizard, laptop credentials, personal access tokens or new GitHub variables are required. Do not place administrator credentials in GitHub. Keep the existing `AWS_DEPLOY_ROLE_ARN`.

1. Before pushing the new release, synthesize offline with `make aws-synth`. Package the reviewable standalone script with `python3 -B Tools/package-enrollment.py infra/cdk.out/telltail-foundation.template.json .build/telltail-enroll.py`. Compare the generated template and the script before use. Transfer only that file through a trusted channel, checking its SHA-256 digest. It embeds the template and contains no credentials.
2. Once authorized for a preview, run `python3 telltail-enroll.py --account YOUR_12_DIGIT_ACCOUNT_ID` in the administrator environment. The script reads the original template and verifies the Phase 1 baseline, Ohio stack ID, service role, parameter and proposed changes. It creates a standard preview using the previous `ReuseGitHubProvider=false` setting and existing service role. It does not retrieve any secret values.
3. Expect four additions and two in-place role changes, as listed below. The resource view can also contain two dependency evaluations described below. Press Return to leave the preview unexecuted. Only after approval type `APPLY` at that prompt to execute that change set. If a preview already exists, use the read-only reviewer below. Rerunning the enrollment script before execution creates a different preview.
4. Confirm `UPDATE_COMPLETE`, 21 foundation resources and 18 outputs. A separately approved normal push to `main` activates the release pipeline. Verify the run at the intended commit, infrastructure completion, both Lambda hashes, unsigned webhook rejection and **Meal analysis off**. See [analysis controls](Analysis-Staging.md) before authorizing any camera or model activity.

| Expected bootstrap difference | Logical IDs |
| --- | --- |
| Add two managed permissions boundaries | `RuntimeRoleBoundaryCB7F4DD3`, `AnalysisRoleBoundary63A35D9E` |
| Attach the matching boundary to each existing role in place | `RuntimeRoleFD8790A4`, `AnalysisRoleB82598CC` |
| Add dedicated GitHub and CloudFormation infrastructure roles | `InfraGitHub84A2D7F6`, `InfraExecutionF08F8EEB` |
| Five new exports | Runtime role names, table ARN, jobs queue URL and ARN |

### Revalidate an existing enrollment preview

The resource view can include two additional in-place policy evaluations. `ExecutionB02F1F83` references both existing runtime role ARNs. `GitHub38B7EEC4` references the execution role ARN. The enrollment validator accepts this pair only with the exact dynamic `ResourceAttribute` causes, `Policies` targets and no recreation. Both role definitions must still match Phase 1. The property view must show only the six direct changes.

1. Use the **same reviewed foundation template** to build the separate reviewer with `python3 -B Tools/package-enrollment.py PATH_TO_REVIEWED_TEMPLATE .build/telltail-review.py --review-only`. Compare the file's SHA-256 digest after transfer. The reviewer embeds the template fingerprint and excludes creation, execution and deletion code.
2. In the original account's Ohio CloudShell, run `python3 -I -B telltail-review.py`. Paste the full existing change set ARN at its hidden prompt. Keep the ARN private.
3. The reviewer reads the stack, both templates and both change set views. It checks the exact stack and change set IDs, approved template fingerprints and availability. A pass leaves the preview unexecuted. A mismatch requires investigation before any action.

## Historical recovery for the failed first deployment

[Manual run #5](https://github.com/huangruoguan/telltail/actions/runs/52744140286) at `f6cf46f` authenticated successfully. CloudFormation reported a 403 for `Stage0E8C2AF5` (`AWS::ApiGatewayV2::Stage`, `$default`). The Ohio [resource provider schema](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/resource-type-schemas.html) lists `apigateway:POST` and `apigateway:TagResource` for creation. CloudFormation can supply [system tags](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-resource-tags.html) even when the template has no explicit stage tags.

The role already has POST. The proposed change adds one statement to the foundation's `ApplyService` inline policy on `telltail-staging-cloudformation`. It allows only `apigateway:TagResource` on `arn:aws:apigateway:us-east-2::/apis/<foundation-api-id>/stages`. CDK resolves the ID from the foundation API. The reported denial names the collection, so the ARN ends at `/stages`. This grant excludes individual stage paths, other APIs and tag removal. The GitHub and runtime roles stay unchanged.

**For review only.** Hold pushes to `main` and manual runs throughout recovery. A push can deploy immediately. The release workflow cannot apply the foundation change.

1. **Review offline.** From the proposed revision, run `make aws-synth`. Compare `infra/cdk.out/telltail-foundation.template.json` with the deployed foundation template. Check the target account and region (`us-east-2`). Save the original template and the failed staging events.
2. **After approval, update the existing foundation.** In CloudFormation create an [update change set](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html) for `telltail-foundation` using the reviewed foundation template. Keep all previous parameters, especially `ReuseGitHubProvider`, even if the provider now exists. Expect one in-place modification of `ExecutionB02F1F83` with no replacements, additions or removals. Inspect the policy diff and stop on any other changes. Acknowledge named IAM resources, execute the reviewed change set and wait for `UPDATE_COMPLETE`.
3. **Separately approve cleanup.** Confirm the failed stack is exactly `telltail-staging` in Ohio, still in `ROLLBACK_COMPLETE` after initial creation. Check its stack ID, Events and Resources for unexpected or retained resources. Stop if the status or scope differs. In this state [CloudFormation permits only deletion](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/view-stack-events.html). An authorized operator can then [delete only the failed staging stack](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-console-delete-stack.html) and wait for `DELETE_COMPLETE`. Preserve `telltail-foundation`, its API, state, secret, roles and release bucket. Never grant the publisher stack deletion rights. Do not use this procedure for `UPDATE_ROLLBACK_COMPLETE`.
4. **Verify automatic deployment after cleanup.** Once approved, push the reviewed commit normally to `main`. Confirm a new Actions run with event `push` at that commit. Check that AWS authentication and deployment ran, `telltail-staging` reached `CREATE_COMPLETE`, the deployed Lambda digest matched and the unsigned webhook returned 401. The publisher can reuse the existing ZIP. A manual rerun does not verify the push trigger.
5. **If creation fails again**, capture the first non-cancellation `CREATE_FAILED` event including the exact action and ARN. Stop for review before any further permission change or cleanup.

## Single-household upgrade

The [household storage adapter](../backend/household.mjs) gives the diary and Ring grant a common random household ID. The old SQLite columns named `owner` on those two records now hold the household ID. Login identities and membership are separate. The app continues to use the same encrypted `staging-v1` DynamoDB item and IAM policy.

**Review recovery before pushing to main.** The first successful dynamic request after deployment can upgrade the encrypted snapshot, including an incoming webhook. Preserve a protected pre-upgrade recovery point in AWS before rollout. Never export decrypted credentials. An old Lambda cannot open the new format. A code-only rollback after conversion would return 503. Prefer a compatible forward fix. Before restoring an earlier snapshot, reconcile changed settings, token rotations and revocations. Reauthorize through Ring if necessary.

The upgrade runs under the existing lease. It preserves the diary revision, saved times, selected camera, active credentials and unexpired receipts. A legacy default cat name or the previous spelling becomes Tuanz. Custom names are preserved. Inconsistent records or failed writes leave the old snapshot in place. Keep the original configured owner, Ring client ID, encryption key and API origin. Only after verifying the owner session and motion delivery should the owner [share access](Ring-Staging.md#share-the-household-diary).
