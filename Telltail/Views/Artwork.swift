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
    static let logoCocoa = Color(hex: 0x493431)
    static let logoStripe = Color(hex: 0xD5C4A3)
    static let iconBeige = Color(hex: 0xD9B99F)
    static let clay = Color(hex: 0xAB4923)
    static let line = Color(hex: 0xE6E8E1)
    static let mint = Color(hex: 0xDDF3E5)
}

extension Font {
    static func round(_ size: CGFloat, _ weight: Weight = .medium) -> Font {
        .system(size: size, weight: weight, design: .rounded)
    }
}

struct TelltailWordmark: View {
    var size: CGFloat = 24
    var tracking: CGFloat = -0.7

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text(verbatim: "Telltai").font(.round(size, .heavy)).tracking(tracking)
            Capsule(style: .circular)
                .frame(width: size * 0.18, height: size * 0.74)
                .overlay {
                    VStack(spacing: size * 0.74 * 0.13) {
                        ForEach(0..<3, id: \.self) { _ in
                            Color.logoStripe.frame(height: size * 0.74 * 0.12)
                        }
                    }
                }
                .padding(.horizontal, size * 0.035)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] }
        }
        .foregroundStyle(Color.logoCocoa)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Telltail")
    }
}

/// Tuanzi's lynx-point markings and closed eyes match the portrait in web/assets/tuanzi.svg.
struct TuanziArt: View {
    var icon = false
    var body: some View {
        Canvas { context, size in
            let scale = icon ? min(size.width, size.height)/120 : min(size.width/180, size.height/160)
            context.translateBy(x: size.width/2, y: size.height/2)
            context.scaleBy(x: scale, y: scale)
            context.translateBy(x: icon ? -72 : -90, y: icon ? -65 : -80)
            let fur = Color(hex: 0xFFF0D1), shade = Color(hex: 0xEBD2B3)
            let tailStripe = Color(hex: 0x806F72), tail = Color(hex: 0xB7A097)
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
                let curl = Path { p in
                    p.move(to: .init(x:130,y:133))
                    p.addCurve(to: .init(x:158,y:81), control1:.init(x:174,y:138),control2:.init(x:176,y:97))
                    p.addCurve(to: .init(x:162,y:57),control1:.init(x:144,y:67),control2:.init(x:157,y:51))
                }
                context.stroke(curl, with: .color(tail), style: StrokeStyle(lineWidth: 16, lineCap: .round))
                context.stroke(curl, with: .color(tailStripe), style: StrokeStyle(lineWidth: 16, dash: [11,10]))
                oval(154,49,16,16,tailStripe)
                oval(79,61,72,80,shade)
                oval(58,67,68,71,fur)
                oval(108,96,39,40,Color(hex:0xE2C6A9))
                oval(95,128,43,13,shade)
                oval(84,113,19,29,fur)
                oval(78,132,22,11,fur)
                oval(52,122,19,19,shade)
            }
            // Draw the same tilted portrait in the app icon and by the bowl.
            let scene = context
            context.translateBy(x: 72, y: 65)
            context.rotate(by: .degrees(8))
            context.scaleBy(x: 0.5, y: 0.5)
            let stripes = Color(hex: 0xB9A194), muzzle = Color(hex: 0x553B42)
            func gradient(_ top: Int, _ bottom: Int, _ path: Path) {
                let bounds = path.boundingRect
                context.fill(path, with: .linearGradient(Gradient(colors: [Color(hex: top), Color(hex: bottom)]),
                    startPoint: .init(x: 0, y: bounds.minY), endPoint: .init(x: 0, y: bounds.maxY)))
            }
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { .init(x: x, y: y) }
            for side: CGFloat in [-1, 1] {
                func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { pt(side*x, y) }
                gradient(0x847478, 0xD4BBA7, Path { p in
                    p.move(to: point(17,-49))
                    p.addCurve(to: point(72,-86), control1: point(34,-67), control2: point(61,-88))
                    p.addCurve(to: point(82,-6), control1: point(83,-84), control2: point(88,-39))
                    p.addLine(to: point(40,-20))
                })
                fill(Color(hex: 0xF1ABA1)) { p in
                    p.move(to: point(31,-44))
                    p.addQuadCurve(to: point(68,-73), control: point(51,-69))
                    p.addQuadCurve(to: point(74,-19), control: point(77,-57))
                }
                fill(Color(hex: 0xF9C3A9)) { p in
                    p.move(to: point(69,-67))
                    p.addQuadCurve(to: point(59,-42), control: point(67,-46))
                    p.addLine(to: point(76,-49))
                    p.addLine(to: point(72,-26))
                    p.addLine(to: point(45,-45))
                }
                fill(Color(hex: 0xFBE4C7)) { p in
                    p.addLines([point(48,-40),point(51,-55),point(62,-38),point(78,-41),point(71,-25)])
                }
            }
            let head = Path { p in
                p.move(to: pt(0,-57))
                p.addCurve(to: pt(86,0), control1: pt(43,-57), control2: pt(77,-38))
                for v in [pt(94,15), pt(89,15), pt(96,27), pt(91,26)] { p.addLine(to: v) }
                p.addCurve(to: pt(0,83), control1: pt(92,57), control2: pt(52,83))
                p.addCurve(to: pt(-91,26), control1: pt(-52,83), control2: pt(-92,57))
                for v in [pt(-96,27), pt(-89,15), pt(-94,15), pt(-86,0)] { p.addLine(to: v) }
                p.addCurve(to: pt(0,-57), control1: pt(-77,-38), control2: pt(-43,-57))
            }
            context.fill(head, with: .color(Color(hex: 0xFCE7CD)))
            let portrait = context
            context.clip(to: head)
            fill(Color(hex: 0xAD9589)) { p in
                p.move(to: pt(-7,-59))
                p.addQuadCurve(to: pt(0,-21), control: pt(-7,-39))
                p.addQuadCurve(to: pt(7,-59), control: pt(7,-39))
            }
            for side: CGFloat in [-1, 1] {
                func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { pt(side*x, y) }
                fill(stripes) { p in
                    p.move(to: point(15,-58))
                    p.addQuadCurve(to: point(13,-25), control: point(16,-42))
                    p.addQuadCurve(to: point(31,-56), control: point(28,-41))
                    p.move(to: point(82,-12))
                    p.addQuadCurve(to: point(60,6), control: point(71,2))
                    p.addQuadCurve(to: point(88,2), control: point(72,8))
                    p.move(to: point(93,12))
                    p.addQuadCurve(to: point(57,17), control: point(75,19))
                    p.addQuadCurve(to: point(97,27), control: point(75,28))
                    p.move(to: point(91,36))
                    p.addQuadCurve(to: point(55,30), control: point(73,37))
                    p.addQuadCurve(to: point(83,48), control: point(64,42))
                }
                stroke(Color(hex: 0x342F37), 6.8) { p in
                    p.move(to: point(22,7))
                    p.addQuadCurve(to: point(48,7), control: point(36,23))
                }
            }
            context = portrait
            for side: CGFloat in [-1, 1] {
                func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { pt(side*x, y) }
                oval(side*56-10,28,20,10,Color(hex: 0xEFA899))
                stroke(muzzle,3.6) { p in
                    p.move(to: pt(0,37))
                    p.addLine(to: pt(0,43))
                    p.addQuadCurve(to: point(18,46), control: point(8,55))
                }
                stroke(Color(hex: 0xFFFCF0),3.2) { p in
                    p.move(to: point(49,40))
                    p.addQuadCurve(to: point(104,39), control: point(78,34))
                    p.move(to: point(47,49))
                    p.addQuadCurve(to: point(96,62), control: point(73,50))
                }
            }
            fill(muzzle) { p in
                p.move(to: pt(-13,29))
                p.addCurve(to: pt(13,29), control1: pt(-15,21), control2: pt(15,21))
                p.addQuadCurve(to: pt(0,41), control: pt(12,35))
                p.addQuadCurve(to: pt(-13,29), control: pt(-12,35))
            }
            fill(Color(hex: 0xF08F92)) { p in
                p.move(to: pt(-10,28))
                p.addQuadCurve(to: pt(0,24), control: pt(-9,23))
                p.addQuadCurve(to: pt(10,28), control: pt(9,23))
                p.addQuadCurve(to: pt(0,35), control: pt(5,28))
                p.addQuadCurve(to: pt(-10,28), control: pt(-5,28))
            }
            context = scene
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
