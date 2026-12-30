import Foundation
import SoundAnalysis

// Run identical sightings through the existing camera profile with and without
// the prototype's audio peak counts. No file times or expected labels as inputs.
private final class Comparison: VisitDetector {
    var visionOnly: [Visit] = []
    func detect(_ samples: [Sighting], start: Date, seconds: Double) -> [Visit] {
        let detector = FeedingDetector()
        let silent = samples.map { Sighting(second: $0.second, cat: $0.cat, box: $0.box,
            nose: $0.nose, motion: $0.motion, audioPulses: 0) }
        visionOnly = detector.detect(silent, start: start, seconds: seconds)
        return detector.detect(samples, start: start, seconds: seconds)
    }
}

// Report only feeding-related labels. No transcripts, raw sound or other labels.
private final class Sounds: NSObject, SNResultsObserving {
    let labels = ["biting", "chewing", "click", "slurp"]
    var failed = false
    var windows = 0
    var peaks = [String: Double]()
    var hits = [String: [Double]]()
    func request(_ request: SNRequest, didProduce result: SNResult) {
        guard let result = result as? SNClassificationResult else { return }
        windows += 1
        for prediction in result.classifications where labels.contains(prediction.identifier) {
            let label = prediction.identifier
            peaks[label] = max(peaks[label] ?? 0, prediction.confidence)
            if prediction.confidence >= 0.5 {
                hits[label, default: []].append(result.timeRange.start.seconds + result.timeRange.duration.seconds / 2)
            }
        }
    }
    func request(_ request: SNRequest, didFailWithError error: Error) { failed = true }
    func test(_ url: URL, seconds: Int, visits: [Visit], start: Date) throws {
        let analyzer = try SNAudioFileAnalyzer(url: url)
        let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
        request.windowDuration = CMTime(seconds: Double(seconds), preferredTimescale: 48000)
        request.overlapFactor = 0.5
        try analyzer.add(request, withObserver: self)
        analyzer.analyze()
        guard !failed, windows > 0, labels.allSatisfy(request.knownClassifications.contains)
        else { throw Failure.unavailable }
        print("  Sound Analysis \(request.windowDuration.seconds)s, \(windows) overlapping windows, threshold 0.50")
        let spans = visits.flatMap(\.observations).filter { $0.activity.station != nil }
        for label in labels {
            let all = hits[label, default: []]
            let aligned = all.filter { t in
                let date = start.addingTimeInterval(t)
                return spans.contains { $0.start <= date && date < $0.end }
            }
            print("    \(label)   \(aligned.count) at bowl / \(all.count) total, peak " +
                String(format: "%.4f", peaks[label] ?? 0))
        }
    }
}

private enum Failure: Error { case unavailable }
@main struct AppleComparison {
    static func summary(_ visits: [Visit], start: Date) -> String {
        let observations = visits.flatMap(\.observations).map {
            $0.activity.rawValue + String(format: " %.1f–%.1fs", $0.start.timeIntervalSince(start), $0.end.timeIntervalSince(start))
        }
        return observations.isEmpty ? "No detections" : observations.joined(separator: ", ")
    }
    static func main() async {
        var failed = false
        let origin = Date(timeIntervalSince1970: 0)
        for (i, path) in CommandLine.arguments.dropFirst().enumerated() {
            let url = URL(fileURLWithPath: path)
            print("Clip \(i + 1)")
            let detector = Comparison()
            do {
                let clip = try await ClipAnalyzer(detector: detector).analyze(url, start: origin)
                print("  Vision and camera rules    " + summary(detector.visionOnly, start: origin))
                print("  With audio peak counts    " + summary(clip.visits, start: origin))
            } catch { failed = true; print("  Video analysis unavailable.") }
            do {
                for seconds in [1, 3] {
                    try Sounds().test(url, seconds: seconds, visits: detector.visionOnly, start: origin)
                }
            } catch { failed = true; print("  Sound analysis unavailable.") }
        }
        if failed || CommandLine.arguments.count < 2 { exit(1) }
    }
}
