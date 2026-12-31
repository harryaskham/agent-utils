import AgKit
import SwiftUI

/// How the agents picked speak: what they have now shows in each field, and only what is filled in changes.
struct SoundInspector: View {
    let board: Board
    let keys: [String]
    @Environment(Dash.self) private var dash
    @State private var edit = SoundEdit()

    var body: some View {
        Form {
            Section { Text(keys.count == 1 ? board.agent(keys[0])?.title ?? "" : "\(keys.count) agents").font(.headline) }
            ForEach(VoiceChannel.allCases, id: \.self) { c in
                Section(c.label) { ForEach(Sound.keys[c]!, id: \.self) { field(c, $0) } }
            }
            if !edit.isEmpty {
                HStack {
                    Button("Revert") { edit = SoundEdit() }
                    Spacer()
                    Button("Apply") { apply() }.buttonStyle(.borderedProminent).disabled(!edit.ready)
                }
            }
        }
        .formStyle(.grouped)
        .onChange(of: keys) { edit = SoundEdit() }
    }

    private static let labels = ["voice": "Voice", "speed": "Speed", "style": "Style", "prefix": "Said before", "suffix": "Said after", "choices": "Questions", "priority": "From priority",
                                 "rewrite": "Rewrite", "phases": "Tool use", "reasoning_summaries": "Reasoning"]

    @ViewBuilder private func field(_ c: VoiceChannel, _ key: String) -> some View {
        let label = SoundInspector.labels[key] ?? key, now = board.now(keys, c, key)
        switch key {
        case "choices", "reasoning_summaries": pick(label, c, key, now, [(.flag(true), "on"), (.flag(false), "off")])
        case "priority": pick(label, c, key, now.uppercased(), Sound.priorities.map { (.text($0), $0.uppercased()) })
        case "phases": pick(label, c, key, now, Sound.phases.map { (.text($0), $0) })
        case "rewrite": pick(label, c, key, now, board.rewrites.map { (.text($0.name), $0.name) })
        default:
            let text = Binding<String>(get: { if case .text(let s)? = edit[c, key] { s } else { "" } }, set: { edit[c, key] = $0.isEmpty ? nil : .text($0) })
            HStack(spacing: 4) {
                TextField(label, text: text, prompt: Text(key == "voice" ? Sound.voiceLabel(now) : now.isEmpty ? "none" : now)).foregroundStyle(edit.bad(c, key) ? AnyShapeStyle(Color.bad) : AnyShapeStyle(.primary))
                let offers = key == "voice" ? board.voices : key == "style" ? ["auto", "none"] + board.seen("style").filter { $0 != "auto" && $0 != "none" } : []
                if !offers.isEmpty || key == "prefix" || key == "suffix" {
                    Menu { 
                        ForEach(offers, id: \.self) { o in Button(key == "voice" ? Sound.voiceLabel(o) : o) { text.wrappedValue = o } }
                        if key == "prefix" || key == "suffix" { Button("None") { edit[c, key] = .text("") } }
                    } label: { Image(systemName: "chevron.up.chevron.down") }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().accessibilityLabel("\(label) choices")
                }
            }
        }
    }

    private func pick(_ label: String, _ c: VoiceChannel, _ key: String, _ now: String, _ choices: [(Setting, String)]) -> some View {
        Picker(label, selection: Binding(get: { edit[c, key] }, set: { edit[c, key] = $0 })) {
            Text(now.isEmpty ? "–" : now).tag(nil as Setting?)
            Divider()
            ForEach(choices, id: \.0) { Text($0.1).tag($0.0 as Setting?) }
        }
    }

    private func apply() {
        let body = edit.json(keys), who = keys.count == 1 ? board.agent(keys[0])?.title ?? "it" : Words.count(keys.count, "agent")
        edit = SoundEdit()
        Task { await dash.change("/api/switchboard/set", body, "Changed \(who)") }
    }
}

/// The fleet's speech defaults: what each is, who follows it, and what brings the rest back.
struct DefaultsInspector: View {
    let board: Board
    var body: some View {
        Form {
            Section("Defaults") { ForEach(board.follows) { DefaultField(board: board, row: $0) } }
        }
        .formStyle(.grouped)
        .overlay { if board.follows.isEmpty { ContentUnavailableView("No Defaults", systemImage: "slider.horizontal.3") } }
    }
}

private struct DefaultField: View {
    let board: Board
    let row: DefaultRow
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @State private var editing = false
    @State private var typed = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            LabeledContent(row.label) {
                if let choices = Defaults.choices(board, row.setting) {
                    Picker(row.label, selection: Binding(get: { row.value ?? "" }, set: { set($0) })) {
                        if row.value == nil { Text("not set").tag("") }
                        ForEach(choices, id: \.self) { Text(Defaults.text(row.setting, $0)).tag($0) }
                    }
                    .labelsHidden().fixedSize()
                } else {
                    Button(Defaults.said(board, row)) { typed = row.value ?? ""; editing = true }
                        .popover(isPresented: $editing) { editor }
                }
            }
            HStack(spacing: 6) {
                Text(Defaults.who(row)).font(.caption).foregroundStyle(.secondary)
                Spacer()
                if row.own > 0 {
                    if row.differ > 0 { Button("Show") { model.routed = Set(Defaults.differ(board, row).map(\.agent.key)) }.help("Select the agents that differ") }
                    SureButton("Follow", ask: "\(Words.count(row.own, "agent")) will follow the default for “\(row.label)”") { follow() }
                }
            }
            .controlSize(.small).buttonStyle(.borderless)
        }
    }

    private var editor: some View {
        VStack(alignment: .leading, spacing: 10) {
            TextField(row.label, text: $typed).frame(width: 220).onSubmit { if Defaults.valid(row.setting, typed) { set(typed) } }
            let offers = Defaults.offers(board, row.setting)
            if !offers.isEmpty {
                List(offers, id: \.self) { o in Button(Defaults.text(row.setting, o)) { set(o) }.buttonStyle(.plain) }.frame(width: 220, height: min(Double(offers.count) * 26 + 16, 220)).listStyle(.bordered)
            }
            HStack { Spacer(); Button("Set") { set(typed) }.buttonStyle(.borderedProminent).disabled(!Defaults.valid(row.setting, typed) || typed == row.value) }
        }
        .padding(14)
    }

    private func set(_ value: String) {
        editing = false
        let was = row.value, setting = row.setting
        let undo = was.map { w in { @MainActor in _ = Task { await dash.change("/api/switchboard/default", Defaults.change(setting, w), "Put back") } } }
        Task { await dash.change("/api/switchboard/default", Defaults.change(setting, value), "\(row.label): \(Defaults.text(setting, value))", undo: undo) }
    }
    private func follow() {
        let back = Defaults.giveBack(board, row)
        let undo = { @MainActor in _ = Task {
            if !back.commands.isEmpty { await dash.send(back.commands, undone: true) }
            for b in back.bodies { await dash.change("/api/switchboard/set", b, "Put back") }
        } }
        Task { await dash.change("/api/switchboard/follow", Defaults.follow(row), "\(row.label): everyone follows", undo: back.commands.isEmpty && back.bodies.isEmpty ? nil : undo) }
    }
}
