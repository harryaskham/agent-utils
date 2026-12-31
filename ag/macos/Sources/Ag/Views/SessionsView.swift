import AgKit
import SwiftUI

struct SessionsView: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @State private var query = ""
    @State private var recent = false
    @State private var order = [KeyPathComparator(\Session.activeAtMs, order: .reverse)]
    @State private var inspecting = true
    @State private var renaming: Session?
    /// What a rule (`model:neon idle:>14d`) picks, which the dash reads; plain words are looked for here.
    @State private var ruled: Rule?

    struct Rule: Equatable { var of: String; var keys: Set<String> = []; var untold = 0; var error: String? }
    private static let term = /(^|\s)-?[a-z]+:/

    private var isRule: Bool { query.firstMatch(of: SessionsView.term) != nil }

    var body: some View {
        @Bindable var model = model
        let all = dash.sessions
        let rows = shown(all)
        Group {
            if let all {
                table(all, rows)
            } else { Reading() }
        }
        .navigationTitle("Sessions")
        .navigationSubtitle(subtitle(all, rows.count))
        .searchable(text: $query, placement: .toolbar, prompt: "Filter, or model:… idle:>14d")
        .toolbar {
            ToolbarItem { Toggle(isOn: $recent) { Label("Recent", systemImage: "clock") }.help("Only working or lately active") }
            ToolbarItem { Button { inspecting.toggle() } label: { Label("Inspector", systemImage: "sidebar.trailing") }.help("Show or hide the inspector") }
        }
        .inspector(isPresented: $inspecting) {
            SessionInspector(picked: (all?.sessions ?? []).filter { model.picked.contains($0.key) }, all: all ?? Sessions()).inspectorColumnWidth(min: 260, ideal: 290, max: 420)
        }
        .sheet(item: $renaming) { RenameSheet(session: $0) }
        .follows(.sessions, .pulse)
        .onChange(of: model.composing, initial: true) { if model.composing { inspecting = true } }
        .onChange(of: rows.map(\.key)) { _, keys in model.picked.formIntersection(keys) }
        .task(id: isRule ? query : "") {
            guard isRule else { ruled = nil; return }
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled, let net = dash.net else { return }
            let of = query.trimmingCharacters(in: .whitespaces)
            do {
                let o = try await net.get("/api/sessions/match?rule=\(Query.escape(of))")
                ruled = Rule(of: of, keys: Set(o.strs("keys")), untold: o.int("untold"))
            } catch { if !Task.isCancelled { ruled = Rule(of: of, error: DashError.of(error, net.at).text) } }
        }
    }

    private func table(_ all: Sessions, _ rows: [Session]) -> some View {
        @Bindable var model = model
        let stopped = Sessions.stopped(rows), rest = rows.filter { !$0.needs }.sorted(using: order), full = all.providers > 1
        return Table(of: Session.self, selection: $model.picked, sortOrder: $order) {
            TableColumn("Agent", value: \.title) { NameCell(session: $0) }.width(min: 140, ideal: 180)
            TableColumn("Node", value: \.host) { NodeName($0.host) }.width(min: 50, ideal: 62)
            TableColumn("Model", value: \.modelShort) { ModelCell(session: $0, full: full) }.width(min: 110, ideal: 150)
            TableColumn("Context", value: \.context.full) { ContextCell(context: $0.context) }.width(min: 80, ideal: 88)
            TableColumn("Project", value: \.project) { ProjectCell(session: $0) }.width(min: 60, ideal: 90)
            TableColumn("Active", value: \.activeAtMs) { Ago($0.activeAtMs).font(.callout).foregroundStyle(.secondary) }.width(min: 46, ideal: 48)
        } rows: {
            if !stopped.isEmpty { Section("Stopped short") { ForEach(stopped) { TableRow($0) } } }
            Section(stopped.isEmpty ? "" : "Everyone else") { ForEach(rest) { TableRow($0) } }
        }
        .contextMenu(forSelectionType: String.self) { keys in menu(keys, all) } primaryAction: { keys in
            model.picked = keys; inspecting = true
            if let s = keys.first.flatMap(all.session) { s.culture?.openIfTrusted() }
        }
        .overlay {
            if rows.isEmpty {
                if let why = ruled?.error { ContentUnavailableView(why, systemImage: "exclamationmark.magnifyingglass") } else { ContentUnavailableView.search(text: query) }
            }
        }
    }

    private func shown(_ all: Sessions?) -> [Session] {
        guard let all else { return [] }
        let rows = isRule ? all.sessions.filter { ruled?.keys.contains($0.key) == true } : all.matching(query)
        return recent ? rows.filter { $0.recent || $0.working || $0.needs } : rows
    }

    private func subtitle(_ all: Sessions?, _ shown: Int) -> String {
        guard let all else { return "" }
        let offline = all.nodes.filter { $0.state == "offline" }.count
        return [dash.asOf(.sessions), shown == all.sessions.count ? "\(shown)" : "\(shown) of \(all.sessions.count)", "\(all.working) working", offline > 0 ? "\(offline) offline" : nil,
                (ruled?.untold ?? 0) > 0 ? "\(ruled!.untold) not read yet" : nil].compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder private func menu(_ keys: Set<String>, _ all: Sessions) -> some View {
        let these = all.sessions.filter { keys.contains($0.key) }, list = these.map(\.key)
        if !these.isEmpty {
            Button("Message…") { model.picked = keys; model.composing = true }
            if these.contains(where: { $0.stopped != nil }) {
                Button("Continue") { act("continue", these.filter { $0.stopped != nil }.map(\.key)) }
                Button("Leave As It Is") { act("leave", these.filter(\.needs).map(\.key)) }
            }
            if these.contains(where: \.working) { Button("Stop") { act("stop", these.filter(\.working).map(\.key)) } }
            Divider()
            if these.count == 1 {
                Button("Open in Culture") { these[0].culture?.openIfTrusted() }
                Button("Show on Switchboard") { model.show(.switchboard, these[0].key) }
                Button("Rename…") { renaming = these[0] }
                Button("Copy Session ID") { NSPasteboard.copy(these[0].sessionID) }
            }
            Button("Copy Working Folder") { NSPasteboard.copy(these.map(\.cwd).joined(separator: "\n")) }
            Divider()
            Button("Stop Background Jobs") { act("jobs", list) }
            Button("Archive") { act("archive", list) }
        }
    }

    private func act(_ what: String, _ keys: [String]) { if !keys.isEmpty { Task { await dash.sessions(what, keys, SessionActs.act(keys, what)) } } }
}

private struct NameCell: View {
    let session: Session
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            WorkingDot(working: session.working)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(session.title).lineLimit(1)
                    if let c = session.cacophony, c.kind == "managed" { Tag("managed") }
                }
                if session.needs, let s = session.stopped {
                    Text(s.why).font(.caption).foregroundStyle(s.kind == "asked" ? Color.wait : .bad).lineLimit(1)
                }
            }
        }
    }
}

private struct ModelCell: View {
    let session: Session
    let full: Bool
    var body: some View {
        HStack(spacing: 6) {
            Text(full ? session.model ?? "" : session.modelShort).foregroundStyle(session.settingsUnread ? .tertiary : .primary).lineLimit(1).truncationMode(.head)
            Text(session.thinking ?? "").foregroundStyle(.secondary).layoutPriority(1)
        }
        .font(.callout)
        .help([session.model, session.thinking.map { "thinking \($0)" }].compactMap { $0 }.joined(separator: ", "))
    }
}

private struct ProjectCell: View {
    let session: Session
    var body: some View {
        Text(Words.path(session.project.isEmpty ? session.cwd : session.project)).font(.callout).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head).help(session.cwd)
    }
}

private struct ContextCell: View {
    let context: SessionContext
    var body: some View {
        HStack(spacing: 7) {
            Gauge(value: context.full) { EmptyView() }.gaugeStyle(.accessoryLinearCapacity).tint(context.full > 0.85 ? Color.wait : .accentColor).frame(width: 26).controlSize(.mini)
                .opacity(context.tokens == nil ? 0.3 : 1)
            Text(context.tokens.map(Sessions.tokens) ?? "–").font(.callout.monospacedDigit()).foregroundStyle(.secondary)
        }
        .help(context.said)
        .accessibilityElement(children: .ignore).accessibilityLabel(context.said)
    }
}

/// What the sessions picked are, what to say to them and what they run on.
struct SessionInspector: View {
    let picked: [Session]
    let all: Sessions
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @State private var edit = SessionEdit()
    @State private var left: Unfinished?
    @State private var busy = false
    @State private var asking: Ask?

    private enum Ask { case message, change }
    private var keys: [String] { picked.map(\.key) }
    private func common<V: Hashable>(_ of: (Session) -> V?) -> V? { Sessions.common(picked, of) ?? nil }

    var body: some View {
        if picked.isEmpty { ContentUnavailableView(model.composing || !model.words.isEmpty ? "Pick who to message" : "No Selection", systemImage: "person.2") }
        else {
            Form {
                Section { heading }
                if picked.count == 1, let s = picked[0].stopped { Section { StoppedBox(session: picked[0], stopped: s) } }
                else if picked.count == 1 { Section { LastWords(session: picked[0]) } }
                Section { Composer(picked: picked) { asking = .message } }
                Section("Settings") { settings }
                Section { actions }
            }
            .formStyle(.grouped)
            .onChange(of: keys) { edit = SessionEdit(); left = nil }
            .confirmationDialog(asking == .message ? "Send to \(picked.count) agents?" : "Change \(picked.count) sessions?", isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } })) {
                Button(asking == .message ? "Send" : "Change") { if asking == .message { Task { await model.message(keys) } } else { apply() } }
            }
        }
    }

    @ViewBuilder private var heading: some View {
        if picked.count == 1, let s = picked.first {
            VStack(alignment: .leading, spacing: 4) {
                Text(s.title).font(.headline).textSelection(.enabled)
                HStack(spacing: 8) {
                    NodeName(s.host)
                    Text(s.working ? "working" : "idle").font(.caption).foregroundStyle(s.working ? Color.ok : .secondary)
                    Ago(s.activeAtMs).font(.caption).foregroundStyle(.secondary)
                }
                Text(Words.path(s.cwd)).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
            }
            LabeledContent("Context", value: s.context.said)
            LabeledContent("Cacophony", value: [s.standing == "visiting" ? s.cacophony?.short ?? "" : s.standing, s.cacophony?.project ?? ""].filter { !$0.isEmpty }.joined(separator: " · "))
        } else {
            Text("\(picked.count) sessions").font(.headline)
            LabeledContent("Working", value: "\(picked.filter(\.working).count)")
        }
    }

    // MARK: settings

    @ViewBuilder private var settings: some View {
        let offered = all.offered(picked), levels = all.levels(picked, edit.model)
        Picker("Model", selection: $edit.model) {
            Text(common(\.model).map { all.model($0)?.name ?? $0 } ?? "Mixed").tag(nil as String?)
            Divider()
            ForEach(offered) { m in Text(all.providers > 1 ? "\(m.name) (\(m.provider))" : m.name).tag(m.id as String?) }
        }
        Picker("Thinking", selection: $edit.thinking) {
            Text(common(\.thinking) ?? "Mixed").tag(nil as String?)
            Divider()
            ForEach(levels, id: \.self) { Text($0).tag($0 as String?) }
        }
        TextField("Context limit", text: Binding(get: { edit.context ?? "" }, set: { edit.context = $0.isEmpty ? nil : $0 }), prompt: Text(common { $0.context.limit ?? $0.context.compactAt }.map(Sessions.tokens) ?? "mixed"))
        if let wrong = edit.wrong { Text(wrong).font(.caption).foregroundStyle(Color.bad) }
        Toggle("Compact now", isOn: $edit.compact)
        Picker("Visual thoughts", selection: $edit.thoughts) {
            Text(common(\.thoughts.choice) ?? "Mixed").tag(nil as String?)
            Divider()
            ForEach(["on", "off", "auto"], id: \.self) { Text($0).tag($0 as String?) }
        }
        TextField("Thoughts style", text: Binding(get: { edit.style ?? "" }, set: { edit.style = $0.isEmpty ? nil : $0 }), prompt: Text(common { $0.thoughts.style ?? "none" } ?? "mixed"))
        Picker("Cacophony", selection: $edit.cacophony) {
            Text(common(\.standing) ?? "Mixed").tag(nil as String?)
            Divider()
            Text("Register").tag("register" as String?); Text("Deregister").tag("deregister" as String?)
        }
        if !edit.isEmpty {
            HStack {
                Button("Revert") { edit = SessionEdit(); left = nil }
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button(left == nil ? "Apply" : "Try Again") { if picked.count > Sessions.confirmOver { asking = .change } else { apply() } }
                    .buttonStyle(.borderedProminent).disabled(!edit.ready || busy)
            }
        }
    }

    private func apply() {
        let asked = keys, sent = edit
        busy = true
        Task {
            defer { busy = false }
            var receipts: [SendReceipt] = [], undo: [String] = []
            for body in Unfinished.requests(sent, asked, left) {
                guard let r = await dash.sessions("set", asked, body, to: "/api/sessions/set") else { return }
                receipts += r.receipts
                if let u = r.undo { undo.append(u) }
            }
            guard asked == keys else { return }
            var now = sent
            left = Unfinished.after(asked, &now, left, receipts)
            edit = left == nil ? SessionEdit() : now
        }
    }

    // MARK: actions

    @ViewBuilder private var actions: some View {
        if picked.count == 1 { Button { picked[0].culture?.openIfTrusted() } label: { Label("Open in Culture", systemImage: "arrow.up.forward.app") } }
        if picked.contains(where: \.working) { Button { act("stop", picked.filter(\.working).map(\.key)) } label: { Label("Stop", systemImage: "stop.circle") } }
        SureButton("Stop Background Jobs", icon: "xmark.circle", ask: "Stop the background jobs of \(picked.count == 1 ? picked[0].title : "\(picked.count) sessions")?") { act("jobs", keys) }
        SureButton("Archive", icon: "archivebox", ask: "Archive \(picked.count == 1 ? picked[0].title : "\(picked.count) sessions")?") { act("archive", keys) }
    }
    private func act(_ what: String, _ keys: [String]) { Task { await dash.sessions(what, keys, SessionActs.act(keys, what)) } }
}

/// Why an agent stopped, its last words, and what gets it going.
private struct StoppedBox: View {
    let session: Session
    let stopped: Stopped
    @Environment(Dash.self) private var dash
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label(stopped.why, systemImage: stopped.kind == "asked" ? "bubble.left" : "exclamationmark.triangle").foregroundStyle(stopped.kind == "asked" ? Color.wait : .bad)
                Spacer(minLength: 0)
            }
            if let e = stopped.error { Text(e).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled).lineLimit(8) }
            if !stopped.said.isEmpty { Prose(stopped.said).font(.callout) }
            HStack {
                Button("Continue") { act("continue") }.buttonStyle(.borderedProminent)
                if !stopped.seen { Button("Leave") { act("leave") }.help("It is fine as it is") }
            }
        }
    }
    private func act(_ what: String) { Task { await dash.sessions(what, [session.key], SessionActs.act([session.key], what)) } }
}

/// What an agent said last, read when asked for.
private struct LastWords: View {
    let session: Session
    @Environment(Dash.self) private var dash
    @State private var said: String?
    @State private var open = false
    var body: some View {
        DisclosureGroup("Last words", isExpanded: $open) {
            if let said { Prose(said.isEmpty ? "Nothing yet" : said).font(.callout) } else { ProgressView().controlSize(.small) }
        }
        .task(id: "\(session.key) \(open) \(session.working)") {
            said = nil
            guard open else { return }
            let o = await dash.act { try await $0.get("/api/sessions/said?session=\(Query.escape(session.key))") }
            said = o?.str("said") ?? ""
        }
    }
}

/// A message to the agents picked.
struct Composer: View {
    let picked: [Session]
    let ask: () -> Void
    @Environment(AppModel.self) private var model
    @FocusState private var typing: Bool
    var body: some View {
        @Bindable var model = model
        VStack(alignment: .leading, spacing: 8) {
            TextField("Message", text: $model.words, prompt: Text("Message \(picked.count == 1 ? picked[0].title : "\(picked.count) agents")"), axis: .vertical)
                .labelsHidden().lineLimit(2...10).focused($typing)
            HStack {
                if picked.contains(where: \.working) {
                    Picker("When busy", selection: $model.steer) { Text("At its next step").tag(true); Text("After its turn").tag(false) }.labelsHidden().fixedSize()
                }
                Spacer()
                Button("Send") { if picked.count > Sessions.confirmOver { ask() } else { Task { await model.message(picked.map(\.key)) } } }
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(model.words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .onChange(of: model.composing, initial: true) { if model.composing { typing = true; model.composing = false } }
    }
}

private struct RenameSheet: View {
    let session: Session
    @Environment(Dash.self) private var dash
    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    var body: some View {
        Form { TextField("Name", text: $title) }
            .formStyle(.grouped).frame(width: 380)
            .onAppear { title = session.title }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Rename") { let t = title; dismiss(); Task { await dash.sessions("rename", [session.key], SessionActs.rename(session.key, t)) } }
                        .disabled(SessionActs.title(title).isEmpty || SessionActs.title(title) == session.title)
                }
            }
    }
}
