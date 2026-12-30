import SwiftUI
import Combine

enum Screen: String, CaseIterable {
    case overview = "Overview", diary = "Diary", settings = "Settings"
    var symbol: String {
        switch self {
        case .overview: "house.fill"
        case .diary: "book.closed.fill"
        case .settings: "gearshape.fill"
        }
    }
}

enum Panel: Identifiable {
    case date, add, schedule, log, serve, visit(UUID), recording(String), meal(Meal)
    var id: String { String(describing: self) }
}

struct RootView: View {
    @EnvironmentObject var store: DiaryStore
    @Environment(\.scenePhase) var phase
    @State private var screen = Screen.overview
    @State private var panel: Panel?
    @State private var filter: Activity?
    private let minute = Timer.publish(every: 30, on: .main, in: .common).autoconnect()

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                TelltailWordmark()
                Spacer()
                Button { panel = .add } label: {
                    Label("Add clip", systemImage: "plus").font(.round(15,.bold))
                        .padding(.horizontal,16).frame(height: 40).background(Color.journalAccent,in: Capsule()).foregroundStyle(.white)
                }
            }.padding(.horizontal,20).padding(.vertical,10)
            PageScroll {
                VStack(alignment: .leading, spacing: 18) {
                    switch screen {
                    case .overview: Overview(panel: $panel)
                    case .diary: JournalView(panel: $panel, filter: $filter)
                    case .settings: SettingsView(panel: $panel)
                    }
                }.frame(maxWidth:.infinity, alignment:.leading)
                    .padding(.horizontal,20).padding(.top,8).padding(.bottom,24)
            }.id(screen)
            HStack(spacing:0) {
                ForEach(Screen.allCases, id: \.self) { tab in
                    Button { screen = tab } label: {
                        VStack(spacing:4) {
                            Image(systemName:tab.symbol).font(.system(size:19))
                            Text(tab.rawValue).font(.round(12,.bold))
                        }.frame(maxWidth:.infinity).frame(height:62)
                            .foregroundStyle(tab == screen ? Color.journalAccent : Color.mutedInk.opacity(0.82))
                            .contentShape(Rectangle())
                    }.accessibilityAddTraits(tab == screen ? .isSelected : [])
                }
            }.background(NotebookPaper()).overlay(alignment:.top) { Divider() }
        }
        .foregroundStyle(Color.ink).font(.round(16)).buttonStyle(.plain)
        .background(NotebookPaper().ignoresSafeArea())
        .sheet(item:$panel) { destination in
            Group {
                switch destination {
                case .add: ImportView { screen = .overview }
                case .date: DayPicker()
                case .schedule: ScheduleEditor()
                case .log: LogView(serve:false)
                case .serve: LogView(serve:true)
                case .visit(let id): VisitDetail(id:id)
                case .recording(let id): RecordingDetail(id:id)
                case .meal(let meal): MealDetail(meal:meal)
                }
            }
            #if os(macOS)
            .frame(width:440,height:640)
            #endif
        }
        .alert("Telltail", isPresented: Binding(get: { store.message != nil }, set: { if !$0 { store.message = nil } })) {
            Button("OK") { store.message = nil }
        } message: { Text(store.message ?? "") }
        .onReceive(minute) { _ in
            if store.calendar.isDate(store.now, inSameDayAs:.now) { store.now = .now } else { store.refresh() }
        }
        .onChange(of:phase,initial:true) { _,new in if new == .active { store.refresh() } }
        .environment(\.timeZone,store.schedule.timeZone)
        .preferredColorScheme(.light)
    }
}

struct Overview: View {
    @EnvironmentObject var store: DiaryStore
    @Binding var panel: Panel?
    var today: Bool { store.calendar.isDate(store.selectedDay, inSameDayAs:store.now) }
    var day: String {
        let f = DateFormatter()
        f.timeZone = store.schedule.timeZone
        f.dateFormat = today ? "MMM d" : "EEE, MMM d"
        return f.string(from:store.selectedDay)
    }
    var body: some View {
        let diary = store.diary, date = store.selectedDay
        let checks = diary.checks(on:date, now:store.now)
        let visits = diary.visits.filter { store.calendar.isDate($0.start,inSameDayAs:date) }
        let clips = diary.recordings.filter { store.calendar.isDate($0.recordedAt,inSameDayAs:date) }
        HStack(spacing:4) {
            Button { panel = .date } label: {
                HStack(spacing:7) {
                    if today { Text("Today").font(.journal(26)) }
                    Text(day).font(.journal(today ? 18 : 23,today ? .medium : .bold))
                        .foregroundStyle(today ? Color.mutedInk : .ink)
                    Image(systemName:"chevron.down").font(.round(12,.bold))
                }.lineLimit(1).minimumScaleFactor(0.8)
            }
            Spacer()
            dayButton(-1)
            dayButton(1).disabled(today).opacity(today ? 0.36 : 1)
        }
        SummaryCard(count:checks.filter(\.observed).count,
                    drinks:visits.filter { $0.observations.contains { $0.activity == .water } }.count)
        VStack(alignment:.leading,spacing:10) {
            HStack {
                Text("Meal schedule").font(.journal(20))
                Spacer()
                Button { panel = .schedule } label: {
                    Label("Edit",systemImage:"slider.horizontal.3").font(.round(14,.semibold)).foregroundStyle(Color.journalAccent)
                }
            }
            VStack(spacing:0) {
                ForEach(checks) { check in
                    Button { panel = .meal(check.meal) } label: { MealRow(check:check) }
                    if check.meal != .dinner { Divider().padding(.leading,68) }
                }
            }.surface()
        }
        VStack(alignment:.leading,spacing:10) {
            HStack {
                Text("Visits").font(.journal(20))
                Spacer()
                Button { panel = .log } label: {
                    Label("Log visit",systemImage:"plus").font(.round(14,.semibold)).foregroundStyle(Color.journalAccent)
                }
            }
            if visits.isEmpty {
                Button { panel = .add } label: {
                    HStack(spacing:12) {
                        Image(systemName:"video.badge.plus").font(.system(size:23)).foregroundStyle(Color.journalAccent)
                        VStack(alignment:.leading,spacing:4) {
                            Text(clips.isEmpty ? "Add a Ring recording" : "No visits detected").font(.round(16,.bold))
                            Text(clips.isEmpty ? "Import a clip to see Tuanzi’s visits here." : "Review the footage in Diary or add another clip.")
                                .font(.round(14)).foregroundStyle(Color.mutedInk).fixedSize(horizontal:false,vertical:true)
                        }
                        Spacer()
                        Image(systemName:"chevron.right").font(.caption)
                    }.padding(16).surface()
                }
            } else {
                ForEach(visits) { visit in
                    Button { panel = .visit(visit.id) } label: { VisitRow(visit:visit) }
                }
            }
        }
    }
    func dayButton(_ step: Int) -> some View {
        Button {
            store.selectedDay = store.calendar.date(byAdding:.day,value:step,to:store.selectedDay)!
        } label: {
            Image(systemName:step > 0 ? "chevron.right" : "chevron.left")
                .font(.round(14,.bold)).frame(width:36,height:36).background(.white,in:Circle())
        }.accessibilityLabel(step > 0 ? "Next day" : "Previous day")
    }
}

struct SummaryCard: View {
    var count: Int
    var drinks: Int
    var body: some View {
        ZStack(alignment:.trailing) {
            LinearGradient(colors: [Color(hex: 0xEFE2CD).opacity(0.68), Color(hex: 0xF7EDDB).opacity(0.46)],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
            GeometryReader { proxy in
                NotebookArt.mealtime.image.resizable().scaledToFit()
                    .hueRotation(.degrees(10)).saturation(0.73).accessibilityHidden(true)
                    .frame(width: proxy.size.width * 0.56, height: 158)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }.padding(.trailing, 4)
            HStack {
                VStack(alignment:.leading,spacing:7) {
                    Text("Tuanzi’s meals").font(.journal(17))
                    HStack(alignment:.firstTextBaseline,spacing:7) {
                        Text("\(count)").font(.journal(42))
                        Text("of 3").font(.journal(22)).foregroundStyle(Color.mutedInk)
                    }
                    HStack(spacing:5) {
                        ForEach(0..<3, id:\.self) { i in
                            Capsule().fill(i < count ? Color.journalAccent : Color.ink.opacity(0.13)).frame(width:35,height:6)
                        }
                    }
                    Label("\(drinks) water visit\(drinks == 1 ? "" : "s")",systemImage:"drop.fill")
                        .font(.round(14,.semibold)).foregroundStyle(Color.mutedInk).padding(.top,4)
                }.padding(.leading,20)
                Spacer()
            }
        }.frame(height:158).clipShape(RoundedRectangle(cornerRadius:20,style:.continuous)).foregroundStyle(Color.ink)
    }
}

struct MealRow: View {
    @EnvironmentObject var store: DiaryStore
    let check: MealCheck
    var body: some View {
        let schedule = store.schedule
        let served = store.diary.dinnersServed.contains { store.calendar.isDate($0,inSameDayAs:check.start) }
        let interval = check.meal == .dinner && !served && schedule.dinnerEnd != schedule.dinner ?
            "–" + schedule.clock(schedule.time(schedule.dinnerEnd,day:check.start)) : ""
        let time = schedule.clock(check.start) + interval
        HStack(spacing:12) {
            MealIcon(meal:check.meal)
            VStack(alignment:.leading,spacing:4) {
                Text(check.meal.rawValue).font(.journal(17))
                Text(time).font(.round(13)).foregroundStyle(Color.mutedInk).lineLimit(1).minimumScaleFactor(0.74)
            }
            Spacer(minLength:0)
            StatusTag(status:check.status)
            Image(systemName:"chevron.right").font(.round(12,.bold)).foregroundStyle(Color.mutedInk.opacity(0.6))
        }.frame(minHeight:68).padding(.horizontal,14).contentShape(Rectangle())
    }
}

struct MealIcon: View {
    let meal: Meal
    var body: some View {
        let (symbol, tint, background): (String,Color,Color) = switch meal {
        case .breakfast: ("sunrise.fill",Color(hex:0xC96028),Color(hex:0xFFE9D8))
        case .lunch: ("sun.max.fill",Color(hex:0xAD7210),Color(hex:0xFFF1C9))
        case .dinner: ("moon.stars.fill",Color(hex:0x6B589E),Color(hex:0xEDE7F9))
        }
        Image(systemName:symbol).font(.system(size:20)).foregroundStyle(tint)
            .frame(width:42,height:42).background(background,in:Circle())
    }
}

struct StatusTag: View {
    let status: MealCheck.Status
    var body: some View {
        let (text, tint, bg): (String,Color,Color) = switch status {
        case .confirmed: ("Confirmed", .spruce, .mint)
        case .likely: ("Likely ate", .spruce, .mint)
        case .unverified: ("Check meal", .caution, Color(hex:0xF6E7CD))
        case .noVideo: ("No footage", .mutedInk, Color.paper)
        case .upcoming: ("Upcoming", .mutedInk, Color.paper)
        case .open: ("Waiting", .caution, Color(hex:0xFFF0D2))
        }
        Text(text).font(.round(12,.bold)).foregroundStyle(tint).lineLimit(1).minimumScaleFactor(0.75)
            .padding(.horizontal,10).padding(.vertical,6).background(bg,in:Capsule())
    }
}

extension View {
    func surface() -> some View {
        background(.white.opacity(0.65),in:RoundedRectangle(cornerRadius:20,style:.continuous))
            .overlay { RoundedRectangle(cornerRadius:20,style:.continuous).stroke(Color.line,lineWidth:0.7) }
    }
}

// ImageRenderer cannot draw a platform scroll view. For local snapshots lay
// the same content out from the top, cropped to the available viewport.
private struct PageScroll<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View {
        #if SNAPSHOT
        GeometryReader { proxy in
            content().fixedSize(horizontal: false, vertical: true)
                .frame(width: proxy.size.width, height: proxy.size.height, alignment: .top).clipped()
        }
        #else
        ScrollView { content() }
        #endif
    }
}
