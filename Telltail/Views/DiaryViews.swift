import SwiftUI
import AVKit

struct SheetBody<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    @ViewBuilder let content: () -> Content
    var body: some View {
        VStack(spacing:0) {
            HStack {
                Text(title).font(.journal(23))
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName:"xmark").font(.round(14,.bold)).frame(width:34,height:34).background(.white,in:Circle())
                }.accessibilityLabel("Close")
            }.padding(20)
            ScrollView {
                VStack(alignment:.leading,spacing:16) { content() }
                    .frame(maxWidth:.infinity,alignment:.leading).padding(.horizontal,20).padding(.bottom,24)
            }
        }.foregroundStyle(Color.ink).font(.round(16)).background(NotebookPaper().ignoresSafeArea())
            .buttonStyle(.plain).tint(Color.journalAccent).preferredColorScheme(.light)
    }
}

struct ActionButton: View {
    var title: String
    var symbol: String
    var action: () -> Void
    var body: some View {
        Button(action:action) {
            Label(title,systemImage:symbol).font(.round(16,.bold)).frame(maxWidth:.infinity,minHeight:50)
                .foregroundStyle(.white).background(Color.journalAccent,in:RoundedRectangle(cornerRadius:16))
        }
    }
}

struct VisitRow: View {
    @EnvironmentObject var store: DiaryStore
    let visit: Visit
    var body: some View {
        HStack(alignment:.top,spacing:12) {
            let activity = visit.primary.activity
            Image(systemName:activity.isFood ? "fork.knife" : (activity == .water ? "drop.fill" : "pawprint.fill"))
                .font(.system(size:17)).foregroundStyle(activity == .water ? Color.blue : .spruce)
                .frame(width:36,height:36).background(activity == .water ? Color.blue.opacity(0.10) : Color.mint,in:Circle())
            VStack(alignment:.leading,spacing:6) {
                HStack {
                    Text(activity.title).font(.round(16,.bold))
                    Spacer()
                    Text(store.schedule.clock(visit.start)).font(.round(13)).foregroundStyle(Color.mutedInk)
                }
                Text(visit.description).font(.round(15)).lineSpacing(2).foregroundStyle(Color.mutedInk)
                    .fixedSize(horizontal:false,vertical:true)
            }
        }.padding(14).surface()
    }
}

struct JournalView: View {
    @EnvironmentObject var store: DiaryStore
    @Binding var panel: Panel?
    @Binding var filter: Activity?
    @State private var showClips = false

    var body: some View {
        HStack {
            Text("Diary").font(.journal(28))
            Spacer()
            if !showClips {
                Menu {
                    Button("All visits") { filter = nil }
                    ForEach(Activity.allCases,id:\.self) { a in Button(a.title) { filter = a } }
                } label: { Label(filter?.title ?? "All visits",systemImage:"line.3.horizontal.decrease.circle") }
            }
        }
        Picker("Diary section",selection:$showClips) {
            Text("Visits").tag(false)
            Text("Recordings").tag(true)
        }.pickerStyle(.segmented)
        if showClips {
            if store.diary.recordings.isEmpty { Text("Imported Ring recordings will appear here.").foregroundStyle(Color.mutedInk) }
            ForEach(store.diary.recordings.sorted { $0.recordedAt > $1.recordedAt }) { recording in
                Button { panel = .recording(recording.id) } label: {
                    HStack(spacing:12) {
                        Image(systemName:"play.circle.fill").font(.title).foregroundStyle(Color.journalAccent)
                        VStack(alignment:.leading,spacing:4) {
                            Text(recording.recordedAt,format:.dateTime.month().day().year().hour().minute()).font(.round(16,.bold))
                            Text("\(durationText(recording.seconds)) · \(recording.visits.count) visits").foregroundStyle(Color.mutedInk)
                        }
                        Spacer()
                        Image(systemName:"chevron.right").font(.caption)
                    }.padding().surface()
                }
            }
        } else {
            let items = store.diary.visits.filter { v in filter == nil || v.observations.contains { $0.activity == filter } }
            let days = Dictionary(grouping:items) { store.calendar.startOfDay(for:$0.start) }
            if days.isEmpty {
                Text(filter == nil ? "Add a Ring clip or log a visit to start Tuanzi’s diary." : "No visits match this activity.")
                    .foregroundStyle(Color.mutedInk)
            }
            ForEach(days.keys.sorted(by:>),id:\.self) { day in
                Text(day,format:.dateTime.weekday(.wide).month().day().year()).font(.journal(17))
                ForEach(days[day] ?? []) { visit in
                    Button { panel = .visit(visit.id) } label: { VisitRow(visit:visit) }
                }
            }
        }
    }
}

struct Playback: View {
    var url: URL
    var offset: TimeInterval
    @State private var player: AVPlayer?
    var body: some View {
        VideoPlayer(player:player).aspectRatio(16/9,contentMode:.fit).clipShape(RoundedRectangle(cornerRadius:14))
            .onAppear {
                let p = AVPlayer(url:url)
                p.seek(to:CMTime(seconds:max(0,offset),preferredTimescale:600))
                player = p
            }
            .onDisappear { player?.pause(); player = nil }
    }
}

struct VisitDetail: View {
    @EnvironmentObject var store: DiaryStore
    @Environment(\.dismiss) var dismiss
    let id: UUID
    @State private var removing = false
    var body: some View {
        SheetBody(title:"Visit details") {
            if let visit = store.diary.visits.first(where:{ $0.id == id }) {
                Text(visit.start,format:.dateTime.month().day().year().hour().minute().second()).foregroundStyle(Color.mutedInk)
                if let clip = store.diary.recording(for:id) {
                    Playback(url:store.video(clip),offset:visit.start.timeIntervalSince(clip.recordedAt) - 1)
                }
                Text(visit.description).font(.round(19,.semibold)).fixedSize(horizontal:false,vertical:true)
                if visit.touchesStart || visit.touchesEnd {
                    Text("The recording cuts through this visit. Times describe only the visible part.")
                        .font(.round(14)).foregroundStyle(Color.mutedInk)
                }
                ForEach(visit.observations) { item in
                    VStack(alignment:.leading,spacing:10) {
                        HStack {
                            Text(store.schedule.clock(item.start,seconds:true)).font(.round(14,.semibold))
                            Spacer()
                            Text(item.confidence.rawValue.capitalized).font(.round(13,.bold)).foregroundStyle(Color.spruce)
                        }
                        Text(item.activity.title).font(.journal(18))
                        Text(item.evidence).font(.round(14)).foregroundStyle(Color.mutedInk)
                        Menu {
                            ForEach(Activity.allCases,id:\.self) { activity in
                                Button(activity.title) {
                                    var changed = visit
                                    if let i = changed.observations.firstIndex(where:{ $0.id == item.id }) {
                                        changed.observations[i] = .manual(activity,at:item.start,seconds:item.duration)
                                        store.change { $0.replace(id,with:changed) }
                                    }
                                }
                            }
                        } label: { Label("Confirm or correct",systemImage:"pencil").foregroundStyle(Color.journalAccent) }
                    }.padding(16).surface()
                }
                Button("Delete visit",role:.destructive) { removing = true }.foregroundStyle(.red)
                    .confirmationDialog("Delete this visit? The source clip will stay in Diary.",isPresented:$removing,titleVisibility:.visible) {
                        Button("Delete visit",role:.destructive) { if store.change({$0.replace(id,with:nil)}) { dismiss() } }
                    }
            }
        }
    }
}

struct RecordingDetail: View {
    @EnvironmentObject var store: DiaryStore
    @Environment(\.dismiss) var dismiss
    let id: String
    @State private var removing = false
    @State private var detail: Visit?
    var body: some View {
        SheetBody(title:"Ring recording") {
            if let clip = store.diary.recordings.first(where:{ $0.id == id }) {
                Text(clip.recordedAt,format:.dateTime.month().day().year().hour().minute().second())
                Playback(url:store.video(clip),offset:0)
                if clip.visits.isEmpty { Text("No cat detected. Check the video for a missed visit.") }
                ForEach(clip.visits) { v in
                    Button { detail = v } label: { VisitRow(visit:v) }
                }
                Button("Delete recording and visits",role:.destructive) { removing = true }.foregroundStyle(.red)
                    .confirmationDialog("Delete the local copy and its visits?",isPresented:$removing,titleVisibility:.visible) {
                        Button("Delete",role:.destructive) { store.delete(clip); dismiss() }
                    }
            }
        }.sheet(item:$detail) { VisitDetail(id:$0.id) }
    }
}
