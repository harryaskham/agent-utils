import AgKit
import SwiftUI

/// The menu bar's mark, and how many questions wait on you.
struct MenuBarLabel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openWindow) private var openWindow
    @Environment(Dash.self) private var dash
    @Environment(Prefs.self) private var prefs
    var body: some View {
        let n = dash.questions.count
        HStack(spacing: 3) {
            Image(nsImage: Mark.image(filled: n > 0, broken: dash.at == nil || dash.trouble != nil))
            if n > 0, prefs.menuBarCount { Text("\(n)").monospacedDigit() }
        }
        // The window can be asked for (⌃⌥A, a link, a notification) before it was ever open.
        .onAppear { model.opener = { openWindow(id: "main") } }
        .accessibilityLabel(n == 0 ? "ag: nothing waits on you" : "ag: \(Words.count(n, "question")) waiting")
    }
}

/// ag's mark, two jacks and the cable between them, as the menu bar draws its own: the jacks are full while something
/// waits on you, and the cable is cut while the dash can't be reached.
enum Mark {
    private static var made: [String: NSImage] = [:]
    static func image(filled: Bool, broken: Bool) -> NSImage {
        let key = "\(filled)\(broken)"
        if let have = made[key] { return have }
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
            NSColor.black.set()
            let a = NSPoint(x: 4.4, y: 5.2), b = NSPoint(x: 13.6, y: 12.8), r = 2.6
            for p in [a, b] {
                let ring = NSBezierPath(ovalIn: NSRect(x: p.x - r, y: p.y - r, width: 2 * r, height: 2 * r))
                ring.lineWidth = 1.5
                if filled { ring.fill() }
                ring.stroke()
            }
            let cable = NSBezierPath()
            cable.move(to: NSPoint(x: a.x + r, y: a.y))
            cable.curve(to: NSPoint(x: b.x - r, y: b.y), controlPoint1: NSPoint(x: 12.4, y: a.y), controlPoint2: NSPoint(x: 5.6, y: b.y))
            cable.lineWidth = 1.5; cable.lineCapStyle = .round
            if broken { cable.setLineDash([1.6, 2.6], count: 2, phase: 0) }
            cable.stroke()
            return true
        }
        image.isTemplate = true
        made[key] = image
        return image
    }
}

/// What waits on you, who has stopped and who is listening, each dealt with here.
struct MenuBarPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings
    @Environment(\.dismiss) private var dismiss
    @State private var opened: String?

    var body: some View {
        let questions = dash.questions, stopped = Sessions.stopped(dash.sessions?.sessions ?? []), calls = (dash.board?.live ?? []).filter { $0.call != nil }
        VStack(alignment: .leading, spacing: 0) {
            if dash.at == nil {
                VStack(alignment: .leading, spacing: 10) { Text("Where is your dash?").font(.headline); DashField() }.padding(14)
            } else {
                if let t = dash.trouble {
                    HStack { Label(t.text, systemImage: "wifi.exclamationmark").foregroundStyle(Color.bad).lineLimit(2); Spacer(); Button("Try Again") { dash.retry() }.controlSize(.small) }.padding(.horizontal, 14).padding(.top, 12)
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if questions.isEmpty && stopped.isEmpty && calls.isEmpty { Label("Nothing waits on you", systemImage: "checkmark.circle").foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.vertical, 18) }
                        if !questions.isEmpty {
                            section("Questions", .questions)
                            ForEach(questions.prefix(6)) { c in PanelQuestion(choice: c, open: (opened ?? questions[0].id) == c.id) { opened = c.id } more: { go(.questions, c.id) } }
                            if questions.count > 6 { Button("\(questions.count - 6) more") { go(.questions) }.buttonStyle(.link) }
                        }
                        if !stopped.isEmpty {
                            section("Stopped", .sessions)
                            ForEach(stopped.prefix(4)) { s in
                                HStack(spacing: 8) {
                                    Button { go(.sessions, s.key) } label: {
                                        VStack(alignment: .leading, spacing: 1) {
                                            HStack(spacing: 6) { Text(s.title).lineLimit(1); NodeName(s.host) }
                                            Text(s.stopped?.why ?? "").font(.caption).foregroundStyle(s.stopped?.kind == "asked" ? Color.wait : .bad).lineLimit(1)
                                        }
                                        .contentShape(.rect)
                                    }
                                    .buttonStyle(.plain)
                                    Spacer()
                                    if s.stopped?.next == "continue" { Button("Continue") { Task { await dash.sessions("continue", [s.key], SessionActs.act([s.key], "continue")) } }.controlSize(.small) }
                                }
                            }
                            if stopped.count > 4 { Button("\(stopped.count - 4) more") { go(.sessions) }.buttonStyle(.link) }
                        }
                        if !calls.isEmpty, let board = dash.board {
                            section("Listening", .switchboard)
                            ForEach(calls) { a in
                                HStack(spacing: 8) {
                                    Text(a.title).lineLimit(1); NodeName(a.host)
                                    if let mic = a.call?.alias ?? board.source(a.call?.source)?.mic { Tag(mic, .voice) }
                                    Spacer()
                                    let muted = a.call?.muted == true
                                    Button { Task { await dash.send(Plan.voiceVerb(board, [a.key], muted ? "unmute" : "mute")) } } label: { Image(systemName: muted ? "mic.slash.fill" : "mic.fill") }.help(muted ? "Unmute" : "Mute").accessibilityLabel(muted ? "Unmute" : "Mute")
                                    Button { Task { await dash.send(Plan.hangUp(board, [a.key])) } } label: { Image(systemName: "phone.down.fill") }.help("Hang up").accessibilityLabel("Hang up")
                                }
                                .controlSize(.small)
                            }
                        }
                    }
                    .padding(14)
                }
                .frame(maxHeight: 520).fixedSize(horizontal: false, vertical: true)
            }
            if let n = dash.notice { Text(n.text).font(.caption).foregroundStyle(n.bad ? Color.bad : .secondary).lineLimit(2).padding(.horizontal, 14).padding(.bottom, 8) }
            Divider()
            HStack(spacing: 14) {
                Button { go() } label: { Label("Open ag", systemImage: "macwindow") }
                if Update.shared.ready { Button("Restart to Update") { Update.shared.restart() } }
                Spacer()
                Button { Task { await dash.refresh() } } label: { Image(systemName: "arrow.clockwise") }.help("Refresh").accessibilityLabel("Refresh")
                Button { dismiss(); NSApp.activate(); openSettings() } label: { Image(systemName: "gearshape") }.help("Settings").accessibilityLabel("Settings")
                Button { NSApp.terminate(nil) } label: { Image(systemName: "power") }.help("Quit ag").accessibilityLabel("Quit ag")
            }
            .buttonStyle(.borderless).padding(.horizontal, 14).padding(.vertical, 10)
        }
        .frame(width: 360)
        .follows(.pulse, .sessions, .board)
        .onAppear { Update.shared.look() }
    }

    private func section(_ title: String, _ pane: Pane) -> some View {
        Button { go(pane) } label: { HStack(spacing: 4) { Text(title).font(.subheadline.weight(.semibold)); Image(systemName: "chevron.right").font(.caption2.weight(.bold)) }.foregroundStyle(.secondary) }.buttonStyle(.plain)
    }
    private func go(_ pane: Pane? = nil, _ what: String? = nil) {
        dismiss()
        model.opener = { openWindow(id: "main") }
        model.show(pane, what)
    }
}

/// A question in the panel: answered here where one press or a line does it, opened in the window where it takes more.
private struct PanelQuestion: View {
    let choice: Choice
    let open: Bool
    let pick: () -> Void
    let more: () -> Void
    @Environment(Dash.self) private var dash
    @State private var words = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button(action: open ? more : pick) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) { Text(choice.agent).font(.caption.weight(.medium)).foregroundStyle(.secondary).lineLimit(1); NodeName(choice.node); Spacer(); Ago(Words.millis(choice.modifiedAt)).font(.caption).foregroundStyle(.tertiary) }
                    Text(choice.title).fontWeight(open ? .medium : .regular).lineLimit(open ? 6 : 1).multilineTextAlignment(.leading)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            if open {
                if let q = choice.single {
                    ForEach(q.options) { o in
                        Button { Task { await dash.answer(choice, Draft.option(choice, o.id)) } } label: {
                            HStack { Text(o.label).lineLimit(2).multilineTextAlignment(.leading); if o.recommended { Image(systemName: "star.fill").font(.caption2).foregroundStyle(.tint) }; Spacer(minLength: 0) }.frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered).help(o.description ?? o.label)
                    }
                }
                if choice.takesText {
                    TextField("In your own words", text: $words, axis: .vertical).textFieldStyle(.roundedBorder).lineLimit(1...4)
                        .onSubmit { let t = words.trimmingCharacters(in: .whitespacesAndNewlines); if !t.isEmpty { Task { await dash.answer(choice, Draft.text(choice, t)) } } }
                }
                if choice.single == nil, !choice.takesText { Button("Answer…", action: more).buttonStyle(.bordered) }
            }
        }
        .padding(10)
        .background(.quaternary.opacity(open ? 0.55 : 0.28), in: .rect(cornerRadius: 9))
        .disabled(dash.sending.contains(choice.id))
    }
}
