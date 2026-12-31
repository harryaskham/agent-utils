import AgKit
import AppIntents

/// What Shortcuts, Spotlight and Siri can do with the fleet.

struct SessionEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Agent"
    static let defaultQuery = SessionQuery()
    let id: String
    let title: String
    let host: String
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(title)", subtitle: "\(host)") }
}

struct SessionQuery: EntityStringQuery {
    @MainActor private func all() async throws -> [SessionEntity] {
        guard let net = AppModel.shared.dash.net else { throw DashError(text: "No dash is set") }
        return Sessions.parse(try await net.get("/api/sessions")).sessions.map { SessionEntity(id: $0.key, title: $0.title, host: $0.host) }
    }
    @MainActor func entities(for ids: [String]) async throws -> [SessionEntity] { try await all().filter { ids.contains($0.id) } }
    @MainActor func entities(matching text: String) async throws -> [SessionEntity] { try await all().filter { "\($0.title) \($0.host)".localizedCaseInsensitiveContains(text) } }
    @MainActor func suggestedEntities() async throws -> [SessionEntity] { Array(try await all().prefix(20)) }
}

enum PaneChoice: String, AppEnum {
    case questions, sessions, switchboard, speech, mail, loops, images, audio, canvases, health
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "View"
    static let caseDisplayRepresentations: [PaneChoice: DisplayRepresentation] = [
        .questions: "Questions", .sessions: "Sessions", .switchboard: "Switchboard", .speech: "Speech", .mail: "Mail", .loops: "Loops",
        .images: "Images", .audio: "Audio", .canvases: "Canvases", .health: "Health",
    ]
}

struct WaitingIntent: AppIntent {
    static let title: LocalizedStringResource = "Get Waiting Questions"
    static let description = IntentDescription("The questions agents are waiting on you for.")
    @MainActor func perform() async throws -> some IntentResult & ReturnsValue<[String]> & ProvidesDialog {
        guard let net = AppModel.shared.dash.net else { throw DashError(text: "No dash is set") }
        let open = FleetState.parse(try await net.get("/api/state?part=choices")).open
        return .result(value: open.map { "\($0.agent): \($0.title)" }, dialog: open.isEmpty ? "Nothing waits on you." : "\(open.count) waiting. \(open[0].agent) asks: \(open[0].title)")
    }
}

struct MessageIntent: AppIntent {
    static let title: LocalizedStringResource = "Message an Agent"
    static let description = IntentDescription("Sends a message to an agent. One at work reads it at its next step.")
    @Parameter(title: "Agent") var agent: SessionEntity
    @Parameter(title: "Message") var message: String
    static var parameterSummary: some ParameterSummary { Summary("Send \(\.$message) to \(\.$agent)") }
    @MainActor func perform() async throws -> some IntentResult & ProvidesDialog {
        guard let net = AppModel.shared.dash.net else { throw DashError(text: "No dash is set") }
        let r = Outcome.parse(try await net.post("/api/sessions/act", SessionActs.message([agent.id], message, steer: true)), "sessions")
        if let no = r.receipts.first(where: { !$0.ok }) { throw DashError(text: no.error ?? "Refused") }
        return .result(dialog: "Sent to \(agent.title).")
    }
}

struct MuteIntent: AppIntent {
    static let title: LocalizedStringResource = "Mute Every Call"
    static let description = IntentDescription("Mutes, unmutes or hangs up every agent that is listening.")
    enum Verb: String, AppEnum {
        case mute, unmute, hangup
        static let typeDisplayRepresentation: TypeDisplayRepresentation = "Action"
        static let caseDisplayRepresentations: [Verb: DisplayRepresentation] = [.mute: "Mute", .unmute: "Unmute", .hangup: "Hang up"]
    }
    @Parameter(title: "Action", default: .mute) var verb: Verb
    static var parameterSummary: some ParameterSummary { Summary("\(\.$verb) every call") }
    @MainActor func perform() async throws -> some IntentResult & ProvidesDialog {
        guard let net = AppModel.shared.dash.net else { throw DashError(text: "No dash is set") }
        let board = Board.parse(try await net.get("/api/switchboard")), keys = board.live.filter { $0.call != nil }.map(\.key)
        for c in verb == .hangup ? Plan.hangUp(board, keys) : Plan.voiceVerb(board, keys, verb.rawValue) { try await net.post("/api/switchboard/send", c.json) }
        return .result(dialog: keys.isEmpty ? "No agent is on a call." : "Done for \(Words.count(keys.count, "agent")).")
    }
}

struct OpenIntent: AppIntent {
    static let title: LocalizedStringResource = "Open a View"
    static let openAppWhenRun = true
    @Parameter(title: "View") var view: PaneChoice
    static var parameterSummary: some ParameterSummary { Summary("Open \(\.$view)") }
    @MainActor func perform() async throws -> some IntentResult { AppModel.shared.show(Pane(rawValue: view.rawValue)); return .result() }
}

struct AgShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: WaitingIntent(), phrases: ["What's waiting in \(.applicationName)", "Get \(.applicationName) questions"], shortTitle: "Waiting Questions", systemImageName: "questionmark.bubble")
        AppShortcut(intent: MessageIntent(), phrases: ["Message an agent with \(.applicationName)"], shortTitle: "Message an Agent", systemImageName: "paperplane")
        AppShortcut(intent: MuteIntent(), phrases: ["Mute \(.applicationName) calls"], shortTitle: "Mute Calls", systemImageName: "mic.slash")
        AppShortcut(intent: OpenIntent(), phrases: ["Open \(\.$view) in \(.applicationName)"], shortTitle: "Open a View", systemImageName: "macwindow")
    }
}
