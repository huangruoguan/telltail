# Telltail

Telltail is a mobile-first web app for tracking a cat’s visits to the feeding area. The current version runs on your computer. No cloud account, domain, API key, package installation or Apple developer membership is needed for the preview.

## Try the local preview

With Node.js 24 installed, run `make demo` from this folder. Open [Telltail on this computer](http://127.0.0.1:4173/) and choose **Open sample diary**. To stop the server, press Control-C in its terminal.

The preview contains three days of illustrative entries. Yesterday shows both dry meals and an incidental water visit. Choose **Previous day** once for a missed lunch, and again for a monitoring interruption. The preview runs in memory and does not read your MP4s. Leaving the sample diary starts a fresh preview next time.

The diary is read-only. There is no manual visit, serving-time entry, correction, deletion, event browser, video player or media download. **Settings → Open Ring** links to [Ring](https://ring.com/) without passing account information, camera IDs or timestamps. The camera picker uses three sample names. Camera selection and schedule preferences remain editable.

The preview listens only on this computer. Your iPhone will need an HTTPS address it can reach to use the Home Screen app.

## Meal decisions

| Result | Meaning |
| --- | --- |
| Ate | The analysis found repeated visible intake or sustained feeding posture at the correct food station during the meal window. |
| Hasn’t eaten | Telltail has no qualifying observation for that meal so far. A camera can miss a meal. |

Telltail checks only dry food at the far PETKIT tray. The two dispensing times default to 8 AM and 1 PM Pacific. In **Settings → Profile and schedule**, each of the following periods applies to both meals and starts at dispensing.

| Setting | Default | Effect |
| --- | --- | --- |
| Monitoring period | 60 minutes | Motion at or after dispensing and before monitoring ends can trigger a Ring download and GPT analysis. Only evidence in this interval counts. |
| Grace period | 60 minutes | The in-app missed-meal alert becomes due at the end of this period. Changing grace alone has no effect on GPT usage. |

For an 8 AM serving with 30 minutes of monitoring and 60 minutes of grace, analysis stops at 8:30 AM and the alert is due at 9 AM. If grace ends first, a later meal during monitoring clears the in-app alert. Settings show a live preview. Enter positive whole minutes. Monitoring windows must stay separate and both periods must end by midnight.

The middle canned food bowl and nearest metal water bowl never count as meals. A drink that happens during an eligible event can appear in the diary. There is no all-day water count. Schedule changes recalculate results from existing observations without retrieving skipped footage.

The starting rule accepts two distinct seconds of visible intake, or 20 seconds in a feeding posture with her head inside the same food bowl during any 60 seconds of one visit. She can look up and return. Only sampled head-down time inside the meal window counts. Pauses, unsampled seconds, separate visits and other bowls add no time. For example, 12 seconds down, 10 up and 8 down qualify. Waiting, drinking, definite sniffing, the dispenser running and licking an empty bowl are excluded. A hidden mouth at a known bowl can qualify. An unknown bowl cannot.

GPT uses dry kibble clicks at the PETKIT to help interpret the images. Sound alone never counts as a meal. Water lapping can resemble chewing. These checks depend on the accuracy of the model’s observations and still need validation on fresh recordings.

No verdict appears before a window opens or for unmonitored meals without a positive observation. At the deadline, an unfinished review holds the missed-meal decision. If a recording failed or the detector skipped part of the required interval, the diary shows **Monitoring interrupted** in place of a negative verdict and alert. Positive evidence still counts. Silence from a camera does not prove it was working. There is no background push delivery yet.

## Watcher backend

Breakfast and lunch are the two default daily [watchers](docs/Watchers.md). Both check for missing dry feeding. The backend can also report matching events immediately. Each watcher has its own camera, start time, monitoring period and grace period. The PWA keeps its existing shared meal settings. Only trusted server code can add independent rules, and none are enabled by default.

## Optional local Google sign-in

The sample diary and Google sign-in run separately. The sign-in code has been tested with simulated Google responses. To use a real Google account locally, you need a [Google OpenID Connect web client](https://developers.google.com/identity/openid-connect/openid-connect). This step is optional and does not require AWS.

1. Set the authorized redirect URI to `http://localhost:4174/auth/callback` for the web client. If the Google app is in testing, allow the account you will use.
2. Copy `.env.example` to `.env` once, set permissions with `chmod 600 .env`, and fill in the client ID and secret locally. Do not share the file or paste secrets into chat.
3. Generate a key once with `openssl rand -base64 32`. Store the output as `TELLTAIL_KEY` in that file. Protect and back up this key separately from the database. Losing it will make existing diaries inaccessible.
4. Run `node --env-file=.env backend/server.mjs`. Open [the local account app](http://localhost:4174/) and choose **Continue with Google**. Each new account starts with an empty diary. Live monitoring is disconnected.

### Privacy and scope

The server verifies Google identity before selecting a diary. It requests only the OpenID scope. It keeps a keyed identifier in place of the raw Google subject and stores encrypted diary contents in `Local/accounts.sqlite`. The server can decrypt the diary. Google tokens are discarded after sign-in. Sessions use HTTP-only cookies and expire after 12 hours of inactivity or seven days in total. The service worker caches only public interface files. Opening a diary always requires a server connection.

This is a local, single-process prototype. Before public use it needs a deployment security review, HTTPS, protected secrets and backups, request limits and logs that exclude login parameters, cookies and diary contents. Do not expose the preview to the internet.

## Ring connection test

The [CDK app](infra/staging-stack.mjs) defines a protected bootstrap, a bounded infrastructure stack and the service. After [one-time enrollment](docs/AWS-Staging.md), [GitHub Actions](.github/workflows/pipeline.yml) tests pull requests and deploys the infrastructure and app in order on pushes to `main`. Run `make aws-deps` once, then `make aws-synth` for local tests and synthesis without AWS credentials.

An opt-in [Ring staging mode](docs/Ring-Staging.md) connects one household to one Ring account. The owner can share the diary and meal schedule with one other Gmail account through **Settings → Household**. Only the owner can change the profile, Ring connection, camera or sharing. It accepts signed events for the chosen camera during the dry meal windows. By default, webhooks only record motion receipts. In AWS staging, the owner can separately confirm one in-memory check of up to five seconds from the latest eligible event. The browser receives only the requested duration and track counts. The [Phase 2 and 3 staging design](docs/Analysis-Staging.md) adds owner-controlled analysis and encrypted daily entries. It starts off. Push alerts remain off. The normal preview and Google-only server leave these routes disabled.

## Temporary processing

The server-side analysis worker has been tested with synthetic data and mock HTTP responses. The worker is separate from the staging receiver. There is no AWS deployment, paid inference or live account linking in the preview.

1. The worker in `backend/motion.mjs` checks the signed event against the linked account, authorized cameras and active watcher windows. Motion time controls eligibility even on delayed delivery. Out-of-window events cause no download, GPT call, diary entry or monitoring gap. Compatible rules on the same camera share a read, with evidence limited to each rule's own interval. The worker suppresses duplicates and rechecks the camera and schedule before upload, analysis and storage.
2. The adapter in `backend/ring-clip.mjs` requests an existing [Ring MP4](https://developer.amazon.com/docs/ring/api-documentation.html#media-clips) with camera audio when available. This can include household conversations. The download is bounded at 128 MiB and kept in memory only. Partial responses, unsafe redirects and invalid downloads are rejected.
3. For [GPT video understanding](https://developers.openai.com/api/docs/guides/tools-video-understanding), the adapter creates a temporary OpenAI upload under a generic filename, requests a structured response with `store: false`, then [requests deletion](https://developers.openai.com/api/reference/resources/files/methods/delete) in a cleanup block, including on errors. It retries deletion up to three times total. The [one-hour file expiry](https://developers.openai.com/api/reference/resources/files/methods/create) is a fallback if the worker crashes or deletion cannot be confirmed. These controls do not guarantee zero retention by OpenAI. See [OpenAI data controls](https://developers.openai.com/api/docs/guides/your-data).
4. The encrypted diary stores text observations, times, classification, opaque IDs, supporting intervals, account and watcher configuration, and minimal review and interruption records. No raw events, media, file handles, download URLs or full model responses are stored. The public web server has no media routes. Ring's original recording remains under Ring's control.

Unattended operation still requires hosted HTTPS, successful live linking and webhook tests, background credential renewal, durable delivery to the worker, recording readiness and duration lookup, history reconciliation and scheduled alerts. Validate these against the actual camera and test detection quality on representative examples before relying on it.

### Local calibration

The [calibration report](docs/Calibration.md) records the original four-clip test, its cost and the offline Apple comparison. The current paid tool covers dry food only and uses the default Pacific schedule. It never logs in to Ring or writes to a diary.

- `./Tools/test-meals --check --audio` verifies breakfast and lunch locally using Node 24 and the Mac Swift command line tools. The video and AAC tracks stay in memory.
- `./Tools/test-meals --check --audio all-four` checks all four exports offline and identifies the two skipped by the paid test.
- `./Tools/test-meals --live --audio` sends **two paid analyses**, one clip at a time, to OpenAI. Audio can include conversations. Omit `--audio` for silent video. To run just one meal, append `breakfast` or `lunch`. The tool stops if an analysis fails or file deletion is unconfirmed.
- The old `--live --audio all-four` command also sends only breakfast and lunch. A standalone paid dinner or water test skips the upload.
- For a new export, type `./Tools/test-meals --check --audio breakfast ` and drag the MP4 into Terminal. Keep the original `RingVideo_YYYYMMDD_HHMMSS.mp4` name. Use `lunch` for the afternoon window. Change `--check` to `--live` only for paid analysis. The tool skips files outside the named window, including exports that extend past the cutoff.

The tool uses only `OPENAI_API_KEY_TELLTAIL_LOCAL`. If unset, it prompts with input hidden on an interactive terminal. Never include a secret in a command, screenshot or chat. A [Codex Cloud personal vault](https://learn.chatgpt.com/docs/environments/cloud-environments) network secret applies to configured cloud tasks.

The final **Calibration summary** omits descriptions, identifiers and file paths. A full match means both dry meals were detected. Audio delivery is reported separately. A zero value of `audioReadRanges` means no returned audio time range could be verified. Check project usage for actual charges.

### Development

Run `make web-test` for the offline tests. The PWA lives in `web/` and the Node service in `backend/`. The [earlier native experiment](docs/Native-prototype.md) and its private local test exports are separate from the PWA and are never served by it.
