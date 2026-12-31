import AgKit
import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        @Bindable var model = model
        NavigationSplitView {
            List(selection: Binding(get: { model.pane }, set: { if let p = $0 { model.pane = p } })) {
                Section("Agents") { ForEach(Pane.agents, content: row) }
                Section("Shared") { ForEach(Pane.shared, content: row) }
                Section("Fleet") { row(.health) }
            }
            .navigationSplitViewColumnWidth(min: 170, ideal: 190, max: 260)
            .safeAreaInset(edge: .bottom) { ConnectionRow() }
        } detail: {
            Group {
                if dash.at == nil { Welcome() } else { pane }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay(alignment: .bottom) { NoticeBar().animation(.snappy, value: dash.notice?.id) }
        }
        .follows(.pulse)
        .onAppear { model.opener = { openWindow(id: "main") } }
        .frame(minWidth: 760, minHeight: 460)
    }

    @ViewBuilder private var pane: some View {
        switch model.pane {
        case .questions: QuestionsView()
        case .sessions: SessionsView()
        case .switchboard: SwitchboardView()
        case .speech: SpeechView()
        case .mail: MailView()
        case .loops: LoopsView()
        case .images: ImagesView()
        case .audio: AudioView()
        case .canvases: CanvasesView()
        case .health: HealthView()
        }
    }

    private func row(_ p: Pane) -> some View {
        Label(p.title, systemImage: p.icon).badge(badge(p)).tag(p)
    }

    private func badge(_ p: Pane) -> Text? {
        let s = dash.summary
        func count(_ n: Int, _ color: Color? = nil) -> Text? {
            guard n > 0 else { return nil }
            let t = Text(n, format: .number)
            return if let color { t.foregroundStyle(color).bold() } else { t }
        }
        return switch p {
        case .questions: count(dash.questions.count, .wait)
        case .sessions: count(s.working)
        case .switchboard: count(s.calls, .voice)
        case .mail: count(s.mailIdle)
        case .loops: count(s.loops + s.goals)
        case .health: s.failing > 0 ? count(s.failing, .bad) : count(s.warning, .wait)
        default: nil
        }
    }
}

/// Which dash this is, and whether it answers.
private struct ConnectionRow: View {
    @Environment(Dash.self) private var dash
    var body: some View {
        if let at = dash.at {
            HStack(spacing: 6) {
                Image(systemName: "circle.fill").font(.system(size: 7)).foregroundStyle(dash.trouble != nil ? Color.bad : dash.reached ? .ok : .secondary)
                Text(at.short).font(.caption.monospaced()).lineLimit(1)
                Spacer()
            }
            .foregroundStyle(.secondary)
            .padding(.horizontal, 16).padding(.vertical, 10)
            .help(dash.trouble?.text ?? "\(at.origin)\(dash.summary.version.isEmpty ? "" : " · ag \(dash.summary.version)")")
            .accessibilityElement(children: .combine)
            .accessibilityLabel(dash.trouble?.text ?? "Following \(at.host)")
        }
    }
}

/// No dash is set: ask for one, here.
struct Welcome: View {
    var body: some View {
        VStack(spacing: 18) {
            Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 84, height: 84)
            Text("Where is your dash?").font(.title2.weight(.semibold))
            DashField().frame(width: 380)
        }
        .padding(40)
    }
}
