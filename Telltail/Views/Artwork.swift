import SwiftUI

extension Color {
    init(hex: Int) {
        self.init(red: Double(hex >> 16 & 255)/255, green: Double(hex >> 8 & 255)/255, blue: Double(hex & 255)/255)
    }
    static let paper = Color(hex: 0xF8F7F2)
    static let ink = Color(hex: 0x183E38)
    static let mutedInk = Color(hex: 0x596E68)
    static let spruce = Color(hex: 0x145C50)
    static let mango = Color(hex: 0xFFBD66)
    static let clay = Color(hex: 0xAB4923)
    static let line = Color(hex: 0xE6E8E1)
    static let mint = Color(hex: 0xDDF3E5)
}

extension Font {
    static func round(_ size: CGFloat, _ weight: Weight = .medium) -> Font {
        .system(size: size, weight: weight, design: .rounded)
    }
}

/// Tuanzi's cream coat, dark points and striped tail. All paths use a
/// 180 × 160 coordinate space so the same drawing works at icon size.
struct TuanziArt: View {
    var icon = false
    var body: some View {
        Canvas { context, size in
            let scale = icon ? min(size.width, size.height)/118 : min(size.width/180, size.height/160)
            context.translateBy(x: size.width/2, y: size.height/2)
            context.scaleBy(x: scale, y: scale)
            context.translateBy(x: icon ? -72 : -90, y: icon ? -68 : -80)
            let fur = Color(hex: 0xFFF0D1), shade = Color(hex: 0xEBD2B3)
            let seal = Color(hex: 0x645151), mask = Color(hex: 0x86695D)
            let dark = Color(hex: 0x342F37), pink = Color(hex: 0xE89988)
            func oval(_ x: CGFloat,_ y: CGFloat,_ w: CGFloat,_ h: CGFloat,_ color: Color) {
                context.fill(Path(ellipseIn: CGRect(x:x, y:y, width:w, height:h)), with: .color(color))
            }
            func fill(_ color: Color, _ build: (inout Path) -> Void) {
                context.fill(Path(build), with: .color(color))
            }
            func stroke(_ color: Color,_ width: CGFloat,_ build: (inout Path) -> Void) {
                context.stroke(Path(build), with: .color(color),
                               style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round))
            }
            func star(_ x: CGFloat, _ y: CGFloat, _ r: CGFloat) {
                fill(.mango) { p in
                    p.move(to: .init(x:x,y:y-r))
                    for (dx,dy) in [(0.22,-0.25),(0.82,0),(0.22,0.25),(0,1),(-0.22,0.25),(-0.82,0),(-0.22,-0.25)] {
                        p.addLine(to: .init(x:x+dx*r, y:y+dy*r))
                    }
                }
            }
            if !icon {
                star(18,56,7); star(131,32,9); star(145,43,4)
                oval(19,135,151,13,.black.opacity(0.16))
                stroke(mask,16) { p in
                    p.move(to: .init(x:130,y:133))
                    p.addCurve(to: .init(x:158,y:81), control1:.init(x:174,y:138),control2:.init(x:176,y:97))
                    p.addCurve(to: .init(x:162,y:57),control1:.init(x:144,y:67),control2:.init(x:157,y:51))
                }
                for (x,y) in [(154.0,70.0),(165,90),(169,110),(160,128)] {
                    oval(x-7,y-4,14,9,seal)
                }
                oval(79,61,72,80,shade)
                oval(58,67,68,71,fur)
                oval(108,96,39,40,Color(hex:0xE2C6A9))
                oval(95,128,43,13,shade)
                oval(84,113,19,29,fur)
                oval(78,132,22,11,fur)
                oval(52,122,19,19,shade)
            }
            for sign: CGFloat in [-1,1] {
                func point(_ x: CGFloat,_ y: CGFloat) -> CGPoint { .init(x:72+sign*x,y:y) }
                fill(seal) { p in
                    p.move(to: point(12,48))
                    p.addQuadCurve(to:point(40,23),control:point(38,16))
                    p.addQuadCurve(to:point(39,71),control:point(48,43))
                }
                fill(pink) { p in
                    p.move(to:point(22,48))
                    p.addQuadCurve(to:point(36,31),control:point(32,33))
                    p.addLine(to:point(38,57))
                }
            }
            oval(30,37,84,68,fur)
            oval(28,57,88,48,fur)
            fill(mask) { p in
                p.move(to:.init(x:72,y:63))
                p.addCurve(to:.init(x:41,y:64),control1:.init(x:65,y:63),control2:.init(x:49,y:50))
                p.addCurve(to:.init(x:72,y:97),control1:.init(x:28,y:88),control2:.init(x:64,y:98))
                p.addCurve(to:.init(x:103,y:64),control1:.init(x:80,y:98),control2:.init(x:116,y:88))
                p.addCurve(to:.init(x:72,y:63),control1:.init(x:95,y:50),control2:.init(x:79,y:63))
            }
            for sign: CGFloat in [-1,1] {
                func point(_ x: CGFloat,_ y: CGFloat) -> CGPoint { .init(x:72+sign*x,y:y) }
                stroke(shade,4) { p in p.move(to:point(11,41)); p.addLine(to:point(8,50)) }
                stroke(dark,3.4) { p in
                    p.move(to:point(11,70))
                    p.addQuadCurve(to:point(24,70),control:point(18,78))
                }
                oval(68+sign*24,77,8,4,pink)
                oval(62+sign*7,78,20,14,shade)
                stroke(dark,1.7) { p in
                    p.move(to:point(0,82))
                    p.addQuadCurve(to:point(7,85),control:point(2,89))
                }
                for delta: CGFloat in [-1, 1] {
                    stroke(icon ? .ink : fur,1.5) { p in
                        p.move(to:point(36,82+delta*2)); p.addLine(to:point(48,83+delta*5))
                    }
                }
            }
            oval(68,79,8,5,dark)
            if !icon {
                oval(10,113,64,14,.mango)
                for (x,y) in [(23.0,114.0),(31,110),(40,113),(48,108),(56,113),(36,106)] {
                    oval(x-5,y-4,11,9,Color(hex: 0x9F5A38))
                }
                fill(.mango) { p in
                    p.move(to:.init(x:9,y:117)); p.addLine(to:.init(x:75,y:117))
                    p.addQuadCurve(to:.init(x:61,y:143),control:.init(x:73,y:138))
                    p.addLine(to:.init(x:23,y:143))
                    p.addQuadCurve(to:.init(x:9,y:117),control:.init(x:11,y:138))
                }
                stroke(Color(hex:0xFFDE95),4) { p in p.move(to:.init(x:10,y:118));p.addLine(to:.init(x:74,y:118)) }
                oval(37,130,10,7,fur)
                for (x,y) in [(34.0,128.0),(39,125),(44,125),(49,128)] { oval(x-2,y-2,4,4,fur) }
            }
        }.accessibilityHidden(true)
    }
}
