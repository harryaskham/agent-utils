import Foundation

/// A JSON value, read leniently: a field that is missing, null or of another kind reads as empty, so a dash that
/// says more or less than this app knows still shows what it can.
public enum JSON: Sendable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSON])
    case object([String: JSON])

    public struct Bad: Error, Equatable { public let at: Int }

    public static func parse(_ text: String) throws -> JSON { try parse(Array(text.utf8)) }
    public static func parse(_ data: Data) throws -> JSON { try parse(Array(data)) }
    public static func parse(_ bytes: [UInt8]) throws -> JSON {
        try bytes.withUnsafeBufferPointer { b in
            var reader = Reader(bytes: b)
            reader.space()
            let value = try reader.value(depth: 0)
            reader.space()
            guard reader.at == b.count else { throw Bad(at: reader.at) }
            return value
        }
    }

    public subscript(key: String) -> JSON? {
        guard case .object(let o) = self, let v = o[key], v != .null else { return nil }
        return v
    }
    public func has(_ key: String) -> Bool { self[key] != nil }

    public func str(_ key: String, _ otherwise: String = "") -> String { self[key]?.text ?? otherwise }
    /// Text that says something: nil where it is missing or empty.
    public func strOrNil(_ key: String) -> String? { self[key]?.text.flatMap { $0.isEmpty ? nil : $0 } }
    public func int(_ key: String, _ otherwise: Int = 0) -> Int { intOrNil(key) ?? otherwise }
    public func intOrNil(_ key: String) -> Int? {
        switch self[key] {
        case .number(let n)?: n.isFinite && abs(n) < 9e18 ? Int(n) : nil
        case .string(let s)?: Int(s)
        default: nil
        }
    }
    public func bool(_ key: String, _ otherwise: Bool = false) -> Bool {
        switch self[key] {
        case .bool(let b)?: b
        case .string(let s)?: s == "true"
        default: otherwise
        }
    }
    public func obj(_ key: String) -> JSON? { if case .object? = self[key] { self[key] } else { nil } }
    /// The objects of a list; anything else in it is passed over.
    public func objs(_ key: String) -> [JSON] {
        guard case .array(let a)? = self[key] else { return [] }
        return a.filter { if case .object = $0 { true } else { false } }
    }
    public func strs(_ key: String) -> [String] {
        guard case .array(let a)? = self[key] else { return [] }
        return a.compactMap(\.text)
    }

    /// A string as it is, a number or a yes/no in words.
    public var text: String? {
        switch self {
        case .string(let s): s
        case .number(let n): JSON.text(n)
        case .bool(let b): b ? "true" : "false"
        default: nil
        }
    }

    static func text(_ n: Double) -> String { n == n.rounded() && abs(n) < 1e15 ? String(Int(n)) : String(n) }

    // MARK: writing

    public var encoded: String {
        var out = ""
        write(&out)
        return out
    }
    public var data: Data { Data(encoded.utf8) }

    private func write(_ out: inout String) {
        switch self {
        case .null: out += "null"
        case .bool(let b): out += b ? "true" : "false"
        case .number(let n): out += n.isFinite ? JSON.text(n) : "null"
        case .string(let s): JSON.quote(s, &out)
        case .array(let a):
            out += "["
            for (i, v) in a.enumerated() { if i > 0 { out += "," }; v.write(&out) }
            out += "]"
        case .object(let o):
            out += "{"
            for (i, k) in o.keys.sorted().enumerated() {
                if i > 0 { out += "," }
                JSON.quote(k, &out); out += ":"; o[k]!.write(&out)
            }
            out += "}"
        }
    }

    private static func quote(_ s: String, _ out: inout String) {
        out += "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case _ where u.value < 0x20:
                let hex = String(u.value, radix: 16)
                out += "\\u" + String(repeating: "0", count: 4 - hex.count) + hex
            default: out.unicodeScalars.append(u)
            }
        }
        out += "\""
    }

    // MARK: reading

    private struct Reader {
        let bytes: UnsafeBufferPointer<UInt8>
        var at = 0

        mutating func space() { while at < bytes.count, [0x20, 0x0A, 0x0D, 0x09].contains(bytes[at]) { at += 1 } }
        func bad() -> Bad { Bad(at: at) }

        mutating func word(_ w: StaticString, _ v: JSON) throws -> JSON {
            for i in 0..<w.utf8CodeUnitCount {
                guard at < bytes.count, bytes[at] == w.utf8Start[i] else { throw bad() }
                at += 1
            }
            return v
        }

        mutating func value(depth: Int) throws -> JSON {
            guard at < bytes.count, depth < 128 else { throw bad() }
            switch bytes[at] {
            case UInt8(ascii: "{"):
                at += 1
                var o: [String: JSON] = [:]
                space()
                if at < bytes.count, bytes[at] == UInt8(ascii: "}") { at += 1; return .object(o) }
                while true {
                    space()
                    guard at < bytes.count, bytes[at] == UInt8(ascii: "\"") else { throw bad() }
                    let key = try string()
                    space()
                    guard at < bytes.count, bytes[at] == UInt8(ascii: ":") else { throw bad() }
                    at += 1
                    space()
                    o[key] = try value(depth: depth + 1)
                    space()
                    guard at < bytes.count else { throw bad() }
                    at += 1
                    if bytes[at - 1] == UInt8(ascii: "}") { return .object(o) }
                    guard bytes[at - 1] == UInt8(ascii: ",") else { throw bad() }
                }
            case UInt8(ascii: "["):
                at += 1
                var a: [JSON] = []
                space()
                if at < bytes.count, bytes[at] == UInt8(ascii: "]") { at += 1; return .array(a) }
                while true {
                    space()
                    a.append(try value(depth: depth + 1))
                    space()
                    guard at < bytes.count else { throw bad() }
                    at += 1
                    if bytes[at - 1] == UInt8(ascii: "]") { return .array(a) }
                    guard bytes[at - 1] == UInt8(ascii: ",") else { throw bad() }
                }
            case UInt8(ascii: "\""): return .string(try string())
            case UInt8(ascii: "t"): return try word("true", .bool(true))
            case UInt8(ascii: "f"): return try word("false", .bool(false))
            case UInt8(ascii: "n"): return try word("null", .null)
            default:
                let from = at
                while at < bytes.count, "+-.eE0123456789".utf8.contains(bytes[at]) { at += 1 }
                guard at > from, let n = Double(String(decoding: bytes[from..<at], as: UTF8.self)) else { throw bad() }
                return .number(n)
            }
        }

        mutating func string() throws -> String {
            at += 1
            let from = at
            while at < bytes.count, bytes[at] != UInt8(ascii: "\""), bytes[at] != UInt8(ascii: "\\") { at += 1 }
            guard at < bytes.count else { throw bad() }
            if bytes[at] == UInt8(ascii: "\"") {
                at += 1
                return String(decoding: bytes[from..<(at - 1)], as: UTF8.self)
            }
            var out = Array(bytes[from..<at])
            while true {
                guard at < bytes.count else { throw bad() }
                let b = bytes[at]
                at += 1
                if b == UInt8(ascii: "\"") { return String(decoding: out, as: UTF8.self) }
                guard b == UInt8(ascii: "\\") else { out.append(b); continue }
                guard at < bytes.count else { throw bad() }
                let e = bytes[at]
                at += 1
                switch e {
                case UInt8(ascii: "n"): out.append(0x0A)
                case UInt8(ascii: "t"): out.append(0x09)
                case UInt8(ascii: "r"): out.append(0x0D)
                case UInt8(ascii: "b"): out.append(0x08)
                case UInt8(ascii: "f"): out.append(0x0C)
                case UInt8(ascii: "\""), UInt8(ascii: "\\"), UInt8(ascii: "/"): out.append(e)
                case UInt8(ascii: "u"):
                    var unit = try hex()
                    if (0xD800..<0xDC00).contains(unit), at + 1 < bytes.count, bytes[at] == UInt8(ascii: "\\"), bytes[at + 1] == UInt8(ascii: "u") {
                        let back = at
                        at += 2
                        let low = try hex()
                        if (0xDC00..<0xE000).contains(low) { unit = 0x10000 + (unit - 0xD800) << 10 + (low - 0xDC00) } else { at = back }
                    }
                    out.append(contentsOf: String(Unicode.Scalar(unit) ?? "\u{FFFD}").utf8)
                default: throw bad()
                }
            }
        }

        mutating func hex() throws -> UInt32 {
            guard at + 4 <= bytes.count, let v = UInt32(String(decoding: bytes[at..<(at + 4)], as: UTF8.self), radix: 16) else { throw bad() }
            at += 4
            return v
        }
    }
}

extension JSON: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral, ExpressibleByArrayLiteral,
    ExpressibleByDictionaryLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(arrayLiteral elements: JSON...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSON)...) { self = .object(Dictionary(elements, uniquingKeysWith: { _, b in b })) }

    /// Names a literal's type where it stands alone: `JSON.of(["a": 1]).with(…)`.
    static func of(_ value: JSON) -> JSON { value }
    public static func strings(_ a: some Sequence<String>) -> JSON { .array(a.map { .string($0) }) }
    /// This object with `more` over it; a nil is left out.
    public func with(_ more: [String: JSON?]) -> JSON {
        guard case .object(var o) = self else { return self }
        for (k, v) in more { if let v { o[k] = v } }
        return .object(o)
    }
}
