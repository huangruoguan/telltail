# Telltail

Telltail is a private, single-household PWA for Tuanz’s dry meals. The AWS app signs in with Google, receives motion from a selected Ring camera and can analyze new recordings during scheduled meal windows. It saves a text diary. The local preview runs with generated examples and needs no cloud account.

## Use the household app

- In **Settings → Ring camera**, the owner selects **Tuanz Cam** and can use **Refresh shared cameras** after changing access in Ring. Members see only the selected camera.
- The owner uses the **Meal watch** switch in **Settings** to start, pause or resume monitoring. It starts off for a new household. Only new eligible motion can start a check.
- **Settings → Notifications** has two independent switches per device. **Missed meals** alerts you when no eating was detected by the deadline. **Camera connection** covers both outages and recovery. New devices start with both off. On iPhone, open Telltail from the Home Screen, turn on the alerts you want and allow notifications if prompted. Your opt-in lasts until you revoke it, lose household access, switch accounts or the push service retires the subscription. Signing out removes this device. Automatic login expiry leaves alerts on.
- **Manage devices** in Notifications lists your devices and their enabled alerts. Both types share one registration per device. Each person can connect five devices. Remove an old phone or browser here to free a slot. Removing a device stops its alerts and leaves its login unchanged.
- Only the owner sees **Household alerts**. It starts on and controls both kinds of automatic pushes for the household. **Meal watch** still checks camera coverage when pushes are off.
- **Settings → AI settings** shows the active model, estimated spending, attempt counts, limits, privacy details and **What counts as eating?**. Only the owner can edit limits and see individual check results. [Analysis controls and limits](docs/Analysis-Staging.md)
- **Diary** shows everyone the same full cat visit descriptions. Only the owner sees **Other events**. In **Settings → Household**, the owner can share the diary with up to seven other people for a total of eight. Each person manages their own notifications. [Ring setup and sharing](docs/Ring-Staging.md)
- Check meal status in Overview. Warnings appear below the date selector. Open **Settings → Meal plan** to see monitoring windows and missed-meal deadlines. There is no manual logging, correction or video playback. For everyone, the icon beside **Ring camera** attempts to open the Ring app on phones and links to the website on desktop.
- [How it works](docs/Architecture.md) · [AWS deployment](docs/AWS-Staging.md) · [GPT prompt and schema](docs/GPT-Prompt.md)

## Try the local preview

With Node.js 24 installed, run `make demo` from this folder. Open [Telltail on this computer](http://127.0.0.1:4173/) and choose **Open sample diary**. To stop the server, press Control-C in its terminal.

The preview contains three days of illustrative entries. Yesterday shows both dry meals and an incidental water visit. Choose **Previous day** once for a missed lunch, and again for a monitoring interruption. The preview runs in memory and does not read your MP4s. Leaving the sample diary starts a fresh preview next time.

The sample camera names come from [sample data](backend/sample.mjs), independent of your Ring permissions. The preview listens only on this computer. Use the deployed HTTPS address for a Home Screen installation on your iPhone.

## Meal decisions

| Result | Meaning |
| --- | --- |
| Ate | The analysis found repeated visible intake or sustained feeding posture at the correct food station during the meal window. |
| Not yet | Monitoring has started and no meal has been observed before the deadline. |
| Missed | The deadline has passed without a qualifying observation during monitoring. The camera can miss a meal. |

Telltail checks only dry food at the far PETKIT tray. New diaries start with Breakfast at 8 AM and Lunch at 1 PM Pacific. Existing diaries keep their saved times. In **Settings → Meal plan**, the owner can choose **Breakfast**, **Lunch**, **Supper** or **Snack** for each serving and set its time. Use **Add meal** for another serving or × to remove one. You can repeat a meal type at different times. Keep at least one serving. Check the preview and choose **Save changes** to put the list in time order. These settings tell Telltail when to watch. They do not reprogram the dispenser.

**Visits** plots the selected day’s cat visits in the home time zone. Shaded bands show the current plan’s scheduled monitoring windows, even when Meal watch is paused. Where icons overlap, food appears above water and water above other visits. Within a category the latest visit appears on top.

**Meal plan** shows each name and serving time. Tap a meal for the full window and deadline. Both periods below start at each serving and apply to the entire plan.

| Setting | Default | Effect |
| --- | --- | --- |
| Monitoring period | 60 minutes | Motion at or after dispensing and before monitoring ends can trigger a Ring download and GPT analysis. Only evidence in this interval counts. |
| Grace period | 60 minutes | This sets the deadline for a missed meal. Changing grace alone has no effect on GPT usage. |

For an 8 AM serving with 30 minutes of monitoring and 60 minutes of grace, analysis stops at 8:30 AM and the deadline is 9 AM. If grace ends first, a later meal during monitoring can still count. Settings show a live preview. Enter positive whole minutes. Monitoring windows must stay separate and both periods must end by midnight.

Saving the plan recalculates every meal for today from the household’s saved visits. For example, if you move breakfast from 6 AM to 8 AM at 8:05, an 8:01 eating observation still counts. Saving does not fetch recordings or call GPT. Removing a meal leaves its visits in the diary. Earlier dates load individually when you open them and use the current plan.

You can change the monitoring period during a meal. A queued check stays eligible for the part of that serving covered by both plans. An edit that excludes the motion or cuts into footage already requested cancels that check. New motion follows the revised plan. Missed-meal notifications still require continuous coverage, so extending a window after monitoring stopped cannot fill a gap.

The middle canned food bowl and nearest metal water bowl never count as meals. A drink during an eligible event can appear in the diary. There is no all-day water count.

The starting rule accepts two distinct seconds of visible intake, or 20 seconds in a feeding posture with her head inside the same food bowl during any 60 seconds of one visit. She can look up and return. Only sampled head-down time inside the meal window counts. Pauses, unsampled seconds, separate visits and other bowls add no time. For example, 12 seconds down, 10 up and 8 down qualify. Waiting, drinking, definite sniffing, the dispenser running and licking an empty bowl are excluded. A hidden mouth at a known bowl can qualify. An unknown bowl cannot.

GPT uses dry kibble clicks at the PETKIT to help interpret the images. Sound alone never counts as a meal. Water lapping can resemble chewing. These checks depend on the accuracy of the model’s observations and still need validation on fresh recordings.

No verdict appears before a window opens or for unmonitored meals without a positive observation. At the deadline, an unfinished review holds the missed-meal decision. A failed or skipped check during the required interval can prevent a missed-meal alert. Positive evidence still counts. Silence from a camera does not prove it was working.

The owner can use **×** on an amber Overview card to dismiss it for the household. Other devices pick up the change on refresh. Red camera and missed-meal alerts have no dismiss button. To review the original **Failed checks** and **Skipped checks**, select the date on Overview, then open **Settings → AI settings**. Dismissing a warning leaves the checks, spending limits, Meal watch and notifications unchanged.

## Camera connection

While Meal watch is on, Telltail listens for Ring connection events and checks access at mealtimes. **Camera offline** means Ring reported the selected camera offline. **Camera unavailable** means Telltail couldn’t access it. The red alert appears on today’s Overview even with pushes off. A meal affected by the interruption shows **Unverified** unless eating is confirmed.

If the problem persists at the five-minute check, devices with **Camera connection** enabled get one alert. Telltail checks again after 15 minutes or sooner if Ring reports the camera online. A successful check clears the red alert and sends a recovery push to devices that were alerted and are still eligible. Ring events and push delivery can be delayed. The checks use metadata and never request recordings or GPT analysis.

If Ring access was removed, reconnect and select the camera, then resume **Meal watch**. Telltail cannot resume recording analysis for you after a safety pause.

## Testing notifications on your phone

The test button is visible only to the owner. Open Telltail from the Home Screen. Under **Settings → Notifications**, turn on either alert type. Tap **Send test notification** and look for **Telltail test**. “Test sent” means the push service accepted the request. Seeing the banner or finding it in Notification Center confirms delivery.

The test works while Meal watch or Household alerts is paused. It uses no Ring footage or GPT calls and leaves your meal plan and diary alone. Wait 10 seconds between tests on the same device.

## Testing a missed meal

With alerts and Meal watch on, add a future Snack in a free part of the plan when no food will be dispensed. The monitoring and grace periods apply to all meals. Leave the app closed. No motion is required. If there is no eating evidence and Ring coverage checks pass, expect one notification after the deadline. Allow another 2–3 minutes when both periods end together, or longer for a pending check. Tap the notification to open Overview for that day. Remove the temporary meal afterward.

The clock checks metadata only. The extra window can still admit new Ring motion to normal paid analysis. Missing or unverified coverage suppresses push delivery. A camera can miss activity and push delivery is best effort.

## Watcher backend

Breakfast and lunch are the two default daily [watchers](docs/Watchers.md). Both check for missing dry feeding. The standalone decision engine also supports rules for matching events. Each watcher has its own camera, start time, monitoring period and grace period. The PWA keeps its existing shared meal settings. Only trusted server code can add independent rules, and none are enabled by default.

## Optional local Google sign-in

The sample diary and Google sign-in run separately. The sign-in code has been tested with simulated Google responses. To use a real Google account locally, you need a [Google OpenID Connect web client](https://developers.google.com/identity/openid-connect/openid-connect). This step is optional and does not require AWS.

1. Set the authorized redirect URI to `http://localhost:4174/auth/callback` for the web client. If the Google app is in testing, allow the account you will use.
2. Copy `.env.example` to `.env` once, set permissions with `chmod 600 .env`, and fill in the client ID and secret locally. Do not share the file or paste secrets into chat.
3. Generate a key once with `openssl rand -base64 32`. Store the output as `TELLTAIL_KEY` in that file. Protect and back up this key separately from the database. Losing it will make existing diaries inaccessible.
4. Run `node --env-file=.env backend/server.mjs`. Open [the local account app](http://localhost:4174/) and choose **Continue with Google**. Each new account starts with an empty diary. Live monitoring is disconnected.

### Privacy and scope

The server verifies Google identity before selecting a diary. It requests only the OpenID scope. It keeps a keyed identifier in place of the raw Google subject and stores encrypted diary contents in `Local/accounts.sqlite`. The server can decrypt the diary. Google tokens are discarded after sign-in. Sessions use HTTP-only cookies and expire after seven days of inactivity or 30 days in total. The service worker caches only public interface files. Opening a diary always requires a server connection.

This is a local, single-process prototype. Before public use it needs a deployment security review, HTTPS, protected secrets and backups, request limits and logs that exclude login parameters, cookies and diary contents. Do not expose the preview to the internet.

## Development and delivery

Run `make web-test` for the offline backend and interface tests. With Node 24 and pnpm 11, run `make aws-deps` once, then `make aws-synth` for the tests, deployment packages and all three CDK templates. Synthesis uses no AWS credentials. The [pipeline](.github/workflows/pipeline.yml) tests pull requests and deploys successful pushes to `main` in Ohio.

The [web Lambda](aws/staging.mjs) verifies events, handles the diary and coordinates analysis. The [worker](aws/analysis.mjs) uses short-lived workload identity credentials. Each authorized request can send up to 150 seconds of video and audio, including conversations, to OpenAI. The worker handles up to 48 MiB in memory, requests temporary upload deletion and uses a one-hour file expiry as a fallback. See [privacy, cost and failure handling](docs/Analysis-Staging.md#request-and-spending-controls).

The local [watcher implementation](docs/Watchers.md), [native experiment](docs/Native-prototype.md) and local test clips remain separate from the AWS service. The standalone preview and Google-only server have no recording or paid analysis routes.

### Local calibration

The [calibration report](docs/Calibration.md) records the original four-clip test, its cost and the offline Apple comparison. The current paid tool covers dry food only and uses the default Pacific schedule. It never logs in to Ring or writes to a diary.

- `./Tools/test-meals --check --audio` verifies breakfast and lunch locally using Node 24 and the Mac Swift command line tools. The video and AAC tracks stay in memory.
- `./Tools/test-meals --check --audio all-four` checks all four exports offline and identifies the two skipped by the paid test.
- `./Tools/test-meals --live --audio` sends **two paid analyses**, one clip at a time, to OpenAI. Audio can include conversations. Omit `--audio` for silent video. To run just one meal, append `breakfast` or `lunch`. The tool stops if an analysis fails or file deletion is unconfirmed.
- The old `--live --audio all-four` command also sends only breakfast and lunch. A standalone paid dinner or water test skips the upload.
- For a new export, type `./Tools/test-meals --check --audio breakfast ` and drag the MP4 into Terminal. Keep the original `RingVideo_YYYYMMDD_HHMMSS.mp4` name. Use `lunch` for the afternoon window. Change `--check` to `--live` only for paid analysis. The tool skips files outside the named window, including exports that extend past the cutoff.

The tool uses only `OPENAI_API_KEY_TELLTAIL_LOCAL`. If unset, it prompts with input hidden on an interactive terminal. Never include a secret in a command, screenshot or chat. A [Codex Cloud personal vault](https://learn.chatgpt.com/docs/environments/cloud-environments) network secret applies to configured cloud tasks.

The final **Calibration summary** omits descriptions, identifiers and file paths. A full match means both dry meals were detected. Audio delivery is reported separately. A zero value of `audioReadRanges` means no returned audio time range could be verified. Check project usage for actual charges.
