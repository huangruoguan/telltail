# Standalone watcher backend

The AWS app uses the meal decision functions described here. Its queue and analysis path is documented in [household architecture](Architecture.md). The independent rule examples and `backend/motion.mjs` below are for local development.

The [decision engine](../backend/watchers.mjs) answers two questions about typed observations. The [household adapter](../backend/monitoring.mjs) associates those observations with camera grants and applies the appropriate evidence test. All times below use the diary's local time zone.

| Trigger | When it produces a notification candidate | Identity |
| --- | --- | --- |
| `happened` | As soon as a qualifying visit is available | One per watcher occurrence and matching visit |
| `missing` | At or after the deadline when monitoring was active from the start, no match exists and no known coverage issue prevents a decision | One per watcher occurrence and notice type |

Each row in **Settings → Meal plan** creates a dry-food check for the selected Ring camera. New diaries default to 8–9 AM and 1–2 PM Pacific. The server reads older diaries with the original breakfast and lunch IDs, keeping their saved times and periods. Saving the list assigns permanent IDs to new meals and orders them by local serving time. The v2 response keeps numeric minutes in `schedule` under each ID and includes the display name on each evaluated meal.

The editor offers Breakfast, Lunch, Supper and Snack. A choice can repeat at different times. It sets the label and illustration for a serving. Each serving keeps its own ID. The server accepts older custom labels up to 32 characters and assigns new IDs, the activity, trigger and effective time. Windows cannot overlap or run past midnight. A new or moved meal can authorize a recording only from the edit onward. Changing the label or grace leaves pending work intact. Removed meals stop receiving work and their prior cat visits remain visible. A cached two-meal form cannot overwrite a customized plan.

Saving the plan loads the current household day once. Each meal checks saved intake times and feeding spans against its revised window, including observations collected under a previous meal ID. Gaps and pending work follow the same time and camera boundaries. Independent watchers retain their own record and activation filters. During automatic meal watch, the service combines elapsed monitoring intervals from today’s earlier plans. A negative verdict requires continuous coverage through the earlier of the deadline and monitoring end, or through now if the check is still open. A pause or change of camera clears the interval history.

## Configuring an independent watcher

Trusted code can set a rule on an owner's diary and save it using the existing revision check. The following is an example for tests. It has not been enabled for the household.

```js
import {configureWatcher, watcherNotices} from './backend/monitoring.mjs';

const {diary, revision} = store.read(owner);
configureWatcher(diary, {
  id: 'breakfast-observed',
  camera: diary.link.selected,
  activity: 'EATING_DRY',
  trigger: 'happened',
  start: 480,
  monitoring: 60,
  grace: 60
});
store.save(owner, diary, revision);
```

- `id` is stable. Reusing it updates a rule. The original IDs `breakfast` and `lunch` and generated meal IDs are reserved for dry-food checks with the missing trigger. `removeWatcher(diary,id)` removes an extra rule or restores the plan settings for a meal.
- `camera` must already be authorized for the linked Ring account. Changing the PWA Ring camera resets meal overrides to the shared settings. Extra rules retain their own camera bindings. Unlinking the account disables all of its watchers.
- `start` is the local minute of the day. Both periods are positive whole minutes from that time, with the configured end times no later than midnight. Monitoring includes the start and excludes the end. Grace only controls the deadline for a missing event. It never authorizes more media or delays a positive trigger.
- The current detector produces the [cat activity vocabulary](../backend/analysis.mjs). A dry meal always requires [validated feeding evidence](../backend/feeding.mjs). Other supported activities match a timed visit. The generic evaluator can process new activity types when a corresponding detector is added. The backend rejects unsupported detector activities today.
- A local time skipped by the spring clock change has no occurrence for that date. It stays in the editable schedule. On a shortened day, an earlier monitoring window ends no later than the next scheduled meal.
- The current plan recalculates past views. Scheduling an immutable copy of each day's rules is future work. Do not replay old notification candidates after a settings change.

## Running the two paths

**On motion**, the [worker](../backend/motion.mjs) checks the signed account, authorized camera, event timestamp and eligible rules before requesting a clip. Overlapping rules using the current detector share one review up to the latest eligible cutoff. Each rule counts only evidence within its own window. Entries carry an opaque source binding and the eligible watcher IDs. Only meal entries appear in the PWA. New immediate candidates appear in the worker's optional `notices` array.

**On a clock tick**, call `watcherNotices(diary, localDayString, nowMs)` with the latest owner diary, the occurrence's local date and current epoch milliseconds. For a deadline job, select the due watcher's `missing` or `interrupted` candidate. Calling it again returns current decisions with stable IDs. A push sender will need to claim delivery per owner, candidate ID and recipient. The evaluator neither sends nor marks anything delivered.

| Evidence at check time | Behavior |
| --- | --- |
| Valid feeding even with a separate gap | Show Ate and suppress the missed-meal warning |
| No events or only nonmatching visits, with no known gaps | Produce a missing candidate once due |
| Review still running | Hold the negative decision |
| Review failed, expired or lacks sampled seconds before the cutoff | Show a monitoring interruption instead of a negative verdict |
| Grace ends first | Later qualifying evidence during monitoring clears the active warning |
| Monitoring ends first | Waiting for the deadline adds no footage |

The worker saves an expiring claim before the first asynchronous transfer. Seven minutes covers the current adapter timeouts. A stale claim becomes an interruption. A successful empty review keeps an opaque duplicate key for 24 hours, pruned on read and subsequent writes. Completed visits already have deterministic IDs. The encrypted store excludes raw events, credentials and media.

**Limits before live use.** Local decisions use known gaps. To handle unreported failures, the planned scheduler must reconcile Ring history and account for disconnected cameras, skipped work and unavailable history before delivering a negative result. A camera can also miss movement completely. The [deployment plan](Architecture.md) covers the remaining services. There is no live connection or automatic delivery in this step.

Run `node --test backend/test/watchers.test.mjs` for the [synthetic scenarios](../backend/test/watchers.test.mjs) or `make web-check` for the complete offline suite and v2 diary contract.
