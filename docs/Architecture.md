# Telltail household architecture

**Personal household design.** [Ring staging](Ring-Staging.md) handles motion metadata for a single household. The current storage adapter associates the diary and camera grant with a stable household ID. The analysis, scheduling and notification paths below are planned services.

Telltail analyzes motion from one feeding camera only during two daily dry food windows. A separate scheduled check evaluates each window even if Ring sends nothing. Both paths are designed to work with the phone asleep.

The [local watcher backend](Watchers.md) implements the event and deadline decisions behind this proposal. The diagram shows the planned cloud services. The current preview has no background scheduler, Ring history reconciliation or push delivery.

```mermaid
flowchart TD
    R[Ring feeding camera and cloud] -->|Signed motion webhook| W[API Gateway and receiver Lambda]
    W -->|In-window identifiers and time only| Q[SQS]
    Q --> A[Analysis Lambda]
    A -->|OAuth token and time range| R
    R -->|MP4 with available audio in memory| A
    S[AWS Secrets Manager] -->|Project key| A
    A -->|Temporary file and analysis request| O[OpenAI API]
    O -->|Visit observations| A
    A -->|Validated text and timestamps| D[(Encrypted DynamoDB diary)]
    T[EventBridge Scheduler] --> M[Meal check Lambda]
    M -->|Recheck history| R
    M -->|Recover missing events| Q
    D --> M
    M -->|Web Push if due| P[iPhone Home Screen PWA]
    P -->|Google sign-in and diary access| B[Telltail API]
    B --> D
```

## Three separate permissions

| Connection | What it authorizes | Where access lives |
| --- | --- | --- |
| Google → Telltail | Owner and one optional Gmail member can read the diary and edit meal times and periods. | Verify the Google identity on the server and use a secure, HTTP-only session cookie. Reserve profile changes, Ring and sharing controls for the owner. |
| Ring → Telltail | Read motion and recordings for the selected camera. | Server-side Ring OAuth credentials, encrypted and revocable. |
| Telltail → OpenAI | Analyze footage using the owner's API funding. | A dedicated project service-account key in Secrets Manager, available only to the worker. |

Serve the PWA through CloudFront with a private S3 origin for public app assets only. Route authenticated requests to API Gateway on the same origin. Exclude private responses from browser and CDN caches. There is no video or manual diary-entry endpoint.

## Ring access prerequisites

Use the public app track in staging for Telltail. It keeps a future Appstore launch possible. Ring says a private app cannot be converted into a public app. [Ring developer FAQ](https://developer.amazon.com/docs/ring/developer-faq.html#private-apps)

- The developer registers an unpublished public draft in the [Ring developer console](https://developer.amazon.com/ring/console/apps). Use the [staging receiver](Ring-Staging.md) to test a virtual camera before authorizing a real camera. [Developer registration](https://developer.amazon.com/docs/ring/get-started.html)
- The primary location owner authorizes access to the feeding camera. Standard shared users can download recordings in Ring, but Ring requires the owner for Appstore integrations. The Ring app shows the owner under Settings → Location Settings. [User permissions](https://ring.com/support/articles/clv68/Adding-Shared-Users) and [app access](https://ring.com/support/articles/e2sg9/Ring-appstore-third-party-integrations)
- Check that the camera is covered by the active plan at that location. [Ring Multi](https://ring.com/support/plans/multi) includes recordings and Ring Appstore access. Confirm that the specific camera permits partner access before testing video. Ring documents [encryption limitations](https://developer.amazon.com/docs/ring/developer-faq.html).
- Ring groups motion, doorbell events, streaming and video download into one camera permission. The owner should share only the feeding camera. Telltail should use only the motion, history and recording operations it needs. [Camera scopes](https://developer.amazon.com/docs/ring/configure.html)

## How Ring starts a job

1. Create Telltail with the Cameras and Doorbells scope. Store credentials securely. Configure the HTTPS staging endpoints before authorizing the owner's Ring account on the Test page. [Ring configuration](https://developer.amazon.com/docs/ring/configure.html)
2. Configure three HTTPS routes. In Ring's account-linking flow, `POST /ring/token` receives the authorization code for immediate exchange at `https://oauth.ring.com/oauth/token`. On `/ring/link`, verify Ring's signed nonce, associate the pending credentials with the signed-in Google owner and complete activation through the App Integrations API. Share only the feeding camera. Verify its ID against `GET /v1/devices` and bind the account and device IDs to the diary. Unlinking cancels new work and revokes access. [Ring account linking](https://developer.amazon.com/docs/ring/api-documentation.html#one-way-account-linking)
3. Verify the raw motion webhook against `X-Signature` using Ring’s HMAC key. Match `meta.account_id` and `data.attributes.source` against the linked account and camera. For any `motion_detected` subtype, check the signed event timestamp against the saved local PETKIT times. Admit events from each dispensing time up to, but excluding, `monitoringEnds`. Acknowledge all other valid events without enqueueing, downloading, paying for GPT or writing a diary entry. [Ring notifications](https://developer.amazon.com/docs/ring/api-documentation.html#notifications)
4. The staging test stops at a deduplicated motion receipt. For live analysis, enqueue only identifiers and event time in [SQS](https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html). Respond within five seconds of webhook receipt, after durable enqueue. Return a retryable error if enqueue fails. Suppress duplicates by account, camera and event. Recheck authorization, camera selection and the event’s scheduled window before download, upload and save. The event time is decisive even if a retry occurs after the deadline.
5. The worker calls `GET /v1/history/devices/{device_id}/events?event_types=motion` with a Ring access token. Match the event to that camera's history and use its start and end times. The webhook reports when motion occurred. The recording can start earlier. Validate the returned media timing and retry if Ring is still processing it. Never guess between conflicting records. [Ring event history](https://developer.amazon.com/docs/ring/api-documentation.html#event-history)
6. Intersect the requested recording range with the eligible window. Request `POST /v1/devices/{device_id}/media/video/download` with the start time, duration in milliseconds and `audio_options.audio_enabled` set to true. Allow up to one second of variation each in start time and duration. Check the returned interval against the monitoring window before upload, using the requested duration if Ring omits it. Ring may return video without audio. Keep media in memory and out of logs. [Ring media clips](https://developer.amazon.com/docs/ring/api-documentation.html#media-clips)

The prototype currently assumes that recording start and motion time are within one second. Replace this assumption with the history lookup and test real camera timing before enabling alerts.

## How the owner pays for GPT

The owner linked their API organization and ran the four-clip calibration successfully. Check remaining API credits and eligible usage under [API billing](https://platform.openai.com/settings/organization/billing/overview) before enabling unattended processing.

In that organization, create a [Telltail project and service account](https://help.openai.com/en/articles/9186755-managing-projects-in-the-api-platform). Limit the key to required file and response operations. The worker sends it as an HTTP bearer credential to OpenAI. Your ChatGPT password, session and phone are never involved in processing a visit.

| Worker request | Purpose |
| --- | --- |
| `POST /v1/files` | Upload the MP4 under a generic filename with a [one-hour expiry](https://developers.openai.com/api/reference/resources/files/methods/create) as a cleanup fallback. Audio may include conversations. |
| `POST /v1/responses` | Supply the file ID, station map and instructions. Request structured cat observations from `gpt-6.3-astra` with `video_read` and `store: false`. Ask for frames and available audio. Exclude speech from summaries. |
| `DELETE /v1/files/{id}` | Request deletion even on errors, retry cleanup and release the local buffer. |

The [hosted video API](https://developers.openai.com/api/docs/guides/tools-video-understanding) temporarily holds the file. Deletion and disabled response storage do not guarantee zero provider retention. OpenAI's [data controls](https://developers.openai.com/api/docs/guides/your-data) describe abuse-monitoring retention. Ring keeps its own original according to its settings. Telltail keeps only diary text and times, essential account and alert configuration, and limited operational metadata with expiry.

The two dry food clips cost an estimated $0.30450 in the [four-clip calibration](Calibration.md). One comparable pair daily for 30 days would use about $9.14. Each distinct qualifying motion event can incur a charge, even after a meal is detected. The schedule limits eligible hours, not the number of events or dollars. Track usage separately and evaluate a spending cap before expanding coverage.

## How Telltail decides and alerts

- Record each cat visit in plain text. Within the meal window, require two distinct sampled seconds of visible intake or at least 20 sampled seconds of head-down feeding posture within any minute of the same visit at the correct food bowl. Exclude pauses and missing samples. The near water bowl never qualifies. Sniffing and food dispensing alone do not count. Sounds can help GPT interpret posture and bowl location. They never satisfy a meal by themselves. **Ate** means the evidence passed. **Hasn’t eaten** means no qualifying intake was observed.
- Both periods are in minutes from dispensing. `schedule.monitoring` determines `monitoringEnds` for downloads, GPT, diary evidence and coverage gaps. `schedule.grace` determines the missed-meal `deadline`. Both default to 60. An early deadline leaves monitoring active, and later evidence within monitoring clears the in-app alert. Extending grace never authorizes more video.
- Run [EventBridge Scheduler](https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html) for each deadline, initially 9 AM and 2 PM Pacific. No dinner or water checks run. A drink in an eligible recording can still appear in the text diary.
- Before a missed-meal alert, compare Ring history with completed jobs only from dispensing to the earlier of the deadline and monitoring end. Recover missing work through the same time and camera checks. Allow a short retry for pending video. On a healthy check with no qualifying observation, send one [iPhone Home Screen Web Push](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/) after opt-in. If coverage failed, send a separate monitoring interruption notice. Apply late evidence using event time.

## First live test

Verify plan coverage and the project balance. Then prove one real signed event, history match and temporary download from the intended network. Ring [warns about cloud IP filtering](https://developer.amazon.com/docs/ring/api-documentation.html) that may require a fixed outbound IP and support approval. Test that before committing to networking costs. With approved footage, measure API cost and compare clear eating, water, sniffing and occlusion examples. Exercise duplicates, a disconnected camera, an unavailable recording and a missed webhook before trusting notifications.

The [local Apple comparison](Calibration.md) is a separate experiment. One alternative is an awake Mac that retrieves jobs from the queue, downloads the recording directly from Ring and sends only text results back to the service. The PWA and scheduled checks can stay in place. This would require a worker heartbeat, retries and an explicit interruption notice if the Mac goes offline.
