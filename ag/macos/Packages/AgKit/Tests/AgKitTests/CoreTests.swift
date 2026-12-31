import Foundation
import Testing
@testable import AgKit

func fixture(_ name: String) throws -> JSON {
    // On a Mac that didn't build these (scripts/test-mac.sh) the fixtures are where it says.
    let there = ProcessInfo.processInfo.environment["AG_FIXTURES"].map { URL(fileURLWithPath: $0).appending(path: "\(name).json") }
    let url = try #require(there ?? Bundle.module.url(forResource: "Fixtures/\(name)", withExtension: "json"))
    return try JSON.parse(Data(contentsOf: url))
}
func json(_ s: String) -> JSON { try! JSON.parse(s) }

struct JSONTests {
    @Test func aValueIsReadAndWrittenBack() throws {
        let o = try JSON.parse(#" {"a": [1, -2.5, 1e3], "b": {"c": "é\u00e9\ud83d\ude00\n\"", "d": null}, "e": true} "#)
        #expect(o.objs("a").isEmpty && o.obj("b")?.str("c") == "éé😀\n\"")
        #expect(o.bool("e") && !o.has("nope") && o.obj("b")?.has("d") == false)
        #expect(try JSON.parse(o.encoded) == o)
        #expect(JSON.object(["n": 5, "x": .number(1.25)]).encoded == #"{"n":5,"x":1.25}"#)
    }
    @Test func whatIsNotJSONIsRefused() {
        for bad in ["", "{", "[1,]", "{\"a\":}", "tru", "1 2", "\"a", "{\"a\" 1}", String(repeating: "[", count: 500)] {
            #expect(throws: JSON.Bad.self, "\(bad.prefix(9))") { try JSON.parse(bad) }
        }
        #expect(json(#"{"n":"7","b":"true","f":3.0}"#).int("n") == 7 && json(#"{"b":"true"}"#).bool("b") && json(#"{"f":3.0}"#).str("f") == "3")
    }
}

struct EndpointTests {
    @Test func aDashIsNamedAsAPersonTypesIt() throws {
        #expect(try #require(Endpoint("alpha")).origin == "http://alpha:7795")
        #expect(try #require(Endpoint(" http://alpha.example.ts.net:7795/ ")).label == "alpha.example.ts.net")
        #expect(try #require(Endpoint("https://ag.example")).origin == "https://ag.example:443")
        #expect(try #require(Endpoint("alpha:9000")).label == "alpha:9000")
        #expect(try #require(Endpoint("alpha.example.ts.net")).short == "alpha")
        #expect(try #require(Endpoint("127.0.0.1:7811")).short == "127.0.0.1:7811")
        #expect(try #require(Endpoint("http://[fd00::1]:7795")).origin == "http://[fd00::1]:7795")
        for bad in ["", "a b", "ftp://alpha", "http://"] { #expect(Endpoint(bad) == nil, "\(bad)") }
    }
    @Test func aLinksTokenWinsAndIsGivenToItsOwnDashOnly() throws {
        let e = try #require(Endpoint("http://alpha:7795/?token=abc-1", token: "old"))
        #expect(e.cookie == "ag_dash_7795=abc-1")
        #expect(try #require(Endpoint("alpha", token: " kept ")).token == "kept")
        #expect(try #require(Endpoint("alpha", token: "a;b")).token == nil)
        #expect(e.owns(URL(string: "http://ALPHA:7795/gallery/x")!) && !e.owns(URL(string: "http://alpha:80/")!) && !e.owns(URL(string: "http://beta:7795/")!))
    }
    @Test func eventsAreFramed() {
        var p = SSEParser(), split = LineSplitter()
        let text = ": hello\r\nevent: feed\r\nid: 7\r\ndata: {\"a\":\r\ndata: 1}\r\n\r\nretry: 2000\n\ndata: x\n\n"
        let events = split.feed(text.utf8).compactMap { p.line($0) }
        #expect(events == [SSEEvent(event: "feed", id: "7", data: "{\"a\":\n1}"), SSEEvent(event: "message", id: "7", data: "x")])
        #expect(p.retryMs == 2000 && p.lastID == "7")
    }
}

struct TextTests {
    @Test func timesAreShort() {
        let now = 1_000_000_000
        #expect([2, 42, 420, 10_800, 432_000].map { Words.ago(now - $0 * 1000, now) } == ["now", "42s", "7m", "3h", "5d"])
        #expect([0, 12, 245, 7_800, 300_000].map { Words.until(now + $0 * 1000, now) } == ["due", "12s", "4m 05s", "2h 10m", "3d"])
        #expect([30, 90, 300, 10_800, 5_400].map(Words.every) == ["every 30s", "every 1m30s", "every 5m", "every 3h", "every 1h30m"])
        #expect(Words.clock(221_000) == "3:41" && Words.clock(3_729_000) == "1:02:09" && Words.clock(7_400) == "0:07")
        #expect(Words.size(900) == "900 B" && Words.size(58_390) == "57 KB" && Words.size(5_242_880) == "5.0 MB")
        #expect(Words.millis("2026-12-01T10:00:00Z") == 1_796_119_200_000 && Words.millis("2026-12-01T10:00:00.250Z") == 1_796_119_200_250 && Words.millis("soon") == 0)
        #expect(Words.line("  First line  \nsecond") == "First line" && Words.line("abcdef", 4) == "abc…")
        #expect(Words.path("/home/someone/work") == "~/work" && Words.path("/srv/x") == "/srv/x")
    }
    @Test func daysAreNamed() {
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        let now = Words.millis("2026-12-03T09:00:00Z")
        #expect(["2026-12-03T01:00:00Z", "2026-12-02T23:00:00Z", "2026-12-01T12:00:00Z"].map { Words.day(Words.millis($0), now, utc) } == ["Today", "Yesterday", "Tue 1 Dec"])
        #expect(Words.time(Words.millis("2026-12-01T07:05:00Z"), utc) == "07:05")
    }
}

struct StateTests {
    @Test func theDashsStateIsRead() throws {
        let s = FleetState.parse(try fixture("state"))
        #expect(s.open.count == 4 && s.speechEnabled && s.boardEnabled && s.sessionsEnabled && s.mailEnabled)
        #expect(s.healthCounts.ok == 3 && s.health.contains { $0.host == "vega" } && s.checkNames.contains("pi-daemon"))
        #expect(s.loops.flatMap(\.sessions).flatMap(\.loops).contains { $0.kind == "goal" && $0.paused == "its nudge limit" })
        #expect(s.images.available && s.images.count == 151 && s.canvases.count == 6)
        let single = try #require(s.open.first { $0.single != nil && $0.takesText })
        #expect(single.questions[0].options.contains { $0.recommended })
    }
    @Test func loopsSayWhenTheyRun() throws {
        let loops = FleetState.parse(try fixture("state")).loops.flatMap(\.sessions).flatMap(\.loops)
        let said = Set(loops.map(\.schedule))
        #expect(said.isSuperset(of: ["every 3h", "0 9 * * 1-5 Europe/London", "once", "goal · 20/20"]))
        #expect(loops.first { $0.kind == "cron" }?.name == "loop #2")
    }
    @Test func anAnswerCarriesTheRequestAndItsRevision() throws {
        let c = try #require(Choice.open(json(#"""
        {"choices":[{"node":"alpha","host":"alpha","agent":{"session":"ahp-session:/s","title":"planner"},"choice":{"host":"alpha","session":"ahp-session:/s","request_id":"c1","revision":"r1",
         "title":"Go?","actionable":true,"form":{"name":"Trip","url":"http://alpha/f","words":"Where to?"},
         "questions":[{"id":"q","kind":"multi-select","message":"Which?","required":true,"allow_freeform":true,"options":[{"id":"a","label":"A"},{"id":"b","label":"B"}]},
          {"id":"n","kind":"integer","message":"How many?","required":false,"options":[]},{"id":"y","kind":"boolean","message":"Now?","required":true,"options":[]}]}}]}
        """#)).first)
        #expect(c.agent == "planner" && c.formWords == "Where to?" && c.single == nil && !c.takesText)
        var d = Draft()
        #expect(!d.ready(c))
        d.picked["q"] = ["a", "b"]; d.yesNo["y"] = false; d.typed["q"] = " and C "
        #expect(d.ready(c))
        d.typed["n"] = "few"
        #expect(!d.ready(c))
        d.typed["n"] = "3"
        #expect(d.accept(c) == json(#"{"host":"alpha","session":"ahp-session:/s","request_id":"c1","revision":"r1","response":"accept","answers":{"q":["a","b"],"q#freeform":"and C","n":3,"y":false}}"#))
        #expect(Draft.option(c, "a").str("option") == "a" && Draft.decline(c).str("response") == "decline" && Draft.text(c, "later").str("revision") == "r1")
    }
    @Test func aReceiptSaysWhatBecameOfIt() {
        #expect(Receipt.parse(json(#"{"host":"a","session":"s","request_id":"1","state":"accepted"}"#)).settled)
        let failed = Receipt.parse(json(#"{"error":"nope","receipt":{"host":"a","session":"s","request_id":"1","state":"failed"}}"#))
        #expect(!failed.settled && failed.said == "Not sent: nope")
        #expect(Receipt.parse(json(#"{"error":"not authorised"}"#)).said == "Not sent: not authorised")
    }
    @Test func theSummaryIsEnoughForTheSidebar() {
        let s = Summary.parse(json(#"{"version":"0.25.0","actionable":4,"doctor":{"status":"warn","counts":{"error":1,"warn":2}},"loops":{"loops":6,"goals":2},"mail":{"pending":8,"idle_pending":3},"images":{"finished_ms":9,"images":151}}"#))
        #expect(s.actionable == 4 && s.failing == 1 && s.loops == 6 && s.mailIdle == 3 && s.imagesMs == 9)
    }
}

struct FeedTests {
    @Test func aNameSaidAloudIsNotShownTwice() {
        var f = SpeechFeed()
        func say(_ id: String, _ text: String) -> Speech? { f.feed(json(#"{"id":"\#(id)","received_ms":5,"node":{"host":"beta"},"record":{"kind":"tts","agent":"notes","session":"s9","text":"\#(text)"}}"#)) }
        #expect(say("x:1", "notes: Done.")?.shown == "Done." && say("x:2", "notes are done")?.shown == "notes are done")
    }
    @Test func speechIsKeptOnceAndInOrder() throws {
        var f = SpeechFeed()
        f.snapshot(try fixture("tts"))
        let n = f.lines.count
        #expect(n == 59 && f.nodes.map(\.host).contains("juno"))
        #expect(zip(f.lines, f.lines.dropFirst()).allSatisfy { $0.atMs <= $1.atMs })
        f.snapshot(try fixture("tts"))
        #expect(f.lines.count == n)
        let last = try #require(f.lines.last)
        #expect(f.feed(json(#"{"id":"x:1","received_ms":\#(last.atMs + 5),"node":{"host":"beta","state":"connected"},"record":{"kind":"tts","agent":"notes","session":"s9","text":"Done."}}"#))?.text == "Done.")
        #expect(f.lines.last?.key == "beta/s9" && f.nodes.last?.host == "beta")
        f.feed(json(#"{"node":{"host":"beta","state":"connected"},"names":{"s9":"field notes"}}"#))
        #expect(f.lines.last?.agent == "field notes" && f.lines.count == n + 1)
        #expect(f.matching("done FIELD").count == 1 && f.matching("", host: "beta").count == 1)
        for i in 0..<600 { f.feed(json(#"{"id":"y:\#(i)","received_ms":\#(last.atMs + 10 + i),"node":{"host":"beta","state":"connected"},"record":{"text":"n"}}"#)) }
        #expect(f.lines.count == SpeechFeed.keep)
    }
    @Test func galleriesAreReadNewestFirst() throws {
        let g = Gallery.parse(try fixture("gallery"), .images)
        #expect(g.items.count == 151 && g.hosts.count == 5 && zip(g.items, g.items.dropFirst()).allSatisfy { $0.atMs >= $1.atMs })
        #expect(g.items.contains { $0.aspect == 1.6 } && !g.matching("wall DESKTOP").isEmpty)
        let a = Gallery.parse(try fixture("audio"), .audio)
        #expect(a.items.count == 8 && a.items.first { $0.title.hasPrefix("Bossa") }?.fileName == "Bossa riff in E minor (take 3).mp3")
        #expect(a.items.allSatisfy { !$0.name.hasPrefix("aud-") })
        let c = Canvases.parse(try fixture("canvases"))
        #expect(c.entries.count == 6 && c.entries[0].rendered && c.matching("review QUEUE").count == 1)
        #expect(c.entries.first { $0.canvasID == "review-queue" }?.app?.absoluteString == "cursive://canvas/juno/review-queue")
    }
    @Test func theWallFillsItsRows() {
        let rows = Wall.rows([1.6, 0.46, 1.6, 3.9, 0.1, 1], width: 1000, height: 200, gap: 8)
        #expect(rows.map(\.items.count).reduce(0, +) == 6)
        for r in rows.dropLast() { #expect(abs(r.widths.reduce(0, +) + 8 * Double(r.widths.count - 1) - 1000) < 0.01 && r.height <= 200) }
        #expect(rows.last!.height <= 200 && Wall.rows([], width: 100, height: 20, gap: 1).isEmpty && Wall.rows([1], width: 0, height: 20, gap: 1).isEmpty)
        #expect(Wall.rows([.nan, 1], width: 100, height: 200, gap: 0).count == 2)
    }
}
