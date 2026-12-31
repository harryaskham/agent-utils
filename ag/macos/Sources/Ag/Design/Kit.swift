import AgKit
import AppKit
import SwiftUI

/// The dash's colours, as every ag draws them: green for speech and what works, amber for narration and what waits on
/// you, coral for what failed, violet for listening. Everything else is the system's own.
extension Color {
    static let ok = Color(light: 0x1C7A4C, dark: 0x7ED4A2)
    static let wait = Color(light: 0x875800, dark: 0xF0C381)
    static let bad = Color(light: 0xA8291C, dark: 0xF3968C)
    static let voice = Color(light: 0x72439A, dark: 0xCAA5E2)

    init(light: UInt32, dark: UInt32) {
        self.init(nsColor: NSColor(name: nil) { look in
            let hex = look.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
        })
    }

    /// A node's, a session's or an answer's state.
    static func state(_ s: String) -> Color {
        switch s {
        case "ok", "synced", "connected", "running", "accepted": .ok
        case "warn", "held", "connecting", "reconnecting": .wait
        case "error", "failed", "unreachable": .bad
        default: .secondary
        }
    }
}

extension VoiceChannel {
    var color: Color { self == .tts ? .ok : .wait }
    var label: String { self == .tts ? "Speech" : "Narration" }
}

/// A machine's name: small, in the fleet's own monospace.
struct NodeName: View {
    let name: String
    init(_ name: String) { self.name = name }
    var body: some View { Text(name).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1) }
}

/// A time that keeps itself: `7m`, counted while it can be seen.
struct Ago: View {
    let ms: Int
    var before = ""
    init(_ ms: Int, _ before: String = "") { self.ms = ms; self.before = before }
    var body: some View {
        if ms > 0 {
            TimelineView(.periodic(from: .now, by: Date().timeIntervalSince(Words.date(ms)) < 60 ? 5 : 30)) { t in
                Text(before + Words.ago(ms, t.date.ms)).monospacedDigit()
            }
            .help(Words.date(ms).formatted(date: .abbreviated, time: .standard))
        }
    }
}

extension Date { var ms: Int { Int(timeIntervalSince1970 * 1000) } }

/// An agent at work: a small dot that breathes; nothing for one that rests.
struct WorkingDot: View {
    let working: Bool
    var body: some View {
        Image(systemName: working ? "circle.fill" : "circle")
            .font(.system(size: 7))
            .foregroundStyle(working ? AnyShapeStyle(Color.ok) : AnyShapeStyle(.tertiary))
            .accessibilityLabel(working ? "Working" : "Idle")
            .help(working ? "Working" : "Idle")
    }
}

/// A count or a short word beside a name.
struct Tag: View {
    let text: String
    var color: Color = .secondary
    init(_ text: String, _ color: Color = .secondary) { self.text = text; self.color = color }
    var body: some View {
        Text(text).font(.caption2.weight(.medium)).foregroundStyle(color).lineLimit(1)
            .padding(.horizontal, 5).padding(.vertical, 1).background(color.opacity(0.13), in: .rect(cornerRadius: 4))
    }
}

/// What a view shows while the dash has not answered, or can't.
struct Reading: View {
    @Environment(Dash.self) private var dash
    var body: some View {
        if let t = dash.trouble {
            ContentUnavailableView {
                Label(t.text, systemImage: t.locked ? "lock" : "wifi.exclamationmark")
            } actions: {
                Button("Try Again") { dash.retry() }
                SettingsLink { Text("Settings…") }
            }
        } else { ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity) }
    }
}

extension View {
    /// Keeps feeds fresh while this view can be seen: not in a covered or minimised window, nor with the screen off.
    func follows(_ feeds: Feed...) -> some View { modifier(Follows(feeds: feeds)) }
}
private struct Follows: ViewModifier {
    let feeds: [Feed]
    @Environment(Dash.self) private var dash
    @Environment(\.onShow) private var onShow
    func body(content: Content) -> some View {
        content.task(id: onShow) {
            guard onShow else { return }
            await withTaskGroup(of: Void.self) { g in for f in feeds { g.addTask { await dash.hold(f) } } }
        }
    }
}
extension EnvironmentValues { @Entry var onShow = true }

/// Tells whether any of the window can be seen, so a covered one reads nothing.
struct OnShow: ViewModifier {
    @State private var seen = true
    func body(content: Content) -> some View { content.environment(\.onShow, seen).background(Watcher(seen: $seen)) }

    private struct Watcher: NSViewRepresentable {
        @Binding var seen: Bool
        func makeNSView(context: Context) -> Probe { Probe { s in if s != seen { seen = s } } }
        func updateNSView(_ v: Probe, context: Context) {}
    }
    final class Probe: NSView {
        let told: (Bool) -> Void
        private var watch: (any NSObjectProtocol)?
        init(_ told: @escaping (Bool) -> Void) { self.told = told; super.init(frame: .zero) }
        required init?(coder: NSCoder) { nil }
        override func viewDidMoveToWindow() {
            if let watch { NotificationCenter.default.removeObserver(watch) }
            watch = nil
            guard let window else { return }
            watch = NotificationCenter.default.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.tell() }
            }
            // A window is not yet visible while it is being shown.
            DispatchQueue.main.async { [weak self] in self?.tell() }
        }
        private func tell() { if let window, !Launch.current.headless { told(window.occlusionState.contains(.visible)) } }
    }
}

/// What was just done, at the foot of the window: it goes by itself, unless it went wrong.
struct NoticeBar: View {
    @Environment(Dash.self) private var dash
    var body: some View {
        if let n = dash.notice {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: n.bad ? "exclamationmark.triangle.fill" : "checkmark.circle.fill").foregroundStyle(n.bad ? Color.bad : .ok)
                VStack(alignment: .leading, spacing: 2) {
                    Text(n.text).lineLimit(3)
                    ForEach(n.detail, id: \.self) { Text($0).font(.caption).foregroundStyle(.secondary).lineLimit(3) }
                }
                .textSelection(.enabled)
                if let undo = n.undo { Button("Undo") { dash.notice = nil; undo() }.keyboardShortcut("z") }
                Button { dash.notice = nil } label: { Image(systemName: "xmark") }.buttonStyle(.borderless).accessibilityLabel("Dismiss").help("Dismiss")
            }
            .padding(.horizontal, 14).padding(.vertical, 9)
            .frame(maxWidth: 560)
            .fixedSize(horizontal: false, vertical: true)
            .glassEffect(in: .rect(cornerRadius: 14))
            .padding(.bottom, 16)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            .task(id: n.id) {
                AccessibilityNotification.Announcement(n.text).post()
                guard !n.bad else { return }
                try? await Task.sleep(for: .seconds(n.undo == nil ? 4 : 8))
                if !Task.isCancelled, dash.notice?.id == n.id { withAnimation { dash.notice = nil } }
            }
        }
    }
}

/// A button that asks once more before it does something that can't be taken back.
struct SureButton: View {
    let title: String
    var icon: String?
    let ask: String
    let act: () -> Void
    @State private var asking = false
    init(_ title: String, icon: String? = nil, ask: String, act: @escaping () -> Void) { self.title = title; self.icon = icon; self.ask = ask; self.act = act }
    var body: some View {
        Button(role: .destructive) { asking = true } label: { if let icon { Label(title, systemImage: icon) } else { Text(title) } }
            .confirmationDialog(ask, isPresented: $asking) { Button(title, role: .destructive, action: act) }
    }
}

extension URL {
    /// Opens a link an agent wrote: the web, mail and this Mac's own apps of the stack, and nothing else.
    static let trusted: Set<String> = ["http", "https", "mailto", "culture", "cursive", "suplex", "ag"]
    func openIfTrusted() { if let s = scheme?.lowercased(), URL.trusted.contains(s) { NSWorkspace.shared.open(self) } }
}

extension NSPasteboard {
    static func copy(_ text: String) { general.clearContents(); general.setString(text, forType: .string) }
}
