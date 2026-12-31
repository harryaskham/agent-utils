import AgKit
import SwiftUI

/// Messages agents hold for each other: who waits on what, and what wakes them.
struct MailView: View {
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash
    @State private var query = ""
    @State private var show = MailBoard.Show.unread
    @State private var sort = MailBoard.Sort.urgent
    @State private var picked: Set<String> = []
    @State private var waking: [String]?

    var body: some View {
        let board = dash.mail, rows = board?.matching(show, query, sort) ?? []
        Group {
            if let board {
                HSplitView {
                    List(rows, selection: $picked) { MailboxRow(box: $0).tag($0.key) }
                        .listStyle(.inset)
                        .contextMenu(forSelectionType: String.self) { keys in
                            let held = keys.filter { (board.mailbox($0)?.pending ?? 0) > 0 }
                            Button("Wake") { wake(Array(held)) }.disabled(held.isEmpty)
                            Button("Cancel Held Messages") { Task { await dash.mail("Canceled", Mail.cancelAll(Array(held))) } }.disabled(held.isEmpty)
                            if keys.count == 1, let k = keys.first { Divider(); Button("Show in Sessions") { model.show(.sessions, k) } }
                        }
                        .overlay { if rows.isEmpty { if query.isEmpty { ContentUnavailableView(show == .all ? "No mail" : "No unread mail", systemImage: "tray") } else { ContentUnavailableView.search(text: query) } } }
                        .frame(minWidth: 240, idealWidth: 310, maxWidth: 440)
                    Group {
                        if picked.count == 1, let box = picked.first.flatMap(board.mailbox) { MailboxDetail(box: box) { wake([box.key], $0) }.id(box.key) }
                        else if picked.count > 1 {
                            let held = picked.filter { (board.mailbox($0)?.pending ?? 0) > 0 }
                            VStack(spacing: 14) {
                                Text("\(picked.count) mailboxes").font(.title2.weight(.semibold))
                                HStack {
                                    Button("Wake") { wake(Array(held)) }.buttonStyle(.borderedProminent)
                                    SureButton("Cancel Held", ask: "Cancel every held message in \(held.count) mailboxes?") { Task { await dash.mail("Canceled", Mail.cancelAll(Array(held))) } }
                                }
                                .disabled(held.isEmpty)
                            }
                        } else { Color.clear }
                    }
                    .frame(minWidth: 380, maxWidth: .infinity, maxHeight: .infinity)
                }
            } else { Reading() }
        }
        .navigationTitle("Mail")
        .navigationSubtitle(subtitle(board))
        .searchable(text: $query, placement: .toolbar, prompt: "Agent, sender, node or text")
        .toolbar {
            ToolbarItem {
                Picker("Show", selection: $show) { ForEach(MailBoard.Show.allCases, id: \.self) { Text($0.rawValue.capitalized).tag($0) } }.pickerStyle(.segmented)
            }
            ToolbarItem {
                Menu { Picker("Sort", selection: $sort) { Text("Most Urgent").tag(MailBoard.Sort.urgent); Text("Oldest Waiting").tag(MailBoard.Sort.oldest); Text("Most Mail").tag(MailBoard.Sort.most); Text("Node").tag(MailBoard.Sort.node) }.pickerStyle(.inline) }
                    label: { Label("Sort", systemImage: "arrow.up.arrow.down") }
            }
        }
        .follows(.mail, .pulse)
        .onChange(of: model.mailbox, initial: true) { if let k = model.mailbox { show = .all; picked = [k]; model.mailbox = nil } }
        .onChange(of: rows.map(\.key), initial: true) { _, keys in picked.formIntersection(keys); if picked.isEmpty, let first = keys.first { picked = [first] } }
        .confirmationDialog("Wake \(waking?.count ?? 0) agents?", isPresented: Binding(get: { waking != nil }, set: { if !$0 { waking = nil } })) {
            Button("Wake") { if let w = waking { Task { await dash.mail("Woke", Mail.wake(w)) } } }
        }
    }

    private func subtitle(_ board: MailBoard?) -> String {
        guard let b = board else { return "" }
        var out = [dash.asOf(.mail), "\(b.pending) held"].compactMap { $0 }
        if b.idleMailboxes > 0 { out.append("\(b.idleMailboxes) idle") }
        if !b.unreachable.isEmpty { out.append(b.unreachable.joined(separator: ", ") + " not read") }
        return out.joined(separator: " · ")
    }

    private func wake(_ keys: [String], _ task: String? = nil) {
        if keys.count > Mail.confirmOver { waking = keys } else if !keys.isEmpty { Task { await dash.mail("Woke", Mail.wake(keys, task: task)) } }
    }
}

private struct MailboxRow: View {
    let box: Mailbox
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                WorkingDot(working: box.working)
                Text(box.title).fontWeight(box.pending > 0 ? .semibold : .regular).lineLimit(1)
                Spacer(minLength: 4)
                if box.pending > 0 { Tag("\(box.pending)", box.pending >= Mailbox.full ? .bad : box.idlePending ? .wait : .secondary) }
            }
            if let m = box.next { Text("\(m.sender): \(Words.line(m.text, 160))").font(.callout).foregroundStyle(.secondary).lineLimit(2) }
            HStack(spacing: 6) {
                NodeName(box.host)
                Spacer()
                if let m = box.next, m.held { Delivery(item: m).font(.caption) } else if let at = box.lastMailAtMs { Ago(at).font(.caption).foregroundStyle(.tertiary) }
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

private struct Delivery: View {
    let item: MailItem
    var body: some View {
        TimelineView(.periodic(from: .now, by: 15)) { t in
            let said = item.delivery(t.date.ms)
            Text(said).foregroundStyle(said == "overdue" ? AnyShapeStyle(Color.bad) : item.wakeAtMs != nil && item.held ? AnyShapeStyle(Color.ok) : AnyShapeStyle(.secondary)).monospacedDigit()
        }
        .help(item.wakeAtMs.map { "Wakes at \(Words.date($0).formatted(date: .omitted, time: .standard))" } ?? "")
    }
}

private struct MailboxDetail: View {
    let box: Mailbox
    let wake: (String?) -> Void
    @Environment(AppModel.self) private var model
    @Environment(Dash.self) private var dash

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(box.title).font(.title2.weight(.semibold))
                        HStack(spacing: 8) { NodeName(box.host); Text(Words.path(box.cwd)).font(.caption.monospaced()).foregroundStyle(.tertiary) }
                        TimelineView(.periodic(from: .now, by: 30)) { t in Text(box.stats(t.date.ms)).font(.callout).foregroundStyle(.secondary) }
                    }
                    Spacer()
                    Button("Wake") { wake(nil) }.buttonStyle(.borderedProminent).disabled(box.pending == 0)
                    SureButton("Cancel All", ask: "Cancel \(Words.count(box.pending, "held message"))?") { Task { await dash.mail("Canceled", Mail.cancelAll([box.key])) } }.disabled(box.pending == 0)
                }
                .padding(.bottom, 6)
                ForEach(box.items) { MessageCard(box: box, item: $0, wake: wake) }
            }
            .frame(maxWidth: 720, alignment: .leading).padding(24).frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct MessageCard: View {
    let box: Mailbox
    let item: MailItem
    let wake: (String?) -> Void
    @Environment(Dash.self) private var dash
    @State private var full: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 8) {
                Text(item.sender).fontWeight(.medium).lineLimit(1)
                Ago(item.atMs).font(.caption).foregroundStyle(.secondary)
                Spacer()
                Delivery(item: item).font(.caption)
                if item.held, let e = item.expiresAtMs { Text(Mail.expires(e, Date().ms)).font(.caption).foregroundStyle(.tertiary) }
            }
            Prose(full ?? item.text).foregroundStyle(item.held ? .primary : .secondary)
            if (item.more && full == nil) || item.held {
                HStack {
                    if item.more, full == nil {
                        Button("Show All \(Words.size(item.bytes))") { Task { full = await dash.act { try await $0.get(Mail.messagePath(box.key, item.id)) }?.str("text") } }.buttonStyle(.link)
                    }
                    Spacer()
                    if item.held {
                        Button("Deliver Now") { wake(item.id) }.help("Wake \(box.title) with this one first")
                        SureButton("Cancel", ask: "Cancel this message from \(item.sender)?") { Task { await dash.mail("Canceled", Mail.cancel(box.key, item.id)) } }
                    }
                }
                .controlSize(.small)
            }
        }
        .padding(12)
        .background(.quaternary.opacity(item.held ? 0.5 : 0.22), in: .rect(cornerRadius: 8))
        .overlay(alignment: .leading) { if item.held { UnevenRoundedRectangle(topLeadingRadius: 8, bottomLeadingRadius: 8).fill(item.wakeAtMs != nil || item.wakes ? Color.ok : .wait).frame(width: 3) } }
        .contextMenu { Button("Copy") { NSPasteboard.copy(full ?? item.text) }; Button("Copy Task ID") { NSPasteboard.copy(item.id) } }
    }
}
