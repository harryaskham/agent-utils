import AgKit
import SwiftUI
import UniformTypeIdentifiers

/// The clips agents have shared.
struct AudioView: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @Environment(Player.self) private var player
    @State private var query = ""
    @State private var agent = ""
    @State private var host = ""
    @State private var picked: Set<String> = []

    var body: some View {
        let g = dash.audio, items = g?.matching(query, host: host.isEmpty ? nil : host, agent: agent.isEmpty ? nil : agent) ?? []
        VStack(spacing: 0) {
            if g == nil { Reading() }
            else {
                Table(of: Media.self, selection: $picked) {
                    TableColumn("Name") { m in
                        HStack(spacing: 9) {
                            Button { if player.clip == m { player.toggle() } else { play(m) } } label: { Image(systemName: player.clip == m && player.playing ? "pause.fill" : "play.fill").frame(width: 14) }
                                .buttonStyle(.borderless).foregroundStyle(player.clip == m ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary)).accessibilityLabel(player.clip == m && player.playing ? "Pause" : "Play")
                            VStack(alignment: .leading, spacing: 1) {
                                Text(m.name).lineLimit(1).fontWeight(player.clip == m ? .semibold : .regular)
                                if !m.description.isEmpty { Text(m.description).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                            }
                        }
                    }
                    .width(min: 200, ideal: 380)
                    TableColumn("Agent") { Text($0.agent).foregroundStyle(.secondary).lineLimit(1) }.width(min: 60, ideal: 110)
                    TableColumn("Node") { NodeName($0.host) }.width(min: 50, ideal: 80)
                    TableColumn("Length") { Text($0.durationMs.map(Words.clock) ?? "").monospacedDigit().foregroundStyle(.secondary) }.width(min: 44, ideal: 56)
                    TableColumn("Shared") { Ago($0.atMs).foregroundStyle(.secondary) }.width(min: 44, ideal: 60)
                } rows: {
                    ForEach(items) { m in TableRow(m).itemProvider { fileProvider(m.fileName, UTType(mimeType: m.mime) ?? .audio, dash.net) { try await Files.clip($0, m) } } }
                }
                .contextMenu(forSelectionType: String.self) { ids in
                    let these = items.filter { ids.contains($0.id) }
                    if let m = these.first {
                        Button("Play") { play(m) }
                        Button(these.count == 1 ? "Save…" : "Save \(these.count)…") { Files.save(dash, these.map { x in (x.fileName, { try await Files.clip($0, x) }) }) }
                        Button("Show in Finder") { Task { if let u = await dash.act({ try await Files.clip($0, m) }) { NSWorkspace.shared.activateFileViewerSelecting([u]) } } }
                        Divider()
                        Button("Only \(m.agent)") { agent = m.agent }
                    }
                } primaryAction: { ids in if let m = items.first(where: { ids.contains($0.id) }) { play(m) } }
                .onKeyPress(.space) { if player.clip != nil { player.toggle() } else if let m = items.first(where: { picked.contains($0.id) }) { play(m) }; return .handled }
                .overlay { if items.isEmpty { if query.isEmpty { ContentUnavailableView("Nothing shared yet", systemImage: "music.note") } else { ContentUnavailableView.search(text: query) } } }
            }
            if player.clip != nil { Divider(); PlayerBar() }
        }
        .navigationTitle("Audio")
        .navigationSubtitle(g.map { items.count == $0.items.count ? Words.count(items.count, "clip") : "\(items.count) of \($0.items.count)" } ?? "")
        .searchable(text: $query, placement: .toolbar, prompt: "Title, agent or node")
        .toolbar { ToolbarItem { AgentFilter(items: g?.items ?? [], agent: $agent, host: $host) } }
        .follows(.audio, .pulse)
        .onChange(of: model.media, initial: true) { if let id = model.media, let m = g?.items.first(where: { $0.id == id || $0.mediaID == id }) { model.media = nil; picked = [m.id]; play(m) } }
    }

    private func play(_ m: Media) { Task { await player.play(m, dash) } }
}

struct PlayerBar: View {
    @Environment(Player.self) private var player
    var body: some View {
        if let clip = player.clip {
            HStack(spacing: 12) {
                if player.loading { ProgressView().controlSize(.small).frame(width: 20) }
                else { Button { player.toggle() } label: { Image(systemName: player.playing ? "pause.fill" : "play.fill").font(.title3).frame(width: 20) }.buttonStyle(.borderless).accessibilityLabel(player.playing ? "Pause" : "Play") }
                Text(clip.name).fontWeight(.medium).lineLimit(1).frame(maxWidth: 240, alignment: .leading)
                Text(Words.clock(Int(player.seconds * 1000))).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                Slider(value: Binding(get: { player.seconds }, set: { player.seek($0) }), in: 0...max(player.length, 0.1)) { Text("Position") }.labelsHidden().controlSize(.small)
                Text(Words.clock(Int(player.length * 1000))).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                Button { player.stop() } label: { Image(systemName: "xmark") }.buttonStyle(.borderless).help("Stop").accessibilityLabel("Stop")
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
        }
    }
}
