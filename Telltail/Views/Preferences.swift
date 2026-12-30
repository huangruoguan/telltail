import SwiftUI

struct DayPicker: View {
    @EnvironmentObject var store: DiaryStore
    @Environment(\.dismiss) var dismiss
    var body: some View {
        SheetBody(title:"Choose a day") {
            DatePicker("Day",selection:$store.selectedDay,in:...Date.now,displayedComponents:.date)
                .datePickerStyle(.graphical)
            ActionButton(title:"View day",symbol:"calendar") { dismiss() }
        }
    }
}

struct LogView: View {
    @EnvironmentObject var store: DiaryStore
    @Environment(\.dismiss) var dismiss
    var serve: Bool
    var initial = Activity.dry
    var suggested: Date?
    @State private var date = Date()
    @State private var activity = Activity.dry
    var body: some View {
        SheetBody(title:serve ? "Dinner served" : "Log a visit") {
            if !serve {
                Picker("Activity",selection:$activity) {
                    ForEach(Activity.allCases,id:\.self) { a in Text(a.title).tag(a) }
                }.pickerStyle(.menu).padding().surface()
            }
            DatePicker(serve ? "Served at" : "Seen at",selection:$date,in:...Date.now).padding().surface()
            if serve {
                Text("This starts the dinner window. Serving food or refilling water doesn’t count as eating.")
            }
            ActionButton(title:"Save",symbol:"checkmark") {
                let day = store.calendar
                if store.change({ diary in
                    if serve {
                        diary.dinnersServed.removeAll { day.isDate($0,inSameDayAs:date) }
                        diary.dinnersServed.append(date)
                    } else { diary.manualVisits.append(.manual(activity,at:date)) }
                }) {
                    store.selectedDay = date
                    dismiss()
                }
            }
        }.onAppear {
            activity = initial
            date = min(suggested ?? store.selectedDay, Date())
        }
    }
}

struct MealDetail: View {
    @EnvironmentObject var store: DiaryStore
    let meal: Meal
    @State private var log: Panel?
    var body: some View {
        let date = store.selectedDay, schedule = store.schedule
        let served = store.diary.dinnersServed.first { store.calendar.isDate($0, inSameDayAs:date) }
        SheetBody(title:meal.rawValue) {
            if let check = store.diary.checks(on:date,now:store.now).first(where:{ $0.meal == meal }) {
                HStack {
                    MealIcon(meal:meal)
                    Text(meal.food.title).font(.journal(18))
                    Spacer()
                    StatusTag(status:check.status)
                }
                Text("Meal window · \(schedule.clock(check.start)) – \(schedule.clock(check.deadline))")
                if check.matches.isEmpty {
                    Text(check.status == .noVideo ? "There’s no footage for this window. Tuanzi may still have eaten." :
                        "No eating recorded in this window. Water visits, refills and brief bowl checks don’t count.")
                        .foregroundStyle(Color.mutedInk)
                }
                ForEach(check.matches) { visit in
                    Button { log = .visit(visit.id) } label: { VisitRow(visit:visit) }
                }
                if meal == .dinner {
                    ActionButton(title:served == nil ? "Log serving time" : "Change serving time",symbol:"clock") { log = .serve }
                    if served != nil {
                        Button("Use usual dinner window") {
                            store.change { $0.dinnersServed.removeAll { schedule.calendar.isDate($0,inSameDayAs:date) } }
                        }
                    }
                }
                if check.start <= store.now {
                    ActionButton(title:"Log what I saw",symbol:"plus") { log = .log }
                }
            }
        }.sheet(item:$log) { item in
            switch item {
            case .visit(let id): VisitDetail(id:id)
            case .serve: LogView(serve:true,suggested:served ?? min(schedule.time(schedule.dinner,day:date),store.now))
            default:
                let start = store.diary.checks(on:date,now:store.now).first { $0.meal == meal }?.start
                LogView(serve:false,initial:meal.food,suggested:start)
            }
        }
    }
}

struct SettingsView: View {
    @EnvironmentObject var store: DiaryStore
    @Binding var panel: Panel?
    var body: some View {
        Text("Settings").font(.journal(28))
        VStack(alignment:.leading,spacing:13) {
            Toggle(isOn:Binding(get:{store.diary.alertsEnabled},set:{ on in Task { await store.setAlerts(on) } })) {
                Text("Meal reminders").font(.journal(17))
            }.toggleStyle(.switch).tint(Color.journalAccent)
            Text("Get a reminder if no likely or confirmed eating is logged by the deadline. Open Telltail every 20 days to renew reminders.")
                .font(.round(14)).foregroundStyle(Color.mutedInk)
            Divider()
            Button { panel = .schedule } label: {
                HStack {
                    Label("Times and grace period",systemImage:"clock")
                    Spacer()
                    Image(systemName:"chevron.right")
                }.foregroundStyle(Color.journalAccent)
            }
        }.padding(16).surface()
        VStack(alignment:.leading,spacing:12) {
            Label("Feeding area",systemImage:"video.fill").font(.journal(18))
            Text("Ring · Imported recordings").font(.round(15,.semibold)).foregroundStyle(Color.journalAccent)
            Text("Import Ring motion clips for analysis. Telltail doesn’t have a live connection to your camera.")
            Divider()
            ForEach(Array([Station.water,.wet,.dry].enumerated()),id:\.offset) { i,station in
                HStack {
                    Text(["Nearest","Middle","Farthest"][i]).foregroundStyle(Color.mutedInk)
                    Spacer()
                    Text(station.title).font(.round(15,.semibold))
                }
            }
            Text("This profile is calibrated for Tuanzi’s current camera angle. A moved camera may need recalibration.")
                .font(.round(14)).foregroundStyle(Color.mutedInk)
        }.padding(16).surface()
        VStack(alignment:.leading,spacing:8) {
            Label("On this device",systemImage:"lock.fill").font(.journal(17))
            Text("Video and audio are analyzed locally. Delete saved copies from Diary → Recordings. A likely visit describes behavior. The camera can’t measure how much Tuanzi ate.")
                .font(.round(14)).foregroundStyle(Color.mutedInk)
        }.padding(16).surface()
    }
}

struct ScheduleEditor: View {
    @EnvironmentObject var store: DiaryStore
    @Environment(\.dismiss) var dismiss
    @State private var draft = Schedule()
    var body: some View {
        SheetBody(title:"Meal schedule") {
            VStack(spacing:12) {
                time("Breakfast",\Schedule.breakfast)
                time("Lunch",\Schedule.lunch)
                Divider()
                time("Dinner from",\Schedule.dinner)
                time("Dinner until",\Schedule.dinnerEnd)
            }.padding().surface()
            Picker("Grace period",selection:$draft.grace) {
                ForEach([15,30,45,60,90,120],id:\.self) { minutes in
                    Text("\(minutes) min").tag(minutes)
                }
            }.pickerStyle(.menu).padding().surface()
            Text("Times use \(draft.timeZone.identifier). Changes apply to the diary and future reminders. Dinner’s grace period begins at the end of the serving window or when you log serving.")
                .font(.round(14)).foregroundStyle(Color.mutedInk)
            if draft.valid {
                ActionButton(title:"Save schedule",symbol:"checkmark") {
                    if store.change({$0.schedule = draft}) { dismiss() }
                }
            } else {
                Text("Keep the three meal windows in order and leave room for the grace period before the next meal and midnight.").foregroundStyle(Color.caution)
            }
        }.onAppear { draft = store.schedule }
    }
    private func time(_ title: String,_ key: WritableKeyPath<Schedule,Int>) -> some View {
        DatePicker(title,selection:Binding(get: {
            draft.time(draft[keyPath:key],day:Date())
        },set: { value in
            let c = draft.calendar
            draft[keyPath:key] = c.component(.hour,from:value) * 60 + c.component(.minute,from:value)
        }),displayedComponents:.hourAndMinute)
    }
}
