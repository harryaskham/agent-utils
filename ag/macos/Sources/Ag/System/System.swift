import AgKit
import AppKit
import Carbon.HIToolbox
import Security
import ServiceManagement

/// Whether anyone can see this Mac's screen: not while it sleeps, is locked, or belongs to another user.
final class Seen {
    static let shared = Seen()
    private var dark: Set<String> = []
    private var told: ((Bool) -> Void)?

    func start(_ told: @escaping (Bool) -> Void) {
        self.told = told
        func on(_ center: NotificationCenter, _ name: String, _ why: String, _ gone: Bool) {
            center.addObserver(forName: .init(name), object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.set(why, gone) } }
        }
        let w = NSWorkspace.shared.notificationCenter, d = DistributedNotificationCenter.default()
        on(w, NSWorkspace.screensDidSleepNotification.rawValue, "screen", true); on(w, NSWorkspace.screensDidWakeNotification.rawValue, "screen", false)
        on(w, NSWorkspace.willSleepNotification.rawValue, "sleep", true); on(w, NSWorkspace.didWakeNotification.rawValue, "sleep", false)
        on(w, NSWorkspace.sessionDidResignActiveNotification.rawValue, "user", true); on(w, NSWorkspace.sessionDidBecomeActiveNotification.rawValue, "user", false)
        on(d, "com.apple.screenIsLocked", "lock", true); on(d, "com.apple.screenIsUnlocked", "lock", false)
    }
    private func set(_ why: String, _ gone: Bool) { if gone { dark.insert(why) } else { dark.remove(why) }; told?(dark.isEmpty) }
}

/// ⌃⌥A from anywhere opens the questions. Carbon's own hot key: it needs no permission and sees no other key.
final class HotKey {
    static let shared = HotKey()
    var act: (() -> Void)?
    var on = false { didSet { if on != oldValue { on ? register() : unregister() } } }
    private var ref: EventHotKeyRef?
    private var handler: EventHandlerRef?

    private func register() {
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { HotKey.shared.act?() } }
            return noErr
        }, 1, &spec, nil, &handler)
        RegisterEventHotKey(UInt32(kVK_ANSI_A), UInt32(controlKey | optionKey), EventHotKeyID(signature: OSType(0x61676B79), id: 1), GetApplicationEventTarget(), 0, &ref)
    }
    private func unregister() {
        if let ref { UnregisterEventHotKey(ref) }
        if let handler { RemoveEventHandler(handler) }
        ref = nil; handler = nil
    }
}

/// The dash's token, in the login keychain, by the dash it is for.
enum Keychain {
    private static func query(_ dash: String) -> [CFString: Any] { [kSecClass: kSecClassGenericPassword, kSecAttrService: "com.harryaskham.ag.token", kSecAttrAccount: dash] }
    static func token(for dash: String) -> String? {
        guard !dash.isEmpty, !Launch.current.headless else { return nil }
        var out: CFTypeRef?
        guard SecItemCopyMatching(query(dash).merging([kSecReturnData: true]) { $1 } as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(decoding: data, as: UTF8.self)
    }
    static func set(_ token: String?, for dash: String) {
        SecItemDelete(query(dash) as CFDictionary)
        if let token, !token.isEmpty { SecItemAdd(query(dash).merging([kSecValueData: Data(token.utf8)]) { $1 } as CFDictionary, nil) }
    }
}

enum Login {
    static var on: Bool {
        get { SMAppService.mainApp.status == .enabled }
        set { if newValue { try? SMAppService.mainApp.register() } else { try? SMAppService.mainApp.unregister() } }
    }
}

/// The Services menu's “Message an Agent” takes the words selected in any app.
final class Services: NSObject {
    static let shared = Services()
    @objc func messageAgent(_ board: NSPasteboard, userData: String, error: AutoreleasingUnsafeMutablePointer<NSString>) {
        guard let text = board.string(forType: .string), !text.isEmpty else { return }
        AppModel.shared.words = text
        AppModel.shared.composing = true
        AppModel.shared.show(.sessions)
    }
}
