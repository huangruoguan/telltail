import Foundation

enum Meal: String, CaseIterable, Codable, Identifiable {
    case breakfast = "Breakfast", lunch = "Lunch", dinner = "Dinner"
    var id: String { rawValue }
    var food: Activity { self == .dinner ? .wet : .dry }
}

struct Schedule: Codable, Equatable {
    var timeZone = TimeZone.current
    var breakfast = 8 * 60
    var lunch = 13 * 60
    var dinner = 18 * 60
    var dinnerEnd = 19 * 60
    var grace = 60
    var calendar: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = timeZone
        return c
    }
    var valid: Bool {
        breakfast + grace < lunch && lunch + grace < dinner && dinner <= dinnerEnd && dinnerEnd + grace < 1440
    }
    func time(_ minutes: Int, day: Date) -> Date {
        calendar.date(bySettingHour: minutes / 60, minute: minutes % 60, second: 0, of: day)!
    }
    func clock(_ date: Date, seconds: Bool = false) -> String {
        let formatter = DateFormatter()
        formatter.timeZone = timeZone
        formatter.dateFormat = seconds ? "h:mm:ss a" : "h:mm a"
        return formatter.string(from: date)
    }
}

struct MealCheck: Identifiable {
    enum Status { case upcoming, open, likely, confirmed, unverified, noVideo }
    let meal: Meal
    let start: Date
    let deadline: Date
    let status: Status
    let matches: [Visit]
    var observed: Bool { status == .likely || status == .confirmed }
    var id: String { "telltail.\(meal.rawValue).\(Int(start.timeIntervalSince1970))" }
    var reminder: String {
        let context = meal == .dinner ? "canned food" : "dry food"
        return "No \(context) visit was logged for \(meal.rawValue.lowercased()). Check Tuanzi or review Ring footage. A recording may be missing."
    }
}

extension Diary {
    func checks(on day: Date, now: Date) -> [MealCheck] {
        let served = dinnersServed.first { schedule.calendar.isDate($0, inSameDayAs: day) }
        let allVisits = visits
        return Meal.allCases.map { meal in
            let start = switch meal {
            case .breakfast: schedule.time(schedule.breakfast, day: day)
            case .lunch: schedule.time(schedule.lunch, day: day)
            case .dinner: served ?? schedule.time(schedule.dinner, day: day)
            }
            let latest = meal == .dinner && served == nil ? schedule.time(schedule.dinnerEnd, day: day) : start
            let deadline = latest.addingTimeInterval(Double(schedule.grace) * 60)
            var confirmed = false
            let matches = allVisits.filter { visit in
                guard visit.cameraID == Camera.feeding.id else { return false }
                let observed = visit.observations.filter {
                    $0.counts && $0.activity == meal.food && $0.start <= min(now, deadline)
                        && ($0.start >= start || $0.end > start)
                }
                if observed.contains(where: { $0.confidence == .confirmed }) { confirmed = true }
                return !observed.isEmpty
            }
            let covered = recordings.contains {
                $0.cameraID == Camera.feeding.id && $0.recordedAt <= deadline && $0.end > start
            }
            let status: MealCheck.Status
            if confirmed { status = .confirmed }
            else if !matches.isEmpty { status = .likely }
            else if now < start { status = .upcoming }
            else if now < deadline { status = .open }
            else { status = covered ? .unverified : .noVideo }
            return MealCheck(meal: meal, start: start, deadline: deadline, status: status, matches: matches)
        }
    }

    // The phone can deliver these one-shot requests even when the app is suspended.
    func pendingChecks(now: Date, days: Int = 20) -> [MealCheck] {
        guard alertsEnabled else { return [] }
        return (0..<days).flatMap { offset in
            let day = schedule.calendar.date(byAdding: .day, value: offset, to: now)!
            return checks(on: day, now: now).filter { !$0.observed && $0.deadline > now }
        }
    }
}
