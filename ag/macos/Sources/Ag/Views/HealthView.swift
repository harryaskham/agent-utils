import AgKit
import SwiftUI

/// Each node and what was checked on it.
struct HealthView: View {
    @Environment(Dash.self) private var dash
    @State private var picked: Set<String> = []

    var body: some View {
        let fleet = dash.fleet, order = ["error": 0, "warn": 1, "ok": 2, "skip": 3, "offline": 4]
        let nodes = fleet.health.sorted { (order[$0.status] ?? 2, $0.host) < (order[$1.status] ?? 2, $1.host) }
        Group {
            if !dash.fleetRead || nodes.isEmpty { Reading() }
            else {
                Table(nodes, selection: $picked) {
                    TableColumn("Node") { n in
                        HStack(spacing: 7) { Image(systemName: "circle.fill").font(.system(size: 7)).foregroundStyle(Color.state(n.status)); Text(n.host).font(.body.monospaced()) }
                            .accessibilityElement(children: .ignore).accessibilityLabel("\(n.host), \(n.status)")
                    }
                    .width(min: 80, ideal: 110)
                    TableColumnForEach(fleet.checkNames, id: \.self) { name in
                        TableColumn(name) { n in CheckCell(check: n.check(name) ?? (name == fleet.checkNames.first ? n.check("node") : nil)) }.width(min: 60, ideal: 130)
                    }
                }
                .contextMenu(forSelectionType: String.self) { keys in
                    Button("Copy") { NSPasteboard.copy(nodes.filter { keys.contains($0.host) }.map { n in n.host + "\n" + n.checks.map { "  \($0.name): \($0.status) \($0.summary)" }.joined(separator: "\n") }.joined(separator: "\n")) }
                }
            }
        }
        .navigationTitle("Health")
        .navigationSubtitle(counts(fleet.healthCounts))
        .toolbar { ToolbarItem { Button { Task { await dash.refresh() } } label: { Label("Check Now", systemImage: "arrow.clockwise") }.help("Check every node now") } }
        .follows(.fleet, .pulse)
    }

    private func counts(_ c: HealthCounts) -> String {
        guard dash.fleetRead else { return "" }
        return [c.error > 0 ? "\(c.error) failing" : nil, c.warn > 0 ? "\(c.warn) warning" : nil, "\(c.ok) ok", c.offline > 0 ? "\(c.offline) offline" : nil,
                dash.fleet.healthMs > 0 ? "checked \(Words.time(dash.fleet.healthMs))" : nil].compactMap { $0 }.joined(separator: " · ")
    }
}

private struct CheckCell: View {
    let check: Check?
    var body: some View {
        if let c = check {
            Text(c.summary).font(.callout).lineLimit(1).foregroundStyle(c.status == "ok" ? AnyShapeStyle(.primary) : c.status == "warn" || c.status == "error" ? AnyShapeStyle(Color.state(c.status)) : AnyShapeStyle(.tertiary))
                .help("\(c.name): \(c.summary)")
        }
    }
}
