# Continuous delivery for Telltail

[GitHub Actions](https://github.com/huangruoguan/telltail/actions/workflows/pipeline.yml) tests pull requests and pushes to `main`. Every successful push to `main` publishes the tested Lambda ZIPs and applies the [service stack](../infra/staging-stack.mjs) after the account owner enables AWS access. A manual run on the current `main` revision can retry a deployment. Automatic processing stops at motion metadata. A separate [owner-confirmed recording check](Ring-Staging.md#one-time-recording-check) can inspect track headers in memory once per household. The analysis package contains only a [disabled handler](../aws/analysis.mjs). There is no scheduler or push delivery.

## Phase 1 review for an existing Ohio installation

Hold pushes and manual runs. The service needs three new foundation exports before it can deploy. The new secret starts [empty](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-secretsmanager-secret.html). Leave it empty throughout this phase.

1. In Ohio (`us-east-2`), select the existing `telltail-foundation` stack. Save its **Original** template from the Template tab. Compare the parsed JSON with the local template from the previous release (`d89de0c`). Investigate any difference before proceeding. Never copy a secret value for this review.
2. After approval to prepare a preview, choose **Stack actions → Create a change set → Replace existing template → Upload a template file**. Select the reviewed **telltail-foundation.template.json**. Use the [update change set procedure](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets-create.html) and name it `analysis-phase-1`.
3. Preserve the current parameter values including `ReuseGitHubProvider=false` for this installation. Keep the current service role, stack policy, tags and rollback settings. Leave resource import off. Acknowledge named IAM resources after reviewing the changes below. Create just the change set and stop before execution.
4. Expect **seven additions** and **two in-place modifications**. Stop for any other changes, especially replacements, deletions, imports or changes to trust. The existing API, web role, web logs, table, configuration secret, OIDC provider and release bucket must remain untouched.

| Expected foundation action | Logical IDs |
| --- | --- |
| Add an empty retained secret and seven-day log group | `OpenAI`, `AnalysisLogs6DB9BEE5` |
| Add the jobs queue and its dead-letter queue | `AnalysisJobsF8F1C005`, `AnalysisFailuresD62CE1F7` |
| Add two queue policies that deny unencrypted transport | `AnalysisJobsPolicy1ECF90CF`, `AnalysisFailuresPolicy2810A97B` |
| Add a Lambda execution role | `AnalysisRoleB82598CC` |
| Modify only inline permissions, replacement false | `ExecutionB02F1F83`, `GitHub38B7EEC4` |

The new output `OpenAISecretArn` identifies the separate secret. Three export outputs carry the secret ARN, log group name and worker role ARN to the service. Existing outputs must stay intact. No Lambda is added to the foundation.

**After separate execution approval**, execute the reviewed change set and wait for `UPDATE_COMPLETE`. Verify the outputs without opening a secret. Keep `AWS_DEPLOY_ROLE_ARN` unchanged. Only after push approval, publish the reviewed revision to `main`. Check that the push run adds only `Analysis1EFE7177` to `telltail-staging`, verifies both code hashes and gets HTTP 401 on the unsigned webhook. The worker should have no trigger, function URL or API integration. Do not invoke it for verification.

The web handler has no permission to send jobs. There is no queue poller. The [worker](../aws/analysis.mjs) rejects invocations without reading the event, making requests or logging payloads. Its only environment setting is a secret ARN. Both queues use SQS-managed encryption, require HTTPS and limit messages to 4 KiB. Future messages should contain only opaque identifiers and an event time. The jobs queue retains messages for one day. Its 42-minute visibility timeout is [six times the worker timeout](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-configure.html). Only this queue can route failures to the [two-day dead-letter queue](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html) after five receives.

Real processing needs a separate design review for access to Ring and the encrypted household state, duplicate billing protection, and authorization for a single paid test. Future automatic operation also requires explicit permission to send jobs and an event source mapping. Do not give the analysis role the combined Google and Ring secret to shortcut this review.

## One-time AWS enrollment

The [CDK app](../infra/app.mjs) synthesizes both templates without AWS credentials. There is no dependency on a laptop AWS profile, static AWS key or administrator-level CDK bootstrap. An AWS administrator must establish the initial trust. Do this once for the intended AWS account in Ohio (`us-east-2`).

1. Download the **telltail-foundation** artifact from the latest verified main run and extract `telltail-foundation.template.json`. Or use the file from `infra/cdk.out/` after running `make aws-deps` and `make aws-synth` on the same revision. Inspect the roles and trust conditions in the JSON.
2. In [CloudFormation in Ohio](https://us-east-2.console.aws.amazon.com/cloudformation/home?region=us-east-2#/stacks/create), choose **Create stack** and **Upload a template file**. Select that JSON. Use the exact stack name **telltail-foundation**. For `ReuseGitHubProvider`, select **true** only if the account already has the GitHub Actions OIDC provider for `https://token.actions.githubusercontent.com` with audience `sts.amazonaws.com`. This setting avoids a duplicate provider.
3. Review the planned resources and named IAM roles. Create the stack with your authorized non-root administrator identity. Wait for `CREATE_COMPLETE`. The app release role cannot perform this step.
4. Copy **GitHubRoleArn** from stack outputs into the [repository Actions variables](https://github.com/huangruoguan/telltail/settings/variables/actions) as **AWS_DEPLOY_ROLE_ARN**. It identifies a role and contains no credentials. Do not add AWS keys, application secrets or a Ring CSV to GitHub.
5. Run **Telltail CI and delivery** on `main`. The workflow verifies actual OIDC claims, uses a 15-minute session, deploys `telltail-staging`, checks both deployed code hashes and requires HTTP 401 from an unsigned Ring webhook. Without the variable the workflow reports the skipped deployment and makes no AWS calls.

## Permission boundaries

The [delivery code](../infra/delivery.mjs) and [policy tests](../infra/test/staging.test.mjs) cover four roles. [GitHub OIDC](https://docs.github.com/en/actions/reference/security/oidc) binds the immutable owner and repository IDs to the main branch. [AWS trust conditions](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html) also require the reusable deployment workflow and STS audience.

| Identity | Scope |
| --- | --- |
| GitHub publisher | Publish ZIPs with [conditional S3 writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html), describe/create/update only the staging stack with the same five allowed resource types, pass one role to CloudFormation. The only new scope is `lambda:GetFunctionConfiguration` for `telltail-staging-analysis` to verify its code hash. |
| CloudFormation | Read release ZIPs. Manage function code, configuration, lifecycle and tags for `telltail-staging-web` and `telltail-staging-analysis`. Pass only their two runtime roles to Lambda. Invocation policy management stays limited to the web function. Existing API Gateway access stays unchanged. |
| Web Lambda | Read `Config`, update only the `staging-v1` DynamoDB item and write its own log streams. Unchanged. |
| Analysis Lambda | Read only the new secret with [the analysis function's credentials](https://docs.aws.amazon.com/lambda/latest/dg/permissions-source-function-arn.html), create streams and write events in its own log group, and use `ReceiveMessage`, `DeleteMessage` and `GetQueueAttributes` only on the jobs queue. No access to the failure queue, DynamoDB, S3 or the web secret. |

The foundation owns IAM, the API identity, the private release bucket, both secrets, queues, logs and the table. Review any changes to that template separately and update the foundation as administrator before releasing dependent service changes. Application CI cannot update the foundation. The [pass-role condition](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_passrole.html) limits the destination service to Lambda. The template and tests pair each function with its role. Protect `main` and review workflow and runtime changes because a contributor who can deploy arbitrary code or change role assignments can indirectly use runtime permissions. Keep repository write access limited to trusted maintainers. To revoke deployment access at AWS, disable the publisher role's trust and revoke active role sessions.

## Verification and recovery

Run `make aws-deps` once with Node 24 and pnpm 11, then `make aws-synth`. Review both templates under `infra/cdk.out/`. The [packager](../Tools/package-staging.mjs) includes only explicitly listed application files. Cloud credentials, media, local state and tooling are excluded. The [pipeline](../.github/workflows/pipeline.yml) builds once and the [deployment job](../.github/workflows/deploy.yml) verifies that artifact before obtaining AWS access. Deployments are serialized. An older run skips if main has advanced.

CloudFormation uses its standard rollback on failed updates. A post-deployment smoke test failure marks the run failed and requires investigation. Revert the offending commit on main to deploy the previous version. Resolve an incomplete rollback or failed initial stack creation as an administrator. The publisher has no stack delete permission.

### Proposed recovery for the failed first deployment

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
2. Put one JSON object in the empty secret identified by the foundation output `ConfigArn` using a separate secure provisioning step. Include `RING_CLIENT_ID`, `RING_CLIENT_SECRET`, `RING_HMAC_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TELLTAIL_OWNER_GOOGLE_EMAIL` and a new 32-byte random base64 `TELLTAIL_KEY`. Keep that key stable for the lifetime of the database. Never paste secrets into chat, shell arguments or project files. The Mac Keychain item stays local unless explicitly transferred. There is no OpenAI key.
3. Verify HTTPS, Google sign-in, denied anonymous diary access and rejection of an unsigned webhook. Use `TokenExchangeURL`, `AccountLinkURL`, `WebhookURL` and `AppHomepageURL` in Ring staging. Leave production untouched. Follow the [emulator checks](Ring-Staging.md#verify-delivery). A 406 from Ring may require support to allow cloud egress. Review costs before adding infrastructure.

## Single-household upgrade

The [household storage adapter](../backend/household.mjs) gives the diary and Ring grant a common random household ID. The old SQLite columns named `owner` on those two records now hold the household ID. Login identities and membership are separate. The app continues to use the same encrypted `staging-v1` DynamoDB item and IAM policy.

**Review recovery before pushing to main.** The first successful dynamic request after deployment can upgrade the encrypted snapshot, including an incoming webhook. Preserve a protected pre-upgrade recovery point in AWS before rollout. Never export decrypted credentials. An old Lambda cannot open the new format. A code-only rollback after conversion would return 503. Prefer a compatible forward fix. Before restoring an earlier snapshot, reconcile changed settings, token rotations and revocations. Reauthorize through Ring if necessary.

The upgrade runs under the existing lease. It preserves the diary revision, saved times, selected camera, active credentials and unexpired receipts. A legacy default cat name or the previous spelling becomes Tuanz. Custom names are preserved. Inconsistent records or failed writes leave the old snapshot in place. Keep the original configured owner, Ring client ID, encryption key and API origin. Only after verifying the owner session and motion delivery should the owner [share access](Ring-Staging.md#share-the-household-diary).

## Operational limits

The AWS handler reopens the encrypted state for each dynamic request and uses a conditional lease to serialize changes. It returns 503 on contention or a failed commit so a webhook can retry. A lost response after a provider-side action can still require relinking. Pending sign-ins become unusable after ten minutes. Expired data is pruned on subsequent requests. This bounded, single-item store is for staging only. Move to per-record storage before adding long-term diary history or more households.

Remove the test integration in Ring before teardown. Remove the service stack before the foundation. The foundation retains the DynamoDB table and both secrets on deletion or replacement. These resources can continue to incur charges. Review and remove them separately when no longer needed. Logs and queues are removed with the stack. The release bucket and any newly created GitHub OIDC provider are also retained for separate review.
