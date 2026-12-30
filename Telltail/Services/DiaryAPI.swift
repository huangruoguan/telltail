import Foundation

/// Wire types for the web service, separate from on-device file storage.
/// Use the server's evaluated meals. No client-side clock or model is needed.
struct DiarySnapshot: Decodable {
    struct MealState: Decodable, Identifiable {
        let id: String
        let food: Activity
        let opens, monitoringEnds, deadline: Date
        let ate, started, due, monitored, gap, alert: Bool
        let matches: [String]
    }
    struct Entry: Decodable, Identifiable {
        let id, summary, activity: String
        let start, end: Date
    }
    struct CameraOption: Decodable, Identifiable {
        let id, name: String
    }
    let version, revision: Int
    let day, today, name, timeZone: String
    let demo: Bool
    let schedule: [String:Int]
    let meals: [MealState]
    let visits: [Entry]
    let cameras: [CameraOption]
    let selectedCamera: String?
    static func decode(_ data: Data) throws -> Self {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let result = try decoder.decode(Self.self, from: data)
        guard result.version == 2 else { throw URLError(.cannotParseResponse) }
        return result
    }
}

/// Inject a session authenticated by the future native sign-in integration.
/// Identity and camera ownership are always resolved by the server.
struct DiaryAPI {
    let origin: URL
    let session: URLSession

    func read(day: String? = nil) async throws -> DiarySnapshot {
        guard origin.scheme == "https" || ["localhost", "127.0.0.1"].contains(origin.host) else {
            throw URLError(.unsupportedURL)
        }
        var url = origin.appending(path: "api/v1/diary")
        if let day { url.append(queryItems: [.init(name: "day", value: day)]) }
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        let (body, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        if http.statusCode == 401 { throw URLError(.userAuthenticationRequired) }
        guard http.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try DiarySnapshot.decode(body)
    }
}
