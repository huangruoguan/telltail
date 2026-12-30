import SwiftUI
import PhotosUI
import UniformTypeIdentifiers

private struct ClipFile: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType:.movie) { file in
            try stage(file.file)
        }
    }
    static func stage(_ url: URL) throws -> Self {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let directory = URL.temporaryDirectory.appending(path:"telltail-" + UUID().uuidString)
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true)
        let copy = directory.appending(path:url.lastPathComponent)
        try FileManager.default.copyItem(at:url,to:copy)
        return Self(url:copy)
    }
    func discard() {
        let directory = url.deletingLastPathComponent()
        if directory.lastPathComponent.hasPrefix("telltail-") { try? FileManager.default.removeItem(at:directory) }
    }
}

private struct Staged: Identifiable {
    var id = UUID()
    var file: ClipFile
    var date: Date
    var missingDate: Bool
    var result: String?
}

struct ImportView: View {
    @EnvironmentObject var store: DiaryStore
    @Environment(\.dismiss) var dismiss
    var completed: () -> Void
    @State private var showFiles = false
    @State private var selection: [PhotosPickerItem] = []
    @State private var clips: [Staged] = []
    @State private var problem: String?
    @State private var progress = 0.0
    @State private var busy: String?
    @State private var finished = false
    @State private var operation: Task<Void,Never>?

    var body: some View {
        SheetBody(title:finished ? "Import results" : "Add Ring clips") {
            if clips.isEmpty && busy == nil {
                Text("Choose recordings from the feeding camera. Telltail analyzes them here and saves a private copy for playback.")
                Button { showFiles = true } label: { choice("Files","folder.fill") }
                PhotosPicker(selection:$selection,matching:.videos,preferredItemEncoding:.current) {
                    choice("Photos","photo.on.rectangle")
                }
                Text("In Ring, open History and download the motion clips. Original Ring filenames help recover the time they were recorded.")
                    .font(.round(14)).foregroundStyle(Color.mutedInk)
            } else if !finished && busy == nil {
                Text("Check when each recording began. Download and capture times can differ.").foregroundStyle(Color.mutedInk)
                ActionButton(title:"Analyze \(clips.count) clip\(clips.count == 1 ? "" : "s")",symbol:"waveform") {
                    operation = Task { await analyze() }
                }.disabled(clips.contains { $0.date > Date() })
                if clips.contains(where:{ $0.date > Date() }) { Text("Recording times must be in the past.").foregroundStyle(Color.caution) }
            }
            if let busy {
                Text(busy).font(.round(17,.bold))
                ProgressView(value:progress).tint(Color.journalAccent)
                Text("Keep Telltail open until analysis finishes.").font(.round(14))
                    .foregroundStyle(Color.mutedInk)
            }
            if finished { ActionButton(title:"Done",symbol:"checkmark") { completed(); dismiss() } }
            if let problem { Text(problem).foregroundStyle(Color.caution) }
            ForEach($clips) { $item in
                VStack(alignment:.leading,spacing:10) {
                    Text(item.file.url.lastPathComponent).lineLimit(1).truncationMode(.middle).font(.round(14,.semibold))
                    if let result = item.result {
                        Text(result).font(.round(15)).fixedSize(horizontal:false,vertical:true)
                    } else if busy == nil {
                        if item.missingDate { Text("No timestamp found. Set the start time.").foregroundStyle(Color.caution).font(.round(14)) }
                        DatePicker("Recorded",selection:$item.date).labelsHidden()
                    }
                }.frame(maxWidth:.infinity,alignment:.leading).padding(16).surface()
            }
        }
        .fileImporter(isPresented:$showFiles,allowedContentTypes:[.movie],allowsMultipleSelection:true) { result in
            operation = Task {
                busy = "Preparing recordings…"
                defer { busy = nil }
                do {
                    for url in try result.get() {
                        let file = try await Task.detached { try ClipFile.stage(url) }.value
                        await append(file)
                    }
                } catch { problem = error.localizedDescription }
            }
        }
        .onChange(of:selection) { _,items in
            operation = Task {
                busy = "Loading from Photos…"
                defer { busy = nil }
                for item in items {
                    do {
                        guard let file = try await item.loadTransferable(type:ClipFile.self) else { throw ClipError.invalidVideo }
                        await append(file)
                    } catch { problem = error.localizedDescription }
                }
            }
        }
        .onDisappear { operation?.cancel(); clips.forEach { $0.file.discard() } }
    }

    private func choice(_ title: String,_ system: String) -> some View {
        HStack {
            Label(title,systemImage:system).font(.round(17,.bold))
            Spacer()
            Image(systemName:"chevron.right")
        }.padding(18).surface()
    }

    @MainActor private func append(_ file: ClipFile) async {
        let date = await RingExport.suggestedDate(file.url, zone:store.schedule.timeZone)
        guard !Task.isCancelled else { file.discard(); return }
        clips.append(Staged(file:file,date:date ?? min(store.selectedDay,Date()),missingDate:date == nil))
    }
    @MainActor private func analyze() async {
        for i in clips.indices {
            guard !Task.isCancelled else { return }
            busy = "Analyzing clip \(i+1) of \(clips.count)"
            progress = 0
            do {
                let clip = try await store.importClip(clips[i].file.url,at:clips[i].date) { fraction in
                    Task { @MainActor in progress = fraction }
                }
                clips[i].result = clip.visits.isEmpty ? "No cat detected. Saved for review." :
                    clip.visits.map(\.description).joined(separator:"\n")
            } catch { clips[i].result = error.localizedDescription }
        }
        busy = nil
        finished = true
    }
}
