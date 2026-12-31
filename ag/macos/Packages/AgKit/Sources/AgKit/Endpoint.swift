import Foundation

/// Where an ag dash is, as a person types it: `alpha:7795`, `http://alpha.example.ts.net:7795/`, or the link the dash
/// prints with `?token=…`. The dash's default port is 7795.
public struct Endpoint: Sendable, Hashable {
    public static let defaultPort = 7795
    public let scheme: String
    public let host: String
    public let port: Int
    public let token: String?

    /// `http://host:port`, with no trailing slash.
    public var origin: String { "\(scheme)://\(host.contains(":") ? "[\(host)]" : host):\(port)" }
    public func url(_ path: String) -> URL? { URL(string: origin + (path.hasPrefix("/") ? path : "/" + path)) }
    /// The cookie a dash in token mode reads; nil where it needs none.
    public var cookie: String? { token.map { "ag_dash_\(port)=\($0)" } }
    /// What to show: the host, and the port when it is not the dash's own.
    /// Its machine's own name; an address made of numbers is given whole.
    public var short: String { host.contains(where: \.isLetter) && !host.contains(":") ? host.split(separator: ".").first.map(String.init) ?? host : label }
    public var label: String { port == Endpoint.defaultPort ? host : "\(host):\(port)" }
    /// Whether an address is this dash's own: only such a one is given its token.
    public func owns(_ url: URL) -> Bool {
        guard let mine = self.url("/") else { return false }
        return url.scheme?.lowercased() == scheme && url.host()?.lowercased() == mine.host()?.lowercased()
            && (url.port ?? (scheme == "https" ? 443 : 80)) == port
    }

    public init?(_ text: String, token: String? = nil) {
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty, !typed.contains(where: \.isWhitespace) else { return nil }
        guard let uri = URLComponents(string: typed.contains("://") ? typed : "http://" + typed),
              let scheme = uri.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
        let host = (uri.host ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        guard !host.isEmpty else { return nil }
        self.scheme = scheme
        self.host = host
        // A bare name is a dash on its usual port.
        self.port = uri.port.flatMap { $0 > 0 ? $0 : nil } ?? (scheme == "https" ? 443 : Endpoint.defaultPort)
        // A link that carries a token is the fresher word: it wins over one kept from before.
        let linked = uri.percentEncodedQuery?.split(separator: "&").first { $0.hasPrefix("token=") }.map { String($0.dropFirst(6)) }
        let kept = token?.trimmingCharacters(in: .whitespacesAndNewlines)
        let secret = [linked, kept].compactMap { $0 }.first { !$0.isEmpty }
        self.token = secret.flatMap { s in s.allSatisfy { $0.isLetter || $0.isNumber || "-_.~".contains($0) } ? s : nil }
    }
}

/// One server-sent event: its name (`message` when the stream gives none), id and data.
public struct SSEEvent: Sendable, Equatable {
    public let event: String
    public let id: String?
    public let data: String
}

/// The event stream's framing, a line at a time. Feed it each line without its terminator; it returns an event at the
/// blank line that ends one. Comments (keep-alives) and unknown fields are skipped.
public struct SSEParser: Sendable {
    private var event = ""
    private var data: [String] = []
    /// The last id seen: what a reconnect sends as `Last-Event-ID`.
    public private(set) var lastID: String?
    /// The server's asked-for reconnect delay, when it gave one.
    public private(set) var retryMs: Int?

    public init(lastID: String? = nil) { self.lastID = lastID }

    public mutating func line(_ line: String) -> SSEEvent? {
        if line.isEmpty {
            defer { event = ""; data = [] }
            return data.isEmpty ? nil : SSEEvent(event: event.isEmpty ? "message" : event, id: lastID, data: data.joined(separator: "\n"))
        }
        if line.hasPrefix(":") { return nil }
        let parts = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        var value = parts.count > 1 ? parts[1] : ""
        if value.hasPrefix(" ") { value = value.dropFirst() }
        switch parts[0] {
        case "event": event = String(value)
        case "data": data.append(String(value))
        case "id": if !value.contains("\0") { lastID = String(value) }
        case "retry": if let ms = Int(value) { retryMs = ms }
        default: break
        }
        return nil
    }
}

/// Bytes into lines, for a stream read as it comes: `\n`, `\r\n` or `\r` ends one, and an empty line counts (it ends
/// an event), which Foundation's own `lines` passes over.
public struct LineSplitter: Sendable {
    private var held: [UInt8] = []
    private var skipLF = false
    public init() {}

    public mutating func feed(_ bytes: some Sequence<UInt8>) -> [String] {
        var out: [String] = []
        for b in bytes { if let line = feed(b) { out.append(line) } }
        return out
    }

    public mutating func feed(_ b: UInt8) -> String? {
        if skipLF { skipLF = false; if b == 0x0A { return nil } }
        guard b == 0x0A || b == 0x0D else { held.append(b); return nil }
        skipLF = b == 0x0D
        defer { held.removeAll(keepingCapacity: true) }
        return String(decoding: held, as: UTF8.self)
    }
}
