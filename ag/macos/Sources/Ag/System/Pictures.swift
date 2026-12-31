import AgKit
import AppKit
import ImageIO
import SwiftUI

/// Files of the dash's, kept for the day in the app's own cache: what Quick Look, a drag and a player need.
enum Files {
    static let root = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: Bundle.main.bundleIdentifier ?? "ag").appending(path: "Shared")
    private static var coming: [String: Task<URL, any Error>] = [:]

    /// The file at `path` on the dash, under the name a person would give it. `src` holds its digest, so one that is
    /// here is the same one.
    static func get(_ net: Net, _ path: String, as name: String) async throws -> URL {
        let file = root.appending(path: String(path.utf8.reduce(5381 as UInt64) { ($0 << 5) &+ $0 &+ UInt64($1) }, radix: 36)).appending(path: name)
        if FileManager.default.fileExists(atPath: file.path) { return file }
        if let task = coming[file.path] { return try await task.value }
        let task = Task { try await net.download(path, to: file); return file }
        coming[file.path] = task
        defer { coming[file.path] = nil }
        return try await task.value
    }
    static func image(_ net: Net, _ m: Media) async throws -> URL { try await get(net, Pathway.images.root + m.src, as: m.fileName) }
    static func clip(_ net: Net, _ m: Media) async throws -> URL { try await get(net, Pathway.audio.root + m.src, as: m.fileName) }

    /// Lets go of what has not been used for three days.
    static func tidy() {
        let old = Date(timeIntervalSinceNow: -3 * 86_400)
        for dir in (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
            if let at = try? dir.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate, at < old { try? FileManager.default.removeItem(at: dir) }
        }
    }

    /// Asks where, and saves a copy there.
    static func save(_ dash: Dash, _ items: [(name: String, get: (Net) async throws -> URL)]) {
        guard !items.isEmpty else { return }
        let folder: URL?
        if items.count == 1 {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = items[0].name
            guard panel.runModal() == .OK, let to = panel.url else { return }
            Task { await dash.act { net in let from = try await items[0].get(net); try? FileManager.default.removeItem(at: to); try FileManager.default.copyItem(at: from, to: to) } }
            return
        } else {
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.canCreateDirectories = true; panel.prompt = "Save Here"
            folder = panel.runModal() == .OK ? panel.url : nil
        }
        guard let folder else { return }
        Task {
            await dash.act { net in
                for i in items {
                    let from = try await i.get(net)
                    var to = folder.appending(path: i.name), n = 2
                    while FileManager.default.fileExists(atPath: to.path) { to = folder.appending(path: "\(n) \(i.name)"); n += 1 }
                    try FileManager.default.copyItem(at: from, to: to)
                }
            }
            dash.say("Saved \(Words.count(items.count, "file"))")
        }
    }
}

/// Small pictures for the wall, made no larger than they are shown. At most a few are read at once, the newest asked
/// for first gone when their place is scrolled off.
enum Thumbs {
    private static let cache: NSCache<NSString, NSImage> = { let c = NSCache<NSString, NSImage>(); c.totalCostLimit = 160 << 20; return c }()

    static func ready(_ path: String, _ px: Int) -> NSImage? { cache.object(forKey: "\(path)#\(px)" as NSString) }

    static func get(_ net: Net, _ path: String, _ px: Int) async -> NSImage? {
        if let have = ready(path, px) { return have }
        guard let data = try? await net.data(path), !Task.isCancelled, let made = await make(data, px) else { return nil }
        let image = made.image
        cache.setObject(image, forKey: "\(path)#\(px)" as NSString, cost: made.cost)
        return image
    }

    private struct Made: @unchecked Sendable { let image: NSImage; let cost: Int }
    @concurrent private nonisolated static func make(_ data: Data, _ px: Int) async -> Made? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary), CGImageSourceGetCount(source) > 0,
              let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                                                       kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: px] as CFDictionary)
        else {
            // A drawing (SVG) is no picture to ImageIO, but AppKit draws it.
            return NSImage(data: data).map { Made(image: $0, cost: data.count) }
        }
        return Made(image: NSImage(cgImage: cg, size: .init(width: cg.width, height: cg.height)), cost: cg.bytesPerRow * cg.height)
    }
}

/// A picture of the dash's, drawn when it comes.
struct RemoteImage: View {
    let path: String
    /// The longest side it is shown at, in points.
    let side: Double
    var fill = true
    @Environment(Dash.self) private var dash
    @Environment(\.displayScale) private var scale
    @State private var image: NSImage?
    @State private var failed = false
    private var px: Int { Int((side * scale / 128).rounded(.up)) * 128 }

    var body: some View {
        ZStack {
            Rectangle().fill(.quaternary.opacity(0.5))
            if let image = image ?? Thumbs.ready(path, px) { Image(nsImage: image).resizable().aspectRatio(contentMode: fill ? .fill : .fit) }
            else if failed { Image(systemName: "photo").foregroundStyle(.tertiary) }
        }
        .task(id: path + "\(px)") {
            guard let net = dash.net else { return }
            let got = await Thumbs.get(net, path, px)
            if Task.isCancelled { return }
            image = got; failed = got == nil
        }
    }
}
