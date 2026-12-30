import Foundation

@main struct Replay {
    struct Report: Encodable {
        var recording: Recording
        var summaries: [String]
    }
    static func main() async throws {
        let zone = TimeZone.current
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        var reports: [Report] = []
        for name in CommandLine.arguments.dropFirst() {
            let url = URL(fileURLWithPath: name)
            guard let date = await RingExport.suggestedDate(url, zone: zone) else { throw ClipError.noDate }
            let result = try await ClipAnalyzer().analyze(url, start: date)
            reports.append(Report(recording: result, summaries: result.visits.map(\.description)))
        }
        FileHandle.standardOutput.write(try encoder.encode(reports))
    }
}
