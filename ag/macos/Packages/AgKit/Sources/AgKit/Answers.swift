import Foundation

/// The answers experiment: which agent each spoken reply was meant for, as the dash would have picked.
public struct AnswersView: Sendable, Equatable {
    public struct Pick: Sendable, Equatable, Identifiable {
        public let id: String
        public let atMs: Int
        public let words: Int
        public let to: String?
        public let why: String
        public let gap: String?
        public let sent: String?
        public let verdict: String?
    }
    public let mode: String
    public let trouble: String?
    public let listening: Bool
    /// Sending is offered once this many picks are judged; nil where the dash may not send.
    public let sendAfter: Int?
    public let right: Int
    public let wrong: Int
    public let total: Int
    public let picks: [Pick]
    public let aside: [String]
    /// Answering by colour, where the dash is set up for it: whether it is on, and how the last question stands.
    public let keys: (on: Bool, state: String)?

    public static func == (a: AnswersView, b: AnswersView) -> Bool {
        a.mode == b.mode && a.trouble == b.trouble && a.listening == b.listening && a.right == b.right && a.wrong == b.wrong && a.total == b.total
            && a.picks == b.picks && a.aside == b.aside && a.keys?.on == b.keys?.on && a.keys?.state == b.keys?.state && a.sendAfter == b.sendAfter
    }

    static let why = ["named": "you said its name", "moved": "you moved it there", "last": "it spoke last", "judged": "you were answering it",
                      "shared_name": "several agents have that name", "several": "two had just spoken", "not_meant": "not said to an agent",
                      "telepath": "Telepath took it", "marked": "part of something else", "hook": "a Lifetail hook took it"]
    static let asideWords = ["nobody_spoke": "no agent had just spoken", "echo": "an agent’s own voice", "call": "you were on a call", "late": "heard too late",
                             "telepath": "said to Telepath", "marked": "in a meeting or push to talk", "hook": "taken by a Lifetail hook", "undone": "you said no"]
    static let sentWords = ["waiting": "sending…", "sent": "sent", "stopped": "stopped, not sent", "moved": "moved, not sent here", "taken": "Dispatch had it",
                            "failed": "not sent, still in Dispatch", "unsure": "sent, no answer came"]
    static let keyWords = ["": "The keys light when an agent reads you a question.", "asking": "A question is waiting on the keyboard.",
                           "answered": "You answered the last one on the keyboard.", "left": "The last one wasn’t answered here."]

    public static func sent(_ s: String) -> String { sentWords[s] ?? s }

    public init(_ o: JSON) {
        mode = o.str("mode", "off")
        let lifetail = o.str("lifetail"), pulse = o.str("pulse"), fine = ["listening", "connecting", "none", ""]
        trouble = mode == "off" ? nil : !fine.contains(lifetail) ? "Lifetail: \(lifetail)" : !fine.contains(pulse) ? "Player: \(pulse)" : nil
        listening = lifetail == "listening"
        sendAfter = o.intOrNil("send_after"); right = o.int("right"); wrong = o.int("wrong"); total = o.int("total")
        picks = o.objs("picks").prefix(30).map { p in
            let to = p.obj("to"), after = p.objs("after").first
            let gap = after.map { a in
                let g = a.int("gap_ms") < 0 ? "while it spoke" : "\(Words.decimal(Double(a.int("gap_ms")) / 1000)) s after it stopped"
                return to?.str("session") == a.str("session") && to?.str("host") == a.str("host") ? g : "\(a.str("title")): \(g)"
            }
            return Pick(id: p.str("id"), atMs: p.int("at_ms"), words: p.int("words"), to: to?.str("title"), why: AnswersView.why[p.str("why")] ?? p.str("why"),
                        gap: gap, sent: p.strOrNil("sent"), verdict: p.strOrNil("verdict"))
        }
        if case .object(let left)? = o["aside"] {
            aside = left.keys.map { ($0, o.obj("aside")!.int($0)) }.filter { $0.1 > 0 }.sorted { ($1.1, $0.0) < ($0.1, $1.0) }
                .map { "\(AnswersView.asideWords[$0.0] ?? $0.0) \($0.1)" }
        } else { aside = [] }
        keys = o.obj("keys").map { ($0.bool("on"), $0.str("state")) }
    }

    /// What the strip says of how it stands.
    public var said: String {
        if mode == "off" { return total > 0 ? "Off. Nothing is listened to." : "Writes down which agent you were answering. Sends nothing." }
        if let trouble { return trouble }
        if !listening { return "Connecting…" }
        return mode == "send" ? "Listening. Sends after two seconds: say “no” to stop it." : "Listening. Sends nothing."
    }
    public var keysSaid: String {
        guard let keys else { return "" }
        return !keys.on ? "Off. Questions are read as usual." : AnswersView.keyWords[keys.state] ?? "Read as usual: \(keys.state)"
    }
    /// How many more picks are to be judged before sending is offered.
    public var short: Int { max(0, (sendAfter ?? 0) - right - wrong) }
}
