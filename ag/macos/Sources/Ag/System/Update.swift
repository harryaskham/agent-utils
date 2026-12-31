import AppKit
import Observation

/// Whether the app on disk has been replaced by a newer build while this one runs, as an update of the Mac does.
@Observable
final class Update {
    static let shared = Update()
    static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    static let build = Bundle.main.object(forInfoDictionaryKey: "AgBuildID") as? String ?? ""
    static let date = (Bundle.main.object(forInfoDictionaryKey: "AgSourceDate") as? String).flatMap { try? Date($0, strategy: .iso8601) }
    private(set) var ready = false

    /// Bundle keeps what it read at launch, so the file itself is read.
    func look() {
        guard !Update.build.isEmpty, let data = try? Data(contentsOf: Bundle.main.bundleURL.appending(path: "Contents/Info.plist")),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any], let there = plist["AgBuildID"] as? String else { return }
        let new = there != Update.build
        if ready != new { ready = new }
    }

    /// Opens the app again once this process has ended.
    func restart() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", "while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; exec /usr/bin/open \"$2\"", "ag", "\(getpid())", Bundle.main.bundlePath]
        guard (try? p.run()) != nil else { return }
        NSApp.terminate(nil)
    }
}
