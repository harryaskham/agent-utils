import Foundation

/// Short text for times, lengths and sizes, the same in every view and in every ag app.
public enum Words {
    /// How long ago `ms` was at `now`: `now`, `42s`, `7m`, `3h`, `5d`. Empty for no time.
    public static func ago(_ ms: Int, _ now: Int) -> String {
        guard ms > 0 else { return "" }
        let s = (now - ms) / 1000
        return switch s {
        case ..<5: "now"
        case ..<60: "\(s)s"
        case ..<3600: "\(s / 60)m"
        case ..<86_400: "\(s / 3600)h"
        default: "\(s / 86_400)d"
        }
    }

    /// The time until `ms` at `now`: `due`, `12s`, `4m 05s`, `2h 10m`, `3d`.
    public static func until(_ ms: Int, _ now: Int) -> String {
        let s = (ms - now) / 1000
        return switch s {
        case ...0: "due"
        case ..<60: "\(s)s"
        case ..<3600: "\(s / 60)m \(two(s % 60))s"
        case ..<86_400: "\(s / 3600)h \(two(s % 3600 / 60))m"
        default: "\(s / 86_400)d"
        }
    }

    /// A repeat interval: `every 30s`, `every 5m`, `every 3h`.
    public static func every(_ secs: Int) -> String {
        "every " + (secs < 60 ? "\(secs)s"
            : secs < 3600 ? (secs % 60 == 0 ? "\(secs / 60)m" : "\(secs / 60)m\(secs % 60)s")
            : secs % 3600 == 0 ? "\(secs / 3600)h" : "\(secs / 3600)h\(secs % 3600 / 60)m")
    }

    /// A count with its noun: `1 loop`, `3 loops`, `2 canvases`.
    public static func count(_ n: Int, _ one: String, _ many: String? = nil) -> String { "\(n) \(n == 1 ? one : many ?? one + "s")" }

    /// A clip's length: `0:07`, `3:41`, `1:02:09`.
    public static func clock(_ ms: Int) -> String {
        let s = (max(ms, 0) + 500) / 1000
        return s >= 3600 ? "\(s / 3600):\(two(s % 3600 / 60)):\(two(s % 60))" : "\(s / 60):\(two(s % 60))"
    }

    public static func size(_ bytes: Int) -> String {
        bytes < 1024 ? "\(bytes) B" : bytes < 1024 * 1024 ? "\((bytes + 512) / 1024) KB" : "\(decimal(Double(bytes) / 1_048_576)) MB"
    }

    /// One place after the point, whatever the Mac's language.
    static func decimal(_ d: Double) -> String {
        let tenths = Int((d * 10).rounded())
        return "\(tenths / 10).\(tenths % 10)"
    }

    static func two(_ n: Int) -> String { n < 10 ? "0\(n)" : "\(n)" }

    /// Epoch milliseconds of an RFC 3339 time, 0 when it is not one.
    public static func millis(_ timestamp: String) -> Int {
        let style = Date.ISO8601FormatStyle(includingFractionalSeconds: timestamp.contains("."))
        return (try? style.parse(timestamp)).map { Int(($0.timeIntervalSince1970 * 1000).rounded()) } ?? 0
    }

    /// The local time of day, `14:07`.
    public static func time(_ ms: Int, _ calendar: Calendar = .current) -> String {
        guard ms > 0 else { return "" }
        let c = calendar.dateComponents([.hour, .minute], from: date(ms))
        return "\(two(c.hour ?? 0)):\(two(c.minute ?? 0))"
    }

    /// A day as a heading: `Today`, `Yesterday`, else `Tue 1 Dec`.
    public static func day(_ ms: Int, _ now: Int, _ calendar: Calendar = .current) -> String {
        guard ms > 0 else { return "" }
        let then = calendar.startOfDay(for: date(ms)), today = calendar.startOfDay(for: date(now))
        if then == today { return "Today" }
        if then == calendar.date(byAdding: .day, value: -1, to: today) { return "Yesterday" }
        let c = calendar.dateComponents([.weekday, .day, .month], from: then)
        let days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
        let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        return "\(days[((c.weekday ?? 1) - 1) % 7]) \(c.day ?? 0) \(months[((c.month ?? 1) - 1) % 12])"
    }

    public static func date(_ ms: Int) -> Date { Date(timeIntervalSince1970: Double(ms) / 1000) }

    /// One line of `text`: its first line, cut to `max` characters with an ellipsis.
    public static func line(_ text: String, _ max: Int = 120) -> String {
        let first = text.trimmingCharacters(in: .whitespacesAndNewlines).split(whereSeparator: \.isNewline).first
            .map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
        return first.count <= max ? first : first.prefix(max - 1).trimmingCharacters(in: .whitespaces) + "…"
    }

    /// Whether each word of `query` is in one of `fields`.
    static func matches(_ query: String, _ fields: String...) -> Bool {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return true }
        let all = fields.map { $0.lowercased() }
        return words.allSatisfy { w in all.contains { $0.contains(w) } }
    }

    /// A tilde for the home folder, whosever it is.
    public static func path(_ cwd: String) -> String {
        for root in ["/home/", "/Users/"] where cwd.hasPrefix(root) {
            let rest = cwd.dropFirst(root.count)
            return "~" + (rest.firstIndex(of: "/").map { String(rest[$0...]) } ?? "")
        }
        return cwd
    }
}
