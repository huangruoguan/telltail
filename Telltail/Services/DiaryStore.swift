import Foundation
import Combine

struct DiaryFiles {
    let root: URL
    init(root: URL = URL.applicationSupportDirectory.appending(path: "Telltail", directoryHint: .isDirectory)) {
        self.root = root
    }
    var file: URL { root.appending(path: "Diary.json") }
    func video(_ id: String) -> URL { root.appending(path: id + ".mp4") }

    func load() throws -> Diary {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        #if os(iOS)
        var directory = root
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try directory.setResourceValues(flags)
        #endif
        guard FileManager.default.fileExists(atPath: file.path) else { return Diary() }
        return try JSONDecoder().decode(Diary.self, from: Data(contentsOf: file))
    }

    func save(_ diary: Diary) throws {
        try JSONEncoder().encode(diary).write(to: file, options: .atomic)
    }
}

@MainActor final class DiaryStore: ObservableObject {
    @Published private(set) var diary = Diary()
    @Published var message: String?
    @Published var selectedDay = Date()
    @Published var now = Date()
    private let files: DiaryFiles
    private var reminders: Task<Void, Never>?
    private var loaded = false
    var calendar: Calendar { diary.schedule.calendar }
    var schedule: Schedule { diary.schedule }

    init(files: DiaryFiles = DiaryFiles()) {
        self.files = files
        do {
            diary = try files.load()
            loaded = true
        } catch {
            message = "Couldn’t open the diary. Existing data will be preserved. " + error.localizedDescription
        }
    }

    func video(_ recording: Recording) -> URL { files.video(recording.id) }

    func refresh() {
        let today = calendar.isDate(now, inSameDayAs: selectedDay)
        now = Date()
        if today { selectedDay = now }
        guard loaded else { return }
        reminders?.cancel()
        reminders = Task {
            do { try await Reminders.shared.refresh(diary) }
            catch is CancellationError {}
            catch { message = error.localizedDescription }
        }
    }

    @discardableResult
    func change(_ edit: (inout Diary) -> Void) -> Bool {
        var copy = diary
        edit(&copy)
        do {
            try persist(copy)
            return true
        } catch { message = error.localizedDescription; return false }
    }

    private func persist(_ copy: Diary) throws {
        guard loaded else { throw CocoaError(.fileReadCorruptFile) }
        try files.save(copy)
        diary = copy
        refresh()
    }

    func setAlerts(_ on: Bool) async {
        do {
            if on {
                guard try await Reminders.shared.authorize() else { throw Reminders.ReminderError.denied }
            }
            change { $0.alertsEnabled = on }
        } catch { message = error.localizedDescription }
    }

    func importClip(_ url: URL, at date: Date, progress: @escaping @Sendable (Double) -> Void) async throws -> Recording {
        let result = try await ClipAnalyzer().analyze(url, start: date,
            excluding: Set(diary.recordings.map(\.id)), progress: progress)
        try Task.checkCancellation()
        guard !diary.recordings.contains(where: { $0.id == result.id }) else { throw ClipError.duplicate }
        let destination = video(result)
        if !FileManager.default.fileExists(atPath: destination.path) {
            try FileManager.default.copyItem(at: url, to: destination)
        }
        var copy = diary
        copy.recordings.append(result)
        do { try persist(copy) }
        catch { try? FileManager.default.removeItem(at: destination); throw error }
        selectedDay = date
        return result
    }

    func delete(_ recording: Recording) {
        if change({ $0.recordings.removeAll { $0.id == recording.id } }) {
            do { try FileManager.default.removeItem(at: video(recording)) }
            catch { message = "The entry was deleted but the local video could not be removed. " + error.localizedDescription }
        }
    }
}
