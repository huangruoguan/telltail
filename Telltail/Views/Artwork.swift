import SwiftUI

extension Color {
    init(hex: Int) {
        self.init(red: Double(hex >> 16 & 255)/255, green: Double(hex >> 8 & 255)/255, blue: Double(hex & 255)/255)
    }
    static let paper = Color(hex: 0xFBF9F0)
    static let journalAccent = Color(hex: 0x80552D)
    static let ink = Color(hex: 0x38322D)
    static let mutedInk = Color(hex: 0x69615A)
    static let spruce = Color(hex: 0x386344)
    static let caution = Color(hex: 0x76551E)
    static let line = Color(hex: 0xE1DFD2)
    static let mint = Color(hex: 0xE3EEDC)
}

extension Font {
    static func round(_ size: CGFloat, _ weight: Weight = .medium) -> Font {
        .system(size: size, weight: weight, design: .rounded)
    }

    static func journal(_ size: CGFloat, _ weight: Weight = .semibold) -> Font {
        .system(size: size, weight: weight, design: .serif)
    }
}

// The command-line renderer runs without an Xcode-compiled asset catalog.
enum NotebookArt: String {
    case portrait = "Portrait", mealtime = "Mealtime", wordmark = "Wordmark", paper = "Paper"

    var image: Image {
        #if SNAPSHOT
        let file = rawValue + (self == .paper ? ".jpg" : ".png")
        let path = "Telltail/Assets.xcassets/\(rawValue).imageset/\(file)"
        guard let source = NSImage(contentsOfFile: path) else { preconditionFailure("Missing \(path)") }
        return Image(nsImage: source)
        #else
        return Image(rawValue)
        #endif
    }
}

struct NotebookPaper: View {
    var body: some View {
        NotebookArt.paper.image.resizable(resizingMode: .tile)
            .saturation(0.46).hueRotation(.degrees(7))
            .background(Color.paper).accessibilityHidden(true)
    }
}

struct NotebookPortrait: View {
    var body: some View {
        NotebookArt.portrait.image.resizable().scaledToFit()
            .hueRotation(.degrees(3)).saturation(0.93).brightness(0.048)
    }
}

struct TelltailWordmark: View {
    var body: some View {
        HStack(spacing: 1) {
            NotebookPortrait().frame(width: 44, height: 44)
            NotebookArt.wordmark.image.resizable().scaledToFit().frame(width: 92)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Telltail")
    }
}
