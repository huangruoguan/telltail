import Foundation

struct Camera: Identifiable, Codable, Equatable {
    let id: String
    var name: String
    static let feeding = Camera(id: "feeding-area", name: "Feeding area")
}

enum Station: String, Codable, CaseIterable {
    case dry, wet, water
    var title: String {
        switch self {
        case .dry: "PETKIT feeder"
        case .wet: "Canned food bowl"
        case .water: "Water bowl"
        }
    }
}

enum Activity: String, Codable, CaseIterable {
    case dry = "EATING_DRY", wet = "EATING_WET", water = "DRINKING"
    case inspect = "INVESTIGATING", sniff = "SNIFFING", lick = "LICKING_EMPTY_BOWL"
    case wait = "WAITING_FOR_FOOD", pass = "PASSING_BY", unknown = "UNKNOWN"

    var title: String {
        switch self {
        case .dry: "Dry food"
        case .wet: "Canned food"
        case .water: "Drinking water"
        case .inspect: "Checking a bowl"
        case .sniff: "Sniffing"
        case .lick: "Licking an empty bowl"
        case .wait: "Waiting for food"
        case .pass: "Passing by"
        case .unknown: "Unclear visit"
        }
    }
    var station: Station? {
        switch self {
        case .dry: .dry
        case .wet: .wet
        case .water: .water
        default: nil
        }
    }
    var isFood: Bool { self == .dry || self == .wet }
}

enum Evidence: String, Codable {
    case likely, uncertain, confirmed
}

struct Observation: Codable, Identifiable, Equatable {
    var id = UUID()
    var activity: Activity
    var start: Date
    var duration: Double
    var confidence: Evidence
    var evidence: String
    var end: Date { start.addingTimeInterval(duration) }

    var counts: Bool { activity.isFood && confidence != .uncertain }

    static func manual(_ activity: Activity, at date: Date, seconds: Double = 0) -> Self {
        Self(activity: activity, start: date, duration: seconds, confidence: .confirmed,
             evidence: "Logged by you.")
    }
}

struct Visit: Codable, Identifiable, Equatable {
    var id = UUID()
    var cameraID: String
    var start: Date
    var end: Date
    var observations: [Observation]
    var touchesStart = false
    var touchesEnd = false

    var primary: Observation {
        observations.max { a, b in
            if a.counts != b.counts { return b.counts }
            if (a.activity.station == nil) != (b.activity.station == nil) { return a.activity.station == nil }
            return a.duration < b.duration
        }!
    }
    var description: String {
        var runs: [[Observation]] = []
        for item in observations {
            if let last = runs.last?.last, last.activity == item.activity, last.confidence == item.confidence {
                runs[runs.count - 1].append(item)
            } else { runs.append([item]) }
        }
        let actions = runs.map { run -> String in
            let item = run[0]
            let verb = switch item.activity {
            case .dry: "ate dry food at the PETKIT feeder"
            case .wet: "ate canned food at the middle bowl"
            case .water: "drank from the metal water bowl"
            case .inspect: "checked a bowl"
            case .sniff: "sniffed around a bowl"
            case .lick: "licked an empty bowl"
            case .wait: "waited near the food"
            case .pass: "passed through the feeding area"
            case .unknown: "was in view, but her activity was unclear"
            }
            let qualifier = item.confidence == .likely ? "likely " : ""
            let span = run.reduce(0.0) { $0 + $1.duration }
            let time = span >= 1 && item.activity != .unknown ? " for about \(durationText(span))" : ""
            let pauses = run.count > 1 ? " across \(run.count) bouts" : ""
            return qualifier + verb + time + pauses
        }
        return "Tuanzi " + actions.joined(separator: ", then ") + "."
    }
    static func manual(_ activity: Activity, at time: Date) -> Self {
        Self(cameraID: Camera.feeding.id, start: time, end: time, observations: [.manual(activity, at: time)])
    }
}

func durationText(_ seconds: Double) -> String {
    let n = max(1, Int(seconds.rounded()))
    return n < 60 ? "\(n)s" : (n % 60 == 0 ? "\(n / 60)m" : "\(n / 60)m \(n % 60)s")
}

struct Recording: Codable, Identifiable, Equatable {
    let id: String
    var cameraID: String
    var recordedAt: Date
    var seconds: Double
    var visits: [Visit]
    var end: Date { recordedAt.addingTimeInterval(seconds) }
}

struct Diary: Codable, Equatable {
    var schedule = Schedule()
    var alertsEnabled = false
    var recordings: [Recording] = []
    var manualVisits: [Visit] = []
    var dinnersServed: [Date] = []
    var visits: [Visit] { (recordings.flatMap(\.visits) + manualVisits).sorted { $0.start > $1.start } }

    func recording(for id: UUID) -> Recording? {
        recordings.first { $0.visits.contains { $0.id == id } }
    }

    mutating func replace(_ id: UUID, with visit: Visit?) {
        if let i = recordings.firstIndex(where: { $0.visits.contains { $0.id == id } }) {
            recordings[i].visits.removeAll { $0.id == id }
            if let visit {
                recordings[i].visits.append(visit)
                recordings[i].visits.sort { $0.start < $1.start }
            }
        } else {
            manualVisits.removeAll { $0.id == id }
            if let visit { manualVisits.append(visit) }
        }
    }
}
