import AgKit
import AppKit

/// `--try --dash URL`: does what a person would, through the app's own model, against a dash with made-up data
/// (scripts/ag-dash-demo.mjs). Never for a real dash: it answers questions and messages agents.
enum Trial {
    private static var failed = 0
    private static func check(_ what: String, _ ok: Bool, _ why: String = "") {
        if !ok { failed += 1 }
        FileHandle.standardOutput.write(Data("try: \(ok ? "ok  " : "FAIL") \(what)\(ok || why.isEmpty ? "" : ": \(why)")\n".utf8))
    }
    /// Waits for what a stream brings.
    private static func until(_ seconds: Double = 12, _ done: () -> Bool) async -> Bool {
        let end = Date(timeIntervalSinceNow: seconds)
        while !done(), Date() < end { try? await Task.sleep(for: .milliseconds(60)) }
        return done()
    }

    static func run() async -> Int32 {
        guard let at = Launch.current.dash.flatMap({ Endpoint($0) }), at.host == "127.0.0.1" else { check("--try needs --dash on 127.0.0.1", false); return 64 }
        let m = AppModel.shared, d = m.dash
        d.connect(at)
        // (The answers experiment is there only where the dash offers it.)
        let holding = Feed.allCases.filter { $0 != .answers }.map { f in Task { await d.hold(f) } }
        defer { holding.forEach { $0.cancel() } }
        for (name, there) in [("questions", { !d.questions.isEmpty }), ("sessions", { d.sessions != nil }), ("the switchboard", { d.board != nil }), ("mail", { d.mail != nil }), ("speech", { d.speechRead }), ("the fleet", { d.fleetRead }),
                              ("images", { d.images != nil }), ("audio", { d.audio != nil }), ("canvases", { d.canvases != nil })] as [(String, () -> Bool)] {
            check("\(name) arrive", await until { there() }, d.trouble?.text ?? "nothing came")
        }
        check("the dash answers every stream", d.trouble == nil, d.trouble?.text ?? "")
        guard let board = d.board, let sessions = d.sessions, let mail = d.mail else { return 1 }

        // The switchboard: a cable to a sink, seen on the board that comes back, and undone.
        if let a = board.live.first(where: { $0.call == nil && $0.tts.on && !$0.tts.assumed && $0.tts.port != nil }), let to = board.sinks.first(where: { $0.pinned && $0.id != a.tts.port }), let plan = Plan.route(board, [a.key], [.tts], to: to) {
            let was = a.tts.port
            await d.send(plan)
            check("a cable to \(to.name)", await until { d.board?.agent(a.key)?.tts.port == to.id } && d.notice?.bad == false, "\(d.notice?.text ?? "") from \(was ?? "")")
            check("it can be undone", d.notice?.undo != nil)
            d.notice?.undo?()
            check("undone", await until { d.board?.agent(a.key)?.tts.port == was }, d.notice?.text ?? "")
        } else { check("an agent to re-route", false) }

        // Sessions: a message, a setting and its undo, and a rule the dash reads.
        if let s = sessions.sessions.first(where: { $0.working }) {
            m.words = "Try the other half first."
            await m.message([s.key])
            check("a message to \(s.title)", d.notice?.bad == false && m.words.isEmpty, d.notice?.text ?? "")
            let level = sessions.levels([s], nil).first { $0 != s.thinking } ?? "low"
            var edit = SessionEdit(); edit.thinking = level
            let r = await d.sessions("set", [s.key], edit.json([s.key]), to: "/api/sessions/set")
            check("thinking to \(level)", r?.failed == 0 && r?.receipts.isEmpty == false, d.notice.map { "\($0.text) \($0.detail)" } ?? "")
            check("the change can be undone", d.notice?.undo != nil || r?.undo != nil)
        } else { check("a session at work", false) }
        do {
            let o = try await d.net!.get("/api/sessions/match?rule=\(Query.escape("idle:<999d"))")
            check("a rule is read", !o.strs("keys").isEmpty)
        } catch { check("a rule is read", false, DashError.of(error, at).text) }

        // Mail: one held message canceled.
        if let box = mail.mailboxes.first(where: { $0.pending > 0 }), let item = box.next {
            await d.mail("Canceled", Mail.cancel(box.key, item.id))
            check("a held message canceled", d.notice?.bad == false, d.notice.map { "\($0.text) \($0.detail)" } ?? "")
        } else { check("a held message", false) }

        // A question answered: gone from the list at once, and not back.
        if let c = d.questions.first(where: { $0.single?.options.isEmpty == false }), let o = c.single?.options.first {
            let before = d.questions.count, r = await d.answer(c, Draft.option(c, o.id))
            check("“\(Words.line(c.title, 40))” answered", r?.settled == true, d.notice?.text ?? "")
            check("it leaves the list", d.questions.count == before - 1)
            try? await Task.sleep(for: .seconds(3))
            check("and stays away", !d.questions.contains { $0.id == c.id })
        } else { check("a question with options", false) }

        // Pictures and clips, brought here as files.
        if let i = d.images?.items.first, let c = d.audio?.items.first(where: { $0.durationMs != nil }) {
            let f = try? await Files.image(d.net!, i)
            check("a picture is a file", f.map { NSImage(contentsOf: $0) != nil } == true)
            let small = await Thumbs.get(d.net!, "/gallery/thumb/" + i.src, 256)
            check("its small one is drawn", small != nil)
            let a = try? await Files.clip(d.net!, c)
            check("a clip is a file", a.map { FileManager.default.fileExists(atPath: $0.path) } == true)
        } else { check("something shared", false) }

        // Nobody can see the screen: nothing is followed; then everything is again.
        d.awake = false; d.awake = true
        check("streams return after a sleep", await until { d.trouble == nil && d.reached })
        // A dash that has gone says so, and the address of another is taken up.
        d.connect(Endpoint("127.0.0.1:9"))
        check("a dash that isn't there is said to be", await until { d.trouble != nil } && d.questions.isEmpty)
        d.connect(at)
        check("and the other is read again", await until { !d.questions.isEmpty && d.trouble == nil }, d.trouble?.text ?? "")

        for (link, pane, there) in [("ag://sessions/lyra/x1", Pane.sessions, { m.picked == ["lyra/x1"] }), ("ag://open?view=switchboard&at=vega/y2", .switchboard, { m.routed == ["vega/y2"] }), ("ag://choices", .questions, { true })] as [(String, Pane, () -> Bool)] {
            m.go(URL(string: link)!)
            check("the link \(link)", m.pane == pane && there(), "\(m.pane)")
        }
        FileHandle.standardOutput.write(Data("try: \(failed == 0 ? "all well" : "\(failed) failed")\n".utf8))
        return failed == 0 ? 0 : 1
    }
}
