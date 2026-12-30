# Tuanzi’s four Ring clips

The owner confirmed both dry meals and the canned dinner. The water recording tests whether drinking triggers a false meal. These recordings informed the camera rules, so a match on all four does not measure accuracy on new footage.

## Video results

| Clip | Earlier silent GPT test | Apple Vision with camera rules on Mac | Detected intervals from clip start |
| --- | --- | --- | --- |
| Breakfast | No meal | Dry food | 0–50.9 s |
| Lunch | No meal | Dry food | 9–88 s and 94–126 s |
| Dinner | No meal | Canned food | 0–33 s, 47–75 s and 90–118 s |
| Water | Drinking | Drinking | 11–48 s |

The intervals are estimated bouts near each station. They can include brief pauses. They do not measure how much Tuanzi consumed. The dinner gaps of 14 and 15 seconds are a good reason to allow head lifts.

The Mac prototype uses [Vision](https://developer.apple.com/documentation/vision/detecting-animal-body-poses-with-vision) for cat detection and pose. Telltail adds fixed camera geometry, motion around the bowls and timing rules. The same frames produced the same decisions with and without the prototype’s original audio peak counts. Its text comes from templates.

The initial GPT run required visible bites. In the owner’s subsequent test, GPT used audio and accumulated head-down time across pauses. All four matched the expected activities. Reported head-down durations below are the best rolling minute in each clip. The revised dry-only prompt and automatic Ring handling still need independent validation.

## What Apple heard

The separate [Sound Analysis](https://developer.apple.com/documentation/soundanalysis) experiment used Apple’s built-in version 1 classifier. Each number counts one-second windows with a score of at least 0.50 and a midpoint inside a visually detected bout. Windows overlap by half a second, so these are neither seconds of feeding nor counts of individual sounds.

| Clip | Click | Bite | Chewing | Slurp |
| --- | ---: | ---: | ---: | ---: |
| Breakfast | 5 | 0 | 0 | 0 |
| Lunch | 3 | 0 | 0 | 0 |
| Dinner | 1 | 2 | 4 | 3 |
| Water | 0 | 0 | 10 | 9 |

One additional click fell outside the lunch bouts. The three-second version of the test found no clicks at breakfast and just one at lunch. Water still produced 13 chewing and 4 slurp windows. Do not require clicks to count dry food or let a chewing label override the water bowl.

## Cost and next test

The owner’s four-clip audio test reported the following [standard-rate estimates](https://developers.openai.com/api/docs/guides/tools-video-understanding#estimate-cost). All four temporary uploads had confirmed deletion.

| Clip | GPT result | Head down | Estimated USD | Current handling |
| --- | --- | ---: | ---: | --- |
| Breakfast | Dry food, clicks | 44 s | $0.12426 | Analyze |
| Lunch | Dry food, clicks | 51 s | $0.18024 | Analyze |
| Dinner | Canned food | 45 s | $0.18417 | Skip |
| Water | Drinking | — | $0.09666 | Skip |

The reported total was $0.58534 before rounding each line. Breakfast and lunch accounted for about $0.30450. Skipping the other two would have saved about 48% on this set. One similar pair each day for 30 days would be about $9.14. More qualifying motion, longer clips or extra reads can increase that estimate. This excludes hosting and Ring. The local Mac comparison made no API calls.

Run `make compare-apple` for a local replay. It prints only activity intervals and selected sound statistics. The files are read in breakfast, lunch, dinner and water order. The test writes no diary entries and saves no media. Use the same program on new files with `.build/apple-comparison path/to/clip.mp4`.

Before turning on alerts, freeze the rules and compare both methods on new day and night footage. Include brief dips, empty-bowl visits, a person refilling water, the dispenser running alone, and Tuanzi walking by. Track false meal detections separately from missed meals. A false meal can suppress a needed alert.
