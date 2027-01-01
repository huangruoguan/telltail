# Continuous delivery for Telltail

[GitHub Actions](../.github/workflows/pipeline.yml) runs the offline tests and packages a release. On the enrolled installation, a successful push to `main` deploys the three stacks automatically in Ohio. A pull request only runs verification. A manual run on the current `main` revision can retry delivery. No regular release requires CloudShell or a console change set.

Deployment preserves the [household’s analysis setting](Architecture.md#storage). If automatic analysis is already on, new eligible motion can still cause paid requests during and after a rollout. The release checks themselves do not send a signed event or invoke GPT.

## Deployment model

| CDK stack in Ohio | Owner | What changes here |
| --- | --- | --- |
| `telltail-foundation` | Infrastructure workflow after enrollment | GitHub OIDC trust, publishing roles, CloudFormation roles and the two runtime permission ceilings. Existing stateful resources keep their original logical IDs, exports and owners to avoid a migration. |
| `telltail-infrastructure` | [Infrastructure workflow](../.github/workflows/infrastructure.yml) | Two supplementary runtime policies, the analysis queue trigger and the one-minute meal clock with its schedule group. |
| `telltail-staging` | [Application workflow](../.github/workflows/deploy.yml) | Two Lambda ZIPs and configurations, the HTTP integration, permission, route and stage. |

A push to `main` tests and packages one revision. Pull requests receive no AWS credentials. The infrastructure job applies the tested foundation first, reusing all parameter values. The comparison uses original templates and does not detect physical drift. It compares the infrastructure template and skips a no-op. A change goes through [CloudFormation change sets](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html). The job checks the returned template, resource IDs and types, rejects removals, imports and possible replacements, executes the exact reviewed change set ID and verifies the resulting stack, role and template. Only then can the app deploy. On a fresh installation with neither stack present the app deploys first so the target Lambda exists. The same run then adds the infrastructure.

Release runs are serialized and check for a superseding main revision. An infrastructure failure blocks the app on the existing installation. A later app failure does not automatically reverse a successful infrastructure change. Keep changes compatible with the preceding app until the service rollout completes. Stop and investigate a failed initial creation or rollback. Neither publisher has stack deletion rights.

Only active stacks can have stale CI previews cleaned up. Before an update the job checks the stack ID, prior run and attempt, CI name, top-level status and availability. Failed initial creations and stuck rollbacks need operator recovery.

### Foundation automation

The infrastructure workflow applies the foundation with `telltail-foundation-cloudformation`. One-time enrollment, the historical recovery and the service role handoff are [archived](Deployment-History.md). Do not run old migration scripts for a normal deployment.

The foundation validator rejects destructive changes, public bucket settings, changes to existing trust or boundary attachments, unexpected resource types and new parameters without an explicit migration. Keep old exports until consumers have moved. The executor supports scoped IAM policy updates and selected control-plane operations in [foundation-execution.mjs](../infra/foundation-execution.mjs). Support for a new service may require an earlier release that extends these grants. A trusted main revision can change IAM permissions indirectly. The checks guard against mistakes and do not isolate an untrusted contributor.

The public `/version.json` endpoint reports the short commit and the UTC time the application deployment was submitted. The installed PWA checks on resume, defers reload while editing or saving, and displays the loaded revision in Settings. Reload once when upgrading from versions without this check. The delivery job verifies the live revision, separate ZIP digests and unsigned webhook rejection. No diary data, credentials or media are needed for these checks.

Both deployment scripts treat a stack as missing only when `DescribeStacks` returns the expected `ValidationError` for that exact stack name. Access denials, timeouts and ambiguous responses stop deployment. The infrastructure script requests [structured AWS CLI errors](https://docs.aws.amazon.com/cli/latest/userguide/cli-usage-error-format.html) and supports older text errors. The application script requests legacy text. Diagnostics use fixed labels and recognized error codes. For details, inspect the matching event privately in CloudTrail using the operation and workflow session name.

### Worker identity

The current foundation requires two non-secret parameters, `OpenAIIdentityProviderId` and `OpenAIServiceAccountId`. Follow the [identity setup and verification](Analysis-Staging.md#worker-authentication) before releasing the worker. The old OpenAI secret and export remain in place for compatibility with the prior staging stack. Leave the secret empty. Neither runtime role can read it.

### Meal clock

The infrastructure stack creates one [EventBridge Scheduler schedule](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-scheduler-schedule.html) for all servings. Its target is the web function with the fixed payload `{"mealClock":"v1"}`. There is no HTTP route. The clock role trusts Scheduler only for the current account and [the dedicated group ARN](https://docs.aws.amazon.com/scheduler/latest/UserGuide/cross-service-confused-deputy-prevention.html) in Ohio. It can invoke only the web Lambda. The infrastructure execution role can manage only this group and schedule and pass the clock role only to Scheduler.

Even without subscribers, expect 1,440 timer invocations and small strongly consistent reads per day. The timer skips secrets and household writes until a check is due. The [deadline design](Architecture.md#deadlines-and-current-limits) describes opt-in and delivery.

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
2. In [CloudFormation in Ohio](https://us-east-2.console.aws.amazon.com/cloudformation/home?region=us-east-2#/stacks/create), choose **Create stack** and **Upload a template file**. Select that JSON. Use the exact stack name **telltail-foundation**. Provide the two [workload identity parameters](Analysis-Staging.md#worker-authentication). If the worker role must exist before creating its mapping, use reserved non-secret placeholder IDs until you can bind the role and update the IDs before the first app deployment. For `ReuseGitHubProvider`, select **true** only if the account already has the GitHub Actions OIDC provider for `https://token.actions.githubusercontent.com` with audience `sts.amazonaws.com`. This setting avoids a duplicate provider.
3. Review the planned resources and named IAM roles. Create the stack with your authorized non-root administrator identity. Wait for `CREATE_COMPLETE`. The app release role cannot perform this step. Before running normal releases, associate the dedicated foundation service role via a verified administrator update and confirm the deployed role and original template.
4. Copy **GitHubRoleArn** from stack outputs into the [repository Actions variables](https://github.com/huangruoguan/telltail/settings/variables/actions) as **AWS_DEPLOY_ROLE_ARN**. It identifies a role and contains no credentials. Do not add AWS keys, application secrets or a Ring CSV to GitHub.
5. Run **Telltail CI and delivery** on `main`. The workflow verifies actual OIDC claims, uses a 15-minute session, deploys `telltail-staging`, checks both deployed code hashes and requires HTTP 401 from an unsigned Ring webhook. Without the variable the workflow reports the skipped deployment and makes no AWS calls.

## Permission boundaries

The [delivery code](../infra/delivery.mjs) and [policy tests](../infra/test/staging.test.mjs) cover eight roles. The original four are listed below. The other four roles support infrastructure, foundation and the meal clock. [GitHub OIDC](https://docs.github.com/en/actions/reference/security/oidc) binds the immutable owner and repository IDs to the main branch. [AWS trust conditions](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html) also require the reusable deployment workflow and STS audience.

| Identity | Scope |
| --- | --- |
| GitHub publisher | Publish ZIPs with [conditional S3 writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html), describe/create/update only the staging stack with the same five allowed resource types, pass one role to CloudFormation. Read both Lambda configurations to verify their deployed code hashes. |
| CloudFormation | Read release ZIPs. Manage function code, configuration, lifecycle and tags for `telltail-staging-web` and `telltail-staging-analysis`. Pass only their two runtime roles to Lambda. Invocation policy management stays limited to the web function. Existing API Gateway access stays unchanged. |
| Web Lambda | Read `Config`, read and update `staging-v1`, the ledger, daily records, notification state and wake-up hint, send to the jobs queue and write its own log streams. |
| Analysis Lambda | The [worker identity](Analysis-Staging.md#worker-authentication) uses regional STS with the exact source function, audience, signing algorithm, subject mode and time limit. The role can write its own logs, receive and delete jobs, get job queue attributes, and invoke the web Lambda. No direct access to Secrets Manager, the failure queue, DynamoDB or S3. |

The foundation owns IAM, the API identity, the private release bucket, both secrets, queues, logs and the table. The separate infrastructure stack owns the supplementary inline policies and the queue mapping. Only the infrastructure workflow can submit foundation changes. The [pass-role condition](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_passrole.html) limits the destination service to Lambda. The template and tests pair each function with its role. Protect `main` and review workflow and runtime changes because a contributor who can deploy arbitrary code or change role assignments can indirectly use runtime permissions. Keep repository write access limited to trusted maintainers. To revoke deployment access at AWS, disable the publisher role's trust and revoke active role sessions.

## Verification and recovery

Run `make aws-deps` once with Node 24 and pnpm 11, then `make aws-synth`. Review all three templates under `infra/cdk.out/`. The [packager](../Tools/package-staging.mjs) includes only explicitly listed application files. Cloud credentials, media, local state and tooling are excluded. The [pipeline](../.github/workflows/pipeline.yml) builds once and the [deployment job](../.github/workflows/deploy.yml) verifies that artifact before obtaining AWS access. Deployments are serialized. An older run skips if main has advanced.

CloudFormation uses its standard rollback on failed updates. A post-deployment smoke test failure marks the run failed and requires investigation. Revert the offending commit on main to deploy the previous version. Resolve an incomplete rollback or failed initial stack creation as an administrator. The publisher has no stack delete permission.

## Cost and retention

The service uses Lambda, HTTP API, SQS, DynamoDB, Secrets Manager, CloudWatch Logs and private S3 release objects. The retained OpenAI secret is a compatibility resource, separate from the active `Config` secret. Check resource usage and billing before retiring anything. The [analysis limits](Analysis-Staging.md#request-and-spending-controls) cover estimated OpenAI requests from the worker only. They do not cap AWS charges or local calibration.

## Configure a new staging installation

1. Use `GoogleRedirectURI` from the stack outputs for a Google OAuth web client in testing. Allow the household Google account. The service returns 503 for requests that need configuration until the secret has a valid value.
2. Put one JSON object in the empty secret identified by the foundation output `ConfigArn` using a separate secure provisioning step. Include `RING_CLIENT_ID`, `RING_CLIENT_SECRET`, `RING_HMAC_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TELLTAIL_OWNER_GOOGLE_EMAIL` and a new 32-byte random base64 `TELLTAIL_KEY`. Keep that key stable for the lifetime of the database. Never paste secrets into chat, shell arguments or project files. The Mac Keychain item stays local unless explicitly transferred. The analysis worker authenticates through workload identity.
3. Verify HTTPS, Google sign-in, denied anonymous diary access and rejection of an unsigned webhook. Use `TokenExchangeURL`, `AccountLinkURL`, `WebhookURL` and `AppHomepageURL` in Ring staging. Leave production untouched. Follow the [emulator checks](Ring-Staging.md#verify-delivery). A 406 from Ring may require support to allow cloud egress. Review costs before adding infrastructure.

## Operational limits

Preserve the [household data, camera grant and ledger](Architecture.md#storage). Keep the configured owner, Ring client ID, encryption key and API origin stable. Older applications that predate household storage cannot read the new format. Use a compatible release for any rollback.

The web Lambda answers browser API requests without a session cookie before reading configuration or DynamoDB. With a cookie it first uses a strongly consistent `GetItem` on `staging-v1`. An unknown, expired or revoked session stops here. A valid session incurs that additional read and is checked again under the write lease. An explicit logout with a device cookie can still revoke the device after session expiry.

The AWS handler uses a conditional lease to serialize changes. It returns 503 on contention or a failed commit so a webhook can retry. A lost response after a provider-side action can still require relinking. Pending sign-ins become unusable after ten minutes. Expired data is pruned on subsequent writes. The bounded household snapshot remains separate from the daily diary items and analysis ledger. These keys support a single household only.

Before teardown, pause analysis, wait for outstanding work to finish and disable the mapping in the infrastructure stack and review the order of stack removal. Remove the test integration in Ring. Remove the mapping and infrastructure stack before removing the service and foundation. The foundation retains the DynamoDB table and both secrets on deletion or replacement. These resources can continue to incur charges. Review and remove them separately when no longer needed. Logs and queues are removed with the stack. The release bucket and any newly created GitHub OIDC provider are also retained for separate review.
