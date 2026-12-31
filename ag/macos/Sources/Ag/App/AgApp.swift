import AgKit
import AppKit
import Carbon.HIToolbox
import SwiftUI

/// The views of the main window, in the order of the sidebar and of ⌘1 to ⌘0.
enum Pane: String, CaseIterable, Identifiable, Codable {
    case questions, sessions, switchboard, speech, mail, loops, images, audio, canvases, health
    var id: Self { self }
    var title: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
    var icon: String {
        switch self {
        case .questions: "questionmark.bubble"
        case .sessions: "person.2"
        case .switchboard: "point.3.connected.trianglepath.dotted"
        case .speech: "waveform"
        case .mail: "tray"
        case .loops: "repeat"
        case .images: "photo.on.rectangle"
        case .audio: "music.note"
        case .canvases: "scribble.variable"
        case .health: "stethoscope"
        }
    }
    var key: KeyEquivalent { KeyEquivalent(Character("\((Pane.allCases.firstIndex(of: self)! + 1) % 10)")) }
    static let agents: [Pane] = [.questions, .sessions, .switchboard, .speech, .mail, .loops]
    static let shared: [Pane] = [.images, .audio, .canvases]
}

/// How this copy was started: as the app, or for a check that never shows a window.
nonisolated struct Launch {
    static let current = Launch(CommandLine.arguments)
    let captures: String?
    /// Tries what the app does against a dash with made-up data, and says how each went.
    let tries: Bool
    let dash: String?
    let shown: String?
    var headless: Bool { captures != nil || tries }

    init(_ args: [String]) {
        func value(_ name: String) -> String? { args.firstIndex(of: name).flatMap { args.indices.contains($0 + 1) ? args[$0 + 1] : nil } }
        captures = value("--capture"); tries = args.contains("--try"); dash = value("--dash"); shown = value("--show")
    }
}

@main
struct AgApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        let model = AppModel.shared
        Window("ag", id: "main") {
            RootView().modifier(OnShow()).with(model)
        }
        .defaultSize(width: 1280, height: 800)
        .defaultLaunchBehavior(Launch.current.headless ? .suppressed : .presented)
        .restorationBehavior(Launch.current.headless ? .disabled : .automatic)
        .commands { AgCommands(model: model) }

        Settings { SettingsView().with(model) }

        MenuBarExtra(isInserted: Binding(get: { model.prefs.menuBar && !Launch.current.headless }, set: { if !Launch.current.headless { model.prefs.menuBar = $0 } })) {
            MenuBarPanel().modifier(OnShow()).with(model)
        } label: { MenuBarLabel().with(model) }
        .menuBarExtraStyle(.window)
    }
}

extension View {
    func with(_ model: AppModel) -> some View { environment(model).environment(model.dash).environment(model.prefs).environment(model.player) }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ note: Foundation.Notification) {
        NSWindow.allowsAutomaticWindowTabbing = false
        AppModel.shared.dress()
    }

    func applicationDidFinishLaunching(_ note: Foundation.Notification) {
        if let dir = Launch.current.captures {
            Task { exit(await Capture.run(into: URL(fileURLWithPath: dir))) }
            return
        }
        if Launch.current.tries { Task { exit(await Trial.run()) }; return }
        AppModel.shared.start()
        NSApp.servicesProvider = Services.shared
        // Opened by the Mac at login, it is the menu bar's: the window waits until it is asked for.
        let event = NSAppleEventManager.shared().currentAppleEvent
        if event?.eventID == kAEOpenApplication, event?.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem, AppModel.shared.prefs.menuBar {
            DispatchQueue.main.async { NSApp.windows.first { $0.identifier?.rawValue.hasPrefix("main") == true }?.close() }
        }
        Files.tidy()
    }

    func applicationDidBecomeActive(_ note: Foundation.Notification) { Update.shared.look() }

    func application(_ application: NSApplication, open urls: [URL]) { urls.forEach(AppModel.shared.open) }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows seen: Bool) -> Bool {
        if !seen { AppModel.shared.show() }
        return true
    }

    /// The Dock icon's menu: what waits on you, and the views.
    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        for c in AppModel.shared.dash.questions.prefix(5) {
            menu.addItem(dockItem(Words.line(c.title, 60)) { AppModel.shared.show(.questions, c.id) })
        }
        if !menu.items.isEmpty { menu.addItem(.separator()) }
        for p in [Pane.sessions, .switchboard, .speech] { menu.addItem(dockItem(p.title) { AppModel.shared.show(p) }) }
        return menu
    }
}

/// A menu item that runs what it is given.
private func dockItem(_ title: String, _ act: @escaping () -> Void) -> NSMenuItem {
    let target = DockTarget(act), item = NSMenuItem(title: title, action: #selector(DockTarget.go), keyEquivalent: "")
    item.target = target
    // A menu item does not hold its target.
    item.representedObject = target
    return item
}
private final class DockTarget: NSObject {
    private let act: () -> Void
    init(_ act: @escaping () -> Void) { self.act = act }
    @objc func go() { act() }
}

struct AgCommands: Commands {
    let model: AppModel
    var body: some Commands {
        CommandGroup(after: .appInfo) {
            if Update.shared.ready { Button("Restart to Update") { Update.shared.restart() } }
        }
        CommandGroup(replacing: .newItem) {
            Button("Message Agents…") { model.show(.sessions); model.composing = true }.keyboardShortcut("n")
        }
        CommandGroup(after: .toolbar) {
            Button("Refresh") { Task { await model.dash.refresh() } }.keyboardShortcut("r")
            Divider()
        }
        SidebarCommands()
        InspectorCommands()
        CommandMenu("Go") {
            ForEach(Pane.allCases) { p in Button(p.title) { model.show(p) }.keyboardShortcut(p.key) }
            Divider()
            Button("Next Question") { model.step(1) }.keyboardShortcut("]")
            Button("Previous Question") { model.step(-1) }.keyboardShortcut("[")
        }
        CommandMenu("Voice") {
            let calls = (model.dash.board?.live ?? []).filter { $0.call != nil }
            Button("Mute Every Call") { model.voice("mute") }.disabled(!calls.contains { $0.call?.muted == false })
            Button("Unmute Every Call") { model.voice("unmute") }.disabled(!calls.contains { $0.call?.muted == true })
            Button("Hang Up Every Call") { model.voice(nil) }.disabled(calls.isEmpty)
            Divider()
            Button(model.player.playing ? "Pause Clip" : "Play Clip") { model.player.toggle() }.disabled(model.player.clip == nil)
        }
    }
}
