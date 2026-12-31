import AgKit
import SwiftUI

/// Loops, schedules and goals running in the fleet's sessions.
struct LoopsView: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @State private var query = ""

    var body: some View {
        let sessions = dash.fleet.loops.flatMap(\.sessions).filter { s in query.isEmpty || "\(s.title) \(s.host) \(s.loops.map(\.prompt).joined(separator: " "))".localizedCaseInsensitiveContains(query) }
            .sorted { ($0.loops.compactMap(\.nextAtMs).min() ?? .max, $0.id) < ($1.loops.compactMap(\.nextAtMs).min() ?? .max, $1.id) }
        Group {
            if !dash.fleetRead { Reading() }
            else {
                List {
                    ForEach(sessions) { s in
                        Section { ForEach(s.loops) { LoopRow(session: s, loop: $0) } } header: {
                            HStack(spacing: 7) {
                                WorkingDot(working: s.working)
                                Button(s.title) { model.show(.sessions, s.id) }.buttonStyle(.plain)
                                NodeName(s.host)
                            }
                        }
                    }
                }
                .listStyle(.inset)
                .overlay { if sessions.isEmpty { if query.isEmpty { ContentUnavailableView("Nothing repeats", systemImage: "repeat") } else { ContentUnavailableView.search(text: query) } } }
            }
        }
        .navigationTitle("Loops")
        .navigationSubtitle(dash.fleetRead ? [Words.count(dash.fleet.loopCount, "loop"), Words.count(dash.fleet.goalCount, "goal")].joined(separator: " · ") : "")
        .searchable(text: $query, placement: .toolbar, prompt: "Agent, node or prompt")
        .follows(.fleet, .pulse)
    }
}

private struct LoopRow: View {
    let session: LoopSession
    let loop: Loop
    @Environment(Dash.self) private var dash
    private static let icons = ["goal": "target", "after": "clock.arrow.circlepath", "cron": "calendar"]

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: LoopRow.icons[loop.kind] ?? "repeat").foregroundStyle(loop.paused == nil ? AnyShapeStyle(.tint) : AnyShapeStyle(Color.wait)).frame(width: 18)
            VStack(alignment: .leading, spacing: 3) {
                Text(loop.prompt).lineLimit(3).textSelection(.enabled)
                Text(loop.schedule + (loop.paused.map { $0.isEmpty ? " · paused" : " · paused: \($0)" } ?? "")).font(.caption).foregroundStyle(loop.paused == nil ? AnyShapeStyle(.secondary) : AnyShapeStyle(Color.wait))
            }
            Spacer(minLength: 12)
            if let next = loop.nextAtMs {
                TimelineView(.periodic(from: .now, by: next - Date().ms < 3_600_000 ? 1 : 30)) { t in Text(Words.until(next, t.date.ms)).font(.callout.monospacedDigit()).foregroundStyle(.secondary) }
                    .help(Words.date(next).formatted(date: .abbreviated, time: .shortened))
            }
            if loop.paused != nil { Button("Resume") { Task { await dash.loop(session, loop, "resume") } } }
            SureButton("Stop", ask: "Stop \(loop.name) in \(session.title)?") { Task { await dash.loop(session, loop, "stop") } }
        }
        .padding(.vertical, 4)
        .contextMenu { Button("Copy Prompt") { NSPasteboard.copy(loop.prompt) } }
    }
}
