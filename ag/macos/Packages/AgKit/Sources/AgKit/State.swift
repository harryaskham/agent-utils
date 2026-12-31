import Foundation

/// Something an agent shows with a question or with one of its options: a picture, a link or a diff.
public struct Attachment: Sendable, Equatable {
    public let kind: String
    public let title: String?
    public let description: String?
    public let url: String?
    public let text: String?

    static func parse(_ o: JSON) -> [Attachment] {
        o.objs("attachments").map { Attachment(kind: $0.str("type"), title: $0.strOrNil("title"), description: $0.strOrNil("description"),
                                               url: $0.strOrNil("url"), text: $0.strOrNil("text")) }
    }
}

/// One option of a question an agent is waiting on.
public struct AskOption: Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let description: String?
    public let recommended: Bool
    public let attachments: [Attachment]
}

/// One question of a request: `single-select`, `multi-select`, `text`, `boolean`, `number`, `integer` or `unknown`.
public struct Question: Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: String
    public let title: String?
    public let message: String
    public let required: Bool
    public let freeform: Bool
    public let options: [AskOption]
    public var select: Bool { kind == "single-select" || kind == "multi-select" }
    public var number: Bool { kind == "number" || kind == "integer" }
}

/// A form an agent asks with: its page, and what it says as text (ag 0.25).
public struct AskForm: Sendable, Equatable {
    public let name: String
    public let url: String
    public let words: String?
}

/// A request an agent is waiting on, with the agent it belongs to.
public struct Choice: Sendable, Equatable, Identifiable {
    public let host: String
    public let node: String
    public let session: String
    public let requestID: String
    public let kind: String
    public let revision: String
    public let title: String
    public let message: String?
    public let url: String?
    public let form: AskForm?
    public let attachments: [Attachment]
    public let questions: [Question]
    public let actionable: Bool
    public let staleReason: String?
    public let agent: String
    public let project: String?
    public let cwd: String?
    public let modifiedAt: String

    /// What names it everywhere: a link, a notification, a receipt.
    public var id: String { [host, session, requestID].joined(separator: "\u{1f}") }
    /// One question that is a pick from options: the case a single press answers.
    public var single: Question? { questions.count == 1 && questions[0].kind == "single-select" && !questions[0].options.isEmpty ? questions[0] : nil }
    /// Whether a typed reply alone answers it.
    public var takesText: Bool { questions.count == 1 && (questions[0].kind == "text" || (questions[0].select && questions[0].freeform)) }
    /// What the form says, where the question does not say it already.
    public var formWords: String? { form?.words.flatMap { "\(title) \(message ?? "")".contains($0) ? nil : $0 } }

    init(_ c: JSON, node n: JSON, agent a: JSON) {
        host = c.strOrNil("host") ?? n.str("host")
        node = n.strOrNil("node") ?? n.str("host")
        session = c.strOrNil("session") ?? a.str("session")
        requestID = c.str("request_id"); kind = c.str("kind"); revision = c.str("revision"); title = c.str("title")
        message = c.strOrNil("message"); url = c.strOrNil("url")
        form = c.obj("form").flatMap { f in f.strOrNil("url").map { AskForm(name: f.str("name", "form"), url: $0, words: f.strOrNil("words")) } }
        attachments = Attachment.parse(c)
        questions = c.objs("questions").map { q in
            Question(id: q.str("id"), kind: q.str("kind"), title: q.strOrNil("title"), message: q.str("message"), required: q.bool("required"),
                     freeform: q.bool("allow_freeform"), options: q.objs("options").map {
                         AskOption(id: $0.str("id"), label: $0.str("label"), description: $0.strOrNil("description"),
                                recommended: $0.bool("recommended"), attachments: Attachment.parse($0)) })
        }
        actionable = c.bool("actionable"); staleReason = c.strOrNil("stale_reason")
        agent = a.strOrNil("title") ?? a.str("session")
        project = a.strOrNil("project"); cwd = a.strOrNil("cwd"); modifiedAt = a.str("modified_at")
    }

    /// The open questions of an `/api/events` `choices` event, most recent first.
    public static func open(_ o: JSON) -> [Choice] {
        o.objs("choices").compactMap { row in row.obj("choice").map { Choice($0, node: row, agent: row.obj("agent") ?? .object([:])) } }
            .sorted { $0.modifiedAt > $1.modifiedAt }
    }
}

/// One place answers go (a node's Paratenic host or its pi-daemon), and whether it answered.
public struct ChoiceNode: Sendable, Equatable {
    public let host: String
    public let node: String
    public let source: String
    public let state: String
    public let error: String?
    public let sessions: Int
    public let waiting: Int
}

/// What became of an answer.
public struct Receipt: Sendable, Equatable {
    public let host: String
    public let session: String
    public let requestID: String
    public let state: String
    public let error: String?
    public var id: String { [host, session, requestID].joined(separator: "\u{1f}") }
    public var ok: Bool { state == "accepted" }
    /// Whether the question is dealt with: answered, here or elsewhere, or no longer the one that was read.
    public var settled: Bool { ok || state == "gone" }

    /// The answer to `POST /api/answer`: the receipt itself, or `{error, receipt}` when it failed.
    public static func parse(_ o: JSON) -> Receipt {
        let r = o.obj("receipt") ?? o
        return Receipt(host: r.str("host"), session: r.str("session"), requestID: r.str("request_id"), state: r.str("state", "failed"),
                       error: r.strOrNil("reason") ?? o.strOrNil("error"))
    }

    /// What it comes to, for a person.
    public var said: String {
        switch state {
        case "accepted": "Answered"
        case "rejected": "Rejected" + (error.map { ": \($0)" } ?? "")
        case "indeterminate": "No confirmation yet. It may still apply."
        case "gone": "Already answered elsewhere"
        case "changed": "The question changed. Read it again."
        case "unavailable": error ?? "It can't be answered now"
        default: "Not sent" + (error.map { ": \($0)" } ?? "")
        }
    }
}

public struct Check: Sendable, Equatable {
    public let name: String
    public let status: String
    public let summary: String
}
public struct HealthNode: Sendable, Equatable, Identifiable {
    public let host: String
    public let status: String
    public let checks: [Check]
    public var id: String { host }
    /// The check that gives the node its status: the first that is not ok, else the first.
    public var headline: Check? { checks.first { $0.status == status && status != "ok" } ?? checks.first }
    public func check(_ name: String) -> Check? { checks.first { $0.name == name } }
}
public struct HealthCounts: Sendable, Equatable {
    public var ok = 0, warn = 0, error = 0, offline = 0, waiting = 0
    public init() {}
}

/// A `/loop`, `/after`, `/cron` or `/goal` running in a session. `paused` is why a goal waits to be resumed (empty
/// where the dash says only that it does), and nil for one that is not waiting.
public struct Loop: Sendable, Equatable, Identifiable {
    public let number: Int
    public let kind: String
    public let prompt: String
    public let intervalSecs: Int?
    public let cron: String?
    public let timeZone: String?
    public let nextAtMs: Int?
    public let steer: Bool
    public let nudges: Int?
    public let maxNudges: Int?
    public let paused: String?
    public var id: String { "\(kind)#\(number)" }

    /// What the row says of when it runs: `every 5m`, a cron's fields, `once`, a goal's nudges.
    public var schedule: String {
        if kind == "goal" { return "goal" + (nudges.map { " · \($0)/\(maxNudges.map(String.init) ?? "∞")" } ?? "") }
        if kind == "after" { return "once" }
        if let cron { return cron + (timeZone.map { " \($0)" } ?? "") }
        if let intervalSecs { return Words.every(intervalSecs) + (steer ? " · steer" : "") }
        return kind
    }
    /// How a message names it, in the words the view counts by: `goal #4`, and `loop #2` for every other kind.
    public var name: String { (kind == "goal" ? "goal" : "loop") + " #\(number)" }

    init(_ l: JSON) {
        number = l.int("number"); kind = l.str("kind"); prompt = l.str("prompt")
        intervalSecs = l.intOrNil("interval_secs"); cron = l.strOrNil("cron"); timeZone = l.strOrNil("time_zone")
        nextAtMs = l.intOrNil("next_at_ms"); steer = l.bool("steer"); nudges = l.intOrNil("nudges"); maxNudges = l.intOrNil("max_nudges")
        paused = switch l["paused"] {
        case .string(let s)?: s.trimmingCharacters(in: .whitespaces).isEmpty ? nil : s.trimmingCharacters(in: .whitespaces)
        case .bool(true)?: ""
        default: nil
        }
    }
}
public struct LoopSession: Sendable, Equatable, Identifiable {
    public let host: String
    public let sessionID: String
    public let title: String
    public let cwd: String
    public let working: Bool
    public let loops: [Loop]
    /// The session as the dash's commands address it.
    public var id: String { "\(host)/\(sessionID)" }
}
public struct LoopNode: Sendable, Equatable {
    public let host: String
    public let state: String
    public let error: String?
    public let sessions: [LoopSession]
}

/// How a media pathway stands on the dash: images, audio or canvases.
public struct MediaStatus: Sendable, Equatable {
    public var enabled = false, running = false, available = false
    public var count = 0, finishedMs = 0
    public var error: String?
    public init() {}
}

/// The counts of an `/api/events` `summary` event: enough for the sidebar, and to know when to fetch a part.
public struct Summary: Sendable, Equatable {
    public var version = ""
    public var actionable = 0, choicesMs = 0
    public var healthStatus = "", failing = 0, warning = 0
    public var loops = 0, goals = 0
    public var imagesMs = 0, images = 0, audioMs = 0, clips = 0, canvasesMs = 0, canvases = 0
    public var boardAgents = 0, calls = 0
    public var sessions = 0, working = 0
    public var mailPending = 0, mailIdle = 0
    public init() {}

    public static func parse(_ o: JSON) -> Summary {
        var s = Summary()
        s.version = o.str("version"); s.actionable = o.int("actionable"); s.choicesMs = o.int("choices_ms")
        if let d = o.obj("doctor") { s.healthStatus = d.str("status"); s.failing = d.obj("counts")?.int("error") ?? 0; s.warning = d.obj("counts")?.int("warn") ?? 0 }
        if let l = o.obj("loops") { s.loops = l.int("loops"); s.goals = l.int("goals") }
        if let m = o.obj("images") { s.imagesMs = m.int("finished_ms"); s.images = m.int("images") }
        if let m = o.obj("audio") { s.audioMs = m.int("finished_ms"); s.clips = m.int("clips") }
        if let m = o.obj("canvases") { s.canvasesMs = m.int("finished_ms"); s.canvases = m.int("canvases") }
        if let b = o.obj("switchboard") { s.boardAgents = b.int("agents"); s.calls = b.int("calls") }
        if let b = o.obj("sessions") { s.sessions = b.int("sessions"); s.working = b.int("working") }
        if let b = o.obj("mail") { s.mailPending = b.int("pending"); s.mailIdle = b.int("idle_pending") }
        return s
    }
}

/// The dash's `/api/state`: what every view but speech, the switchboard, sessions and mail shows.
public struct FleetState: Sendable, Equatable {
    public var version = ""
    public var choices: [Choice] = [], choiceNodes: [ChoiceNode] = [], choicesMs = 0
    public var health: [HealthNode] = [], healthStatus = "", healthCounts = HealthCounts(), healthMs = 0
    public var loops: [LoopNode] = [], loopCount = 0, goalCount = 0, loopsMs = 0
    public var images = MediaStatus(), audio = MediaStatus(), canvases = MediaStatus(), canvasesLive = ""
    public var answersOffered = false
    public var speechEnabled = false, boardEnabled = false, sessionsEnabled = false, mailEnabled = false
    public init() {}

    /// The requests a person can answer, most recent first.
    public var open: [Choice] { choices.filter(\.actionable) }
    /// The checks any node has, in the order they first come: the table's columns.
    public var checkNames: [String] {
        var names: [String] = []
        for n in health { for c in n.checks where c.name != "node" && !names.contains(c.name) { names.append(c.name) } }
        return names
    }

    public static func parse(_ o: JSON) -> FleetState {
        var s = FleetState()
        s.version = o.str("version"); s.answersOffered = o.bool("answers")
        let nodes = o.obj("choices")?.objs("nodes") ?? []
        s.choices = nodes.flatMap { n in n.objs("agents").flatMap { a in a.objs("choices").map { Choice($0, node: n, agent: a) } } }
            .sorted { $0.modifiedAt > $1.modifiedAt }
        s.choiceNodes = nodes.map { ChoiceNode(host: $0.str("host"), node: $0.strOrNil("node") ?? $0.str("host"), source: $0.str("source"), state: $0.str("state"),
                                               error: $0.strOrNil("error"), sessions: $0.int("sessions"), waiting: $0.int("input_needed_sessions")) }
        s.choicesMs = o.int("choices_ms")
        if let d = o.obj("doctor") {
            s.healthStatus = d.str("status")
            if let c = d.obj("counts") {
                s.healthCounts.ok = c.int("ok"); s.healthCounts.warn = c.int("warn"); s.healthCounts.error = c.int("error")
                s.healthCounts.offline = c.int("offline"); s.healthCounts.waiting = c.int("input_needed_sessions")
            }
            s.health = d.objs("nodes").map { n in HealthNode(host: n.str("host"), status: n.str("status"),
                                                             checks: n.objs("checks").map { Check(name: $0.str("name"), status: $0.str("status"), summary: $0.str("summary")) }) }
        }
        s.healthMs = o.int("doctor_ms")
        if let l = o.obj("loops") {
            s.loopCount = l.int("loops"); s.goalCount = l.int("goals")
            s.loops = l.objs("nodes").map { n in
                LoopNode(host: n.str("host"), state: n.str("state"), error: n.strOrNil("error"), sessions: n.objs("sessions").map { x in
                    LoopSession(host: n.str("host"), sessionID: x.str("session_id"), title: x.strOrNil("title") ?? x.str("session_id"), cwd: x.str("cwd"),
                                working: x.bool("working"), loops: x.objs("loops").map(Loop.init)) })
            }
        }
        s.loopsMs = o.int("loops_ms")
        func media(_ key: String, _ count: String) -> MediaStatus {
            var m = MediaStatus()
            guard let v = o.obj(key) else { return m }
            m.enabled = v.bool("enabled"); m.running = v.bool("running"); m.available = v.bool("available")
            m.count = v.int(count); m.finishedMs = v.int("finished_ms"); m.error = v.strOrNil("error")
            return m
        }
        s.images = media("images", "images"); s.audio = media("audio", "clips"); s.canvases = media("canvases", "canvases")
        s.canvasesLive = o.obj("canvases")?.obj("live")?.str("state") ?? ""
        s.speechEnabled = o.obj("tts")?.bool("enabled") ?? false
        s.boardEnabled = o.obj("switchboard")?.bool("enabled") ?? false
        s.sessionsEnabled = o.obj("sessions")?.bool("enabled") ?? false
        s.mailEnabled = o.obj("mail")?.bool("enabled") ?? false
        return s
    }
}

/// What a person has filled in for a request, and the body of `POST /api/answer` it comes to.
public struct Draft: Sendable, Equatable {
    /// What is picked, by question: option ids (one for a single-select).
    public var picked: [String: [String]] = [:]
    public var yesNo: [String: Bool] = [:]
    public var typed: [String: String] = [:]
    public init() {}
    public var isEmpty: Bool { picked.values.allSatisfy(\.isEmpty) && yesNo.isEmpty && typed.values.allSatisfy { $0.trimmingCharacters(in: .whitespaces).isEmpty } }

    private func words(_ q: Question) -> String { (typed[q.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Whether a question has an answer that can be sent.
    public func answered(_ q: Question) -> Bool {
        switch q.kind {
        case "boolean": yesNo[q.id] != nil
        case "single-select", "multi-select": !(picked[q.id] ?? []).isEmpty || (q.freeform && !words(q).isEmpty)
        case "number": Double(words(q)) != nil
        case "integer": Int(words(q)) != nil
        default: !words(q).isEmpty
        }
    }
    /// Every required question is answered, and nothing typed for a number is something else.
    public func ready(_ c: Choice) -> Bool {
        c.questions.allSatisfy { q in answered(q) || (!q.required && (!q.number || words(q).isEmpty)) }
    }

    public func accept(_ c: Choice) -> JSON {
        var answers: [String: JSON] = [:]
        for q in c.questions {
            let said = words(q)
            if q.select {
                if let ids = picked[q.id], let first = ids.first { answers[q.id] = q.kind == "multi-select" ? .strings(ids) : .string(first) }
                if q.freeform, !said.isEmpty { answers[q.id + "#freeform"] = .string(said) }
            } else if q.kind == "boolean" { if let v = yesNo[q.id] { answers[q.id] = .bool(v) } }
            else if q.number { if let n = Double(said) { answers[q.id] = .number(n) } }
            else if !said.isEmpty { answers[q.id] = .string(said) }
        }
        return Draft.base(c).with(["response": "accept", "answers": .object(answers)])
    }
    /// Pick an option of a single-select request.
    public static func option(_ c: Choice, _ id: String) -> JSON { base(c).with(["option": .string(id)]) }
    /// A typed reply to a text question, or to a select that takes one.
    public static func text(_ c: Choice, _ text: String) -> JSON { base(c).with(["text": .string(text)]) }
    /// Turn the request down.
    public static func decline(_ c: Choice) -> JSON { base(c).with(["response": "decline"]) }
    private static func base(_ c: Choice) -> JSON {
        ["host": .string(c.host), "session": .string(c.session), "request_id": .string(c.requestID), "revision": .string(c.revision)]
    }
}

/// The loops route's body: stop one, or resume a goal that waits.
public enum LoopAct {
    public static func body(_ session: LoopSession, _ loop: Loop, _ action: String) -> JSON {
        ["agent": .string(session.id), "number": .number(Double(loop.number)), "action": .string(action)]
    }
}
