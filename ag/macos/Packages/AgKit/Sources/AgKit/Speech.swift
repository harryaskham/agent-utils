import Foundation

/// One speech request an agent made: `tts`, `narrate`, `read` or `choices`. The feed is requests, not proof of playback.
public struct Speech: Sendable, Equatable, Identifiable {
    public let id: String
    public let receivedMs: Int
    public let host: String
    public let kind: String
    public var agent: String
    public let session: String
    public let cwd: String
    public let text: String
    public let truncated: Bool
    public let timestamp: String
    /// The agent's key on the switchboard, where its session is known.
    public var key: String? { session.isEmpty ? nil : "\(host)/\(session)" }
    /// When it was asked for: its own time where it gives one.
    public let atMs: Int
    /// Its words without the agent's own name before them, which is there to be heard and is beside them here.
    public var shown: String { !agent.isEmpty && text.hasPrefix(agent + ": ") ? String(text.dropFirst(agent.count + 2)) : text }

    init?(_ o: JSON) {
        guard let r = o.obj("record") else { return nil }
        id = o.str("id"); receivedMs = o.int("received_ms")
        host = o.obj("node")?.strOrNil("host") ?? r.str("host")
        kind = r.str("kind", "tts"); agent = r.str("agent"); session = r.str("session"); cwd = r.str("cwd")
        text = r.str("text"); truncated = r.bool("truncated"); timestamp = r.str("timestamp")
        let said = Words.millis(timestamp)
        atMs = said > 0 ? said : receivedMs
    }
}

/// How a node's speech feed stands: `connected`, `offline`, `error`…
public struct SpeechNode: Sendable, Equatable, Identifiable {
    public let host: String
    public let state: String
    public let message: String
    public let lastSpeechMs: Int
    public var id: String { host }
    init(_ o: JSON) { host = o.str("host"); state = o.str("state"); message = o.str("message"); lastSpeechMs = o.int("last_speech_ms") }
}

/// The speech feed as a client keeps it: the retained lines, oldest first, and each node's state.
public struct SpeechFeed: Sendable, Equatable {
    /// Most lines a client keeps, as the dash's page does.
    public static let keep = 500
    public private(set) var lines: [Speech] = []
    public private(set) var nodes: [SpeechNode] = []
    public private(set) var enabled = true
    public init() {}

    /// A `snapshot` event, or `/api/tts`: the retained history and each node's state.
    public mutating func snapshot(_ o: JSON) {
        enabled = o.bool("enabled", true)
        nodes = o.objs("nodes").map(SpeechNode.init)
        // What is here already is kept: a reconnect's snapshot may begin later than what this client has.
        add(o.objs("records").compactMap(Speech.init))
    }

    /// A `feed` event: a speech record, a node's state, or both; or the sessions of that node given a new name.
    /// Answers with the line it brought, if any.
    @discardableResult
    public mutating func feed(_ o: JSON) -> Speech? {
        if let n = o.obj("node") {
            let node = SpeechNode(n)
            if let i = nodes.firstIndex(where: { $0.host == node.host }) { nodes[i] = node } else { nodes.append(node) }
            if case .object(let names)? = o["names"] {
                for i in lines.indices where lines[i].host == node.host {
                    if let title = names[lines[i].session]?.text, !title.isEmpty { lines[i].agent = title }
                }
            }
        }
        guard let line = Speech(o) else { return nil }
        add([line])
        return line
    }

    private mutating func add(_ more: [Speech]) {
        guard !more.isEmpty else { return }
        var seen = Set(lines.map(\.id))
        let fresh = more.filter { seen.insert($0.id).inserted }
        guard !fresh.isEmpty else { return }
        lines += fresh
        // Nodes answer a snapshot in their own order.
        if !zip(lines, lines.dropFirst()).allSatisfy({ $0.atMs <= $1.atMs }) { lines.sort { ($0.atMs, $0.id) < ($1.atMs, $1.id) } }
        if lines.count > SpeechFeed.keep { lines.removeFirst(lines.count - SpeechFeed.keep) }
    }

    public func matching(_ query: String, host: String? = nil, kind: String? = nil) -> [Speech] {
        lines.filter { (host == nil || $0.host == host) && (kind == nil || $0.kind == kind) && Words.matches(query, $0.text, $0.agent, $0.host, $0.cwd) }
    }
}
