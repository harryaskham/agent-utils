import Foundation

/// A model a node's sessions can run: `provider/model`, its name and the thinking levels it has.
public struct SessionModel: Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let thinking: [String]
    public let window: Int?
    public var provider: String { SessionModel.provider(id) }
    /// Without its provider.
    public var short: String { SessionModel.short(id) }
    static func short(_ id: String) -> String { id.firstIndex(of: "/").map { String(id[id.index(after: $0)...]) } ?? id }
    static func provider(_ id: String) -> String { id.firstIndex(of: "/").map { String(id[..<$0]) } ?? "" }
}

/// What a session's context holds: the tokens in it, the model's window, where it compacts and its own limit.
public struct SessionContext: Sendable, Equatable {
    public let tokens: Int?
    public let window: Int?
    public let compactAt: Int?
    public let limit: Int?
    /// How full it is against where it compacts; nothing where either is not known.
    public var full: Double { if let tokens, let compactAt, compactAt > 0 { min(max(Double(tokens) / Double(compactAt), 0), 1) } else { 0 } }
    /// `412k of 500k`; a dash for what was not measured (right after a compaction).
    public var said: String { (tokens.map(Sessions.tokens) ?? "–") + (compactAt.map { " of " + Sessions.tokens($0) } ?? "") }
}

/// A session's visual thoughts: `on`, `off` or `auto`, and its own style.
public struct Thoughts: Sendable, Equatable {
    public let choice: String
    public let style: String?
    public let own: [String]
}

/// What a session is to Cacophony: a `visiting` agent, a `managed` one, or `deregistered` by the operator.
public struct Standing: Sendable, Equatable {
    public let kind: String
    public let agent: String
    public let project: String
    /// The agent in a few characters: `managed`, or a visiting agent's id without its prefix.
    public var short: String { kind == "managed" ? "managed" : agent.hasPrefix("visiting-") ? String(agent.dropFirst(9)) : agent }
}

/// How a session stopped short (ag 0.19): its run `failed`, it was `cut` off part-way, or it `asked` something in words
/// and waits. `why` is for a person, `error` the provider's own words, `said` its last words; `next` is what it needs:
/// a `continue`, another `model`, or a `reply`. `seen`: left as it is, so it is not listed first.
public struct Stopped: Sendable, Equatable {
    public let kind: String
    public let why: String
    public let error: String?
    public let said: String
    public let sinceMs: Int
    public let next: String
    public let seen: Bool
}

/// One pi-daemon session as the dash's Sessions view lists it.
public struct Session: Sendable, Equatable, Identifiable {
    public let key: String
    public let host: String
    public let sessionID: String
    public let title: String
    public let profile: String
    public let cwd: String
    public let project: String
    public let working: Bool
    public let recent: Bool
    public let activeAtMs: Int
    public let model: String?
    public let thinking: String?
    public let context: SessionContext
    public let thoughts: Thoughts
    public let cacophony: Standing?
    public let commands: [String]
    public let stopped: Stopped?
    /// Its settings have not been read from its worker yet.
    public let settingsUnread: Bool
    public var id: String { key }

    /// Whether its profile has a module command: `context`, `thoughts`, `caco-agent-register`, `caco-agent-deregister`.
    public func can(_ command: String) -> Bool { commands.contains(command) }
    /// What it is to Cacophony, in a word.
    public var standing: String { cacophony?.kind ?? "not registered" }
    /// Its model without the provider.
    public var modelShort: String { model.map(SessionModel.short) ?? "" }
    /// It stopped short and was not left so.
    public var needs: Bool { stopped?.seen == false }
    /// The conversation in Culture.
    public var culture: URL? { Culture.link(host: host + "-pi-daemon", session: "ahp-session:/" + sessionID) }

    init(_ s: JSON) {
        key = s.str("key"); host = s.str("host"); sessionID = s.str("id"); title = s.strOrNil("title") ?? s.str("id")
        profile = s.str("profile"); cwd = s.str("cwd"); project = s.str("project"); working = s.bool("working"); recent = s.bool("recent")
        activeAtMs = s.int("active_at_ms"); model = s.strOrNil("model"); thinking = s.strOrNil("thinking")
        let c = s.obj("context"), t = s.obj("thoughts")
        context = SessionContext(tokens: c?.intOrNil("tokens"), window: c?.intOrNil("window"), compactAt: c?.intOrNil("compact_at"), limit: c?.intOrNil("limit"))
        thoughts = Thoughts(choice: t?.strOrNil("choice") ?? "auto", style: t?.strOrNil("style"), own: t?.strs("own") ?? [])
        cacophony = s.obj("cacophony").map { Standing(kind: $0.str("kind"), agent: $0.str("agent"), project: $0.str("project")) }
        commands = s.strs("commands"); settingsUnread = s.bool("settings_pending")
        stopped = s.obj("stopped").map { Stopped(kind: $0.str("kind"), why: $0.str("why"), error: $0.strOrNil("error"), said: $0.str("said"),
                                                 sinceMs: $0.int("since_ms"), next: $0.str("next"), seen: $0.bool("seen")) }
    }
}

public struct SessionNode: Sendable, Equatable {
    public let host: String
    public let state: String
    public let error: String?
    public let sessions: Int
    public let models: [String]
}

/// What each session runs on, across the fleet: the dash's `/api/sessions`.
public struct Sessions: Sendable, Equatable {
    public static let levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
    /// A selection of more sessions than this is changed or messaged only once confirmed.
    public static let confirmOver = 8
    /// The least a session's own context limit can be.
    public static let leastLimit = 20_000
    private static let kinds = ["failed", "cut", "asked"]

    public var nodes: [SessionNode] = []
    public var sessions: [Session] = []
    public var models: [SessionModel] = []
    public var working = 0
    public var observedMs = 0
    private var byKey: [String: Int] = [:]
    private var byID: [String: Int] = [:]
    public init() {}

    public func session(_ key: String) -> Session? { byKey[key].map { sessions[$0] } }
    public func model(_ id: String?) -> SessionModel? { id.flatMap { byID[$0] }.map { models[$0] } }
    /// How many providers the listed sessions' models come from: a model is named with its provider only where there are several.
    public var providers: Int { Set(sessions.compactMap { $0.model.map(SessionModel.provider) }).count }

    public static func parse(_ o: JSON) -> Sessions {
        var s = Sessions()
        s.nodes = o.objs("nodes").map { SessionNode(host: $0.str("host"), state: $0.str("state"), error: $0.strOrNil("error"), sessions: $0.int("sessions"), models: $0.strs("models")) }
        s.sessions = o.objs("sessions").map(Session.init)
        s.models = o.objs("models").map { SessionModel(id: $0.str("id"), name: $0.strOrNil("name") ?? SessionModel.short($0.str("id")), thinking: $0.strs("thinking"), window: $0.intOrNil("window")) }
        s.working = o.int("working"); s.observedMs = o.int("observed_ms")
        s.byKey = Dictionary(s.sessions.enumerated().map { ($1.key, $0) }, uniquingKeysWith: { a, _ in a })
        s.byID = Dictionary(s.models.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        return s
    }

    /// The sessions a filter leaves: by title, node, model, project or Cacophony agent.
    public func matching(_ query: String) -> [Session] {
        sessions.filter { Words.matches(query, $0.title, $0.host, $0.model ?? "", $0.project, $0.cwd, $0.cacophony?.project ?? "", $0.cacophony?.agent ?? "") }
    }

    /// Those of `rows` that stopped short and were not left so: failed runs, then those cut off, then those that asked;
    /// the latest first in each.
    public static func stopped(_ rows: [Session]) -> [Session] {
        func rank(_ s: Session) -> Int { kinds.firstIndex(of: s.stopped!.kind) ?? kinds.count }
        return rows.filter(\.needs).sorted { (rank($0), -$0.stopped!.sinceMs) < (rank($1), -$1.stopped!.sinceMs) }
    }

    /// The models every one of `picked`'s nodes lists: what all of them can be changed to.
    public func offered(_ picked: [Session]) -> [SessionModel] {
        let lists = Set(picked.map(\.host)).map { host in nodes.first { $0.host == host }?.models ?? [] }
        guard let first = lists.first else { return [] }
        return first.filter { id in lists.allSatisfy { $0.contains(id) } }.map { model($0) ?? SessionModel(id: $0, name: SessionModel.short($0), thinking: [], window: nil) }
    }

    /// The thinking levels the model to be has: the chosen one's, or what the sessions' own models share.
    public func levels(_ picked: [Session], _ chosen: String?) -> [String] {
        let having = chosen.map { [$0] } ?? Array(Set(picked.compactMap(\.model)))
        return having.isEmpty ? [] : Sessions.levels.filter { level in having.allSatisfy { model($0)?.thinking.contains(level) == true } }
    }

    /// A count of tokens in a few characters: `412k`, `1.2M`, `900`.
    public static func tokens(_ n: Int) -> String {
        if n >= 1_000_000 { return (Words.decimal(Double(n) / 1e6).hasSuffix(".0") ? String(Int((Double(n) / 1e6).rounded())) : Words.decimal(Double(n) / 1e6)) + "M" }
        return n >= 1_000 ? "\(Int((Double(n) / 1e3).rounded()))k" : "\(n)"
    }

    /// A limit as typed (`500k`, `1.2m`, `300000`) in tokens; nil when it is not one.
    public static func limit(_ typed: String) -> Int? {
        var t = typed.trimmingCharacters(in: .whitespaces).lowercased()
        var scale = 1.0
        if t.hasSuffix("k") { scale = 1e3; t.removeLast() } else if t.hasSuffix("m") { scale = 1e6; t.removeLast() }
        t = t.trimmingCharacters(in: .whitespaces)
        guard t.first?.isASCII == true, t.first?.isNumber == true, t.allSatisfy({ $0.isASCII && ($0.isNumber || $0 == ".") }), let n = Double(t) else { return nil }
        return Int((n * scale).rounded())
    }

    /// What every one of `items` has in common; nil where they differ.
    public static func common<V: Hashable>(_ items: [Session], _ of: (Session) -> V) -> V? {
        let all = Set(items.map(of))
        return all.count == 1 ? all.first : nil
    }
}

/// A change to some sessions' settings, as a person fills it in: only what is set changes. A model and a thinking
/// level are pi-daemon's own change; the context limit, visual thoughts and the Cacophony registration are the
/// session's own commands.
public struct SessionEdit: Sendable, Equatable {
    public enum Part: String, Sendable, CaseIterable { case configure, context, thoughts, style, cacophony, compact }

    /// `provider/model`, one every selected session's node lists.
    public var model: String?
    public var thinking: String?
    /// The context limit as typed (`500k`), or `off` for none.
    public var context: String?
    /// Compact the conversation now.
    public var compact = false
    /// `on`, `off` or `auto`.
    public var thoughts: String?
    /// The session's own visual-thoughts style; empty for none.
    public var style: String?
    /// `register` or `deregister`.
    public var cacophony: String?
    public init() {}

    public var parts: Set<Part> {
        var p: Set<Part> = []
        if model != nil || thinking != nil { p.insert(.configure) }
        if context != nil { p.insert(.context) }
        if thoughts != nil { p.insert(.thoughts) }
        if style != nil { p.insert(.style) }
        if cacophony != nil { p.insert(.cacophony) }
        if compact { p.insert(.compact) }
        return p
    }
    public var isEmpty: Bool { parts.isEmpty }
    /// What is wrong with the change as it stands; nil when it can be sent.
    public var wrong: String? {
        guard let context, context != "off" else { return nil }
        return (Sessions.limit(context) ?? 0) >= Sessions.leastLimit ? nil : "A limit is at least 20k: 500k, 1.2m"
    }
    public var ready: Bool { !isEmpty && wrong == nil }

    /// Leave as it is every part not among `parts`.
    public mutating func keep(_ parts: Set<Part>) {
        if !parts.contains(.configure) { model = nil; thinking = nil }
        if !parts.contains(.context) { context = nil }
        if !parts.contains(.thoughts) { thoughts = nil }
        if !parts.contains(.style) { style = nil }
        if !parts.contains(.cacophony) { cacophony = nil }
        if !parts.contains(.compact) { compact = false }
    }

    /// The body of `POST /api/sessions/set` for `keys`: all of the change, or `only` those parts of it.
    public func json(_ keys: [String], only: Set<Part>? = nil) -> JSON {
        var e = self
        if let only { e.keep(only) }
        return JSON.of(["sessions": .strings(keys)]).with([
            "model": e.model.map { .string($0) }, "thinking": e.thinking.map { .string($0) },
            "context": e.context.map { .string($0.trimmingCharacters(in: .whitespaces)) }, "compact": e.compact ? true : nil,
            "thoughts": e.thoughts.map { .string($0) }, "thoughts_style": e.style.map { .string($0) }, "cacophony": e.cacophony.map { .string($0) },
        ])
    }

    /// The part of a change a receipt answers, by how the dash names what it sent.
    static func part(_ receipt: String) -> Part? {
        if receipt.hasPrefix("model ") || receipt.hasPrefix("thinking ") { return .configure }
        if receipt.hasPrefix("/context") { return .context }
        if receipt.hasPrefix("/thoughts style") { return .style }
        if receipt.hasPrefix("/thoughts ") { return .thoughts }
        if receipt.hasPrefix("/caco-agent-") { return .cacophony }
        return receipt == "compact" ? .compact : nil
    }
}

/// What a change still has to do after some of it was refused: for each session that refused, the parts it refused.
/// Applying again asks each session only for what it lacks, so nobody is compacted twice or told a model it already
/// runs; a part set since the refusal goes to every one of them.
public struct Unfinished: Sendable, Equatable {
    public let lacking: [String: Set<SessionEdit.Part>]
    public var parts: Set<SessionEdit.Part> { lacking.values.reduce(into: []) { $0.formUnion($1) } }

    private func parts(for key: String, _ edit: SessionEdit) -> Set<SessionEdit.Part> {
        (lacking[key] ?? []).union(edit.parts.subtracting(parts)).intersection(edit.parts)
    }

    /// The requests for `edit`: one for all of `keys`, or after a refusal what `left` says.
    public static func requests(_ edit: SessionEdit, _ keys: [String], _ left: Unfinished?) -> [JSON] {
        guard let left else { return [edit.json(keys)] }
        var groups: [(parts: Set<SessionEdit.Part>, keys: [String])] = []
        for key in keys where left.lacking[key] != nil {
            let parts = left.parts(for: key, edit)
            guard !parts.isEmpty else { continue }
            if let i = groups.firstIndex(where: { $0.parts == parts }) { groups[i].keys.append(key) } else { groups.append((parts, [key])) }
        }
        return groups.map { edit.json($0.keys, only: $0.parts) }
    }

    /// What is left after `receipts` answered `edit` sent to `asked` (with `before` what they lacked then; nil at the
    /// first send). A session that was not answered, or whose refusal names no part, lacks what it was asked. What
    /// every session took is taken out of `edit`: it is done with. Nil: nothing is left.
    public static func after(_ asked: [String], _ edit: inout SessionEdit, _ before: Unfinished?, _ receipts: [SendReceipt]) -> Unfinished? {
        let by = Dictionary(grouping: receipts, by: \.agent)
        var left: [String: Set<SessionEdit.Part>] = [:]
        for key in asked {
            let was = before?.parts(for: key, edit) ?? edit.parts
            let refused = by[key]?.filter { !$0.ok }
            let lacks: Set<SessionEdit.Part>
            if let refused, !refused.contains(where: { SessionEdit.part($0.text) == nil }) { lacks = Set(refused.compactMap { SessionEdit.part($0.text) }) }
            else { lacks = was }
            if !lacks.isEmpty { left[key] = lacks }
        }
        guard !left.isEmpty else { return nil }
        let out = Unfinished(lacking: left)
        edit.keep(out.parts)
        return out
    }
}

/// What a send, a change or an action did for one agent.
public struct SendReceipt: Sendable, Equatable {
    public let agent: String
    public let text: String
    public let ok: Bool
    public let notices: [String]
    public let error: String?
    public init(agent: String, text: String, ok: Bool, notices: [String] = [], error: String? = nil) {
        self.agent = agent; self.text = text; self.ok = ok; self.notices = notices; self.error = error
    }
    static func parse(_ o: JSON) -> [SendReceipt] {
        o.objs("receipts").map { SendReceipt(agent: $0.str("agent"), text: $0.str("text"), ok: $0.bool("ok"), notices: $0.strs("notices"), error: $0.strOrNil("error")) }
    }

    /// The parts that were refused, each by its session, by its name where it is known.
    public static func refused(_ receipts: [SendReceipt], name: (String) -> String?, most: Int = 6, part: Bool = true) -> [String] {
        let failed = receipts.filter { !$0.ok }
        return failed.prefix(most).map { "\(name($0.agent) ?? $0.agent)\(part ? " · \($0.text)" : ""): \($0.error ?? $0.notices.first ?? "refused")" }
            + (failed.count > most ? ["and \(failed.count - most) more"] : [])
    }
}

/// What came of a command: what each agent answered, and the view as read after it.
public struct Outcome: Sendable {
    public let receipts: [SendReceipt]
    public let sent: Int
    public let failed: Int
    /// The change's id, where it can be taken back: `undo` with it.
    public let undo: String?
    public let after: JSON?
    /// `view` is what the dash calls what it read after: `board`, `sessions` or `mail`.
    public static func parse(_ o: JSON, _ view: String) -> Outcome {
        Outcome(receipts: SendReceipt.parse(o), sent: o.int("sent"), failed: o.int("failed"), undo: o.strOrNil("undo"), after: o.obj(view))
    }
}

/// What is done to sessions that is not a setting: the bodies of `POST /api/sessions/act`.
public enum SessionActs {
    static let done = ["set": "Changed", "message": "Sent to", "continue": "Continued", "leave": "Left", "stop": "Stopped",
                       "jobs": "Stopped the jobs of", "archive": "Archived", "rename": "Renamed", "undo": "Put back"]

    /// A message for their agents; a working agent reads it at its next step (`steer`) or after its turn (`queue`).
    public static func message(_ keys: [String], _ text: String, steer: Bool) -> JSON {
        act(keys, "message").with(["text": .string(text.trimmingCharacters(in: .whitespacesAndNewlines)), "when_busy": steer ? "steer" : "queue"])
    }
    /// `stop` (the turn in progress), `jobs` (their background jobs), `archive`, `continue` (an agent that stopped goes
    /// on; one at work refuses) or `leave` (it is fine as it is).
    public static func act(_ keys: [String], _ action: String) -> JSON { ["sessions": .strings(keys), "action": .string(action)] }
    /// A title as it is sent: words, one space apart.
    public static func title(_ typed: String) -> String { typed.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
    /// Puts a change back as it was before.
    public static func undo(_ change: String) -> JSON { ["action": "undo", "text": .string(change)] }
    public static func rename(_ key: String, _ title: String) -> JSON { act([key], "rename").with(["title": .string(SessionActs.title(title))]) }

    /// What a change or an action came to, in a line: `Changed planner`, `Sent to 3 sessions`, or how many parts were
    /// refused. `title` names the one session it was for.
    public static func summary(_ what: String, _ count: Int, _ title: String, _ receipts: [SendReceipt]) -> (ok: Bool, text: String) {
        let failed = receipts.filter { !$0.ok }.count
        return failed > 0 ? (false, "\(failed) of \(receipts.count) refused") : (true, "\(done[what] ?? what) \(count == 1 ? title : "\(count) sessions")")
    }

    /// What sessions said back that a person should hear: a command's own answer, or that Cacophony was not told.
    public static func said(_ what: String, _ receipts: [SendReceipt]) -> [String] {
        let telling = what == "set" ? ["model ", "thinking ", "/caco-agent-"] : ["message", "/jobs"]
        var out: [String] = []
        for r in receipts where r.ok && telling.contains(where: { r.text.hasPrefix($0) }) {
            for n in r.notices where n != "already so" && !out.contains(n) { out.append(n) }
        }
        return out
    }
}

/// Links to a conversation in the Culture app, as its own routes are written.
public enum Culture {
    public static func link(host: String, session: String) -> URL? {
        let plain = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        guard let h = host.addingPercentEncoding(withAllowedCharacters: plain), let s = session.addingPercentEncoding(withAllowedCharacters: plain) else { return nil }
        return URL(string: "culture://agent/\(h)/\(s)")
    }
}
