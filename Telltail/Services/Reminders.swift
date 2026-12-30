import Foundation
import UserNotifications

final class Reminders: NSObject, UNUserNotificationCenterDelegate {
    static let shared = Reminders()
    private let center = UNUserNotificationCenter.current()
    private override init() {
        super.init()
        center.delegate = self
    }

    func authorize() async throws -> Bool {
        try await center.requestAuthorization(options: [.alert, .sound])
    }

    @MainActor func refresh(_ diary: Diary) async throws {
        let existing = await center.pendingNotificationRequests()
        let desired = diary.pendingChecks(now: .now)
        let ids = Set(desired.map(\.id))
        try Task.checkCancellation()
        let obsolete = existing.map(\.identifier).filter { $0.hasPrefix("telltail.") && !ids.contains($0) }
        center.removePendingNotificationRequests(withIdentifiers: obsolete)
        guard diary.alertsEnabled else { return }
        let settings = await center.notificationSettings()
        if settings.authorizationStatus == .denied { throw ReminderError.denied }
        for meal in desired {
            try Task.checkCancellation()
            let components = diary.schedule.calendar.dateComponents(
                [.timeZone, .year, .month, .day, .hour, .minute, .second], from: meal.deadline)
            if let request = existing.first(where: { $0.identifier == meal.id }),
               let trigger = request.trigger as? UNCalendarNotificationTrigger,
               trigger.dateComponents == components, request.content.body == meal.reminder { continue }
            let content = UNMutableNotificationContent()
            content.title = "Check Tuanzi’s \(meal.meal.rawValue.lowercased())"
            content.body = meal.reminder
            content.sound = .default
            let trigger = UNCalendarNotificationTrigger(dateMatching: components, repeats: false)
            try await center.add(UNNotificationRequest(identifier: meal.id, content: content, trigger: trigger))
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

    enum ReminderError: LocalizedError {
        case denied
        var errorDescription: String? { "Allow Telltail notifications in system settings to receive meal reminders." }
    }
}
