import Foundation

/// One A2A message kept for a session: who sent it, when, how it is delivered (`now`, `soon` or `next-turn`), and what
/// became of it: `held` (not read yet), `read`, `canceled` or `expired`. `text` is a preview where `more` says there is
/// more to read.
public struct MailItem: Sendable, Equatable, Identifiable {
    public let id: String
    public let from: String?
    public let fromSession: String?
    public let atMs: Int
    public let updatedAtMs: Int
    public let expiresAtMs: Int?
    public let deliver: String
    public let wakeAtMs: Int?
    public let wakes: Bool
    public let state: String
    public let text: String
    public let more: Bool
    public let bytes: Int
    public let references: [String]
    public var held: Bool { state == "held" }
    /// Who sent it, as a person reads it.
    public var sender: String { from.flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0 } ?? "unnamed" }

    public init(_ i: JSON) {
        id = i.str("id"); from = i.strOrNil("from"); fromSession = i.strOrNil("from_session"); atMs = i.int("at_ms"); updatedAtMs = i.int("updated_at_ms")
        expiresAtMs = i.intOrNil("expires_at_ms"); deliver = i.str("deliver"); wakeAtMs = i.intOrNil("wake_at_ms")
        wakes = i.has("wakes") ? i.bool("wakes") : i.str("deliver") == "now"
        state = i.str("state"); text = i.str("text"); more = i.bool("more"); bytes = i.int("bytes"); references = i.strs("reference_task_ids")
    }

    /// How a held message will be delivered: `wakes in 12m`, `overdue`, `at its next turn`.
    public func delivery(_ now: Int) -> String {
        guard held else { return state }
        if let wakeAtMs { return wakeAtMs <= now ? "overdue" : "wakes in " + Mail.span(wakeAtMs - now) }
        return deliver == "now" ? "wakes now" : "at its next turn"
    }
}

/// One session's mailbox: what it holds for the session's next turn, and what it read, lost or let go of lately.
public struct Mailbox: Sendable, Equatable, Identifiable {
    /// pi-daemon holds at most this many for one session: new mail that would wait is refused.
    public static let full = 64
    public let key: String
    public let host: String
    public let sessionID: String
    public let title: String
    public let cwd: String
    public let working: Bool
    public let pending: Int
    public let idlePending: Bool
    public let read: Int
    public let canceled: Int
    public let expired: Int
    public let nonWakingPending: Int
    public let oldestPendingAtMs: Int?
    public let newestPendingAtMs: Int?
    public let lastMailAtMs: Int?
    public let senders: [String]
    public let items: [MailItem]
    public var id: String { key }
    public var held: [MailItem] { items.filter(\.held) }
    /// What will be delivered next: the held message with the soonest wake, else the first that waits.
    public var next: MailItem? {
        held.filter { $0.wakeAtMs != nil }.min { $0.wakeAtMs! < $1.wakeAtMs! } ?? held.first { $0.deliver == "soon" } ?? held.first ?? items.first
    }
    /// What the mailbox has, in a line: `3 held · 4 read · oldest waiting 12m`.
    public func stats(_ now: Int) -> String {
        [pending > 0 ? "\(pending) held" : nil, read > 0 ? "\(read) read" : nil, canceled > 0 ? "\(canceled) canceled" : nil,
         expired > 0 ? "\(expired) expired" : nil, oldestPendingAtMs.map { "oldest waiting \(Words.ago($0, now))" }].compactMap { $0 }.joined(separator: " · ")
    }

    init(_ m: JSON) {
        key = m.str("key"); host = m.str("host"); sessionID = m.str("id"); title = m.strOrNil("title") ?? m.str("id"); cwd = m.str("cwd"); working = m.bool("working")
        pending = m.int("pending"); idlePending = m.bool("idle_pending"); read = m.int("read"); canceled = m.int("canceled"); expired = m.int("expired")
        nonWakingPending = m.int("non_waking_pending"); oldestPendingAtMs = m.intOrNil("oldest_pending_at_ms"); newestPendingAtMs = m.intOrNil("newest_pending_at_ms")
        lastMailAtMs = m.intOrNil("last_mail_at_ms"); senders = m.strs("senders"); items = m.objs("items").map(MailItem.init)
    }
}

/// The fleet's mailboxes: the dash's `/api/mail`, already in its order (idle with mail first, then working with mail, then recent).
public struct MailBoard: Sendable, Equatable {
    public enum Show: String, Sendable, CaseIterable { case unread, idle, all }
    public enum Sort: String, Sendable, CaseIterable { case urgent, oldest, most, node }

    public var mailboxes: [Mailbox] = []
    public var unreachable: [String] = []
    public var pending = 0, idlePending = 0, idleMailboxes = 0, observedMs = 0
    public init() {}
    public func mailbox(_ key: String) -> Mailbox? { mailboxes.first { $0.key == key } }

    public static func parse(_ o: JSON) -> MailBoard {
        var b = MailBoard()
        b.mailboxes = o.objs("mailboxes").map(Mailbox.init)
        b.unreachable = o.objs("nodes").filter { $0.str("state") == "error" }.map { $0.str("host") }
        b.pending = o.int("pending"); b.idlePending = o.int("idle_pending"); b.idleMailboxes = o.int("idle_mailboxes"); b.observedMs = o.int("observed_ms")
        return b
    }

    static func shows(_ m: Mailbox, _ show: Show) -> Bool { switch show { case .unread: m.pending > 0; case .idle: m.idlePending; case .all: true } }
    /// How many each filter shows.
    public func count(_ show: Show) -> Int { mailboxes.filter { MailBoard.shows($0, show) }.count }

    /// The mailboxes a filter and a search leave: by name, node, directory, sender or what a message says.
    public func matching(_ show: Show, _ query: String, _ sort: Sort = .urgent) -> [Mailbox] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        let rows = mailboxes.filter { m in
            MailBoard.shows(m, show) && (q.isEmpty || "\(m.title) \(m.host) \(m.sessionID) \(m.cwd)".lowercased().contains(q)
                || m.senders.contains { $0.lowercased().contains(q) } || m.items.contains { "\($0.from ?? "") \($0.text) \($0.id)".lowercased().contains(q) })
        }
        switch sort {
        case .urgent: return rows
        case .oldest: return rows.sorted { ($0.oldestPendingAtMs ?? .max, $0.key) < ($1.oldestPendingAtMs ?? .max, $1.key) }
        case .most: return rows.sorted { (-$0.pending, $0.key) < (-$1.pending, $1.key) }
        case .node: return rows.sorted { ($0.host, $0.title, $0.key) < ($1.host, $1.title, $1.key) }
        }
    }
}

/// The Mail view's rules and the bodies of `POST /api/mail/act`, as the dash has them.
public enum Mail {
    /// Waking more mailboxes than this at once is confirmed first.
    public static let confirmOver = 8

    /// Wake these agents, so pi-daemon delivers every held message into a turn. With one mailbox, `task` goes first.
    public static func wake(_ keys: [String], task: String? = nil) -> JSON {
        JSON.of(["sessions": .strings(keys), "action": "wake"]).with(["task_id": keys.count == 1 ? task.map { .string($0) } : nil])
    }
    /// Cancel one held message without waking its agent.
    public static func cancel(_ key: String, _ task: String) -> JSON { ["sessions": .strings([key]), "action": "cancel", "task_id": .string(task)] }
    /// Cancel every held message of these mailboxes without waking their agents.
    public static func cancelAll(_ keys: [String]) -> JSON { ["sessions": .strings(keys), "action": "cancel_all"] }

    /// When a held message stops waiting: `expires in 40m`; `expired` once past; empty for never.
    public static func expires(_ atMs: Int?, _ now: Int) -> String {
        guard let atMs, atMs > 0 else { return "" }
        return atMs <= now ? "expired" : "expires in " + span(atMs - now)
    }
    static func span(_ ms: Int) -> String {
        let m = max(1, Int((Double(ms) / 60_000).rounded()))
        return m < 60 ? "\(m)m" : m < 1440 ? "\(m / 60)h" : "\(m / 1440)d"
    }

    /// The path of one message in full.
    public static func messagePath(_ key: String, _ task: String) -> String { "/api/mail/message?session=\(Query.escape(key))&id=\(Query.escape(task))" }
}

public enum Query {
    public static func escape(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")) ?? s
    }
}
