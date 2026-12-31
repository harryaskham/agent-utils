import AgKit
import AppKit
import Observation
import SwiftUI

/// The one model behind the window, the menu bar, notifications, links and Shortcuts.
@Observable
final class AppModel {
    static let shared = AppModel()

    let dash = Dash()
    let prefs: Prefs
    let player = Player()
    @ObservationIgnored let notifier = Notifier()

    var pane: Pane = .questions { didSet { if pane != oldValue { prefs.pane = pane } } }
    /// What each view has picked, kept while the app runs.
    var question: String?
    var picked: Set<String> = []
    var routed: Set<String> = []
    var mailbox: String?
    var media: String?
    var canvas: String?
    /// A message is being written to the sessions picked.
    var composing = false
    /// Words given to the message from outside: the Services menu, a link.
    var words = ""
    /// A working agent reads it at its next step, not after its turn.
    var steer = true
    /// Opens the window from places that have no `openWindow` of their own.
    @ObservationIgnored var opener: (() -> Void)?

    private init() {
        prefs = Prefs(Launch.current.headless ? UserDefaults(suiteName: "com.harryaskham.ag.capture")! : .standard)
        pane = prefs.pane
    }

    /// Before any window: whether there is a Dock icon.
    func dress() { NSApp.setActivationPolicy(Launch.current.headless ? .accessory : prefs.dock || !prefs.menuBar ? .regular : .accessory) }

    func start() {
        dash.onQuestions = { [weak self] in self?.heard($0) }
        dash.onSessions = { [weak self] in self?.notifier.sessions($0, on: self?.prefs.notifyStopped == true) }
        notifier.start(self)
        HotKey.shared.act = { [weak self] in self?.show(.questions) }
        HotKey.shared.on = prefs.hotKey
        Seen.shared.start { [weak self] in self?.dash.awake = $0 }
        dash.connect(Launch.current.dash.flatMap { Endpoint($0) } ?? prefs.endpoint)
        if let shown = Launch.current.shown.flatMap(Pane.init) { pane = shown }
        follow()
    }

    @ObservationIgnored private var following: [Task<Void, Never>] = []
    /// The counts and questions are followed for the menu bar and notifications even with no window open; sessions
    /// only where told of those that stop.
    func follow() {
        following.forEach { $0.cancel() }
        following = []
        if prefs.menuBar || prefs.notifyQuestions || prefs.badge { following.append(Task { await dash.hold(.pulse) }) }
        if prefs.notifyStopped { following.append(Task { await dash.hold(.sessions) }) }
    }

    private func heard(_ questions: [Choice]) {
        let here = NSApp.isActive && NSApp.keyWindow?.isVisible == true && pane == .questions
        notifier.questions(questions, on: prefs.notifyQuestions, seen: here)
        NSApp.dockTile.badgeLabel = prefs.badge && !dash.questions.isEmpty ? "\(dash.questions.count)" : nil
    }

    // MARK: going places

    func show(_ to: Pane? = nil, _ what: String? = nil) {
        if let to { turn(to, what) }
        opener?()
        NSApp.activate()
    }
    private func turn(_ to: Pane, _ what: String?) {
        pane = to
        guard let what else { return }
        switch to {
        case .questions: question = what
        case .sessions: picked = [what]
        case .switchboard: routed = [what]
        case .mail: mailbox = what
        case .images, .audio: media = what
        case .canvases: canvas = what
        default: break
        }
    }

    func step(_ by: Int) {
        let all = dash.questions
        guard !all.isEmpty else { return }
        let at = all.firstIndex { $0.id == question } ?? (by > 0 ? -1 : 1)
        show(.questions, all[min(max(at + by, 0), all.count - 1)].id)
    }

    /// `ag://open?view=sessions&at=HOST/ID`, the Android app's links; or shorter, `ag://sessions/HOST/ID`.
    func open(_ url: URL) { go(url); show() }
    /// Where a link leads, with nothing shown yet.
    func go(_ url: URL) {
        guard url.scheme?.lowercased() == "ag" else { return }
        let parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        func query(_ name: String) -> String? { parts?.queryItems?.first { $0.name == name }?.value }
        let short = url.host() != "open"
        let name = short ? url.host() ?? "" : query("view") ?? ""
        let what = short ? url.path().removingPercentEncoding.map { String($0.drop { $0 == "/" }) } : query("at") ?? query("key")
        let view = ["": Pane.questions, "choices": .questions, "tts": .speech, "gallery": .images, "canvas": .canvases, "loop": .loops][name] ?? Pane(rawValue: name)
        guard let view else { return }
        if view == .sessions, let text = query("message") { words = text; composing = true }
        turn(view, what?.isEmpty == false ? what : nil)
    }

    /// Sends what is written to these agents, and clears it once they have it.
    func message(_ keys: [String]) async {
        let sent = words
        guard let r = await dash.sessions("message", keys, SessionActs.message(keys, sent, steer: steer)) else { return }
        if r.failed == 0, words == sent { words = "" }
    }

    /// Mutes or hangs up whoever is listening, on every call.
    func voice(_ verb: String?) {
        guard let b = dash.board else { return }
        let keys = b.live.filter { $0.call != nil }.map(\.key)
        Task { await dash.send(verb.map { Plan.voiceVerb(b, keys, $0) } ?? Plan.hangUp(b, keys)) }
    }
}

/// What is chosen in Settings.
@Observable
final class Prefs {
    @ObservationIgnored private let store: UserDefaults
    /// The dash as typed here; `managed` is one given by whoever set this Mac up (`defaults write com.harryaskham.ag dash.default …`).
    var address: String { didSet { store.set(address, forKey: "dash") } }
    let managed: String
    var menuBar: Bool { didSet { store.set(menuBar, forKey: "menuBar"); changed() } }
    var menuBarCount: Bool { didSet { store.set(menuBarCount, forKey: "menuBarCount") } }
    var dock: Bool { didSet { store.set(dock, forKey: "dock"); changed() } }
    var badge: Bool { didSet { store.set(badge, forKey: "badge"); changed() } }
    var hotKey: Bool { didSet { store.set(hotKey, forKey: "hotKey"); HotKey.shared.on = hotKey } }
    var notifyQuestions: Bool { didSet { store.set(notifyQuestions, forKey: "notifyQuestions"); changed() } }
    var notifyStopped: Bool { didSet { store.set(notifyStopped, forKey: "notifyStopped"); changed() } }
    var pane: Pane { didSet { store.set(pane.rawValue, forKey: "pane") } }
    /// What plugging a microphone in starts, and whether it is one agent's at a time.
    var voiceKind: String { didSet { store.set(voiceKind, forKey: "voiceKind") } }
    var oneAtATime: Bool { didSet { store.set(oneAtATime, forKey: "oneAtATime") } }
    var rowHeight: Double { didSet { store.set(rowHeight, forKey: "rowHeight") } }

    init(_ store: UserDefaults) {
        self.store = store
        store.register(defaults: ["menuBar": true, "menuBarCount": true, "dock": true, "badge": true, "hotKey": true, "notifyQuestions": true, "notifyStopped": false,
                                  "voiceKind": "call", "oneAtATime": true, "rowHeight": 180.0])
        address = store.string(forKey: "dash") ?? ""; managed = store.string(forKey: "dash.default") ?? ""
        menuBar = store.bool(forKey: "menuBar"); menuBarCount = store.bool(forKey: "menuBarCount"); dock = store.bool(forKey: "dock"); badge = store.bool(forKey: "badge")
        hotKey = store.bool(forKey: "hotKey"); notifyQuestions = store.bool(forKey: "notifyQuestions"); notifyStopped = store.bool(forKey: "notifyStopped")
        pane = store.string(forKey: "pane").flatMap(Pane.init) ?? .questions
        voiceKind = store.string(forKey: "voiceKind") ?? "call"; oneAtATime = store.bool(forKey: "oneAtATime"); rowHeight = store.double(forKey: "rowHeight")
    }

    var endpoint: Endpoint? { let typed = address.isEmpty ? managed : address; return Endpoint(typed, token: Keychain.token(for: typed)) }
    private func changed() { guard !Launch.current.headless else { return }; AppModel.shared.dress(); AppModel.shared.follow() }
}
