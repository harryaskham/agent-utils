import Testing
@testable import AgKit

struct BoardTests {
    static let server = "10.0.0.9:4713"
    let board = Board.parse(json("""
    {"agents": [
        {"key": "alpha/s1", "host": "alpha", "session_id": "s1", "title": "planner", "slot": 1, "working": true,
         "tts": {"on": true, "port": "\(server)/vsink_tts", "basis": "set", "live": true}, "narrate": {"on": false, "basis": "set"},
         "call": {"kind": "call", "mode": "vad", "phase": "listening", "alias": "bt", "source": "\(server)/source.bt", "muted": false}},
        {"key": "alpha/s2", "host": "alpha", "session_id": "s2", "title": "notes", "slot": 2,
         "tts": {"on": true, "port": "\(server)/vsink_tts", "basis": "assumed"}, "narrate": {"on": true, "port": "\(server)/vsink_narrate", "basis": "assumed"}},
        {"key": "beta/s3", "host": "beta", "session_id": "s3", "title": "reviewer", "slot": 3, "focus": true,
         "tts": {"on": false, "basis": "reported"}, "narrate": {"on": true, "port": "\(server)/vsink_focus", "basis": "reported"},
         "call": {"kind": "ptt", "mode": "ptt", "phase": "idle", "source": "\(server)/source.phone", "muted": true}},
        {"key": "beta/s4", "host": "beta", "session_id": "s4", "title": "old", "slot": 4, "gone": true, "tts": {}, "narrate": {}}],
      "sinks": [
        {"id": "\(server)/vsink_tts", "name": "vsink_tts", "server": "\(server)", "state": "running", "roles": ["tts", "choices"], "pinned": true},
        {"id": "\(server)/vsink_focus", "name": "vsink_focus", "server": "\(server)", "state": "idle", "roles": ["focus"], "pinned": true},
        {"id": "\(server)/bad name", "name": "bad name", "server": "\(server)", "state": "idle", "roles": []}],
      "sources": [
        {"id": "\(server)/source.bt", "name": "source.bt", "server": "\(server)", "state": "running", "roles": ["call:bt"], "pinned": true},
        {"id": "\(server)/source.raw", "name": "source.raw", "server": "\(server)", "state": "idle", "roles": []}],
      "nodes": [{"host": "alpha", "state": "ok"}, {"host": "gamma", "state": "error", "error": "refused"}]}
    """))
    var all: [String] { board.agents.map(\.key) }

    @Test func theBoardIsReadAsTheDashSaysIt() throws {
        #expect(board.live.count == 3 && board.assumed.map(\.title) == ["notes"] && board.troubles == ["gamma: refused"])
        #expect(board.sources[0].mic == "bt" && board.sinks[0].short == "tts" && board.sources[1].short == "raw")
        // What a sink is used for is said beside its name, and only where it is not its name again.
        #expect(board.sinks[0].uses == ["choices"] && board.sinks[1].uses.isEmpty && board.sources[0].uses.isEmpty)
        #expect(board.routed(to: board.sinks[0]).map(\.title) == ["planner", "notes"] && board.routed(to: board.sources[0]).map(\.title) == ["planner"])
        #expect(board.matching("#3").map(\.title) == ["reviewer"] && board.matching("ALPHA").count == 2)
        let real = Board.parse(try fixture("switchboard"))
        #expect(real.agents.count == 15 && real.sinks.contains { $0.name == "vsink_tts" } && real.follows.count > 8 && real.agent("vega/chord-h1")?.voice == "en-GB-SoniaNeural")
    }

    @Test func aCableToASinkIsBothChannelsForWhoeverIsStillThere() throws {
        let commands = try #require(Plan.route(board, all, [.tts, .narrate], to: board.sinks[1]))
        #expect(commands.map(\.text) == ["/tts sink=vsink_focus", "/narrate sink=vsink_focus"] && commands[0].agents == ["alpha/s1", "alpha/s2", "beta/s3"] && Plan.reach(commands) == 3)
        #expect(Plan.route(board, all, [.tts], to: board.sinks[2]) == nil, "a name a command cannot carry is refused")
        #expect(Plan.route(board, ["beta/s4"], [.tts], to: board.sinks[1]) == [])
    }

    @Test func undoPutsSinksBackFirstThenTheSilentOff() throws {
        let back = Plan.inverse(board, try #require(Plan.route(board, all, [.tts, .narrate], to: board.sinks[1])))
        #expect(back.map(\.text) == ["/tts sink=vsink_tts", "/narrate sink=vsink_narrate", "/narrate sink=vsink_focus", "/tts off", "/narrate off"])
        #expect(back[0].agents == ["alpha/s1", "alpha/s2"] && back[3].agents == ["beta/s3"] && back[4].agents == ["alpha/s1"])
        #expect(Plan.inverse(board, Plan.turn(board, all, [.tts], on: false)) == [Command(agents: ["alpha/s1", "alpha/s2"], command: "tts", args: "on")])
        #expect(Plan.inverse(board, Plan.mode(board, all, "focus", on: true)) == [Command(agents: ["alpha/s1", "alpha/s2"], command: "tts", args: "focus off")])
    }

    @Test func aMicrophoneTakesOneAgentAtATime() throws {
        let one = try #require(Plan.plugIn(board, ["alpha/s2", "beta/s3"], board.sources[0], kind: "call", exclusive: true)?.first)
        #expect(one == Command(agents: ["alpha/s2"], command: "call", args: "bt", exclusive: true, source: "\(BoardTests.server)/source.bt"))
        #expect(one.json == json(#"{"agents":["alpha/s2"],"command":"call","args":"bt","exclusive":true,"source":"10.0.0.9:4713/source.bt"}"#))
        #expect(Command(agents: ["a"], command: "tts", args: "off").json == json(#"{"agents":["a"],"command":"tts","args":"off"}"#))
        let many = try #require(Plan.plugIn(board, ["alpha/s2", "beta/s3"], board.sources[1], kind: "stt", exclusive: false)?.first)
        #expect(many.text == "/stt source=source.raw" && many.agents.count == 2)
        #expect(Plan.inverse(board, [one]) == [Command(agents: ["alpha/s2"], command: "call", args: "hangup")])
    }

    @Test func hangingUpEndsEachKindItsOwnWay() {
        #expect(Plan.hangUp(board, all).map(\.text) == ["/call hangup", "/ptt off"])
        #expect(Plan.inverse(board, [Command(agents: ["alpha/s1", "beta/s3"], command: "call", args: "mute")]) == [Command(agents: ["alpha/s1"], command: "call", args: "unmute")])
        #expect(Plan.describe(board, Plan.hangUp(board, all)) == "/call hangup, /ptt off → 2 agents")
        #expect(Plan.describe(board, Plan.turn(board, ["alpha/s2"], [.tts], on: false)) == "/tts off → notes")
    }

    @Test func aCableLandsWhereItIsDropped() throws {
        var g = BoardGeometry()
        g.width = 1000; g.height = 600; g.agents = all; g.sinks = board.sinks.map(\.id); g.mics = board.sources.map(\.id)
        let sink = board.sinks[1].id, mic = board.sources[0].id
        for end in [BoardGeometry.End.port(sink, mic: false), .port(mic, mic: true), .off(mic: false), .off(mic: true)] {
            let at = try #require(g.anchor(end)), from: BoardGeometry.End = end.isMic ? .mic("alpha/s2") : .jack("alpha/s2", .tts)
            #expect(g.drop(from, x: at.x, y: at.y) == end)
        }
        let row = try #require(g.anchor(.agent("beta/s3")))
        #expect(g.drop(.port(sink, mic: false), x: row.x, y: row.y) == .agent("beta/s3") && g.drop(.jack("alpha/s1", .tts), x: row.x, y: row.y) == nil)
        #expect(g.drop(.jack("alpha/s1", .tts), x: 2000, y: 50) == nil && g.drop(.jack("alpha/s1", .tts), x: 990, y: 590) == nil)
        g.scroll = BoardGeometry.row
        #expect(g.drop(.port(sink, mic: false), x: row.x, y: row.y) == .agent("beta/s4"), "the list under the hand has moved")
        #expect(g.anchor(.jack("nobody", .tts)) == nil)
        #expect(g.shown == 0..<all.count)
        var long = g; long.agents = (0..<700).map { "alpha/n\($0)" }; long.scroll = BoardGeometry.row * 300
        #expect(long.shown.contains(300) && long.shown.count < 20 && long.shown.lowerBound == 299)

        func plan(_ a: BoardGeometry.End, _ b: BoardGeometry.End, _ picked: Set<String> = []) -> [String]? {
            BoardGeometry.commands(board, a, b, with: picked, kind: "call", exclusive: true)?.map { "\($0.text) \($0.agents.joined(separator: ","))" }
        }
        #expect(plan(.jack("alpha/s2", .tts), .port(sink, mic: false)) == ["/tts sink=vsink_focus alpha/s2"])
        #expect(plan(.jack("alpha/s2", .narrate), .off(mic: false), ["alpha/s1", "alpha/s2"]) == ["/narrate off alpha/s2,alpha/s1"])
        #expect(plan(.port(sink, mic: false), .agent("alpha/s1")) == ["/tts sink=vsink_focus alpha/s1", "/narrate sink=vsink_focus alpha/s1"])
        #expect(plan(.port(mic, mic: true), .agent("alpha/s2"), Set(all)) == ["/call bt alpha/s2"], "one at a time takes the agent it was dropped on")
        #expect(plan(.mic("beta/s3"), .off(mic: true)) == ["/ptt off beta/s3"] && plan(.jack("alpha/s2", .tts), .port(board.sinks[2].id, mic: false)) == nil)
        #expect(plan(.port(sink, mic: false), .agent("beta/s4")) == [])
    }

    let sounding = Board.parse(json("""
    {"voices": ["en-GB-SoniaNeural", "en-US-Ava:DragonHDLatestNeural"], "speech_defaults": {"tts": {"speed": 1.5, "style": "auto"}, "narrate": {"speed": 2}},
      "agents": [
        {"key": "alpha/s1", "title": "planner", "speech": {"tts": {"voice": "en-GB-SoniaNeural", "speed": 1.2, "style": "auto"}, "narrate": {"speed": 2}}},
        {"key": "alpha/s2", "title": "notes", "speech": {"tts": {"speed": 1.5, "style": "auto", "prefix": "Notes: ", "choices": false}, "narrate": {"speed": 2, "phases": "both", "reasoning_summaries": false}}},
        {"key": "beta/s3", "title": "reviewer"},
        {"key": "beta/s4", "title": "builder", "speech": {"tts": {"speed": 1.5, "style": "auto", "suffix": " Over."}, "narrate": {"speed": 2, "style": "calm"}}}]}
    """))

    @Test func aRowSaysOnlyWhatIsTheAgentsOwn() throws {
        func own(_ key: String) -> String { sounding.own(sounding.agent(key)!).joined(separator: " · ") }
        #expect(own("alpha/s1") == "Sonia · 1.2×" && own("beta/s3") == "" && own("beta/s4") == "suffix · narrate calm")
        #expect(own("alpha/s2") == "prefix · choices off · narrate both no summaries")
    }

    @Test func aVoiceIsCalledByItsGivenName() {
        for (voice, name) in ["en-GB-SoniaNeural": "Sonia", "en-US-Ava:DragonHDLatestNeural": "Ava", "en-US-AndrewMultilingualNeural": "Andrew", "alloy": "alloy", "fil-PH-Blessica": "Blessica"] {
            #expect(Sound.voiceLabel(voice) == name)
        }
        #expect(sounding.seen("style") == ["auto", "calm"])
    }

    @Test func whatTheSelectionHasNowIsOneValueOrMixed() {
        let all = sounding.agents.map(\.key)
        #expect(sounding.now(all, .tts, "speed") == "mixed" && sounding.now(["alpha/s2", "beta/s3"], .tts, "speed") == "1.5" && sounding.now(all, .narrate, "speed") == "2")
        #expect(sounding.now(["beta/s3"], .tts, "choices") == "on" && sounding.now(["beta/s3"], .narrate, "phases") == "before" && sounding.now(["beta/s3"], .tts, "voice") == "")
    }

    @Test func onlyWhatIsFilledInIsSentAndOnlyWhatADashTakes() {
        var edit = SoundEdit()
        #expect(edit.isEmpty && !edit.ready)
        edit[.tts, "voice"] = .text("en-GB-RyanNeural"); edit[.tts, "speed"] = .text("1.25"); edit[.tts, "prefix"] = .text(""); edit[.narrate, "reasoning_summaries"] = .flag(false)
        #expect(edit.ready)
        #expect(edit.json(["a/1"]) == json(#"{"agents":["a/1"],"tts":{"voice":"en-GB-RyanNeural","speed":1.25,"prefix":""},"narrate":{"reasoning_summaries":false}}"#))
        edit[.tts, "prefix"] = nil
        #expect(edit.json(["a/1"]).obj("tts")?.has("prefix") == false)
        for (key, typed) in [("voice", "two words"), ("style", "a;b"), ("speed", "9"), ("speed", "0.1"), ("speed", "fast"), ("speed", "1."), ("prefix", "$HOME says"), ("suffix", "a\nb"), ("prefix", String(repeating: "x", count: 121))] {
            #expect(!Sound.valid(key, typed), "\(key)=\(typed)")
        }
        for (key, typed) in [("voice", "en-US-Ava:DragonHDLatestNeural"), ("style", "auto"), ("speed", "0.25"), ("speed", ".5"), ("prefix", "Build agent: "), ("suffix", "it's done")] {
            #expect(Sound.valid(key, typed), "\(key)=\(typed)")
        }
    }

    @Test func aDefaultSaysWhoFollowsItAndWhatBringsTheRestBack() throws {
        let b = Board.parse(json(#"""
        {"voices":["en-GB-SoniaNeural","en-GB-RyanNeural"],"rewrite_profiles":[{"name":"off","description":"as written"},{"name":"summary"}],"speech_defaults":{"tts":{"speed":1.5}},"agents":[
          {"key":"alpha/s1","title":"planner","speech":{"tts":{"priority":"p1","speed":1.5}}},
          {"key":"alpha/s2","title":"scribe","speech":{"tts":{"priority":"p1","rewrite":"summary"}},"own_sinks":{"tts":"vsink_focus"}},
          {"key":"beta/s3","title":"tester"},{"key":"beta/s4","title":"new","settings_pending":true},{"key":"beta/s5","title":"past","gone":true,"speech":{"tts":{"priority":"p0"}}}],
         "sinks":[{"id":"h/vsink_a","name":"vsink_a","pinned":true},{"id":"h/vsink_b","name":"vsink_b"}],
         "defaults":[{"setting":"tts priority","label":"Speak from priority","value":"p3","follow":1,"copies":0,"differ":2},{"setting":"tts speed","label":"Speed","value":"1.5","follow":2,"copies":1,"differ":0},
          {"setting":"tts sink","label":"Plays on","value":"vsink_a","follow":2,"copies":0,"differ":1},{"setting":"tts voice","label":"Voice","value":"own","follow":3,"copies":0,"differ":0},
          {"setting":"narrate sink","label":"Narration plays on","value":"tts","follow":3,"copies":0,"differ":0}]}
        """#))
        let (priority, speed, sink, voice, narration) = (b.follows[0], b.follows[1], b.follows[2], b.follows[3], b.follows[4])
        #expect(b.follows.map { Defaults.said(b, $0) } == ["P3", "1.5×", "vsink_a", "one of 2", "where speech does"])
        #expect(Defaults.text("tts voice", "own") == "one each" && Defaults.text("tts voice", nil) == "not set" && Defaults.text("tts prefix", "Notes: ") == "“Notes: ”")
        #expect(Defaults.who(priority) == "1 follow · 2 differ" && Defaults.who(speed) == "2 follow · 1 copy" && Defaults.offers(b, voice.setting).first == "own")
        #expect(Defaults.differ(b, priority).map(\.agent.title) == ["planner", "scribe"] && Defaults.differ(b, speed).isEmpty)
        #expect(Defaults.choices(b, "tts rewrite") == ["off", "summary"] && Defaults.choices(b, "tts speed") == nil && Defaults.offers(b, narration.setting) == ["tts", "vsink_a"])
        #expect(Defaults.change("tts priority", "p2").encoded == #"{"tts":{"priority":"p2"}}"# && Defaults.change("tts speed", "1.25").encoded == #"{"tts":{"speed":1.25}}"#)
        #expect(Defaults.change("narrate reasoning", "off").encoded == #"{"narrate":{"reasoning_summaries":false}}"# && Defaults.change("narrate sink", "vsink_b").encoded == #"{"sinks":{"narrate":"vsink_b"}}"#)
        #expect(Defaults.follow(priority).encoded == #"{"expect":2,"settings":["tts priority"]}"#)
        #expect(Defaults.giveBack(b, priority).bodies == [json(#"{"agents":["alpha/s1","alpha/s2"],"tts":{"priority":"p1"}}"#)])
        #expect(Defaults.giveBack(b, sink).commands == [Command(agents: ["alpha/s2"], command: "tts", args: "sink=vsink_focus")])
        #expect(Defaults.valid("tts speed", "2") && !Defaults.valid("tts speed", "9") && !Defaults.valid("tts sink", "a b") && b.own(b.agent("alpha/s2")!) == ["rewrite summary", "priority P1"])
    }
}

struct SessionsTests {
    @Test func sessionsAreReadAndThoseThatStoppedComeFirst() throws {
        let s = Sessions.parse(try fixture("sessions"))
        #expect(s.sessions.count == 15 && s.working == 6)
        let stopped = Sessions.stopped(s.sessions)
        #expect(!stopped.isEmpty && stopped[0].stopped?.kind == "failed" && stopped.allSatisfy { $0.stopped?.seen == false })
        let ideas = try #require(s.session("juno/chord-m1"))
        #expect(ideas.context.said == "455k of 500k" && abs(ideas.context.full - 0.91) < 0.001 && ideas.cacophony?.short == "a40e8d5b29c1" && ideas.modelShort == "claude-fable-5.2")
        #expect(ideas.culture?.absoluteString == "culture://agent/juno%2Dpi%2Ddaemon/ahp%2Dsession%3A%2Fchord%2Dm1")
        #expect(s.matching("cache JUNO").map(\.title) == ["cache"])
        #expect(!s.offered([ideas]).isEmpty && s.levels([ideas], nil).last == "xhigh" && s.levels([ideas], "github-copilot/claude-opus-5.5").contains("max"))
    }
    @Test func tokensAndLimits() {
        #expect([900, 412_300, 1_000_000, 1_240_000].map(Sessions.tokens) == ["900", "412k", "1M", "1.2M"])
        #expect(Sessions.limit("500k") == 500_000 && Sessions.limit(" 1.2 M") == 1_200_000 && Sessions.limit("300000") == 300_000)
        for bad in ["", "k", "-5k", "1e5", "five"] { #expect(Sessions.limit(bad) == nil, "\(bad)") }
        var e = SessionEdit()
        e.context = "5k"
        #expect(e.wrong != nil && !e.ready)
        e.context = "off"
        #expect(e.ready)
    }
    @Test func whatWasRefusedIsAskedAgainAndNothingElse() {
        var e = SessionEdit()
        e.model = "p/m"; e.context = "400k"; e.compact = true
        #expect(Unfinished.requests(e, ["a", "b"], nil) == [json(#"{"sessions":["a","b"],"model":"p/m","context":"400k","compact":true}"#)])
        let receipts = [SendReceipt(agent: "a", text: "model p/m", ok: true), SendReceipt(agent: "a", text: "/context 400000", ok: false, error: "no"), SendReceipt(agent: "a", text: "compact", ok: true)]
        let left = Unfinished.after(["a", "b"], &e, nil, receipts)
        #expect(left?.lacking["a"] == [.context] && left?.lacking["b"] == [.configure, .context, .compact])
        let again = Unfinished.requests(e, ["a", "b"], left)
        #expect(again == [json(#"{"sessions":["a"],"context":"400k"}"#), json(#"{"sessions":["b"],"model":"p/m","context":"400k","compact":true}"#)])
        #expect(Unfinished.after(["a", "b"], &e, left, [SendReceipt(agent: "a", text: "/context 400000", ok: true), SendReceipt(agent: "b", text: "compact", ok: true)]) == nil)
    }
    @Test func anActionSaysWhatItDid() {
        #expect(SessionActs.message(["a"], " go on ", steer: false).encoded == #"{"action":"message","sessions":["a"],"text":"go on","when_busy":"queue"}"#)
        #expect(SessionActs.rename("a", " new   name ").str("title") == "new name")
        #expect(SessionActs.summary("message", 3, "", []).text == "Sent to 3 sessions" && SessionActs.summary("set", 1, "planner", []).text == "Changed planner")
        let refused = [SendReceipt(agent: "a", text: "stop", ok: false, error: "gone")]
        #expect(!SessionActs.summary("stop", 1, "planner", refused).ok && SendReceipt.refused(refused, name: { _ in "planner" }, part: false) == ["planner: gone"])
    }
}

struct MailTests {
    @Test func mailboxesSayWhatWaitsAndWhenItWakes() throws {
        let b = MailBoard.parse(try fixture("mail"))
        #expect(b.mailboxes.count == 5 && b.pending == 8 && b.count(.unread) == 4 && b.count(.all) == 5)
        let m = try #require(b.mailbox("lyra/chord-d4"))
        let next = try #require(m.next)
        #expect(next.deliver == "soon" && next.delivery(next.wakeAtMs! - 720_000) == "wakes in 12m" && next.delivery(next.wakeAtMs! + 1) == "overdue")
        #expect(m.held.last?.delivery(0) == "at its next turn" && m.items.contains { $0.state == "canceled" })
        #expect(b.matching(.all, "schema CHANGED").map(\.key) == [m.key] || b.matching(.all, "schema changed").map(\.key) == [m.key])
        #expect(b.matching(.all, "", .node).map(\.host) == b.mailboxes.map(\.host).sorted())
        #expect(Mail.wake(["a", "b"], task: "t") == json(#"{"sessions":["a","b"],"action":"wake"}"#) && Mail.wake(["a"], task: "t").str("task_id") == "t")
        #expect(Mail.messagePath("a/b", "t 1") == "/api/mail/message?session=a%2Fb&id=t%201" && Mail.expires(3_600_000 * 5, 0) == "expires in 5h" && Mail.expires(1, 2) == "expired")
    }
}

struct AnswersTests {
    @Test func picksSayWhoAndWhy() {
        let v = AnswersView(json(#"""
        {"mode":"watch","lifetail":"listening","pulse":"listening","send_after":20,"right":3,"wrong":1,"total":5,"aside":{"echo":2,"call":7},"keys":{"on":true,"state":"asking"},
         "picks":[{"id":"p","at_ms":5,"words":4,"to":{"host":"a","session":"s","title":"planner"},"why":"last","after":[{"host":"a","session":"s","title":"planner","gap_ms":1400,"played":true}]},
          {"id":"q","at_ms":5,"words":2,"to":null,"why":"several","after":[{"host":"b","session":"t","title":"notes","gap_ms":-5}],"sent":"failed"}]}
        """#))
        #expect(v.said == "Listening. Sends nothing." && v.keysSaid == "A question is waiting on the keyboard." && v.short == 16 && v.aside == ["you were on a call 7", "an agent’s own voice 2"])
        #expect(v.picks[0].to == "planner" && v.picks[0].gap == "1.4 s after it stopped" && v.picks[1].gap == "notes: while it spoke")
        #expect(AnswersView(json(#"{"mode":"watch","lifetail":"refused"}"#)).trouble == "Lifetail: refused")
    }
}
