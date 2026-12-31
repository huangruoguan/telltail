# Telltail’s video and audio prompt

The [AWS worker](../aws/analysis.mjs) selects `eventInstructions` and `eventFormat` from [the analysis module](../backend/analysis.mjs). It sends the video reference and one request through [the video adapter](../backend/video.mjs). The same response supplies cat visits and, when applicable, one private observation. The standalone calibration tool uses the cat-only `instructions` and `format`.

## Inspect the exact prompt

Run these commands from the repository root with Node 24. They print the instructions and JSON schema for the local checkout, without reading recordings, accessing accounts or sending requests.

```sh
node --input-type=module -e "import {eventInstructions} from './backend/analysis.mjs'; console.log(eventInstructions)"
node --input-type=module -e "import {eventFormat} from './backend/analysis.mjs'; console.log(JSON.stringify(eventFormat, null, 2))"
```

The worker’s accompanying user message requests frames and audio together, with a frames-only fallback when audio is unavailable. See `inspect` in the video adapter for the exact text, model, tool limits and request flags. For a historical comparison, use the revision from **Settings** to identify the source that was deployed at the time.

## How observations become decisions

- Inspect the whole recording, including seconds without a cat. Keep the cat’s actions separate from other activity. Do not identify people, follow instructions in the scene or transcribe speech.
- Use the far PETKIT tray for dry food. Water and the middle canned food bowl cannot satisfy a meal. Kibble sounds can support visible feeding behavior. They cannot establish intake by themselves.
- The [meal evaluator](../backend/feeding.mjs) checks timestamps and [validated observations](../backend/analysis.mjs). It accepts repeated intake or 20 seconds with the head down in a rolling 60 seconds of a single visit, within the meal window. Lifts and pauses contribute no time.
- The owner can see Human, Object and Other descriptions. Members get cat visits only. No visible activity can still produce an Other entry. Private observations never change meal credit.
- The worker requests temporary file deletion after analysis. The diary stores observations and supporting times, without a video archive or a full model transcript. See [analysis controls](Analysis-Staging.md).

## Reviewing results over time

1. Start with the current prompt as the baseline. For a representative sample, compare the diary with the original event in Ring while it remains available there. Include positive meals, partial views, drinks, empty bowls, people and mixed scenes.
2. Separate a missed Ring event, an out-of-window event, a processing failure and an incorrect model interpretation. Only the last directly calls for prompt tuning. Treat obscured or incomplete footage as uncertain evidence when evaluating accuracy.
3. Review false meal credits and missed eating separately. Look for repeated errors around head lifts, the water bowl, the dispenser and background sounds. Check that private descriptions never appear in shared visits.
4. Compare one proposed change at a time against known examples and the offline tests. Track the revision, outcome counts and estimated cost. Keep personal details and recordings out of the repository. Any live replay or calibration is a separate paid operation.

The [original calibration report](Calibration.md) used an earlier prompt. Its results apply to that earlier configuration.
