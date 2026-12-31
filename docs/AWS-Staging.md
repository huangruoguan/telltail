# Continuous delivery for Telltail

[GitHub Actions](https://github.com/huangruoguan/telltail/actions/workflows/pipeline.yml) tests pull requests and pushes to `main`. Every successful push to `main` publishes the tested Lambda ZIPs and applies the [service stack](../infra/staging-stack.mjs) after the account owner enables AWS access. A manual run on the current `main` revision can retry a deployment. By default, processing stops at motion metadata. A separate [owner-confirmed recording check](Ring-Staging.md#one-time-recording-check) can inspect track headers in memory once per household. See the [Phase 2 and 3 review](Analysis-Staging.md) for changes after the original disabled-worker deployment. Meal push notifications remain off.

## Deployment model

| CDK stack in Ohio | Owner | What changes here |
| --- | --- | --- |
| `telltail-foundation` | Infrastructure workflow after enrollment | GitHub OIDC trust, publishing roles, CloudFormation roles and the two runtime permission ceilings. Existing stateful resources keep their original logical IDs, exports and owners to avoid a migration. |
| `telltail-infrastructure` | [Infrastructure workflow](../.github/workflows/infrastructure.yml) | Two supplementary runtime policies and the analysis queue trigger. |
| `telltail-staging` | [Application workflow](../.github/workflows/deploy.yml) | Two Lambda ZIPs and configurations, the HTTP integration, permission, route and stage. |

A push to `main` tests and packages one revision. Pull requests receive no AWS credentials. The infrastructure job applies the tested foundation first, reusing all parameter values. The comparison uses original templates and does not detect physical drift. It compares the infrastructure template and skips a no-op. A change goes through [CloudFormation change sets](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html). The job checks the returned template, resource IDs and types, rejects removals, imports and possible replacements, executes the exact reviewed change set ID and verifies the resulting stack, role and template. Only then can the app deploy. On a fresh installation with neither stack present the app deploys first so the target Lambda exists. The same run then adds the infrastructure.

Release runs are serialized and check for a superseding main revision. An infrastructure failure blocks the app on the existing installation. A later app failure does not automatically reverse a successful infrastructure change. Keep changes compatible with the preceding app until the service rollout completes. Stop and investigate a failed initial creation or rollback. Neither publisher has stack deletion rights.

Only active stacks can have stale CI previews cleaned up. Before an update the job checks the stack ID, prior run and attempt, CI name, top-level status and availability. Failed initial creations and stuck rollbacks need operator recovery.

### Foundation automation

The one-time transition from `5385da9` uses `Tools/package-delivery.py` on the migration revision after synthesis. It accepts only the frozen WIF baseline plus an execution role and a change to the infrastructure publisher's inline policy. It preserves all three parameters. The first main release recognizes this exact handoff and applies a description change using `telltail-foundation-cloudformation`. Subsequent changes require that service role. The enrollment script is historical and is never a CI step.

The foundation validator rejects destructive changes, public bucket settings, changes to existing trust or boundary attachments, unexpected resource types and new parameters without an explicit migration. Keep old exports until consumers have moved. The executor supports scoped IAM policy updates and selected control-plane operations in [foundation-execution.mjs](../infra/foundation-execution.mjs). Support for a new service may require an earlier release that extends these grants. A trusted main revision can change IAM permissions indirectly. The checks guard against mistakes and do not isolate an untrusted contributor.

The public `/version.json` endpoint reports the short commit and the UTC time the application deployment was submitted. The installed PWA checks on resume, defers reload while editing or saving, and displays the loaded revision in Settings. Reload once when upgrading from versions without this check. The delivery job verifies the live revision, separate ZIP digests and unsigned webhook rejection. No diary data, credentials or media are needed for these checks.

Both deployment scripts treat a stack as missing only when `DescribeStacks` returns the expected `ValidationError` for that exact stack name. Access denials, timeouts and ambiguous responses stop deployment. The infrastructure script requests [structured AWS CLI errors](https://docs.aws.amazon.com/cli/latest/userguide/cli-usage-error-format.html) and supports older text errors. The application script requests legacy text. Diagnostics use fixed labels and recognized error codes. For details, inspect the matching event privately in CloudTrail using the operation and workflow session name.

### Workload identity upgrade

The current foundation requires two non-secret parameters, `OpenAIIdentityProviderId` and `OpenAIServiceAccountId`. Follow the [identity setup and verification](Analysis-Staging.md#worker-authentication) before releasing the worker. The old OpenAI secret and export remain in place for compatibility with the prior staging stack. Leave the secret empty. Neither runtime role can read it.

### One-time transition from Phase 1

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

### Security limits

- The GitHub infrastructure role trusts the existing repository on main through the reusable infrastructure workflow. It passes each of two CloudFormation roles only for the corresponding stack and can execute and clean up CI change sets. It has no direct IAM editing, secret retrieval or database access.
- The infrastructure execution role can read inline policies on the two existing runtime roles. It can put or delete inline policies only while the corresponding [IAM permission boundary](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_boundaries.html) is attached. The boundary caps identity-based grants. It grants no access by itself. The role cannot change a boundary, trust, managed policy or either publishing role. IAM scopes these operations to a role, so a compromised workflow could still disrupt its inline policies. Keep main protected.
- The infrastructure execution role uses `Resource: "*"` for `lambda:CreateEventSourceMapping`. [Lambda assigns no resource ARN for this action](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awslambda.html). Creation requires Ohio, the exact analysis function and `TelltailStack=telltail-infrastructure`. The release validator pins the jobs queue ARN and exact template tag. The worker can consume only the jobs queue.
- All other mapping permissions target event source mapping ARNs in this account in Ohio. Read, update and delete require the analysis function and the existing marker. Listing tags requires the existing marker. When AWS supplies the CloudFormation stack name and logical ID, they must match `telltail-infrastructure` and `AnalysisTrigger`.
- Creation and tagging require the exact marker and a nonempty key list limited to `TelltailStack` and the three [CloudFormation system keys](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-resource-tags.html) (`aws:cloudformation:stack-id`, `aws:cloudformation:stack-name`, `aws:cloudformation:logical-id`). Lambda checks `TagResource` during creation before existing tags are guaranteed. The policy rejects conflicting visible ownership tags. Lambda's tag APIs cannot filter on the function ARN, so a mapping without visible ownership tags could still receive the marker.
- [CloudFormation documents three tag operations for this resource](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-lambda-eventsourcemapping.html). `UntagResource` can remove only `TelltailStack` and requires the existing marker, matching stack name and matching logical ID. If either system tag is unavailable to IAM, removal is denied. Keep the marker in the template and avoid extra stack tags. A missing marker blocks normal mapping management and can require administrator recovery.
- Changes to boundary policy documents go through the foundation job. The supplementary policy job must stay within those boundaries.

## Fresh account enrollment

The [CDK app](../infra/app.mjs) synthesizes all three templates without AWS credentials. There is no dependency on a laptop AWS profile, static AWS key or administrator-level CDK bootstrap. An AWS administrator must establish the initial trust. Do this once for the intended AWS account in Ohio (`us-east-2`).

1. Download the **telltail-foundation** artifact from the latest verified main run and extract `telltail-foundation.template.json`. Or use the file from `infra/cdk.out/` after running `make aws-deps` and `make aws-synth` on the same revision. Inspect the roles and trust conditions in the JSON.
2. In [CloudFormation in Ohio](https://us-east-2.console.aws.amazon.com/cloudformation/home?region=us-east-2#/stacks/create), choose **Create stack** and **Upload a template file**. Select that JSON. Use the exact stack name **telltail-foundation**. For `ReuseGitHubProvider`, select **true** only if the account already has the GitHub Actions OIDC provider for `https://token.actions.githubusercontent.com` with audience `sts.amazonaws.com`. This setting avoids a duplicate provider.
3. Review the planned resources and named IAM roles. Create the stack with your authorized non-root administrator identity. Wait for `CREATE_COMPLETE`. The app release role cannot perform this step. Before running normal releases, associate the dedicated foundation service role via a verified administrator update and confirm the deployed role and original template.
4. Copy **GitHubRoleArn** from stack outputs into the [repository Actions variables](https://github.com/huangruoguan/telltail/settings/variables/actions) as **AWS_DEPLOY_ROLE_ARN**. It identifies a role and contains no credentials. Do not add AWS keys, application secrets or a Ring CSV to GitHub.
5. Run **Telltail CI and delivery** on `main`. The workflow verifies actual OIDC claims, uses a 15-minute session, deploys `telltail-staging`, checks both deployed code hashes and requires HTTP 401 from an unsigned Ring webhook. Without the variable the workflow reports the skipped deployment and makes no AWS calls.

## Permission boundaries

The [delivery code](../infra/delivery.mjs) and [policy tests](../infra/test/staging.test.mjs) cover seven roles. The original four are listed below. The three infrastructure and foundation roles are described above. [GitHub OIDC](https://docs.github.com/en/actions/reference/security/oidc) binds the immutable owner and repository IDs to the main branch. [AWS trust conditions](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html) also require the reusable deployment workflow and STS audience.

| Identity | Scope |
| --- | --- |
| GitHub publisher | Publish ZIPs with [conditional S3 writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html), describe/create/update only the staging stack with the same five allowed resource types, pass one role to CloudFormation. The only new scope is `lambda:GetFunctionConfiguration` for `telltail-staging-analysis` to verify its code hash. |
| CloudFormation | Read release ZIPs. Manage function code, configuration, lifecycle and tags for `telltail-staging-web` and `telltail-staging-analysis`. Pass only their two runtime roles to Lambda. Invocation policy management stays limited to the web function. Existing API Gateway access stays unchanged. |
| Web Lambda | Read `Config`, update `staging-v1` and write its own log streams. Phase 2 adds the scoped budget and diary operations and sending to the jobs queue. |
| Analysis Lambda | The [worker identity](Analysis-Staging.md#worker-authentication) uses regional STS with the exact source function, audience, signing algorithm, subject mode and time limit. The role can write its own logs, receive and delete jobs, get job queue attributes, and invoke the web Lambda. No direct access to Secrets Manager, the failure queue, DynamoDB or S3. |

The foundation owns IAM, the API identity, the private release bucket, both secrets, queues, logs and the table. The separate infrastructure stack owns the supplementary inline policies and the queue mapping. Only the infrastructure workflow can submit foundation changes. The [pass-role condition](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_passrole.html) limits the destination service to Lambda. The template and tests pair each function with its role. Protect `main` and review workflow and runtime changes because a contributor who can deploy arbitrary code or change role assignments can indirectly use runtime permissions. Keep repository write access limited to trusted maintainers. To revoke deployment access at AWS, disable the publisher role's trust and revoke active role sessions.

## Verification and recovery

Run `make aws-deps` once with Node 24 and pnpm 11, then `make aws-synth`. Review all three templates under `infra/cdk.out/`. The [packager](../Tools/package-staging.mjs) includes only explicitly listed application files. Cloud credentials, media, local state and tooling are excluded. The [pipeline](../.github/workflows/pipeline.yml) builds once and the [deployment job](../.github/workflows/deploy.yml) verifies that artifact before obtaining AWS access. Deployments are serialized. An older run skips if main has advanced.

CloudFormation uses its standard rollback on failed updates. A post-deployment smoke test failure marks the run failed and requires investigation. Revert the offending commit on main to deploy the previous version. Resolve an incomplete rollback or failed initial stack creation as an administrator. The publisher has no stack delete permission.

### Historical recovery for the failed first deployment

[Manual run #5](https://github.com/huangruoguan/telltail/actions/runs/52744140286) at `f6cf46f` authenticated successfully. CloudFormation reported a 403 for `Stage0E8C2AF5` (`AWS::ApiGatewayV2::Stage`, `$default`). The Ohio [resource provider schema](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/resource-type-schemas.html) lists `apigateway:POST` and `apigateway:TagResource` for creation. CloudFormation can supply [system tags](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-resource-tags.html) even when the template has no explicit stage tags.

The role already has POST. The proposed change adds one statement to the foundation's `ApplyService` inline policy on `telltail-staging-cloudformation`. It allows only `apigateway:TagResource` on `arn:aws:apigateway:us-east-2::/apis/<foundation-api-id>/stages`. CDK resolves the ID from the foundation API. The reported denial names the collection, so the ARN ends at `/stages`. This grant excludes individual stage paths, other APIs and tag removal. The GitHub and runtime roles stay unchanged.

**For review only.** Hold pushes to `main` and manual runs throughout recovery. A push can deploy immediately. The release workflow cannot apply the foundation change.

1. **Review offline.** From the proposed revision, run `make aws-synth`. Compare `infra/cdk.out/telltail-foundation.template.json` with the deployed foundation template. Check the target account and region (`us-east-2`). Save the original template and the failed staging events.
2. **After approval, update the existing foundation.** In CloudFormation create an [update change set](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html) for `telltail-foundation` using the reviewed foundation template. Keep all previous parameters, especially `ReuseGitHubProvider`, even if the provider now exists. Expect one in-place modification of `ExecutionB02F1F83` with no replacements, additions or removals. Inspect the policy diff and stop on any other changes. Acknowledge named IAM resources, execute the reviewed change set and wait for `UPDATE_COMPLETE`.
3. **Separately approve cleanup.** Confirm the failed stack is exactly `telltail-staging` in Ohio, still in `ROLLBACK_COMPLETE` after initial creation. Check its stack ID, Events and Resources for unexpected or retained resources. Stop if the status or scope differs. In this state [CloudFormation permits only deletion](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/view-stack-events.html). An authorized operator can then [delete only the failed staging stack](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-console-delete-stack.html) and wait for `DELETE_COMPLETE`. Preserve `telltail-foundation`, its API, state, secret, roles and release bucket. Never grant the publisher stack deletion rights. Do not use this procedure for `UPDATE_ROLLBACK_COMPLETE`.
4. **Verify automatic deployment after cleanup.** Once approved, push the reviewed commit normally to `main`. Confirm a new Actions run with event `push` at that commit. Check that AWS authentication and deployment ran, `telltail-staging` reached `CREATE_COMPLETE`, the deployed Lambda digest matched and the unsigned webhook returned 401. The publisher can reuse the existing ZIP. A manual rerun does not verify the push trigger.
5. **If creation fails again**, capture the first non-cancellation `CREATE_FAILED` event including the exact action and ARN. Stop for review before any further permission change or cleanup.

## Cost and retention

Allow about $0.40 more per month for the second secret after creation. [Secrets Manager](https://aws.amazon.com/secrets-manager/pricing/) lists $0.40 per secret-month and $0.05 per 10,000 calls. Phase 1 makes zero OpenAI requests. Actual AWS charges depend on usage. The [HTTP API](https://aws.amazon.com/api-gateway/pricing/) pricing example charges $1 per million requests at the first tier. [Lambda](https://aws.amazon.com/lambda/pricing/), [SQS](https://aws.amazon.com/sqs/pricing/), [DynamoDB](https://aws.amazon.com/dynamodb/pricing/), logs, code storage and data transfer vary with use. Review costs again if Ring requires a fixed egress IP. No NAT gateway, VPC, paid domain or dedicated IP is included.

## Configure the staging integration after deployment

1. Use `GoogleRedirectURI` from the stack outputs for a Google OAuth web client in testing. Allow the household Google account. The service returns 503 for requests that need configuration until the secret has a valid value.
2. Put one JSON object in the empty secret identified by the foundation output `ConfigArn` using a separate secure provisioning step. Include `RING_CLIENT_ID`, `RING_CLIENT_SECRET`, `RING_HMAC_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TELLTAIL_OWNER_GOOGLE_EMAIL` and a new 32-byte random base64 `TELLTAIL_KEY`. Keep that key stable for the lifetime of the database. Never paste secrets into chat, shell arguments or project files. The Mac Keychain item stays local unless explicitly transferred. Keep the OpenAI project key out of this secret.
3. Verify HTTPS, Google sign-in, denied anonymous diary access and rejection of an unsigned webhook. Use `TokenExchangeURL`, `AccountLinkURL`, `WebhookURL` and `AppHomepageURL` in Ring staging. Leave production untouched. Follow the [emulator checks](Ring-Staging.md#verify-delivery). A 406 from Ring may require support to allow cloud egress. Review costs before adding infrastructure.

## Single-household upgrade

The [household storage adapter](../backend/household.mjs) gives the diary and Ring grant a common random household ID. The old SQLite columns named `owner` on those two records now hold the household ID. Login identities and membership are separate. The app continues to use the same encrypted `staging-v1` DynamoDB item and IAM policy.

**Review recovery before pushing to main.** The first successful dynamic request after deployment can upgrade the encrypted snapshot, including an incoming webhook. Preserve a protected pre-upgrade recovery point in AWS before rollout. Never export decrypted credentials. An old Lambda cannot open the new format. A code-only rollback after conversion would return 503. Prefer a compatible forward fix. Before restoring an earlier snapshot, reconcile changed settings, token rotations and revocations. Reauthorize through Ring if necessary.

The upgrade runs under the existing lease. It preserves the diary revision, saved times, selected camera, active credentials and unexpired receipts. A legacy default cat name or the previous spelling becomes Tuanz. Custom names are preserved. Inconsistent records or failed writes leave the old snapshot in place. Keep the original configured owner, Ring client ID, encryption key and API origin. Only after verifying the owner session and motion delivery should the owner [share access](Ring-Staging.md#share-the-household-diary).

## Operational limits

The AWS handler reopens the encrypted state for each dynamic request and uses a conditional lease to serialize changes. It returns 503 on contention or a failed commit so a webhook can retry. A lost response after a provider-side action can still require relinking. Pending sign-ins become unusable after ten minutes. Expired data is pruned on subsequent requests. The bounded household snapshot remains separate from the new daily diary items and analysis ledger. These keys support a single household only.

Before teardown, pause analysis, wait for outstanding work to finish and disable the mapping in the infrastructure stack and review the order of stack removal. Remove the test integration in Ring. Remove the mapping and infrastructure stack before removing the service and foundation. The foundation retains the DynamoDB table and both secrets on deletion or replacement. These resources can continue to incur charges. Review and remove them separately when no longer needed. Logs and queues are removed with the stack. The release bucket and any newly created GitHub OIDC provider are also retained for separate review.
