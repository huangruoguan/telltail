import Foundation

@main struct CheckContract {
    static func main() throws {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        let result = try DiarySnapshot.decode(data)
        precondition(result.day == "2026-12-29" && result.timeZone == "America/Los_Angeles")
        precondition(result.meals.map { $0.id } == ["breakfast", "lunch"] && result.visits.count == 8)
        precondition(result.meals.allSatisfy { $0.ate && $0.food == .dry &&
            $0.monitoringEnds.timeIntervalSince($0.opens) == 3600 && $0.deadline.timeIntervalSince($0.opens) == 3600 })
        let ids = Set(result.visits.map(\.id))
        precondition(result.meals.flatMap(\.matches).allSatisfy(ids.contains))
        precondition(result.visits.contains { $0.activity == "DRINKING" })
        precondition(result.meals[0].opens == ISO8601DateFormatter().date(from:"2026-12-29T16:00:00Z"))
        precondition(result.cameras.count == 3 && result.selectedCamera == result.cameras.first?.id)
        print("Swift decoded the v2 diary, meal results, visits and selected camera.")
    }
}
