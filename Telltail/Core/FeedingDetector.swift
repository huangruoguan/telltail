import Foundation
import CoreGraphics

/// A one-second sample in upright image coordinates (origin at top left).
struct Sighting {
    let second: Int
    let cat: Bool
    let box: CGRect
    let nose: CGPoint?
    let motion: Double
    let audioPulses: Int
}

/// Geometry is specific to the stationary Ring camera. Neither capture time
/// nor filename are inputs. The visible rim hides all three bowls from here.
struct FeedingCameraProfile {
    func classify(_ frame: Sighting) -> Station? {
        let b = frame.box
        let head = frame.nose
        let lowered = head.map { $0.x > 0.69 && $0.y > 0.46 && $0.y < 0.77 }
        // At the water bowl the cat is cropped at the top and fills the foreground.
        if b.width > 0.53 || b.height > 0.68 || b.minY < 0.06 {
            return b.maxX > 0.81 && b.maxY > 0.71 && lowered != false ? .water : nil
        }
        // Two approaches to the PETKIT: behind it (only a small head shows)
        // or sitting in profile. A raised face is not a feeding sample.
        if b.width < 0.205 && (0.71...0.88).contains(b.midX)
            && (0.51...0.625).contains(b.maxY) && b.height > 0.105 && lowered != false {
            return .dry
        }
        guard lowered == true, b.maxX > 0.75, b.width > 0.23, b.maxY > 0.60 else { return nil }
        if b.minY > 0.315 && b.maxX < 0.885 { return .dry }
        if b.minY > 0.115 && b.minY < 0.31 && b.maxX > 0.865 { return .wet }
        return nil
    }
}

protocol VisitDetector {
    func detect(_ samples: [Sighting], start: Date, seconds: Double) -> [Visit]
}

struct FeedingDetector: VisitDetector {
    let profile = FeedingCameraProfile()

    func detect(_ samples: [Sighting], start: Date, seconds: Double) -> [Visit] {
        // A pose alone cannot establish species. Allow continued tracking only
        // near an actual cat detection and never use a generic pose to start a meal.
        let cats = samples.filter(\.cat).map(\.second)
        var groups: [[Sighting]] = []
        var cursor = 0
        for f in samples {
            while cursor < cats.count && cats[cursor] < f.second - 5 { cursor += 1 }
            guard f.cat || (cursor < cats.count && cats[cursor] <= f.second + 5 && f.nose != nil) else { continue }
            // Allow a longer gap when the same distant cat is mostly occluded.
            if let prior = groups.last?.last,
               f.second - prior.second <= 5 || (f.second - prior.second <= 8 &&
                prior.box.width < 0.21 && f.box.width < 0.21 && abs(prior.box.midX - f.box.midX) < 0.07) {
                groups[groups.count - 1].append(f)
            } else { groups.append([f]) }
        }
        return groups.compactMap { group in
            guard let first = group.first, let last = group.last else { return nil }
            let time = start.addingTimeInterval(Double(first.second))
            let end = start.addingTimeInterval(min(seconds, Double(last.second + 1)))
            var runs: [(station: Station, frames: [Sighting])] = []
            for frame in group {
                guard let station = profile.classify(frame) else { continue }
                if let prev = runs.last, prev.station == station,
                   let lastFrame = prev.frames.last, frame.second - lastFrame.second <= 5 {
                    runs[runs.count - 1].frames.append(frame)
                } else { runs.append((station, [frame])) }
            }

            var observations: [Observation] = []
            for (station, frames) in runs {
                guard let a = frames.first, let b = frames.last, frames.count >= 2 else { continue }
                let span = min(seconds, Double(b.second + 1)) - Double(a.second)
                let moving = frames.filter { $0.motion >= 2.6 && $0.motion < 45 }.count
                let sound = frames.filter { $0.audioPulses >= 2 }.count
                let sustained = span >= 8 && Double(frames.count) >= span * 0.50
                let repeated = moving >= 3 || (moving >= 2 && sound >= 3)
                let recognized = frames.filter(\.cat).count >= 3
                let likely = sustained && repeated && recognized
                let action: Activity = switch station {
                case .dry: .dry
                case .wet: .wet
                case .water: .water
                }
                var details = "\(frames.count) sampled views at the \(station.title), with movement near the bowl in \(moving)."
                if sound > 0 { details += " Repeated sound peaks in \(sound) seconds could include room noise." }
                if !likely { details += " Too little evidence to infer eating or drinking." }
                observations.append(Observation(activity: likely ? action : .inspect,
                    start: start.addingTimeInterval(Double(a.second)), duration: span,
                    confidence: likely ? .likely : .uncertain, evidence: details))
            }
            // Small gaps around head lifts should not produce a series of
            // "checking the bowl" entries around an established activity.
            if observations.contains(where: { $0.confidence == .likely }) {
                observations.removeAll { $0.activity == .inspect && $0.duration < 6 }
            }
            if observations.isEmpty {
                let span = end.timeIntervalSince(time)
                let walking = abs(first.box.midX - last.box.midX) > 0.17 && span < 12
                let action: Activity = walking ? .pass : (span >= 15 && first.box.midX > 0.60 ? .wait : .unknown)
                observations = [Observation(activity: action, start: time, duration: span,
                    confidence: action == .unknown ? .uncertain : .likely,
                    evidence: "Cat visible in \(group.filter(\.cat).count) samples. No sustained feeding posture detected.")]
            }
            return Visit(cameraID: Camera.feeding.id, start: time, end: end, observations: observations,
                         touchesStart: first.second == 0, touchesEnd: seconds - Double(last.second) < 2)
        }
    }
}
