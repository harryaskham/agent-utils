import AgKit
import AppKit
import Observation

/// What a view needs kept fresh. Each is read or streamed only while something on show holds it.
enum Feed: String, CaseIterable {
    /// The counts and the open questions: the sidebar, the menu bar and notifications.
    case pulse
    case fleet, board, sessions, mail, speech, answers, images, audio, canvases
}

/// Something that happened, said once at the foot of the window.
struct Notice: Identifiable {
    let id = UUID()
    var text: String
    var detail: [String] = []
    var bad = false
    var undo: (@MainActor () -> Void)?
}

/// The dash this Mac follows, and everything read from it.
@Observable
final class Dash {
    private(set) var at: Endpoint?
    @ObservationIgnored private(set) var net: Net?
    /// Why the dash can't be read now; nil while it can.
    private(set) var trouble: DashError?
    private(set) var reached = false

    private(set) var summary = Summary()
    private(set) var open: [Choice] = []
    private(set) var fleet = FleetState()
    private(set) var fleetRead = false
    /// What this dash offers, from its first whole state.
    private(set) var features = FleetState()
    private(set) var board: Board?
    private(set) var sessions: Sessions?
    private(set) var mail: MailBoard?
    private(set) var speech = SpeechFeed()
    private(set) var speechRead = false
    private(set) var answers: AnswersView?
    private(set) var images: Gallery?
    private(set) var audio: Gallery?
    private(set) var canvases: Canvases?
    /// When a view's nodes were last read, where that is a while ago: the dash reads them only while somebody looks,
    /// and gives what it had last time until it has read them again.
    private(set) var old: [Feed: Int] = [:]

    /// What was filled in for each question, kept while the app runs.
    var drafts: [String: Draft] = [:]
    /// Questions answered here: out of the lists at once, and back if the dash still has them later.
    private(set) var settled: [String: Date] = [:]
    private(set) var sending: Set<String> = []
    var notice: Notice?
    /// A cable is in hand on the switchboard: a board that arrives waits until it is dropped.
    @ObservationIgnored var held = false { didSet { if !held, let b = waiting { waiting = nil; board = b } } }
    @ObservationIgnored private var waiting: Board?

    /// Told of the questions each time they arrive, and of each line as it is spoken.
    @ObservationIgnored var onQuestions: (([Choice]) -> Void)?
    @ObservationIgnored var onSessions: ((Sessions) -> Void)?

    @ObservationIgnored private var holders: [Feed: Int] = [:]
    @ObservationIgnored private var running: [Feed: Task<Void, Never>] = [:]
    @ObservationIgnored private var failing: Set<Feed> = []
    /// Someone can see this Mac's screen. While nobody can, nothing is followed.
    @ObservationIgnored var awake = true { didSet { if awake != oldValue { Feed.allCases.forEach(settle) } } }

    /// “As of 16h ago”, while that is so.
    func asOf(_ feed: Feed) -> String? { old[feed].map { "as of \(Words.ago($0, Date().ms)) ago" } }

    var questions: [Choice] { open.filter { settled[$0.id] == nil } }

    // MARK: which dash

    func connect(_ endpoint: Endpoint?) {
        guard endpoint != at else { return }
        running.values.forEach { $0.cancel() }
        running = [:]
        net?.close()
        at = endpoint
        net = endpoint.map(Net.init)
        trouble = nil; reached = false; failing = []
        summary = Summary(); open = []; fleet = FleetState(); fleetRead = false; features = FleetState()
        board = nil; sessions = nil; mail = nil; speech = SpeechFeed(); speechRead = false; answers = nil
        images = nil; audio = nil; canvases = nil; old = [:]; drafts = [:]; settled = [:]
        Feed.allCases.forEach(settle)
    }

    /// Asks again now, after a failure or because someone said so.
    func retry() {
        for feed in Feed.allCases where running[feed] != nil { running[feed]?.cancel(); running[feed] = nil; settle(feed) }
    }

    /// Reads every node again (the dash's own Refresh), phones and all.
    func refresh() async {
        await act { try await $0.post("/api/refresh", [:]) }
        retry()
    }

    // MARK: what is on show

    /// Keeps `feeds` fresh until the task that called it ends: `.task { await dash.hold(.board) }`.
    func hold(_ feeds: Feed...) async {
        for f in feeds { holders[f, default: 0] += 1; settle(f) }
        while !Task.isCancelled { try? await Task.sleep(for: .seconds(3600)) }
        // A moment's grace: the next view may want the same.
        try? await Task { try await Task.sleep(for: .milliseconds(400)) }.value
        for f in feeds { holders[f, default: 1] -= 1; settle(f) }
    }

    private func settle(_ feed: Feed) {
        let wanted = awake && net != nil && holders[feed, default: 0] > 0
        if wanted, running[feed] == nil, let net {
            running[feed] = Task { await self.follow(feed, net) }
        } else if !wanted, let task = running.removeValue(forKey: feed) { task.cancel() }
    }

    private func follow(_ feed: Feed, _ net: Net) async {
        var wait = 1.0, last: String?
        while !Task.isCancelled {
            var retry: Int?
            do {
                switch feed {
                case .fleet: try await poll(net)
                case .images, .audio, .canvases: try await manifest(feed, net)
                default:
                    for try await (event, asked) in net.events(Dash.path(feed), after: last) {
                        if Task.isCancelled { return }
                        try await take(feed, event)
                        last = event.id ?? last
                        retry = asked
                        wait = 1
                        well(feed)
                    }
                }
                if Task.isCancelled { return }
            } catch {
                if Task.isCancelled { return }
                ill(feed, DashError.of(error, net.at))
                // A dash that wants its token is asked again when it is given one.
                if trouble?.locked == true { return }
            }
            try? await Task.sleep(for: .seconds(max(wait, Double(retry ?? 0) / 1000)))
            wait = min(wait * 2, 30)
        }
    }

    private func well(_ feed: Feed) {
        failing.remove(feed)
        if !reached { reached = true }
        if failing.isEmpty, trouble != nil { trouble = nil }
    }
    private func ill(_ feed: Feed, _ why: DashError) { failing.insert(feed); if trouble != why { trouble = why } }

    private static func path(_ feed: Feed) -> String {
        switch feed {
        case .pulse: "/api/events"
        case .board: "/api/switchboard/events"
        case .sessions: "/api/sessions/events"
        case .mail: "/api/mail/events"
        case .speech: "/api/tts/events"
        case .answers: "/api/answers/events"
        default: ""
        }
    }

    // MARK: what arrives

    @concurrent private nonisolated func parsed<T: Sendable>(_ text: String, _ read: @Sendable (JSON) -> T) async throws -> T { read(try JSON.parse(text)) }

    private func take(_ feed: Feed, _ event: SSEEvent) async throws {
        switch (feed, event.event) {
        case (.pulse, "summary"): set(\.summary, try await parsed(event.data, Summary.parse))
        case (.pulse, "choices"): take(questions: try await parsed(event.data, Choice.open))
        case (.board, "board"):
            take(try await parsed(event.data, Board.parse))
        case (.sessions, "sessions"):
            let s = try await parsed(event.data, Sessions.parse)
            take(s)
            // Nobody is told now of what stopped while nobody looked.
            if old[.sessions] == nil { onSessions?(s) }
        case (.mail, "mail"): take(try await parsed(event.data, MailBoard.parse))
        case (.answers, "answers"): set(\.answers, try await parsed(event.data) { AnswersView($0) })
        case (.speech, "snapshot"):
            let had = speech
            speech = try await parsed(event.data) { o in var f = had; f.snapshot(o); return f }
            speechRead = true
        case (.speech, "feed"): speech.feed(try JSON.parse(event.data))
        default: break
        }
    }

    /// Only what differs is written, so a view that shows something else is not drawn again.
    private func set<T: Equatable>(_ path: ReferenceWritableKeyPath<Dash, T>, _ new: T) { if self[keyPath: path] != new { self[keyPath: path] = new } }

    private func take(questions: [Choice]) {
        set(\.open, questions)
        let there = Set(questions.map(\.id)), old = Date(timeIntervalSinceNow: -20)
        settled = settled.filter { there.contains($0.key) && $0.value > old }
        onQuestions?(questions)
    }

    private func poll(_ net: Net) async throws {
        var tag: String?
        if !fleetRead {
            let whole = FleetState.parse(try await net.get("/api/state"))
            set(\.features, whole); set(\.fleet, whole); fleetRead = true
            well(.fleet)
        }
        while !Task.isCancelled {
            try await Task.sleep(for: .seconds(4))
            guard let (o, new) = try await net.read("/api/state?part=choices,choices_ms,doctor,doctor_ms,loops,loops_ms,images,audio,canvases", tag: tag) else { continue }
            tag = new
            set(\.fleet, await Task.detached { FleetState.parse(o) }.value)
            well(.fleet)
        }
    }

    /// A pathway's list, and again each time the dash has read its nodes.
    private func manifest(_ feed: Feed, _ net: Net) async throws {
        var seen = -1
        while !Task.isCancelled {
            let at = feed == .images ? summary.imagesMs : feed == .audio ? summary.audioMs : summary.canvasesMs
            if at != seen {
                seen = at
                let way: Pathway = feed == .images ? .images : feed == .audio ? .audio : .canvases
                let o = try await net.get(way.manifest)
                switch feed {
                case .images: set(\.images, await Task.detached { Gallery.parse(o, .images) }.value)
                case .audio: set(\.audio, await Task.detached { Gallery.parse(o, .audio) }.value)
                default: set(\.canvases, await Task.detached { Canvases.parse(o) }.value)
                }
                well(feed)
            }
            try await Task.sleep(for: .seconds(2))
        }
    }

    // MARK: what is done

    /// Runs a request and says what went wrong, if anything did.
    @discardableResult
    func act<T: Sendable>(_ work: (Net) async throws -> T) async -> T? {
        guard let net else { say("No dash is set", bad: true); return nil }
        do { return try await work(net) }
        catch is CancellationError { return nil }
        catch { say(DashError.of(error, net.at).text, bad: true); return nil }
    }

    func say(_ text: String, detail: [String] = [], bad: Bool = false, undo: (@MainActor () -> Void)? = nil) {
        notice = Notice(text: text, detail: detail, bad: bad, undo: undo)
    }

    /// Sends an answer. Nil where no dash could be asked.
    @discardableResult
    func answer(_ choice: Choice, _ body: JSON, quietly: Bool = false) async -> Receipt? {
        guard sending.insert(choice.id).inserted else { return nil }
        defer { sending.remove(choice.id) }
        guard let net else { return nil }
        let receipt: Receipt
        do { receipt = Receipt.parse(try await net.post("/api/answer", body, any: true)) }
        catch {
            if !quietly { say("Not sent: \(DashError.of(error, net.at).text)", bad: true) }
            return nil
        }
        if receipt.settled { settled[choice.id] = Date(); drafts[choice.id] = nil }
        if !quietly { say("\(receipt.said) · \(Words.line(choice.title, 80))", bad: !receipt.settled) }
        return receipt
    }

    /// Speech commands for some agents, with what puts them back.
    func send(_ commands: [Command], undone: Bool = false) async {
        guard !commands.isEmpty, let before = board else { return }
        let back = undone ? [] : Plan.inverse(before, commands)
        var failed: [SendReceipt] = []
        for c in commands {
            guard let r = await act({ Outcome.parse(try await $0.post("/api/switchboard/send", c.json), "board") }) else { return }
            failed += r.receipts.filter { !$0.ok }
            if let after = r.after { take(Board.parse(after)) }
        }
        let undo = back.isEmpty ? nil : { @MainActor [weak self] in _ = Task { await self?.send(back, undone: true) } }
        if failed.isEmpty { say((undone ? "Put back: " : "") + Plan.describe(before, commands), undo: undo) }
        else { say("\(failed.count) refused", detail: SendReceipt.refused(failed, name: { before.agent($0)?.title }), bad: true, undo: undo) }
    }

    // When each was read differs every time and is kept apart, so that nothing is drawn again for that alone.
    private func take(_ b: Board) { var b = b; read(.board, &b.observedMs); if held { waiting = b } else { set(\.board, b) } }
    private func take(_ s: Sessions) { var s = s; read(.sessions, &s.observedMs); set(\.sessions, s) }
    private func take(_ m: MailBoard) { var m = m; read(.mail, &m.observedMs); set(\.mail, m) }
    private func read(_ feed: Feed, _ at: inout Int) {
        let new = at > 0 && Date().ms - at > 120_000 ? at : nil
        if old[feed] != new { old[feed] = new }
        at = 0
    }

    /// One of the switchboard's other changes, whose answer is the board after it.
    func change(_ path: String, _ body: JSON, _ done: String, undo: (@MainActor () -> Void)? = nil) async {
        guard let o = await act({ try await $0.post(path, body) }) else { return }
        if let b = o.obj("board") { take(Board.parse(b)) }
        let failed = Outcome.parse(o, "board").receipts.filter { !$0.ok }
        if failed.isEmpty { say(done, undo: undo) } else { say("\(failed.count) refused", detail: SendReceipt.refused(failed, name: { self.board?.agent($0)?.title }), bad: true, undo: undo) }
    }

    /// Something done to sessions: `what` names it in what is said after.
    @discardableResult
    func sessions(_ what: String, _ keys: [String], _ body: JSON, to path: String = "/api/sessions/act") async -> Outcome? {
        let title = keys.first.flatMap { sessions?.session($0)?.title } ?? "it"
        guard let r = await act({ Outcome.parse(try await $0.post(path, body), "sessions") }) else { return nil }
        if let after = r.after { take(Sessions.parse(after)) }
        let s = SessionActs.summary(what, keys.count, title, r.receipts)
        let undo = r.undo.map { id in { @MainActor [weak self] in _ = Task { await self?.sessions("undo", keys, SessionActs.undo(id)) } } }
        say(s.text, detail: s.ok ? SessionActs.said(what, r.receipts) : SendReceipt.refused(r.receipts, name: { self.sessions?.session($0)?.title }), bad: !s.ok, undo: undo)
        return r
    }

    func mail(_ done: String, _ body: JSON) async {
        guard let r = await act({ Outcome.parse(try await $0.post("/api/mail/act", body), "mail") }) else { return }
        let names = Dictionary((mail?.mailboxes ?? []).map { ($0.key, $0.title) }, uniquingKeysWith: { a, _ in a })
        if let after = r.after { take(MailBoard.parse(after)) }
        if r.failed == 0 { say("\(done) \(Words.count(r.sent, "mailbox", "mailboxes"))") }
        else { say("\(done): \(r.sent) ok, \(r.failed) failed", detail: SendReceipt.refused(r.receipts, name: { names[$0] }, part: false), bad: true) }
    }

    func loop(_ session: LoopSession, _ loop: Loop, _ action: String) async {
        guard let r = await act({ Outcome.parse(try await $0.post("/api/loops/send", LoopAct.body(session, loop, action)), "loops") }) else { return }
        if let no = r.receipts.first(where: { !$0.ok }) { say("\(loop.name) · \(session.title): \(no.error ?? no.notices.first ?? "refused")", bad: true); return }
        say("\(action == "stop" ? "Stopped" : "Resumed") \(loop.name) · \(session.title)")
    }
}
