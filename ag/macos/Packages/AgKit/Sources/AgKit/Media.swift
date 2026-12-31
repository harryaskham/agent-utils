import Foundation

/// A shared image or an audio clip in the dash's cache. `src` is relative to the pathway's root.
public struct Media: Sendable, Equatable, Identifiable, Hashable {
    public let host: String
    public let agent: String
    public let mediaID: String
    public let timestamp: String
    public let atMs: Int
    public let mime: String
    public let bytes: Int
    public let sha256: String
    public let label: String
    public let title: String
    public let description: String
    public let durationMs: Int?
    public let width: Int?
    public let height: Int?
    public let src: String
    public var id: String { src }
    /// What to call it: its title, its label, else its id. A label that is only the file's name says nothing.
    public var name: String { !title.isEmpty ? title : !label.isEmpty && !mediaID.hasSuffix(label) ? label : agent }
    /// Width over height; a square where the dash could not measure it.
    public var aspect: Double { if let w = width, let h = height, w > 0, h > 0 { Double(w) / Double(h) } else { 1 } }
    /// What to call a saved copy: its name in characters a file can have, and its own ending.
    public var fileName: String {
        let ext = src.split(separator: "?")[0].split(separator: ".").last.map(String.init) ?? "bin"
        let plain = name.map { $0.isLetter || $0.isNumber || " -_().,".contains($0) ? $0 : "-" }
        let base = String(plain).trimmingCharacters(in: CharacterSet(charactersIn: " .-")).prefix(80)
        return (base.isEmpty ? "ag" : String(base)) + (base.lowercased().hasSuffix("." + ext.lowercased()) ? "" : "." + ext)
    }

    init(_ m: JSON) {
        host = m.str("host"); agent = m.str("agent"); mediaID = m.str("id"); timestamp = m.str("timestamp"); atMs = Words.millis(timestamp)
        mime = m.str("mime_type"); bytes = m.int("bytes"); sha256 = m.str("sha256"); label = m.str("label"); title = m.str("title")
        description = m.str("description"); durationMs = m.intOrNil("duration_ms"); width = m.intOrNil("width"); height = m.intOrNil("height")
        src = m.str("src")
    }
}

/// A Cursive canvas as the dash last rendered it.
public struct CanvasEntry: Sendable, Equatable, Identifiable, Hashable {
    public let host: String
    public let canvasID: String
    public let revision: Int
    public let objects: Int
    public let updatedMs: Int
    public let format: String
    public let bytes: Int
    public let src: String
    public let text: String
    /// The canvas on the Cursive gateway's own page, where there is one.
    public let live: String?
    public let error: String?
    public var id: String { "\(host)/\(canvasID)" }
    public var rendered: Bool { !src.isEmpty && error == nil }
    /// The canvas in the Cursive app.
    public var app: URL? {
        var c = URLComponents()
        c.scheme = "cursive"; c.host = "canvas"; c.path = "/\(host)/\(canvasID)"
        return c.url
    }

    init(_ c: JSON) {
        host = c.str("host"); canvasID = c.str("id"); revision = c.int("revision"); objects = c.int("objects"); updatedMs = c.int("updated_ms")
        format = c.str("format", "svg"); bytes = c.int("bytes"); src = c.str("src"); text = c.str("text"); live = c.strOrNil("live"); error = c.strOrNil("error")
    }
}

/// One node's share of a pathway: `synced`, `offline`, `error`…
public struct MediaHost: Sendable, Equatable {
    public let host: String
    public let state: String
    public let count: Int
    public let lastSyncMs: Int
}

public enum Pathway: String, Sendable, CaseIterable {
    case images, audio, canvases
    /// The dash's route for this pathway's cache.
    public var root: String { switch self { case .images: "/gallery/"; case .audio: "/audio/"; case .canvases: "/canvases/" } }
    public var manifest: String { root + "index.json" }
    var list: String { self == .audio ? "clips" : rawValue }
}

public struct Gallery: Sendable, Equatable {
    public var items: [Media] = []
    public var hosts: [MediaHost] = []
    public init() {}

    /// Images or clips, newest first.
    public static func parse(_ o: JSON, _ pathway: Pathway) -> Gallery {
        var g = Gallery()
        g.items = o.objs(pathway.list).map(Media.init).sorted { ($0.atMs, $0.src) > ($1.atMs, $1.src) }
        g.hosts = Gallery.hosts(o, pathway.list)
        return g
    }
    static func hosts(_ o: JSON, _ count: String) -> [MediaHost] {
        o.objs("hosts").map { MediaHost(host: $0.str("host"), state: $0.str("state"), count: $0.int(count), lastSyncMs: $0.int("last_sync_ms")) }
    }

    /// Items that match every word of `query` (title, label, agent, node, description), in order.
    public func matching(_ query: String, host: String? = nil, agent: String? = nil) -> [Media] {
        items.filter { m in (host == nil || m.host == host) && (agent == nil || m.agent == agent)
            && Words.matches(query, m.title, m.label, m.agent, m.host, m.description) }
    }
}

public struct Canvases: Sendable, Equatable {
    public var entries: [CanvasEntry] = []
    public var hosts: [MediaHost] = []
    public var pulledMs = 0
    public init() {}
    /// `/canvases/index.json`, most recently changed first.
    public static func parse(_ o: JSON) -> Canvases {
        var c = Canvases()
        c.entries = o.objs("canvases").map(CanvasEntry.init).sorted { ($0.updatedMs, $0.id) > ($1.updatedMs, $1.id) }
        c.hosts = Gallery.hosts(o, "canvases"); c.pulledMs = o.int("pulled_ms")
        return c
    }
    public func matching(_ query: String, host: String? = nil) -> [CanvasEntry] {
        entries.filter { (host == nil || $0.host == host) && Words.matches(query, $0.canvasID, $0.host, $0.text) }
    }
}

/// The wall's rows: pictures at their own shapes, as near `height` tall as fills each row's width.
public enum Wall {
    public struct Row: Sendable, Equatable {
        public let items: Range<Int>
        public let height: Double
        public let widths: [Double]
    }

    /// `aspects` are width over height. A long page is shown no narrower than half its height, a panorama no wider
    /// than three times it; the last row keeps the height asked for.
    public static func rows(_ aspects: [Double], width: Double, height: Double, gap: Double) -> [Row] {
        guard width > 0, height > 0 else { return [] }
        let shown = aspects.map { min(max($0.isFinite && $0 > 0 ? $0 : 1, 0.5), 3) }
        var rows: [Row] = [], from = 0, sum = 0.0
        for i in shown.indices {
            sum += shown[i]
            let gaps = gap * Double(i - from)
            guard sum * height + gaps >= width else { continue }
            let h = max((width - gaps) / sum, 1)
            rows.append(Row(items: from..<(i + 1), height: h, widths: shown[from...i].map { $0 * h }))
            from = i + 1; sum = 0
        }
        if from < shown.count {
            let gaps = gap * Double(shown.count - from - 1), h = min(height, (width - gaps) / sum)
            rows.append(Row(items: from..<shown.count, height: h, widths: shown[from...].map { $0 * h }))
        }
        return rows
    }
}
