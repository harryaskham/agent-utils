import AgKit
import SwiftUI
import UniformTypeIdentifiers

/// The fleet's Cursive canvases as they were last drawn.
struct CanvasesView: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @State private var query = ""
    @State private var picked: String?

    var body: some View {
        let all = dash.canvases, items = all?.matching(query) ?? []
        Group {
            if all == nil { Reading() }
            else if items.isEmpty { if query.isEmpty { ContentUnavailableView("No canvases", systemImage: "scribble.variable") } else { ContentUnavailableView.search(text: query) } }
            else {
                ScrollViewReader { reader in
                    ScrollView {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 260, maximum: 420), spacing: 18)], spacing: 20) {
                            ForEach(items) { c in
                                card(c).id(c.id)
                            }
                        }
                        .padding(20)
                    }
                    .onChange(of: model.canvas, initial: true) { if let id = model.canvas { picked = id; reader.scrollTo(id, anchor: .center); model.canvas = nil } }
                }
            }
        }
        .navigationTitle("Canvases")
        .navigationSubtitle(all.map { _ in Words.count(items.count, "canvas", "canvases") + (dash.fleet.canvasesLive == "following" ? " · live" : "") } ?? "")
        .searchable(text: $query, placement: .toolbar, prompt: "Name, node or what it says")
        .follows(.canvases, .fleet, .pulse)
    }

    private func card(_ c: CanvasEntry) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Group {
                if c.rendered { RemoteImage(path: Pathway.canvases.root + c.src, side: 420, fill: false) }
                else { ZStack { Rectangle().fill(.quaternary.opacity(0.5)); Label(c.error ?? "Not drawn yet", systemImage: "scribble").font(.callout).foregroundStyle(.secondary).padding() } }
            }
            .aspectRatio(1.6, contentMode: .fit)
            .clipShape(.rect(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(picked == c.id ? AnyShapeStyle(.tint) : AnyShapeStyle(.separator), lineWidth: picked == c.id ? 3 : 0.5) }
            HStack(spacing: 7) {
                Text(c.canvasID).fontWeight(.medium).lineLimit(1)
                NodeName(c.host)
                Spacer(minLength: 4)
                Ago(c.updatedMs).font(.caption).foregroundStyle(.tertiary)
            }
        }
        .contentShape(.rect)
        .onTapGesture(count: 2) { c.app?.openIfTrusted() }
        .simultaneousGesture(TapGesture().onEnded { picked = c.id })
        .onDrag { fileProvider("\(c.canvasID).\(c.format)", c.format == "svg" ? .svg : .png, dash.net) { try await Files.get($0, Pathway.canvases.root + c.src, as: "\(c.canvasID).\(c.format)") } }
        .contextMenu {
            Button("Open in Cursive") { c.app?.openIfTrusted() }
            if let page = c.live.flatMap(URL.init) { Button("Open in Browser") { page.openIfTrusted() } }
            Button("Save…") { Files.save(dash, [("\(c.canvasID).\(c.format)", { try await Files.get($0, Pathway.canvases.root + c.src, as: "\(c.canvasID).\(c.format)") })]) }
            Button("Copy Text") { NSPasteboard.copy(c.text) }.disabled(c.text.isEmpty)
        }
        .help("Double-click to open in Cursive")
        .accessibilityElement(children: .combine).accessibilityAddTraits(.isButton).accessibilityAction { c.app?.openIfTrusted() }
    }
}
