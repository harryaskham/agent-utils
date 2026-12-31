import AgKit
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

/// The pictures agents have shared, each at its own shape, by day.
struct ImagesView: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @Environment(Prefs.self) private var prefs
    @State private var query = ""
    @State private var agent = ""
    @State private var host = ""
    @State private var picked: Set<String> = []
    @State private var width = 0.0
    @State private var viewing: Media?
    @State private var looking: URL?
    @FocusState private var focused: Bool

    private struct Day: Identifiable { let id: String; let items: [Media]; let rows: [Wall.Row] }

    var body: some View {
        @Bindable var prefs = prefs
        let g = dash.images, items = g?.matching(query, host: host.isEmpty ? nil : host, agent: agent.isEmpty ? nil : agent) ?? []
        Group {
            if g == nil { Reading() }
            else if let m = viewing { ImageViewer(media: m, all: items, step: { step($0, items) }) { viewing = nil } }
            else if items.isEmpty { if query.isEmpty { ContentUnavailableView("Nothing shared yet", systemImage: "photo.on.rectangle") } else { ContentUnavailableView.search(text: query) } }
            else { wall(items) }
        }
        .navigationTitle(viewing?.name ?? "Images")
        .navigationSubtitle(viewing.map { "\($0.agent) · \($0.host)" } ?? (g.map { items.count == $0.items.count ? Words.count(items.count, "image") : "\(items.count) of \($0.items.count)" } ?? ""))
        .searchable(text: $query, placement: .toolbar, prompt: "Label, agent or node")
        .toolbar {
            if viewing == nil {
                ToolbarItem { Slider(value: $prefs.rowHeight, in: 90...360) { Text("Size") }.frame(width: 110).controlSize(.small).help("How tall the rows are") }
                ToolbarItem { AgentFilter(items: g?.items ?? [], agent: $agent, host: $host) }
            }
        }
        .follows(.images, .pulse)
        .quickLookPreview($looking)
        .onChange(of: model.media, initial: true) { take() }
        .onChange(of: g?.items.count) { take() }
    }

    private func take() { if let id = model.media, let m = dash.images?.items.first(where: { $0.id == id || $0.mediaID == id }) { viewing = m; model.media = nil } }
    private func step(_ by: Int, _ items: [Media]) { if let v = viewing, let i = items.firstIndex(of: v), items.indices.contains(i + by) { viewing = items[i + by] } }

    private func wall(_ items: [Media]) -> some View {
        let now = Date().ms, inner = max(width - 32, 0)
        let days = Dictionary(grouping: items) { Words.day($0.atMs, now) }.sorted { $0.value[0].atMs > $1.value[0].atMs }
            .map { Day(id: $0.key, items: $0.value, rows: Wall.rows($0.value.map(\.aspect), width: inner, height: prefs.rowHeight, gap: 8)) }
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 8, pinnedViews: .sectionHeaders) {
                ForEach(days) { d in
                    Section {
                        ForEach(d.rows, id: \.items.lowerBound) { row in
                            HStack(spacing: 8) {
                                ForEach(Array(zip(row.items, row.widths)), id: \.0) { i, w in cell(d.items[i], items, w, row.height) }
                            }
                        }
                    } header: {
                        Text(d.id).font(.headline).padding(.vertical, 6).padding(.horizontal, 10).background(.bar, in: .capsule).padding(.top, 8)
                    }
                }
            }
            .padding(.horizontal, 16).padding(.bottom, 24)
        }
        .onGeometryChange(for: Double.self) { $0.size.width } action: { width = $0 }
        .focusable().focusEffectDisabled().focused($focused)
        .onAppear { focused = true }
        .onKeyPress(.space) { if let m = items.first(where: { picked.contains($0.id) }) { look(m) }; return .handled }
        .onKeyPress(.return) { if let m = items.first(where: { picked.contains($0.id) }) { viewing = m }; return .handled }
        .onKeyPress(keys: [.leftArrow, .rightArrow], phases: [.down, .repeat]) { k in
            let at = items.firstIndex { picked.contains($0.id) } ?? -1, to = min(max(at + (k.key == .leftArrow ? -1 : 1), 0), items.count - 1)
            picked = [items[to].id]
            return .handled
        }
        .onTapGesture { picked = [] }
    }

    private func cell(_ m: Media, _ items: [Media], _ w: Double, _ h: Double) -> some View {
        RemoteImage(path: "/gallery/thumb/" + m.src, side: max(w, h))
            .frame(width: w, height: h).clipShape(.rect(cornerRadius: 6))
            .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(picked.contains(m.id) ? AnyShapeStyle(.tint) : AnyShapeStyle(.separator.opacity(0.6)), lineWidth: picked.contains(m.id) ? 3 : 0.5) }
            .contentShape(.rect)
            .onTapGesture(count: 2) { viewing = m }
            .simultaneousGesture(TapGesture().onEnded { focused = true; if NSEvent.modifierFlags.contains(.command) { picked.formSymmetricDifference([m.id]) } else { picked = [m.id] } })
            .onDrag { provider(m) }
            .contextMenu {
                let these = picked.contains(m.id) ? items.filter { picked.contains($0.id) } : [m]
                Button("Open") { viewing = m }
                Button("Quick Look") { look(m) }
                Button("Open in Preview") { Task { if let u = await dash.act({ try await Files.image($0, m) }) { NSWorkspace.shared.open(u) } } }
                Divider()
                Button("Copy") { Task { if let u = await dash.act({ try await Files.image($0, m) }), let i = NSImage(contentsOf: u) { NSPasteboard.general.clearContents(); NSPasteboard.general.writeObjects([i, u as NSURL]) } } }
                Button(these.count == 1 ? "Save…" : "Save \(these.count)…") { Files.save(dash, these.map { x in (x.fileName, { try await Files.image($0, x) }) }) }
                Divider()
                Button("Only \(m.agent)") { agent = m.agent }
            }
            .help("\(m.name)\n\(m.agent) · \(m.host) · \(Words.time(m.atMs))")
            .accessibilityElement().accessibilityLabel("\(m.name), from \(m.agent)").accessibilityAddTraits(picked.contains(m.id) ? [.isImage, .isSelected, .isButton] : [.isImage, .isButton])
    }

    private func look(_ m: Media) { Task { looking = await dash.act { try await Files.image($0, m) } } }
    private func provider(_ m: Media) -> NSItemProvider { fileProvider(m.fileName, UTType(mimeType: m.mime) ?? .image, dash.net) { try await Files.image($0, m) } }
}

/// A file dragged out of the window: read from the dash when it is dropped.
func fileProvider(_ name: String, _ type: UTType, _ net: Net?, _ get: @escaping @MainActor (Net) async throws -> URL) -> NSItemProvider {
    let p = NSItemProvider()
    p.suggestedName = name
    p.registerFileRepresentation(for: type, visibility: .all) { @Sendable done in
        let answer = Answer(give: done)
        Task { @MainActor in
            guard let net else { answer.give(nil, false, DashError(text: "No dash")); return }
            do { answer.give(try await get(net), false, nil) } catch { answer.give(nil, false, error) }
        }
        return nil
    }
    return p
}
/// The system's own completion, which may be called from any thread but is not said to be.
private nonisolated struct Answer: @unchecked Sendable { let give: (URL?, Bool, (any Error)?) -> Void }

struct AgentFilter: View {
    let items: [Media]
    @Binding var agent: String
    @Binding var host: String
    var body: some View {
        Menu {
            Picker("Agent", selection: $agent) { Text("Every Agent").tag(""); ForEach(Set(items.map(\.agent)).sorted(), id: \.self) { Text($0).tag($0) } }
            Picker("Node", selection: $host) { Text("Every Node").tag(""); ForEach(Set(items.map(\.host)).sorted(), id: \.self) { Text($0).tag($0) } }
        } label: { Label("Filter", systemImage: agent.isEmpty && host.isEmpty ? "line.3.horizontal.decrease" : "line.3.horizontal.decrease.circle.fill") }
        .help("Show one agent's or one node's")
    }
}

/// One picture, as large as the window: pinch or scroll with ⌘ to look closer.
private struct ImageViewer: View {
    let media: Media
    let all: [Media]
    let step: (Int) -> Void
    let close: () -> Void
    @Environment(Dash.self) private var dash
    @State private var image: NSImage?
    @State private var file: URL?
    @FocusState private var focused: Bool

    var body: some View {
        let at = all.firstIndex(of: media)
        ZStack {
            if let image { Zoom(image: image) } else { ProgressView() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background.secondary)
        .focusable().focusEffectDisabled().focused($focused)
        .onAppear { focused = true }
        .onKeyPress(.leftArrow) { step(-1); return .handled }
        .onKeyPress(.rightArrow) { step(1); return .handled }
        .onKeyPress(.escape) { close(); return .handled }
        .toolbar {
            ToolbarItem(placement: .navigation) { Button(action: close) { Label("All Images", systemImage: "chevron.left") }.help("All images") }
            ToolbarItemGroup {
                Button { step(-1) } label: { Label("Newer", systemImage: "chevron.up") }.disabled(at.map { $0 == 0 } ?? true)
                Button { step(1) } label: { Label("Older", systemImage: "chevron.down") }.disabled(at.map { $0 == all.count - 1 } ?? true)
            }
            ToolbarItem { if let file { ShareLink(item: file) } }
            ToolbarItem { Button { Files.save(dash, [(media.fileName, { try await Files.image($0, media) })]) } label: { Label("Save", systemImage: "square.and.arrow.down") }.help("Save a copy") }
        }
        .task(id: media.id) {
            image = nil; file = nil
            guard let f = await dash.act({ try await Files.image($0, media) }), !Task.isCancelled else { return }
            file = f
            image = NSImage(contentsOf: f)
        }
    }
}

private struct Zoom: NSViewRepresentable {
    let image: NSImage
    func makeNSView(context: Context) -> NSScrollView {
        let s = NSScrollView(), v = NSImageView()
        v.imageScaling = .scaleProportionallyUpOrDown
        s.contentView = Centred(); s.documentView = v; s.allowsMagnification = true; s.minMagnification = 0.1; s.maxMagnification = 12; s.drawsBackground = false
        s.hasVerticalScroller = true; s.hasHorizontalScroller = true; s.autohidesScrollers = true
        return s
    }
    func updateNSView(_ s: NSScrollView, context: Context) {
        guard let v = s.documentView as? NSImageView, v.image !== image else { return }
        v.image = image
        // Its own pixels, so a screenshot of a Retina screen is shown at the size it was on that screen or fitted.
        let rep = image.representations.first, size = CGSize(width: max(rep?.pixelsWide ?? 0, 0), height: max(rep?.pixelsHigh ?? 0, 0))
        v.frame = CGRect(origin: .zero, size: size.width > 0 ? size : image.size)
        DispatchQueue.main.async { s.magnify(toFit: v.frame); if s.magnification > 1 { s.magnification = 1 } }
    }
    private final class Centred: NSClipView {
        override func constrainBoundsRect(_ proposed: NSRect) -> NSRect {
            var r = super.constrainBoundsRect(proposed)
            guard let d = documentView else { return r }
            if r.width > d.frame.width { r.origin.x = (d.frame.width - r.width) / 2 }
            if r.height > d.frame.height { r.origin.y = (d.frame.height - r.height) / 2 }
            return r
        }
    }
}
