import AgKit
import SwiftUI

/// What agents say, as they say it.
struct SpeechView: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @State private var query = ""
    @State private var kind = ""
    @State private var host = ""
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var atEnd = true

    private static let kinds = [("", "All"), ("tts", "Speech"), ("narrate", "Narration"), ("choices", "Questions"), ("read", "Reading")]

    var body: some View {
        let lines = dash.speech.matching(query, host: host.isEmpty ? nil : host, kind: kind.isEmpty ? nil : kind)
        VStack(spacing: 0) {
            if dash.features.answersOffered { AnswersStrip(); Divider() }
            if !dash.speechRead { Reading() }
            else if lines.isEmpty {
                if query.isEmpty { ContentUnavailableView("Nothing said yet", systemImage: "waveform") } else { ContentUnavailableView.search(text: query) }
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(lines.enumerated()), id: \.element.id) { i, s in
                            SpeechLine(line: s, first: i == 0 || lines[i - 1].agent != s.agent || lines[i - 1].host != s.host || s.atMs - lines[i - 1].atMs > 300_000)
                        }
                    }
                    .padding(.vertical, 12)
                    .scrollTargetLayout()
                }
                .scrollPosition($position)
                .defaultScrollAnchor(.bottom)
                .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.containerSize.height >= $0.contentSize.height - 60 } action: { atEnd = $1 }
                .onChange(of: lines.last?.id) { if atEnd { withAnimation { position.scrollTo(edge: .bottom) } } }
                .overlay(alignment: .bottomTrailing) {
                    if !atEnd {
                        Button { withAnimation { position.scrollTo(edge: .bottom) } } label: { Image(systemName: "arrow.down").padding(4) }
                            .buttonStyle(.glass).buttonBorderShape(.circle).padding(18).help("Newest").accessibilityLabel("Newest")
                    }
                }
            }
        }
        .navigationTitle("Speech")
        .navigationSubtitle(subtitle)
        .searchable(text: $query, placement: .toolbar, prompt: "Words, agent or node")
        .toolbar {
            ToolbarItem { Picker("Kind", selection: $kind) { ForEach(SpeechView.kinds, id: \.0) { Text($0.1).tag($0.0) } }.pickerStyle(.menu) }
            ToolbarItem {
                Picker("Node", selection: $host) {
                    Text("Every node").tag("")
                    ForEach(dash.speech.nodes) { Text($0.host).tag($0.host) }
                }
                .pickerStyle(.menu)
            }
        }
        .follows(.speech, .fleet)
        .task(id: dash.features.answersOffered) { if dash.features.answersOffered { await dash.hold(.answers) } }
    }

    private var subtitle: String {
        let nodes = dash.speech.nodes, up = nodes.filter { $0.state == "connected" }.count
        guard dash.speechRead else { return "" }
        let ill = nodes.filter { $0.state == "error" }.map(\.host)
        return (["\(up) of \(nodes.count) nodes"] + (ill.isEmpty ? [] : ["\(ill.joined(separator: ", ")) failing"])).joined(separator: " · ")
    }
}

private struct SpeechLine: View {
    let line: Speech
    let first: Bool
    @Environment(AppModel.self) private var model

    private var color: Color { switch line.kind { case "narrate": .wait; case "choices": .voice; case "read": .secondary; default: .ok } }
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(Words.time(line.atMs)).font(.caption.monospacedDigit()).foregroundStyle(.tertiary).frame(width: 38, alignment: .trailing)
            VStack(alignment: .leading, spacing: 3) {
                if first {
                    HStack(spacing: 7) {
                        Button(line.agent.isEmpty ? line.host : line.agent) { if let k = line.key { model.show(.switchboard, k) } }.buttonStyle(.plain).fontWeight(.semibold).disabled(line.key == nil)
                        NodeName(line.host)
                    }
                }
                Text(Prose.read(line.shown + (line.truncated ? "…" : ""))).foregroundStyle(line.kind == "narrate" ? .secondary : .primary).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.leading, 12)
            .overlay(alignment: .leading) { Rectangle().fill(color).frame(width: 2.5) }
        }
        .frame(maxWidth: 820, alignment: .leading)
        .padding(.top, first ? 12 : 3).padding(.horizontal, 16)
        .contextMenu {
            Button("Copy") { NSPasteboard.copy(line.text) }
            if let k = line.key {
                Divider()
                Button("Show on Switchboard") { model.show(.switchboard, k) }
                Button("Message \(line.agent)…") { model.show(.sessions, k); model.composing = true }
                Button("Open in Culture") { Culture.link(host: line.host + "-pi-daemon", session: "ahp-session:/" + line.session)?.openIfTrusted() }
            }
        }
        .help(SpeechLine.names[line.kind] ?? line.kind)
        .accessibilityElement(children: .combine)
    }
    static let names = ["tts": "Speech", "narrate": "Narration", "choices": "A question read aloud", "read": "Reading"]
}

/// The answers experiment: whom each spoken reply was meant for, as the dash would have picked.
private struct AnswersStrip: View {
    @Environment(Dash.self) private var dash
    @State private var open = false
    @State private var words: [String: String] = [:]

    var body: some View {
        if let v = dash.answers {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 12) {
                    Picker("Answers", selection: Binding(get: { v.mode }, set: { set(["mode": .string($0)]) })) {
                        Text("Off").tag("off"); Text("Watch").tag("watch")
                        if v.sendAfter != nil, v.short == 0 || v.mode == "send" { Text("Send").tag("send") }
                    }
                    .pickerStyle(.segmented).fixedSize()
                    Text(v.said).font(.callout).foregroundStyle(v.trouble == nil ? AnyShapeStyle(.secondary) : AnyShapeStyle(Color.bad)).lineLimit(1)
                    Spacer()
                    if let k = v.keys { Toggle("Keys", isOn: Binding(get: { k.on }, set: { set(["keys": .bool($0)]) })).toggleStyle(.switch).controlSize(.mini).help(v.keysSaid) }
                    if v.total > 0 { Button("\(v.right) of \(v.right + v.wrong) right") { open.toggle() }.buttonStyle(.link) }
                }
                if open {
                    ScrollView { LazyVStack(alignment: .leading, spacing: 8) { ForEach(v.picks) { row($0) }; if !v.aside.isEmpty { Text("Left alone: " + v.aside.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary) } } }.frame(maxHeight: 240)
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 9)
        }
    }

    private func row(_ p: AnswersView.Pick) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(Words.time(p.atMs)).font(.caption.monospacedDigit()).foregroundStyle(.tertiary)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(p.to ?? "Nobody").fontWeight(.medium).foregroundStyle(p.to == nil ? .secondary : .primary)
                    Text([p.why, p.gap].compactMap { $0 }.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
                    if let s = p.sent { Tag(AnswersView.sent(s), s == "failed" || s == "unsure" ? .bad : .secondary) }
                }
                Text(words[p.id].map { "“\($0)”" } ?? Words.count(p.words, "word")).font(.callout).foregroundStyle(.secondary).lineLimit(3)
                    .task(id: p.id) { if words[p.id] == nil, let o = try? await dash.net?.post("/api/answers/words", ["pick": .string(p.id)]), let t = o.strOrNil("text") { words[p.id] = t } }
            }
            Spacer()
            if p.sent == "waiting" { Button("Stop") { set(["pick": .string(p.id), "stop": true]) } }
            else {
                verdict(p, "right", "hand.thumbsup"); verdict(p, "wrong", "hand.thumbsdown")
            }
        }
    }
    private func verdict(_ p: AnswersView.Pick, _ v: String, _ icon: String) -> some View {
        Button { set(["pick": .string(p.id), "verdict": p.verdict == v ? .null : .string(v)]) } label: { Image(systemName: p.verdict == v ? icon + ".fill" : icon) }.buttonStyle(.borderless).help(v.capitalized).accessibilityLabel(v)
    }
    private func set(_ body: JSON) { Task { await dash.act { try await $0.post("/api/answers/set", body) } } }
}
