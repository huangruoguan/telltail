import Foundation
import CoreGraphics

@main struct Checks {
    static func main() throws {
        var count = 0
        func check(_ test: @autoclosure () -> Bool, _ label: String) {
            precondition(test(), label)
            count += 1
        }
        var diary = Diary()
        diary.schedule.timeZone = TimeZone(identifier:"America/Los_Angeles")!
        let schedule = diary.schedule
        let date = schedule.calendar.date(from:DateComponents(year:2026,month:12,day:29))!
        func time(_ h: Int, _ m: Int = 0) -> Date { schedule.time(h * 60 + m,day:date) }
        func meals(_ now: Date) -> [MealCheck] { diary.checks(on:date,now:now) }
        check(schedule.valid, "default schedule")
        check(meals(time(7)).allSatisfy { $0.status == .upcoming }, "morning")
        check(meals(time(8))[0].status == .open, "meal opens exactly at start")
        check(meals(time(9))[0].status == .noVideo, "missing coverage")
        check(meals(time(14))[1].status == .noVideo, "lunch deadline")
        check(meals(time(19,59))[2].status == .open, "dinner spans two hours")
        check(meals(time(20))[2].status == .noVideo, "dinner deadline")
        check(diary.pendingChecks(now:date).isEmpty, "notifications opt in only")
        diary.alertsEnabled = true
        check(diary.pendingChecks(now:date).count == 60, "twenty days reserved")
        check(diary.pendingChecks(now:time(9),days:1).count == 2, "no past notifications")
        diary.recordings.append(Recording(id:"no-cat",cameraID:Camera.feeding.id,recordedAt:time(8),seconds:20,visits:[]))
        check(meals(time(9))[0].status == .unverified, "no sighting differs from missing clip")
        for a in [Activity.water,.sniff,.pass,.wait,.unknown,.inspect,.lick,.wet] {
            diary.manualVisits.append(.manual(a,at:time(8,10)))
            check(!meals(time(9))[0].observed, "\(a) cannot satisfy breakfast")
        }
        diary.manualVisits.append(.manual(.dry,at:time(7,59)))
        diary.manualVisits.append(.manual(.dry,at:time(9,1)))
        var outside = Visit.manual(.dry,at:time(8,20))
        outside.cameraID = "backyard"
        diary.manualVisits.append(outside)
        check(!meals(time(10))[0].observed, "other times and other cameras ignored")
        let good = Visit.manual(.dry,at:time(8,20))
        diary.manualVisits.append(good)
        check(meals(time(9))[0].status == .confirmed, "manual confirmation")
        check(!meals(time(14))[1].observed, "breakfast does not count toward lunch")
        check(diary.pendingChecks(now:time(8,25),days:1).count == 2, "cancel observed meal")
        diary.replace(good.id,with:nil)
        check(diary.pendingChecks(now:time(8,25),days:1).count == 3, "deletion restores reminder")
        diary.dinnersServed.append(time(18,25))
        diary.manualVisits.append(.manual(.wet,at:time(18,12)))
        check(meals(time(19))[2].deadline == time(19,25), "actual dinner time")
        check(!meals(time(19))[2].observed, "canned bowl visit before serving")
        diary.manualVisits.append(.manual(.wet,at:time(18,27)))
        check(meals(time(19))[2].observed, "canned bowl after serving")
        let previous = schedule.calendar.date(byAdding:.day,value:-1,to:date)!
        check(diary.checks(on:previous,now:date).allSatisfy { !$0.observed }, "no leakage across days")
        let spring = schedule.calendar.date(from:DateComponents(year:2026,month:3,day:7))!
        let dates = diary.pendingChecks(now:spring,days:3)
        check(Set(dates.map(\.id)).count == 9, "DST stable identifiers")
        check(dates.filter { $0.meal == .breakfast }.allSatisfy { schedule.clock($0.deadline) == "9:00 AM" }, "DST wall time")

        let detector = FeedingDetector()
        let dry = CGRect(x:0.43,y:0.38,width:0.40,height:0.37)
        let wet = CGRect(x:0.50,y:0.25,width:0.42,height:0.50)
        let water = CGRect(x:0.25,y:0.01,width:0.70,height:0.82)
        func samples(_ box: CGRect, t: Int = 0, n: Int = 10, cat: Bool = true, motion: Double = 6,
                     nose: CGPoint = CGPoint(x:0.80,y:0.54)) -> [Sighting] {
            (t..<t+n).map { Sighting(second:$0,cat:cat,box:box,nose:nose,motion:motion,audioPulses:4) }
        }
        func scan(_ frames: [Sighting]) -> [Visit] { detector.detect(frames,start:time(8,7),seconds:130) }
        check(scan([]).isEmpty && scan(samples(dry,cat:false)).isEmpty, "no cat or handler only")
        check(scan(samples(dry))[0].primary.activity == .dry, "side-on dry food")
        check(scan(samples(wet))[0].primary.activity == .wet, "wet food")
        check(scan(samples(water))[0].primary.activity == .water, "water")
        check(!scan(samples(water))[0].primary.counts, "drinking is never a meal")
        check(!scan(samples(dry,n:5))[0].primary.counts, "short investigation")
        check(!scan(samples(dry,motion:0))[0].primary.counts, "audio alone cannot count")
        check(!scan(samples(dry,nose:CGPoint(x:0.71,y:0.31)))[0].primary.counts, "head raised")
        let mixed = scan(samples(dry) + samples(water,t:12))
        check(mixed.count == 1 && mixed[0].observations.map(\.activity) == [.dry,.water], "two actions in one visit")
        check(scan(samples(dry) + samples(dry,t:30)).count == 2, "separate appearances")
        let detected = scan(samples(dry))[0]
        diary.recordings[0].visits = [detected]
        check(meals(time(8,30))[0].status == .likely, "camera inference remains labeled")
        var corrected = detected
        corrected.observations[0] = .manual(.lick,at:detected.start)
        diary.replace(detected.id,with:corrected)
        check(!meals(time(8,30))[0].observed, "correction restores missing status")
        let url = URL(fileURLWithPath:"RingVideo_20261229_130019.mp4")
        check(RingExport.timestamp(url,zone:schedule.timeZone) == time(13).addingTimeInterval(19), "Ring filename time")
        let data = try JSONEncoder().encode(diary)
        let decoded = try JSONDecoder().decode(Diary.self,from:data)
        check(decoded == diary, "diary persistence")
        print("Passed \(count) checks.")
    }
}
