# Standalone watcher backend

The AWS app uses the meal decision functions described here. Its queue and analysis path is documented in [household architecture](Architecture.md). The independent rule examples and `backend/motion.mjs` below are for local development.

The [decision engine](../backend/watchers.mjs) answers two questions about typed observations. The [household adapter](../backend/monitoring.mjs) associates those observations with camera grants and applies the appropriate evidence test. All times below use the diary's local time zone.

| Trigger | When it produces a notification candidate | Identity |
| --- | --- | --- |
| `happened` | As soon as a qualifying visit is available | One per watcher occurrence and matching visit |
| `missing` | At or after the deadline when monitoring was active from the start, no match exists and no known coverage issue prevents a decision | One per watcher occurrence and notice type |

Only the two dry-food checks are active by default after a camera is selected. The shared PWA settings supply both presets, including on older diaries. The default windows are 8–9 AM and 1–2 PM Pacific. No new interface or browser write permission is needed.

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

- `id` is stable. Reusing it updates a rule. The reserved IDs `breakfast` and `lunch` always use the dry-food test and the missing trigger. They can have independent timing and cameras. `removeWatcher(diary,id)` removes an extra rule or restores a reserved rule's defaults.
- `camera` must already be authorized for the linked Ring account. Changing the PWA feeding camera resets the two meal presets to the shared settings. Extra rules retain their own camera bindings. Unlinking the account disables all of its watchers.
- `start` is the local minute of the day. Both periods are positive whole minutes from that time, with the configured end times no later than midnight. Monitoring includes the start and excludes the end. Grace only controls the deadline for a missing event. It never authorizes more media or delays a positive trigger.
- The current detector produces the [cat activity vocabulary](../backend/analysis.mjs). A dry meal always requires [validated feeding evidence](../backend/feeding.mjs). Other supported activities match a timed visit. The generic evaluator can process new activity types when a corresponding detector is added. The backend rejects unsupported detector activities today.
- Default meal settings still recalculate past views. Scheduling an immutable copy of each day's rules is future work. Do not replay old notification candidates after a settings change.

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
