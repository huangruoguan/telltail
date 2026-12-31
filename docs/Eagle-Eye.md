# Eagle Eye and the case for a general Telltail watcher

**Product and engineering research · 30 December 2026 · US Ring Appstore**

**Recommendation.** Keep dry meals as the first user experience. Give Telltail two ways to notify someone about the same observation. One sends an alert when something happens. The other checks at a deadline whether the expected observation is missing. A clock must be able to start that second check even on a day when the camera sends nothing.

The most important design choice is what Telltail does when it could not check. A missed visit, a missing recording and an unreadable recording have three different explanations. Treating them alike will undermine trust quickly.

This is a research note. The public demo used synthetic examples. I did not start a trial, connect cameras, send messages, test live inference or change the application. The vendor describes its implementation in unusually useful detail. Its claims about internals and reliability have not been independently audited.

## What I tested in Eagle Eye

I opened the [public demo](https://eagle-eye-ai.com/) from the [Ring listing](https://ring.com/pages/appstore/eagle-eye), inspected a garden camera, opened a wildlife event, checked settings and recipients, and tried a fictional alert about a bird feeder. I removed that sample rule afterward.

| Observation | Lesson for Telltail |
| --- | --- |
| The home screen starts with cameras and the latest activity on each. Each camera has a prompt, alert switches, searchable history, activity groups and a daily chart. | Start the household screen with the next check and the most recent result. A person cares about breakfast even on a day with no timeline entries. Keep the camera as the source and permission boundary. |
| The demo accepted “No bird visits the feeder between 8 and 9 AM. Notify me at 9 AM.” The editor offered free text and a camera selector, including all cameras. I found no explicit deadline, recurrence, time zone or next scheduled run. | Free text alone makes a promise the user cannot verify. Show the parsed schedule, what counts, the camera, estimated use and next check before enabling a rule. Never silently select every camera. |
| A wildlife event showed three frames, a sentence and a changeable label. Filters distinguished matches, new activities, review issues and skipped events. Today's counts used a slice of the latest 200 account events. | Borrow the visibility into skipped work. Keep a text-only explanation of the evidence. Use a complete window of records for an absence decision, even if the UI shows only recent activity. Leave playback, images and manual edits out. |
| Settings separated pausing, camera status and retention. The People screen handled alert recipients separately. | A household member could receive one watcher's notifications without getting access to recordings, account credentials or the entire diary. Keep that optional. |

**Confidence in the gap.** The developer says custom rules are checked on each reviewed event. Its terms explicitly warn that gaps in history cannot establish absence. I found no documented independent timer that fires without an event. The demo proves how the editor behaves, not which features a paid account might have. [Support](https://eagle-eye-ai.com/support/#activity) · [Terms](https://eagle-eye-ai.com/terms/)

This is a useful distinction in the wider market. [ProofClock](https://ring.com/pages/appstore/proofclock) already checks for no-shows using motion timestamps. [Pet Vet AI](https://ring.com/pages/appstore/pet-vet-ai) analyzes pet health, and its [illustrative weekly report](https://petvetai.ai/) includes feeding observations. The opportunity is to combine **a specific observed behavior, a deadline and an honest account of missed coverage**. An absence alert by itself is not a unique feature.

## How Eagle Eye works

The following is the developer's account of its architecture. [Data flow](https://eagle-eye-ai.com/data-flow/) · [Analysis](https://eagle-eye-ai.com/data-use/) · [Storage](https://eagle-eye-ai.com/data-storage/) · [Privacy](https://eagle-eye-ai.com/privacy/)

| Stage | Eagle Eye's published approach | What to use in Telltail |
| --- | --- | --- |
| Connect | Ring authorization, encrypted server-side tokens, a short-lived browser handoff and email codes on returning visits. Amplify serves the website. Supabase handles identity and data. | Keep Google sign-in independent of Ring authorization. The camera owner and diary reader may be different people. Bind an explicit household, permission grant and device. Never assume matching emails. |
| Admit | Verify signed motion or doorbell events, identify the authorized camera, suppress duplicates and check a per-camera allowance. | Apply these checks before fetching any media. Match the signed event time to enabled windows. Keep ineligible events out of the diary and GPT. |
| Prepare | Fetch three time-ordered images and the camera's privacy configuration. Mask and resize in memory. Stop if masking cannot be assured. No audio analysis. | Use different evidence for different questions. Start with video and available audio for dry meals. Test sparse images for presence-only tasks. Verify privacy zones before sending any media to a model. |
| Analyze | Each admitted event receives a new review with masked images, timestamps, labels from that camera and active custom instructions. The model proposes a sentence and an existing or new activity label. The server validates label ownership. | Ask GPT for typed evidence and a short sentence in one pass. Keep a stable rule ID separate from the wording and any generated labels. A new name for an event should never change whether a deadline was met. |
| Decide | Users can subscribe to all events, new categories, known categories or custom matches. A recurring label still gets evaluated against custom rules. | Evaluate compatible rules on the same observation. A rabbit in the garden and a rabbit biting a plant can share inputs but require different evidence. Preserve independent outcomes. |
| Deliver | Optional texts via Twilio, separate recipient consent and a delivery history. Invited recipients can get summaries without the owner's account. | Start with opted-in iPhone Web Push. Keep one durable notification record per rule occurrence and recipient. Retry delivery without asking GPT to reanalyze the event. |

**What remains unknown.** The public documentation names GPT-5.6 Luna as the active model and mentions an alternative provider configuration. It describes older stored embeddings, while the current decision path says it does a fresh review. I found no published sampling offsets, exact prompts, model accuracy, service-level guarantee, processing cost or profit margin. Its sign-in page also mentions Modal while its detailed architecture describes Supabase image processing. Confirm the current processor list before sharing household footage. [Sign-in disclosure](https://eagle-eye-ai.com/) · [Data flow](https://eagle-eye-ai.com/data-flow/) · [Storage](https://eagle-eye-ai.com/data-storage/)

### The cost controls have consequences

Each camera gets 30 reviews at normal speed per UTC day. Thereafter the service admits at most one new review per half hour until the UTC reset. Intervening events are dropped. It shows the next eligible review and can send a cooldown notice. This is a throttle, not a limit of 30 total reviews. At the reported 5–10 events per day on the feeding camera, this is unlikely to matter in normal use. It matters for a busy yard or a burst of motion. [Developer support](https://eagle-eye-ai.com/support/#activity)

Suppose a delivery at 8:05 uses the only available review and the cat eats at 8:09. A dropped event could cause a false missed-meal warning. Give scheduled checks priority over general discovery. Reserve their budget separately, and surface any skip that could change a negative result. Suppress repetitive notifications independently from analysis. One alert per rabbit visit can still use evidence from multiple events.

### Privacy is part of the product

The [Ring listing](https://ring.com/pages/appstore/eagle-eye) asks for broad camera access and discloses possible human review. The [storage disclosure](https://eagle-eye-ai.com/data-storage/) describes keeping three masked images per successful review for 7, 30 or 90 days, with 30 the default. Event history lasts 180 days. Certain access and usage logs last 90 days. Image access uses expiring links. Service-provider copies, backups, original Ring recordings and delivered messages have separate lifetimes. [Deletion process](https://eagle-eye-ai.com/data-deletion/)

Telltail should keep only the text diary, supporting times, necessary account settings and minimal operational records with expiry. No saved stills, audio, thumbnails, playback or manual diary entries. Keep coverage records free of media, raw prompts, transcripts and provider payloads. Account deletion, disconnect and pause have different effects. Stop pending work on revocation. Let the user delete their data separately.

**Before a real upload**, verify the camera's privacy configuration and that the exact bytes leaving the worker exclude protected areas. If masking is uncertain, stop and record an interruption. The [Ring design guide](https://developer.amazon.com/docs/ring/ux-design-guide.html) requires respecting privacy zones and keeping their coordinates out of the customer interface. Image masking cannot remove conversation from a microphone. Use audio only on approved meal checks and keep it disabled by default for future visual-only watchers. A prompt to ignore speech cannot prevent transmission of speech. [Current temporary upload design](Analysis-Staging.md#request-and-spending-controls)

**Before connecting**, show which device, hours, audio settings and processing provider the owner is authorizing. Record consent and support withdrawal. Ring's deletion rules cover derived data, backups and downstream processors. Verify those lifecycles before promising deletion, including how to confirm and audit a request. A successful temporary upload deletion alone cannot establish that. Leave identity matching out of the general watcher. [Ring content policy, sections 4.1–4.2](https://developer.amazon.com/docs/ring/content-policy.html)

## A rule that works even when nothing arrives

Start with a single visible preset, **Dry meals**. Underneath, separate the observable event from the notification policy. A plain-language request such as “Tell me if she hasn't eaten by nine” can eventually generate an editable rule preview. Never ask the model to infer an hour of history from one clip.

| Field | First preset | General meaning |
| --- | --- | --- |
| Source | Tuanz Cam only | Authorized household, camera and optional module |
| What counts | Dry feeding at the far PETKIT tray | A named condition with evidence requirements and exclusions |
| Evidence | Two distinct observed bite seconds, or 20 sampled head-down seconds within 60 in one visit. Pauses excluded. Crunches support the observation. | Select stills, timed video or video with audio according to the condition |
| Schedule | 8 AM and 1 PM in America/Los_Angeles | Local recurrence, time zone and a saved revision for each occurrence |
| Monitoring | 60 minutes after dispensing, excluding the endpoint | When events and media are eligible |
| Grace | 60 minutes after dispensing | When the absence check is due, independent of monitoring |
| Action | Notify once if no qualifying evidence by the deadline | On match, or by deadline when expected evidence is missing |
| Delivery | Household iPhone, opt-in | Recipients, channel, duplicate suppression and late corrections |

**Two independent paths**

1. **On motion**, validate the source and event time, claim the work once, collect only permitted media, ask GPT for observations, validate the evidence and append text. Evaluate matching watchers. Sharing a review is safe only when time range, consent and evidence needs are compatible.
2. **On the clock**, open a scheduled occurrence even if the event count stays zero. At the deadline, compare authorized Ring history with completed work through the earlier of the deadline and monitoring end. Recover missing events, allow a bounded delay for in-flight work and make one decision. Send from a durable queue. A timer should never need to download the whole hour or make a separate GPT call to interpret an empty list.

| At the deadline | Proposed behavior |
| --- | --- |
| Qualifying evidence exists | Show **Ate**. Suppress the missed-meal alert. A separate gap does not undo positive evidence. |
| No qualifying evidence, history reconciled, no known gaps | Send one “Breakfast · Hasn’t eaten” alert with “No dry eating detected from 8 to 9 AM.” A quiet camera can still miss real activity. |
| Recent recording still processing | Hold briefly while resolving it. Do not extend either configured window. |
| Access lost, known outage, unresolved history, sparse review, skipped job or failed privacy check | Send one **Monitoring interrupted** notice in place of the missed-meal warning. Preserve the two meal labels. Keep technical status separate from the meal outcome. |
| A pre-deadline event finishes late | Apply its actual observation time, update the diary and correct any erroneous delivered warning once. |
| Grace expires before monitoring ends | Check only evidence through the deadline. Later eating can resolve the active alert. Preserve the actual later time. |
| Monitoring ends before grace expires | Freeze eligible evidence at monitoring end. Do not extend capture while waiting. |

**A boundary worth testing.** If an 8:59:40 event runs to the 9:00 cutoff, at most 20 seconds qualify. Ring advises waiting until the requested interval has ended plus five seconds before requesting video. An exact 9:00 final verdict can conflict with complete evidence. Handle pending work separately and display the actual check time. Do not count any post-cutoff footage just because the result arrived late. [Ring media guidance](https://developer.amazon.com/docs/ring/api-documentation.html#download-video-after-a-webhook-event)

**Scope for future watchers.** A rabbit entering a garden is a presence check. Biting leaves requires action evidence. A package arriving before a scheduled deadline is an expectation. A package *still present* at a specific time requires a recent, valid view of the area, which an old motion clip cannot supply. A front-door person can trigger an alert without asserting identity. A newly generated activity label cannot establish that someone is a stranger. [Eagle Eye's stated limits](https://eagle-eye-ai.com/data-use/)

## What the two dry recordings tell us

I replayed the owner's earlier GPT-reported head-down intervals through [Telltail's timing rule](../backend/feeding.mjs) and [observation validator](../backend/analysis.mjs). This was an offline calculation on the prior results. There were no new model calls. The original camera view obscures the mouth, and neither dry clip had verified visible bites.

| Evidence from the original pass | Breakfast | Lunch |
| --- | ---: | ---: |
| Recording duration | 50.767 s | 126.267 s |
| Three favorable samples at seconds 6, 10 and 20 | 3 s | 3 s |
| Head down in the first 20 seconds | 17 s | 14 s |
| Head down in the first 30 seconds | 26 s | 23 s |
| First point where 20 seconds accumulated | 23 s | 27 s |
| Best rolling minute in the full clip | 44 s | 51 s |
| Original total time per test | 39.2 s | 64.0 s |
| Estimated standard API usage | $0.12426 | $0.18024 |

Three carefully selected stills all showed head-down seconds **according to the original intervals**. Crediting one second per inspected second still yielded only three. The validator therefore rejected both as proof of sustained feeding. This tests our evidence rule, not Eagle Eye's accuracy or choice of frames. In particular, a cat sniffing three times and a cat eating continuously could occupy the same pose in those stills.

Two 30-second prefixes would expose 60 of 177.034 recorded seconds, about 66% less footage. That percentage is **neither a measured token saving nor an accuracy result**. A shorter input can change GPT's interpretation. These were calibration clips, both positive and both containing early feeding. A late arrival and a short feeding bout near the cutoff are important counterexamples. [Calibration notes](Calibration.md)

**Test next.** Compare a complete eligible clip against a 30-second video-and-audio first pass on the same independently labeled recordings. A three-frame comparison is useful for visible presence. Every insufficient first pass must continue to the remaining evidence before a missed-event decision. A positive first pass can settle the yes/no question, but stopping there can lose later diary visits. Keep the current full eligible recording as the baseline until diary completeness, cost and error rates are measured. Avoid double-counting overlapping seconds or pooling separate visits. Never change the live policy on the basis of two examples.

## Economics for a household and a possible product

The [US Ring listing](https://ring.com/pages/appstore/eagle-eye) quoted **$4.99 per device per month** after a seven-day trial, plus applicable tax. The disconnected demo displayed $9.99 per month on its sample settings page. Use Ring's actual checkout offer for any buying decision. There is no evidence here of Eagle Eye's internal cost.

At the two-clip mean of $0.15225, one equivalent pair per day for 30 days is **$9.14** in estimated API usage. Three equivalent clips per day would cost about $13.70, five about $22.84, and ten about $45.68. Count only qualifying clips. The 5–10 reported daily events include time outside the meal windows. These figures exclude hosting, the Ring plan and any effect of available API credits on cash paid.

If a future public app sold at $4.99 through Ring, the published 10% fee on Ring transactions would leave about $4.49 before infrastructure, support and other costs. At 60 analyses per month that leaves under **7.5 cents per analysis** for everything. A comparable 15.2-cent full review cannot fit that price. This is an illustrative ceiling, not a proposed subscription. [Ring program requirements, section 5](https://developer.amazon.com/docs/ring/program-requirements.html)

For a two-stage strategy that reruns the entire clip on escalation, average spend is the first pass cost plus the fraction escalated times the full review cost. At a hypothetical 2-cent first pass, at most about 36% of clips could escalate to fit the above ceiling even before hosting. The cheaper option can become more expensive when most clips need a second pass. Measure actual tokens, retries, empty events, time to decision and cost per *completed scheduled check*.

## Readiness check against the local prototype

I ran synthetic cases with fake media and mocked network responses through the existing functions. These are observations about the local prototype. There is no live push delivery yet.

| Reproduced behavior | Why it matters and what to do first |
| --- | --- |
| An interrupted window produced both `gap=true` and `alert=true`. The existing test expects this. | The PWA can display a missed-meal alert alongside an interruption. Resolve which notice to send centrally before implementing push. [Decision](../backend/diary.mjs#L73) · [Test](../backend/test/diary.test.mjs#L145) · [UI](../web/app.js#L110) |
| A 60-second recording with one sampled second and an empty result looked identical at the deadline to a fully sampled empty recording. | Require adequate sampling before accepting negative evidence. Check temporal gaps as well as total samples. Retry incompletely inspected spans, then mark unresolved coverage. [Adapter](../backend/video.mjs#L96) |
| A synthetic ID in Ring's documented dotted format failed before the mock download was called. | Treat a selected, authorized ID as opaque. Encode it safely as a single path segment and test real-shaped IDs. [Current filter](../backend/video.mjs#L142) · [Ring device API](https://developer.amazon.com/docs/ring/api-documentation.html#devices) |
| A 425 response and a partial 206 response each caused an immediate interruption. | Add bounded media-readiness retries and validate actual partial ranges. Count only verified seconds. Reconcile the missing part. Test redirects safely without forwarding credentials to arbitrary hosts. [Adapter](../backend/video.mjs#L149) · [Ring media API](https://developer.amazon.com/docs/ring/api-documentation.html#media-clips) |
| A failed 250 ms interval at window start could disappear from the gap calculation when both times rounded to the same second. | Keep millisecond precision in operational records. Round only when formatting a time for display. [Gap writer](../backend/motion.mjs#L62) · [Time formatter](../backend/diary.mjs#L20) |

### Additional findings from code review

- [Duplicate suppression](../backend/motion.mjs#L7) for in-flight and empty events lives in one process. Two workers or a restart can repeat spending. Use durable, expiring claims for authorized event IDs, including completed empty events. Track webhook delivery, analysis and push separately.
- [The worker](../backend/video.mjs) currently uploads the downloaded MP4 without a separate privacy-zone check and drops numeric usage metrics on the production-shaped path. Add the privacy check before any real upload and aggregate only non-sensitive operational counts.
- [The diary](../backend/diary.mjs#L58) recomputes checks from current settings. A time change can rewrite earlier outcomes. Freeze each occurrence's configuration and camera association. Have a later edit affect future checks by default.
- Ring history can help recover an event absent from the webhook stream. It cannot recover footage never captured. The [Ring API](https://developer.amazon.com/docs/ring/api-documentation.html#event-history) limits history to events after permission was granted. Validate all relevant pages and motion settings. Use this as an observation aid, never a guarantee about safety or consumption. [Ring program requirements](https://developer.amazon.com/docs/ring/program-requirements.html)

## Suggested order

1. **Prove the decision before spending more.** Offline fixtures should cover no motion, a water-only visit, a normal meal, a camera gap, a late event, duplicate delivery, a changed rule, a skipped job and a job pending at the deadline. Require exactly one appropriate notification per scheduled check, with no false negative warning during a known interruption.
2. **Verify the private Ring path.** After registration and authorization, use one camera. Compare signed events, history and actual media timing. Check privacy masks and audio availability before any model upload. Start with a dry run that counts eligible events and writes no diary or notification.
3. **Measure in parallel with the existing baseline.** With separately approved paid tests, use new labeled examples, including delayed arrivals, water, sniffing, empty trays, dispensing alone, dark scenes and pauses. Measure false meal confirmations first because those suppress needed warnings. Also measure missed real meals, lost diary visits, interruptions, latency and spend. Use a separate calibration record rather than manual diary edits.
4. **Generalize after a second case.** Try a visual-only garden watcher with an immediate alert. Reuse the same permissions, timing, event, budget and delivery machinery. Only then decide which controls a general rule editor needs. No change of cloud provider is implied by this research.
