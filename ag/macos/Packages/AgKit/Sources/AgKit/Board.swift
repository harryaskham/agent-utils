import Foundation

/// One of the switchboard's speech channels: `/tts` or `/narrate`.
public enum VoiceChannel: String, Sendable, CaseIterable { case tts, narrate }

/// A Pulse sink or microphone the switchboard lists.
public struct SoundPort: Sendable, Equatable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let server: String
    public let description: String
    public let state: String
    public let roles: [String]
    public let routes: Int
    public let live: Int
    public let pinned: Bool
    public let others: [String]

    private static let prefixes = ["vsink_agent_", "vsource_agent_", "vsink_", "vsource_", "source."]
    /// The voice alias that names it (`bt`, `phone`), when one does.
    public var alias: String? { roles.first { $0.hasPrefix("call:") }.map { String($0.dropFirst(5)) } }
    /// A short name for a narrow rail: its own name without the usual prefixes.
    public var short: String { SoundPort.prefixes.reduce(name) { n, p in n.hasPrefix(p) && n.count > p.count ? String(n.dropFirst(p.count)) : n } }
    /// What it is the default for (`tts`, `choices`), to say beside its name: not a voice alias, and not its name again.
    public var uses: [String] { roles.filter { !$0.hasPrefix("call:") && $0 != "default" && $0 != short } }
    /// A microphone's name as a person says it: its voice alias, else its short name.
    public var mic: String { alias ?? short }
    public var running: Bool { state == "running" }

    init(_ p: JSON) {
        id = p.str("id"); name = p.str("name"); server = p.str("server"); description = p.str("description"); state = p.str("state")
        roles = p.strs("roles"); routes = p.int("routes"); live = p.int("live"); pinned = p.bool("pinned"); others = p.strs("others")
    }
}

/// Where one of an agent's speech channels goes, and how that is known: `reported`, `set`, `call` or `assumed`.
public struct Channel: Sendable, Equatable {
    public let on: Bool
    public let port: String?
    public let basis: String
    public let live: Bool
    public let muted: Bool
    public var assumed: Bool { basis == "assumed" }
    init(_ c: JSON?) {
        on = c?.bool("on") ?? false; port = c?.strOrNil("port"); basis = c?.str("basis") ?? ""; live = c?.bool("live") ?? false; muted = c?.bool("muted") ?? false
    }
}

/// An agent's live voice input: a `/call`, `/stt` or `/ptt`.
public struct Call: Sendable, Equatable {
    public let kind: String
    public let mode: String
    public let phase: String
    public let muted: Bool
    public let talking: Bool
    public let alias: String?
    public let source: String?
    public let sink: String?
    public let error: String?
    public let live: Bool
}

/// A saved `/tts` or `/narrate` setting: text, a number or a yes/no.
public enum Setting: Sendable, Hashable {
    case text(String), number(Double), flag(Bool)
    /// As a person reads it: `on`, `1.2`, `2`, a name.
    public var said: String { switch self { case .text(let s): s; case .number(let n): JSON.text(n); case .flag(let b): b ? "on" : "off" } }
    var json: JSON { switch self { case .text(let s): .string(s); case .number(let n): .number(n); case .flag(let b): .bool(b) } }
}

/// How an agent sounds: its saved `/tts` and `/narrate` settings under the dash's own names. A session that never ran
/// either command saved nothing, and follows its node's settings.
public struct Sound: Sendable, Equatable {
    public var tts: [String: Setting] = [:]
    public var narrate: [String: Setting] = [:]
    public init(tts: [String: Setting] = [:], narrate: [String: Setting] = [:]) { self.tts = tts; self.narrate = narrate }
    public subscript(channel: VoiceChannel, key: String) -> Setting? { channel == .narrate ? narrate[key] : tts[key] }
    public var isEmpty: Bool { tts.isEmpty && narrate.isEmpty }

    /// The settings of each command, in the order a person reads them.
    public static let keys: [VoiceChannel: [String]] = [
        .tts: ["voice", "speed", "style", "prefix", "suffix", "choices", "priority", "rewrite"],
        .narrate: ["phases", "speed", "style", "prefix", "suffix", "reasoning_summaries"],
    ]
    /// What agent-utils does where nothing is set.
    static let builtin = Sound(tts: ["choices": .flag(true), "priority": .text("p3"), "rewrite": .text("off")],
                               narrate: ["phases": .text("before"), "reasoning_summaries": .flag(true)])
    public static let phases = ["before", "after", "both"]
    /// What an update must be to be spoken: `p0` urgent alerts alone, `p3` everything.
    public static let priorities = ["p0", "p1", "p2", "p3"]

    static func parse(_ o: JSON?) -> Sound {
        func group(_ c: VoiceChannel) -> [String: Setting] {
            guard let g = o?.obj(c.rawValue) else { return [:] }
            var out: [String: Setting] = [:]
            for key in keys[c]! {
                switch g[key] {
                case .bool(let b)?: out[key] = .flag(b)
                case .number(let n)?: out[key] = .number(n)
                case .string(let s)?: out[key] = .text(s)
                default: break
                }
            }
            return out
        }
        return Sound(tts: group(.tts), narrate: group(.narrate))
    }

    /// A voice by its given name: `en-GB-SoniaNeural` and `en-US-Ava:DragonHDLatestNeural` are Sonia and Ava.
    public static func voiceLabel(_ voice: String) -> String {
        var name = voice.split(separator: ":", omittingEmptySubsequences: false).first.map(String.init) ?? voice
        let parts = name.split(separator: "-", maxSplits: 2, omittingEmptySubsequences: false)
        if parts.count == 3, (2...3).contains(parts[0].count), (2...4).contains(parts[1].count), (parts[0] + parts[1]).allSatisfy({ $0.isASCII && $0.isLetter }), !parts[2].isEmpty {
            name = String(parts[2])
        }
        for end in ["MultilingualNeural", "Neural", "Multilingual"] where name.hasSuffix(end) { name = String(name.dropLast(end.count)); break }
        return name.isEmpty ? voice : name
    }

    static func isName(_ s: String) -> Bool { (1...120).contains(s.count) && s.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "._:()-".contains($0)) } }
    /// Whether `typed` can be sent for `key`: a name, a speed of 0.25 to 4, or one line with no `$` (a session would
    /// read `$NAME` from its own environment and say it aloud).
    public static func valid(_ key: String, _ typed: String) -> Bool {
        switch key {
        case "voice", "style", "rewrite": isName(typed)
        case "speed": typed.allSatisfy { $0.isASCII && ($0.isNumber || $0 == ".") } && !typed.hasSuffix(".") && (Double(typed).map { (0.25...4).contains($0) } ?? false)
        case "prefix", "suffix": typed.unicodeScalars.count <= 120 && !typed.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F || $0 == "$" }
        case "priority": priorities.contains(typed) || typed == "default"
        case "phases": phases.contains(typed)
        default: false
        }
    }
}

/// A change to how some agents sound, as a person fills it in: only what is here changes. Text is kept as typed (an
/// empty prefix or suffix means none), a choice as its value.
public struct SoundEdit: Sendable, Equatable {
    private var values: [VoiceChannel: [String: Setting]] = [:]
    public init() {}
    public subscript(channel: VoiceChannel, key: String) -> Setting? {
        get { values[channel]?[key] }
        set { values[channel, default: [:]][key] = newValue }
    }
    public var isEmpty: Bool { values.values.allSatisfy(\.isEmpty) }
    /// Whether what is typed for a setting cannot be sent.
    public func bad(_ channel: VoiceChannel, _ key: String) -> Bool {
        if case .text(let s)? = self[channel, key], !s.isEmpty { !Sound.valid(key, s) } else { false }
    }
    /// Whether there is something to send and all of it can be.
    public var ready: Bool { !isEmpty && !values.contains { channel, keys in keys.keys.contains { bad(channel, $0) } } }
    /// The body of `POST /api/switchboard/set` for `agents`.
    public func json(_ agents: [String]) -> JSON {
        var o: [String: JSON] = ["agents": .strings(agents)]
        for c in VoiceChannel.allCases {
            guard let keys = values[c], !keys.isEmpty else { continue }
            o[c.rawValue] = .object(Dictionary(uniqueKeysWithValues: keys.map { key, value in
                if key == "speed", case .text(let s) = value, let n = Double(s) { return (key, JSON.number(n)) }
                return (key, value.json)
            }))
        }
        return .object(o)
    }
}

public struct Agent: Sendable, Equatable, Identifiable {
    public let key: String
    public let host: String
    public let session: String
    public let title: String
    public let slot: Int
    public let fresh: Bool
    public let gone: Bool
    public let working: Bool
    public let profile: String
    public let cwd: String
    public let tts: Channel
    public let narrate: Channel
    public let focus: Bool
    public let solo: Bool
    public let call: Call?
    /// The voice it speaks in: its own, or the one of the pool its id gives it.
    public let voice: String?
    public let sound: Sound
    /// Where its speech and narration play, where that is its own; and whether its settings are still to be read.
    public let ownSinks: [String: String]
    public let unread: Bool
    public var id: String { key }
    public func channel(_ c: VoiceChannel) -> Channel { c == .narrate ? narrate : tts }

    init(_ a: JSON) {
        key = a.str("key"); host = a.str("host"); session = a.str("session_id"); title = a.strOrNil("title") ?? a.str("session_id")
        slot = a.int("slot"); fresh = a.bool("fresh"); gone = a.bool("gone"); working = a.bool("working"); profile = a.str("profile"); cwd = a.str("cwd")
        tts = Channel(a.obj("tts")); narrate = Channel(a.obj("narrate")); focus = a.bool("focus"); solo = a.bool("solo")
        call = a.obj("call").map { Call(kind: $0.str("kind", "call"), mode: $0.str("mode"), phase: $0.str("phase"), muted: $0.bool("muted"), talking: $0.bool("talking"),
                                        alias: $0.strOrNil("alias"), source: $0.strOrNil("source"), sink: $0.strOrNil("sink"), error: $0.strOrNil("error"), live: $0.bool("live")) }
        voice = a.strOrNil("voice"); sound = Sound.parse(a.obj("speech"))
        var sinks: [String: String] = [:]
        for c in VoiceChannel.allCases { if let s = a.obj("own_sinks")?.strOrNil(c.rawValue) { sinks[c.rawValue] = s } }
        ownSinks = sinks; unread = a.bool("settings_pending")
    }
}

/// The speech switchboard as the dash reads it: who speaks through which sink, who listens on which microphone.
public struct Board: Sendable, Equatable {
    public var agents: [Agent] = []
    public var sinks: [SoundPort] = []
    public var sources: [SoundPort] = []
    /// Pulse servers and nodes that could not be read, with why.
    public var troubles: [String] = []
    public var routed = 0, calls = 0, observedMs = 0
    /// The voices sessions are given from, and how one that set nothing sounds, as far as the dash's machine knows.
    public var voices: [String] = []
    public var defaults = Sound()
    /// The ways a line can be rewritten before it is spoken, and each default with who follows it.
    public var rewrites: [RewriteProfile] = []
    public var follows: [DefaultRow] = []
    private var byKey: [String: Int] = [:]
    public init() {}

    public func agent(_ key: String) -> Agent? { byKey[key].map { agents[$0] } }
    public var live: [Agent] { agents.filter { !$0.gone } }
    /// The agents whose routes are only assumed: what Probe asks.
    public var assumed: [Agent] { live.filter { $0.tts.assumed || $0.narrate.assumed } }
    public func sink(_ id: String?) -> SoundPort? { sinks.first { $0.id == id } }
    public func source(_ id: String?) -> SoundPort? { sources.first { $0.id == id } }

    /// The agents whose speech plays through `port` (a sink), or who listen on it (a microphone).
    public func routed(to port: SoundPort) -> [Agent] {
        live.filter { a in (a.tts.on && a.tts.port == port.id) || (a.narrate.on && a.narrate.port == port.id) || a.call?.source == port.id }
    }
    /// What a session that set nothing does for a setting: the fleet's default, else what agent-utils does.
    public func standard(_ channel: VoiceChannel, _ key: String) -> Setting? { defaults[channel, key] ?? Sound.builtin[channel, key] }

    /// What is an agent's own, in a few words: `Sonia · 1.2× · prefix · narrate both`. Its saved settings carry its
    /// node's defaults with them, so what equals the fleet's is not said.
    public func own(_ agent: Agent) -> [String] {
        guard !agent.sound.isEmpty else { return [] }
        func own(_ c: VoiceChannel, _ key: String) -> Setting? { agent.sound[c, key].flatMap { $0 == standard(c, key) ? nil : $0 } }
        func said(_ c: VoiceChannel, _ key: String) -> String? { own(c, key).flatMap { if case .text(let s) = $0, !s.isEmpty { s } else { nil } } }
        func part(_ c: VoiceChannel) -> [String] {
            var out: [String] = []
            if let v = said(c, "voice") { out.append(Sound.voiceLabel(v)) }
            if c == .narrate, let p = own(c, "phases") { out.append(p.said) }
            if let s = own(c, "speed") { out.append(s.said + "×") }
            if let s = said(c, "style") { out.append(s) }
            if said(c, "prefix") != nil { out.append("prefix") } else if said(c, "suffix") != nil { out.append("suffix") }
            return out
        }
        var out = part(.tts), narrate = part(.narrate)
        if let c = own(.tts, "choices") { out.append("choices " + c.said) }
        if let r = own(.tts, "rewrite") { out.append("rewrite " + r.said) }
        if let p = own(.tts, "priority") { out.append("priority " + p.said.uppercased()) }
        if let r = own(.narrate, "reasoning_summaries") { narrate.append(r == .flag(true) ? "summaries" : "no summaries") }
        if !narrate.isEmpty { out.append("narrate " + narrate.joined(separator: " ")) }
        return out
    }

    /// What the agents of `keys` have now for a setting: its text, `mixed`, or nothing where it cannot be told.
    public func now(_ keys: some Sequence<String>, _ channel: VoiceChannel, _ key: String) -> String {
        let values = Set(keys.compactMap(agent).filter { !$0.gone }.map { $0.sound[channel, key] ?? (key == "voice" ? $0.voice.map { .text($0) } : standard(channel, key)) })
        return values.count > 1 ? "mixed" : values.first.flatMap { $0?.said } ?? ""
    }

    /// The names already in use for a setting across the board (styles), for offering them again.
    public func seen(_ key: String) -> [String] {
        var out: [String] = []
        for a in agents { for c in VoiceChannel.allCases { if case .text(let s)? = a.sound[c, key], !s.isEmpty, !out.contains(s) { out.append(s) } } }
        return out
    }

    /// The agents a filter leaves: by title, node or `#slot`.
    public func matching(_ query: String) -> [Agent] { agents.filter { Words.matches(query, $0.title, $0.host, "#\($0.slot)", $0.cwd) } }

    public static func parse(_ o: JSON) -> Board {
        var b = Board()
        b.agents = o.objs("agents").map(Agent.init); b.sinks = o.objs("sinks").map(SoundPort.init); b.sources = o.objs("sources").map(SoundPort.init)
        b.troubles = o.objs("servers").filter { $0.str("state") == "unreachable" }.map { "\($0.str("server")): \($0.str("error", "unreachable"))" }
            + o.objs("nodes").filter { $0.str("state") == "error" }.map { "\($0.str("host")): \($0.str("error", "not read"))" }
        b.routed = o.int("routed"); b.calls = o.int("calls"); b.observedMs = o.int("observed_ms"); b.voices = o.strs("voices")
        b.defaults = Sound.parse(o.obj("speech_defaults"))
        b.rewrites = o.objs("rewrite_profiles").map { RewriteProfile(name: $0.str("name"), description: $0.str("description")) }
        b.follows = Defaults.parse(o)
        b.byKey = Dictionary(b.agents.enumerated().map { ($1.key, $0) }, uniquingKeysWith: { a, _ in a })
        return b
    }
}

/// One speech command for some agents: the body of `POST /api/switchboard/send`.
public struct Command: Sendable, Equatable {
    public var agents: [String]
    public let command: String
    public var args: String
    public var exclusive = false
    public var source: String?
    /// As a person would type it.
    public var text: String { "/" + command + (args.isEmpty ? "" : " " + args) }
    public var json: JSON {
        JSON.of(["agents": .strings(agents), "command": .string(command), "args": .string(args)]).with(["exclusive": exclusive ? true : nil, "source": source.map { .string($0) }])
    }
}

/// The commands a switchboard gesture comes to. Every change is a session's own `/tts`, `/narrate`, `/call`, `/stt` or
/// `/ptt`; nothing is built from a name a command cannot carry, and nobody who has gone is addressed. The same plan as
/// the dash's page (`dash-switchboard.js`) and the Android app make.
public enum Plan {
    /// A gesture that addresses more agents than this is confirmed first.
    public static let confirmOver = 8
    public static func safe(_ name: String) -> Bool { !name.isEmpty && name.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "_.:@+-".contains($0)) } }

    private static func live(_ board: Board, _ keys: [String]) -> [String] { keys.filter { board.agent($0)?.gone == false } }
    private static func kept(_ commands: [Command]) -> [Command] { commands.filter { !$0.agents.isEmpty } }

    /// Speech of `keys` on `channels` to a sink; nil when the sink's name cannot be sent.
    public static func route(_ board: Board, _ keys: [String], _ channels: [VoiceChannel], to sink: SoundPort) -> [Command]? {
        safe(sink.name) ? kept(channels.map { Command(agents: live(board, keys), command: $0.rawValue, args: "sink=\(sink.name)") }) : nil
    }
    public static func turn(_ board: Board, _ keys: [String], _ channels: [VoiceChannel], on: Bool) -> [Command] {
        kept(channels.map { Command(agents: live(board, keys), command: $0.rawValue, args: on ? "on" : "off") })
    }
    /// `/tts focus on`, `solo off` and the like.
    public static func mode(_ board: Board, _ keys: [String], _ mode: String, on: Bool) -> [Command] {
        kept([Command(agents: live(board, keys), command: "tts", args: "\(mode) \(on ? "on" : "off")")])
    }
    /// End each agent's voice input with the command that ends its kind.
    public static func hangUp(_ board: Board, _ keys: [String]) -> [Command] { voice(board, keys) { $0 == "call" ? "hangup" : "off" } }
    /// `mute`, `unmute`, `talk`, `send` or `cancel` for whoever of `keys` is listening.
    public static func voiceVerb(_ board: Board, _ keys: [String], _ verb: String) -> [Command] { voice(board, keys) { _ in verb } }

    private static func voice(_ board: Board, _ keys: [String], _ args: (String) -> String) -> [Command] {
        let kinds = ["call", "stt", "ptt"]
        var by: [String: [String]] = [:]
        for key in live(board, keys) { if let c = board.agent(key)?.call { by[kinds.contains(c.kind) ? c.kind : "call", default: []].append(key) } }
        return kinds.compactMap { kind in by[kind].map { Command(agents: $0, command: kind, args: args(kind)) } }
    }

    /// Voice input of `kind` (`call`, `stt`, `ptt`) from a microphone. One at a time (`exclusive`) takes the first agent
    /// only and hangs up whoever else was on that microphone; nil when its name cannot be sent.
    public static func plugIn(_ board: Board, _ keys: [String], _ mic: SoundPort, kind: String, exclusive: Bool) -> [Command]? {
        guard mic.alias != nil || safe(mic.name) else { return nil }
        let agents = live(board, keys)
        return kept([Command(agents: exclusive ? Array(agents.prefix(1)) : agents, command: kind, args: mic.alias ?? "source=\(mic.name)", exclusive: exclusive, source: mic.id)])
    }

    /// What puts the agents of `commands` back as `board` shows them now: their sinks first, then off for the silent.
    /// Computed before the commands are sent.
    public static func inverse(_ board: Board, _ commands: [Command]) -> [Command] {
        let ends: Set<String> = ["hangup", "off", "mute", "unmute", "talk", "send", "cancel"], offLast = "~off"
        var back: [Command] = []
        func group(_ command: String, _ args: String, _ key: String) {
            if let i = back.firstIndex(where: { $0.command == command && $0.args == args }) { if !back[i].agents.contains(key) { back[i].agents.append(key) } }
            else { back.append(Command(agents: [key], command: command, args: args)) }
        }
        for c in commands { for key in c.agents {
            guard let agent = board.agent(key) else { continue }
            if let channel = VoiceChannel(rawValue: c.command) {
                let was = agent.channel(channel), sink = c.args.hasPrefix("sink=")
                let name = was.port.map { String($0.split(separator: "/").last ?? "") }
                if sink, let name, safe(name) { group(c.command, "sink=\(name)", key) }
                else if c.args == "off" && was.on { group(c.command, "on", key) }
                if (c.args == "on" || sink) && !was.on { group(c.command, offLast, key) }
                let mode = c.args.split(separator: " ").map(String.init)
                if mode.count == 2, mode[0] == "focus" || mode[0] == "solo", mode[1] == "on" || mode[1] == "off" {
                    let now = mode[0] == "focus" ? agent.focus : agent.solo
                    if now != (mode[1] == "on") { group(c.command, "\(mode[0]) \(now ? "on" : "off")", key) }
                }
            } else if agent.call == nil && !ends.contains(c.args) { group(c.command, c.command == "call" ? "hangup" : "off", key) }
            else if c.args == "mute" || c.args == "unmute", let call = agent.call, call.muted != (c.args == "mute") { group(c.command, call.muted ? "mute" : "unmute", key) }
        } }
        return back.filter { $0.args != offLast } + back.filter { $0.args == offLast }.map { var c = $0; c.args = "off"; return c }
    }

    /// The most agents any one of `commands` addresses.
    public static func reach(_ commands: [Command]) -> Int { commands.map(\.agents.count).max() ?? 0 }

    /// What a gesture is, in a line: `/tts sink=vsink_focus, /narrate sink=vsink_focus → 3 agents`.
    public static func describe(_ board: Board?, _ commands: [Command]) -> String {
        var to: [String] = []
        for key in commands.flatMap(\.agents) where !to.contains(key) { to.append(key) }
        return commands.map(\.text).joined(separator: ", ") + " → " + (to.count == 1 ? board?.agent(to[0])?.title ?? to[0] : "\(to.count) agents")
    }
}

/// A way a line is rewritten before it is spoken, as Pi's settings name it.
public struct RewriteProfile: Sendable, Equatable, Identifiable {
    public let name: String
    public let description: String
    public var id: String { name }
}

/// One of the fleet's speech defaults and who follows it. A `copies` agent saved today's default as its own, so a
/// changed one passes it by, as it does those that `differ`.
public struct DefaultRow: Sendable, Equatable, Identifiable {
    public let setting: String
    public let label: String
    public let value: String?
    public let follow: Int
    public let copies: Int
    public let differ: Int
    public var own: Int { copies + differ }
    public var id: String { setting }
}

/// The fleet's speech defaults, by the dash's names for them (`tts priority`, `narrate phases`): how each is written,
/// what it can be, and the bodies that change one or bring agents back to it.
public enum Defaults {
    /// The voice default where each agent has a voice of its own.
    static let ownVoice = "own"

    static func parse(_ o: JSON) -> [DefaultRow] {
        o.objs("defaults").map { DefaultRow(setting: $0.str("setting"), label: $0.strOrNil("label") ?? $0.str("setting"), value: $0["value"]?.text,
                                            follow: $0.int("follow"), copies: $0.int("copies"), differ: $0.int("differ")) }
    }

    /// `tts reasoning_summaries` → its group and key as an agent's settings have them.
    private static func field(_ setting: String) -> (VoiceChannel, String) {
        let parts = setting.split(separator: " ", maxSplits: 1).map(String.init)
        let key = parts.count > 1 ? parts[1] : ""
        return (VoiceChannel(rawValue: parts.first ?? "") ?? .tts, key == "reasoning" ? "reasoning_summaries" : key)
    }

    /// The choices a default has where it has only some; nil for one that is typed.
    public static func choices(_ board: Board, _ setting: String) -> [String]? {
        switch setting {
        case "tts priority": Sound.priorities
        case "tts rewrite": board.rewrites.map(\.name)
        case "tts choices", "narrate reasoning": ["on", "off"]
        case "narrate phases": Sound.phases
        default: nil
        }
    }

    /// What to offer beside a field that takes a name.
    public static func offers(_ board: Board, _ setting: String) -> [String] {
        switch field(setting).1 {
        case "voice": (setting == "tts voice" ? [ownVoice] : []) + board.voices
        case "style": ["auto", "none"] + board.seen("style").filter { $0 != "auto" && $0 != "none" }
        case "sink": (setting == "narrate sink" ? ["tts"] : []) + board.sinks.filter(\.pinned).map(\.name)
        default: []
        }
    }

    /// The agents that keep something other than the default, with what.
    public static func differ(_ board: Board, _ row: DefaultRow) -> [(agent: Agent, value: String)] {
        let (channel, key) = field(row.setting)
        return board.live.filter { !$0.unread }.compactMap { a in
            (key == "sink" ? a.ownSinks[channel.rawValue] : a.sound[channel, key]?.said).flatMap { $0 == row.value ? nil : (a, $0) }
        }
    }

    /// A value as a person reads it: `P1`, `Sonia`, `1.5×`, `where speech does`.
    public static func text(_ setting: String, _ value: String?) -> String {
        guard let value else { return "not set" }
        let key = field(setting).1
        if setting == "tts voice" && value == ownVoice { return "one each" }
        if key == "priority" { return value.uppercased() }
        if key == "voice" { return Sound.voiceLabel(value) }
        if key == "speed" { return value + "×" }
        if key == "sink" && value == "tts" { return "where speech does" }
        return value.isEmpty || value != value.trimmingCharacters(in: .whitespaces) ? "“\(value)”" : value
    }

    /// What a default is, for a row: where each agent has its own voice, one of how many.
    public static func said(_ board: Board, _ row: DefaultRow) -> String {
        row.setting == "tts voice" && row.value == ownVoice && !board.voices.isEmpty ? "one of \(board.voices.count)" : text(row.setting, row.value)
    }
    /// Who follows it, in a few words: `41 follow · 3 differ · 8 copies`.
    public static func who(_ row: DefaultRow) -> String {
        ["\(row.follow) follow", row.differ > 0 ? "\(row.differ) \(row.differ == 1 ? "differs" : "differ")" : nil,
         row.copies > 0 ? "\(row.copies) \(row.copies == 1 ? "copy" : "copies")" : nil].compactMap { $0 }.joined(separator: " · ")
    }
    /// Whether `typed` can be a default for `setting`.
    public static func valid(_ setting: String, _ typed: String) -> Bool {
        let key = field(setting).1
        return key == "sink" ? Plan.safe(typed) : key == "choices" || key == "reasoning_summaries" ? typed == "on" || typed == "off" : Sound.valid(key, typed)
    }

    private static func values(_ setting: String, _ value: String) -> JSON {
        let key = field(setting).1
        return .object([key: key == "speed" ? Double(value).map { .number($0) } ?? .string(value) : key == "choices" || key == "reasoning_summaries" ? .bool(value == "on") : .string(value)])
    }

    /// The body of `POST /api/switchboard/default`.
    public static func change(_ setting: String, _ value: String) -> JSON {
        let (channel, key) = field(setting)
        return key == "sink" ? ["sinks": .object([channel.rawValue: .string(value)])] : .object([channel.rawValue: values(setting, value)])
    }

    /// The body of `POST /api/switchboard/follow`: whoever keeps their own lets go of it, if that is still `own` agents.
    public static func follow(_ row: DefaultRow) -> JSON { ["settings": .strings([row.setting]), "expect": .number(Double(row.own))] }

    /// What gives back what differed before a `follow`: a `/tts sink=…` for a sink, else a body for
    /// `/api/switchboard/set`. A copy of the default was nobody's choice, and is not given back.
    public static func giveBack(_ board: Board, _ row: DefaultRow) -> (commands: [Command], bodies: [JSON]) {
        let (channel, key) = field(row.setting)
        let had = Dictionary(grouping: differ(board, row), by: \.value).sorted { $0.key < $1.key }.map { ($0.key, $0.value.map(\.agent.key)) }
        return key == "sink" ? (had.map { Command(agents: $0.1, command: channel.rawValue, args: "sink=\($0.0)") }, [])
            : ([], had.map { JSON.object(["agents": .strings($0.1), channel.rawValue: values(row.setting, $0.0)]) })
    }
}

/// Where everything on the switchboard is: microphones down the left, agents in the middle, sinks down the right, each
/// list scrolled on its own. Plain arithmetic, so what a drop lands on is the same in a test and under a hand.
public struct BoardGeometry: Sendable, Equatable {
    /// The end of a cable: an agent's jack, a port, or the place that switches off.
    public enum End: Sendable, Hashable {
        case jack(String, VoiceChannel)
        case mic(String)
        case port(String, mic: Bool)
        case off(mic: Bool)
        case agent(String)
        public var isMic: Bool { switch self { case .mic, .port(_, mic: true), .off(mic: true): true; default: false } }
    }

    public static let row = 46.0, portHeight = 40.0, portGap = 6.0, top = 34.0, jack = 26.0
    public var width = 0.0, height = 0.0
    public var agents: [String] = [] { didSet { rowOf = Dictionary(agents.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a }) } }
    private var rowOf: [String: Int] = [:]
    public var sinks: [String] = []
    public var mics: [String] = []
    public var scroll = 0.0, sinkScroll = 0.0, micScroll = 0.0
    public init() {}

    public var side: Double { min(max(width * 0.2, 130), 210) }
    /// The room the wires have on each side of the agents.
    public var gap: Double { min(max(width * 0.11, 44), 150) }
    public var agentsX: ClosedRange<Double> { let l = side + gap; return l...max(l, width - side - gap) }

    private func portY(_ i: Int, _ scroll: Double) -> Double { BoardGeometry.top + Double(i) * (BoardGeometry.portHeight + BoardGeometry.portGap) - scroll }

    /// Where a wire meets it; nil for what is not on the board.
    public func anchor(_ end: End) -> (x: Double, y: Double)? {
        func rowY(_ key: String) -> Double? { rowOf[key].map { BoardGeometry.top + (Double($0) + 0.5) * BoardGeometry.row - scroll } }
        switch end {
        case .agent(let key): return rowY(key).map { ((agentsX.lowerBound + agentsX.upperBound) / 2, $0) }
        case .mic(let key): return rowY(key).map { (agentsX.lowerBound + BoardGeometry.jack / 2 + 4, $0) }
        case .jack(let key, let c): return rowY(key).map { (agentsX.upperBound - BoardGeometry.jack * (c == .narrate ? 0.5 : 1.5) - (c == .narrate ? 4 : 8), $0) }
        case .port(let id, let mic):
            guard let i = (mic ? mics : sinks).firstIndex(of: id) else { return nil }
            return (mic ? side : width - side, portY(i, mic ? micScroll : sinkScroll) + BoardGeometry.portHeight / 2)
        case .off(let mic): return (mic ? side : width - side, portY((mic ? mics : sinks).count, mic ? micScroll : sinkScroll) + BoardGeometry.portHeight / 2)
        }
    }

    /// The rows that can be seen, and one more at each end.
    public var shown: Range<Int> {
        let first = Int((scroll / BoardGeometry.row).rounded(.down)) - 1, last = Int(((scroll + height - BoardGeometry.top) / BoardGeometry.row).rounded(.up)) + 1
        let from = min(max(first, 0), agents.count)
        return from..<min(max(last, from), agents.count)
    }

    /// Where a wire leaves an agent's row, so that none is drawn across the row itself.
    public func mouth(_ end: End) -> (x: Double, y: Double)? {
        guard let at = anchor(end) else { return nil }
        switch end {
        case .jack(_, let c): return (agentsX.upperBound, at.y + (c == .tts ? -5 : 5))
        case .mic: return (agentsX.lowerBound, at.y)
        default: return at
        }
    }

    /// What a cable from `from` would be plugged into at a point; nil where it would do nothing.
    public func drop(_ from: End, x: Double, y: Double) -> End? {
        guard x >= 0, x <= width, y >= 0, y <= height else { return nil }
        switch from {
        case .jack, .mic:
            let mic = from.isMic
            // Anywhere over that side's column counts, a little early too: the hand need not be exact.
            guard mic ? x <= side + 24 : x >= width - side - 24 else { return nil }
            let list = mic ? mics : sinks, at = y - BoardGeometry.top + (mic ? micScroll : sinkScroll)
            let i = Int((at / (BoardGeometry.portHeight + BoardGeometry.portGap)).rounded(.down))
            return i < 0 || i > list.count ? nil : i == list.count ? .off(mic: mic) : .port(list[i], mic: mic)
        case .port:
            guard agentsX.contains(x), y >= BoardGeometry.top else { return nil }
            let i = Int(((y - BoardGeometry.top + scroll) / BoardGeometry.row).rounded(.down))
            return agents.indices.contains(i) ? .agent(agents[i]) : nil
        default: return nil
        }
    }

    /// The commands a dropped cable comes to; nil when a name can't be sent, empty when nobody is there. `with` are the
    /// agents picked, which a cable to or from one of them takes along.
    public static func commands(_ board: Board, _ from: End, _ to: End, with picked: Set<String>, kind: String, exclusive: Bool) -> [Command]? {
        func along(_ key: String) -> [String] { picked.contains(key) ? [key] + board.agents.map(\.key).filter { picked.contains($0) && $0 != key } : [key] }
        switch (from, to) {
        case (.jack(let key, let c), .port(let id, mic: false)): return board.sink(id).flatMap { Plan.route(board, along(key), [c], to: $0) }
        case (.jack(let key, let c), .off(mic: false)): return Plan.turn(board, along(key), [c], on: false)
        case (.mic(let key), .port(let id, mic: true)): return board.source(id).flatMap { Plan.plugIn(board, along(key), $0, kind: kind, exclusive: exclusive) }
        case (.mic(let key), .off(mic: true)): return Plan.hangUp(board, along(key))
        // A sink dropped on an agent takes both its channels.
        case (.port(let id, mic: false), .agent(let key)): return board.sink(id).flatMap { Plan.route(board, along(key), [.tts, .narrate], to: $0) }
        case (.port(let id, mic: true), .agent(let key)): return board.source(id).flatMap { Plan.plugIn(board, along(key), $0, kind: kind, exclusive: exclusive) }
        default: return []
        }
    }
}
