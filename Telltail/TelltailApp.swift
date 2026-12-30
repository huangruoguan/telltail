import SwiftUI

@main struct TelltailApp: App {
    @StateObject private var store = DiaryStore()
    var body: some Scene {
        WindowGroup {
            RootView().environmentObject(store)
            #if os(macOS)
                .frame(minWidth:390,idealWidth:430,maxWidth:540,minHeight:630,idealHeight:850)
            #endif
        }
        #if os(macOS)
        .windowResizability(.contentSize)
        #endif
    }
}
