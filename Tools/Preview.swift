import SwiftUI
import AppKit

@main struct Preview {
    struct Report: Decodable { let recording: Recording }

    @MainActor static func save(_ view: some View, to path: String, scale: CGFloat = 2) throws {
        let renderer = ImageRenderer(content:view)
        renderer.scale = scale
        renderer.isOpaque = true
        guard let image = renderer.cgImage,
              let data = NSBitmapImageRep(cgImage:image).representation(using:.png,properties:[:]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        try data.write(to:URL(fileURLWithPath:path))
    }
    @MainActor static func main() throws {
        let icon = NotebookPortrait()
            .frame(width:512,height:512)
            .background(NotebookArt.paper.image.resizable(resizingMode: .tile))
        try save(icon,to:"Telltail/Assets.xcassets/AppIcon.appiconset/Telltail.png")
        // Refresh the PWA icons without opening the local diary or calibration report.
        if CommandLine.arguments.contains("--icons-only") {
            for size in [180, 192, 512] {
                try save(icon, to: "web/assets/icon-\(size).png", scale: CGFloat(size)/512)
            }
            return
        }
        let root = URL(fileURLWithPath:".build/preview-data")
        let files = DiaryFiles(root:root)
        _ = try files.load()
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        var diary = Diary()
        diary.recordings = try decoder.decode([Report].self, from:Data(contentsOf:URL(fileURLWithPath:"Local/report.json"))).map(\.recording)
        try files.save(diary)
        let store = DiaryStore(files:files)
        store.now = diary.recordings.map(\.end).max()!.addingTimeInterval(7200)
        store.selectedDay = store.now
        let view = RootView().environmentObject(store).frame(width:402,height:860)
        try save(view,to:"Local/Overview.png")
        try save(Overview(panel:.constant(nil)).environmentObject(store).frame(width:362).padding(20)
            .font(.round(16)).foregroundStyle(Color.ink).buttonStyle(.plain)
            .background(Color.paper),to:"Local/Diary.png")
    }
}
