import AgKit
import AppKit
import SwiftUI

private struct Inspected: View {
    let of: (Dash) -> AnyView?
    @Environment(Dash.self) private var dash
    var body: some View { Group { if let v = of(dash) { v } else { Reading() } }.follows(.sessions, .board) }
}

/// `--capture DIR --dash URL`: draws each view, light and dark, from a dash with made-up data into windows that are
/// never shown, writes them as PNGs and quits. Liquid Glass draws as nothing in a window that is not on screen.
enum Capture {
    private struct Shot {
        var name: String; let size: CGSize; let view: AnyView; var ready: @MainActor (Dash) -> Bool; var before: @MainActor (AppModel) -> Void = { _ in }
        func named(_ n: String) -> Shot { var s = self; s.name = n; return s }
    }

    static func run(into dir: URL) async -> Int32 {
        let m = AppModel.shared, dash = m.dash
        guard let at = Launch.current.dash.flatMap({ Endpoint($0) }) else { say("--capture needs --dash"); return 64 }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        m.prefs.address = at.origin
        dash.connect(at)
        let whole = CGSize(width: 1280, height: 800)
        func pane(_ p: Pane, _ ready: @escaping @MainActor (Dash) -> Bool, _ before: @escaping @MainActor (AppModel) -> Void = { _ in }) -> Shot {
            Shot(name: p.rawValue, size: whole, view: AnyView(RootView()), ready: ready) { $0.pane = p; before($0) }
        }
        var shots = [
            pane(.questions, { !$0.questions.isEmpty }) { m in m.question = dash.questions.first { $0.single?.options.contains { $0.recommended } == true }?.id },
            pane(.sessions, { $0.sessions != nil }) { m in m.picked = Set(Sessions.stopped(m.dash.sessions?.sessions ?? []).prefix(1).map(\.key)) },
            pane(.switchboard, { $0.board != nil }) { m in m.routed = [] },
            pane(.speech, { $0.speechRead }), pane(.mail, { $0.mail != nil }), pane(.loops, { $0.fleetRead }),
            pane(.images, { $0.images != nil }), pane(.audio, { $0.audio != nil }), pane(.canvases, { $0.canvases != nil }), pane(.health, { $0.fleetRead }),
            Shot(name: "menubar", size: CGSize(width: 360, height: 640), view: AnyView(MenuBarPanel().frame(maxHeight: .infinity, alignment: .top)), ready: { $0.board != nil && $0.sessions != nil && !$0.questions.isEmpty }),
            Shot(name: "settings", size: CGSize(width: 460, height: 620), view: AnyView(SettingsView()), ready: { $0.reached }),
        ]
        shots.append(Shot(name: "switchboard-picked", size: whole, view: AnyView(RootView()), ready: { $0.board != nil }) { m in m.pane = .switchboard; m.routed = Set((m.dash.board?.live ?? []).prefix(2).map(\.key)) })
        shots.append(Shot(name: "questions-form", size: whole, view: AnyView(RootView()), ready: { !$0.questions.isEmpty }) { m in m.pane = .questions; m.question = dash.questions.first { $0.questions.count > 1 }?.id })
        // What the window has in glass, on its own: glass draws as nothing here.
        let side = CGSize(width: 300, height: 800)
        shots.append(Shot(name: "session-inspector", size: side, view: AnyView(Inspected { d in d.sessions.map { AnyView(SessionInspector(picked: Array(Sessions.stopped($0.sessions).prefix(1)), all: $0)) } }), ready: { $0.sessions != nil }) { m in m.words = "" })
        shots.append(Shot(name: "sound-inspector", size: side, view: AnyView(Inspected { d in d.board.map { AnyView(SoundInspector(board: $0, keys: Array($0.live.dropFirst(2).prefix(1).map(\.key)))) } }), ready: { $0.board != nil }))
        shots.append(Shot(name: "defaults-inspector", size: side, view: AnyView(Inspected { d in d.board.map { AnyView(DefaultsInspector(board: $0)) } }), ready: { $0.board != nil }))
        shots.append(pane(.images, { $0.images != nil }) { m in m.media = m.dash.images?.items.first?.id }.named("image"))
        if let only = ProcessInfo.processInfo.environment["AG_CAPTURE_ONLY"], !only.isEmpty { let names = Set(only.split(separator: ",").map(String.init)); shots.removeAll { !names.contains($0.name) } }
        var failed = 0
        for shot in shots {
            shot.before(m)
            for dark in [false, true] { if await !draw(shot, m, dark, dir) { failed += 1 } }
        }
        if let t = dash.trouble { say("trouble: \(t.text)"); failed += 1 }
        say("\(shots.count * 2 - failed) drawn, \(failed) failed")
        return failed == 0 ? 0 : 1
    }

    private static func draw(_ s: Shot, _ m: AppModel, _ dark: Bool, _ dir: URL) async -> Bool {
        let w = NSWindow(contentRect: CGRect(origin: .zero, size: s.size), styleMask: [.titled, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        w.isReleasedWhenClosed = false
        w.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        w.contentViewController = NSHostingController(rootView: s.view.with(m).environment(\.colorScheme, dark ? .dark : .light).background(Color(nsColor: .windowBackgroundColor)))
        w.setContentSize(s.size)
        defer { w.contentViewController = nil; w.close() }
        let end = Date(timeIntervalSinceNow: 20)
        while !s.ready(m.dash), Date() < end { w.contentView?.layoutSubtreeIfNeeded(); try? await Task.sleep(for: .milliseconds(80)) }
        s.before(m)
        // What it read is laid out, and its pictures come.
        for _ in 0..<(s.name == "images" || s.name == "canvases" ? 40 : 14) { w.contentView?.layoutSubtreeIfNeeded(); w.displayIfNeeded(); try? await Task.sleep(for: .milliseconds(80)) }
        guard let v = w.contentView?.superview ?? w.contentView, let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) else { return false }
        v.cacheDisplay(in: v.bounds, to: rep)
        fill(rep, v, w)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        let ok = s.ready(m.dash)
        do { try png.write(to: dir.appending(path: "\(s.name)-\(dark ? "dark" : "light").png")) } catch { say("\(error)"); return false }
        say("\(ok ? "captured" : "NOT READY") \(s.name)-\(dark ? "dark" : "light")")
        return ok
    }

    /// What lies in glass is left out of a window that was never shown: the sidebar's and the inspector's lists are drawn
    /// again on their own, and the window's colour goes under everything, as the stand-in for the glass.
    private static func fill(_ rep: NSBitmapImageRep, _ root: NSView, _ w: NSWindow) {
        guard let into = NSGraphicsContext(bitmapImageRep: rep) else { return }
        let scale = Double(rep.pixelsHigh) / rep.size.height
        func clear(_ r: CGRect) -> Bool {
            stride(from: 0.1, to: 1, by: 0.2).allSatisfy { x in stride(from: 0.05, to: 1, by: 0.05).allSatisfy { y in
                (rep.colorAt(x: Int((r.minX + r.width * x) * scale), y: Int((root.bounds.height - r.minY - r.height * y) * scale))?.alphaComponent ?? 1) < 0.02
            } }
        }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = into
        func walk(_ v: NSView) {
            let r = v.convert(v.bounds, to: root)
            if v is NSScrollView, r.width > 120, r.height > 120, root.bounds.intersects(r), clear(r.intersection(root.bounds)), let own = v.bitmapImageRepForCachingDisplay(in: v.bounds) {
                v.cacheDisplay(in: v.bounds, to: own)
                own.draw(in: r)
                return
            }
            v.subviews.forEach(walk)
        }
        walk(root)
        w.effectiveAppearance.performAsCurrentDrawingAppearance {
            into.compositingOperation = .destinationOver
            NSColor.windowBackgroundColor.setFill()
            root.bounds.fill(using: .destinationOver)
        }
        NSGraphicsContext.restoreGraphicsState()
    }

    private static func say(_ s: String) { FileHandle.standardOutput.write(Data("capture: \(s)\n".utf8)) }
}
