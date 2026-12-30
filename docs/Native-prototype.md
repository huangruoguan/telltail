# Telltail

Telltail is a local SwiftUI meal diary for Tuanzi. It analyzes imported Ring videos on the device, saves a written account of each detected appearance and links it to the clip for review. It uses Apple Vision and AVFoundation. It has no hosted service, external inference API, Ring login or background camera connection.

## Try it

- **Mac** — Open `Local/Telltail.app` or build it with `make mac`. Choose **Add clip → Files** and select the four MP4s in `Local/Clips`. Check the start times and analyze. Use the day selector to view December 28 and 29, 2026.
- **iPhone** — Open `Telltail.xcodeproj` in Xcode 16 or newer. Choose your development team and an available bundle identifier, then run on a physical iPhone with iOS 17 or newer. Use Files or Photos to import the original Ring recordings. Use a physical device for [animal pose analysis](https://developer.apple.com/documentation/vision/detecting-animal-body-poses-with-vision).
- **Review** — Tap a visit to play the recording, inspect each activity and confirm or correct it. Review clips with no sightings in **Diary → Recordings**. Log a missed sighting with **Log visit**. Tap Dinner to enter the actual serving time.
- **Reminders** — Opt in under Settings. With the default 60-minute grace period the deadlines are 9 AM, 2 PM and 8 PM. A recorded dinner serving replaces the 6–7 PM window, so serving at 6:15 moves the deadline to 7:15. The home time zone is captured when the diary is created. Times and grace period are editable. Changes apply to past diary days too.

Reminders are scheduled locally for up to 20 calendar days, renewed on use. A likely or manually confirmed visit to the matching food station in the window cancels the pending reminder. Water, serving food and checking an empty bowl never satisfy a meal. Reminders mean **no matching meal has been logged**. The app cannot know what happened in unimported footage, so it can alert after a real meal if the clip hasn’t been imported. Missing footage is displayed separately from inconclusive footage.

Import copies live in Application Support/Telltail alongside the diary. Deleting a recording removes the app’s copy and associated visits. Original exports are left alone. The workspace's `Local/` folder is private test data and is excluded from Git and the iOS target.

## What the detector measures

The classifier samples approximately one frame per second. Vision locates cats and estimates the nose position when visible. The fixed camera profile combines body size and location, head position, repeated changes in the bowl area and time near a station. A small, partly hidden cat behind the PETKIT has a distinct profile. A cat filling the foreground points to water. Sound peaks can support movement evidence but don’t establish feeding alone. The text comes from templates over the resulting observations.

These are estimates of visible behavior. The camera can’t measure portions or reliably distinguish prolonged sniffing, empty-bowl licking and eating. Sniffing and licking are available as manual corrections. The geometry assumes one cat and the original camera placement. Timing and filenames are used only for the diary and schedule, never for classification.

### Local calibration replay

| Ring clip, Pacific time | Inferred activity | Approximate observed duration |
|---|---|---:|
| Dec 28, 8:01 AM, infrared | Dry food | 51 s |
| Dec 29, 1:00 PM | Dry food | 111 s across two intervals |
| Dec 29, 3:01 PM | Drinking water | 37 s |
| Dec 29, 6:02 PM | Canned food | 89 s across three intervals |

These four clips informed the rules. They are not an independent accuracy test. The next evaluation needs unseen meals, walk-bys, refills, empty-bowl visits and periods with no cat. Recordings may start or stop during a visit.

## Development

Use the Mac command line tools and run from the project root.

- `make test` checks visit segmentation, station classification, notification planning, edits, date handling and persistence.
- `make check` checks the project plist and type-checks shared SwiftUI code against the macOS SDK.
- `make replay` processes `Local/Clips/*.mp4` into `Local/report.json`. Filenames like `RingVideo_20261229_130019.mp4` use the Mac’s local time zone.
- `make preview` renders the SwiftUI overview and day from that report and recreates the app icon.
- `make mac` creates a local ad hoc signed Mac build. The Apple command line tools wrapper works around duplicate SwiftBridging module maps on some installations without changing the SDK.

`RingExport` isolates input timestamps. `ClipAnalyzer` extracts frame and sound evidence. `FeedingDetector` implements `VisitDetector`. Recordings and visits carry camera IDs. `Meals.swift` evaluates the feeding camera independently of notification delivery in `Reminders.swift`. A future camera with another view needs its own detector and rules.

Automatic Ring ingestion is a separate design decision. [Ring’s developer guide](https://developer.amazon.com/docs/ring/ring-app-challenge-onboarding-kit.html) describes account linking, backend access, events and recordings. No credentials or private clips belong in the Xcode project.
