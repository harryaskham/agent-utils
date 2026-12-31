import AgKit
import Foundation

/// Why a request to the dash did not work, for a person.
nonisolated struct DashError: LocalizedError, Equatable {
    let text: String
    /// The dash wants its token.
    var locked = false
    var errorDescription: String? { text }

    static func of(_ error: any Error, _ at: Endpoint) -> DashError {
        if let mine = error as? DashError { return mine }
        if error is JSON.Bad { return DashError(text: "\(at.label) sent something that isn't a dash's") }
        switch (error as? URLError)?.code {
        case .cannotFindHost?, .dnsLookupFailed?: return DashError(text: "No machine called \(at.host)")
        case .cannotConnectToHost?: return DashError(text: "Nothing answers at \(at.label)")
        case .notConnectedToInternet?, .networkConnectionLost?: return DashError(text: "Connection lost")
        case .timedOut?: return DashError(text: "\(at.label) took too long")
        default: return DashError(text: error.localizedDescription)
        }
    }
}

/// Requests to one dash. Its token goes to it alone, as its cookie; each carries the header a page of another site can't
/// send.
nonisolated final class Net: Sendable {
    let at: Endpoint
    private let session: URLSession
    private let streams: URLSession
    private let guardian: Guardian

    init(_ at: Endpoint) {
        self.at = at
        guardian = Guardian(at)
        let plain = URLSessionConfiguration.ephemeral
        plain.httpCookieStorage = nil
        plain.urlCache = nil
        plain.timeoutIntervalForRequest = 30
        plain.httpMaximumConnectionsPerHost = 8
        session = URLSession(configuration: plain, delegate: guardian, delegateQueue: nil)
        let long = URLSessionConfiguration.ephemeral
        long.httpCookieStorage = nil
        long.urlCache = nil
        // The dash says something every fifteen seconds.
        long.timeoutIntervalForRequest = 45
        long.timeoutIntervalForResource = 86_400 * 7
        long.httpMaximumConnectionsPerHost = 12
        streams = URLSession(configuration: long, delegate: guardian, delegateQueue: nil)
    }

    func close() { session.invalidateAndCancel(); streams.invalidateAndCancel() }

    func request(_ path: String) throws -> URLRequest {
        guard let url = at.url(path) else { throw DashError(text: "\(path) is no address") }
        var r = URLRequest(url: url)
        r.setValue("1", forHTTPHeaderField: "x-ag-dash")
        if let cookie = at.cookie { r.setValue(cookie, forHTTPHeaderField: "Cookie") }
        return r
    }

    /// The body of a `GET`; nil where `tag` is still what the dash has.
    @concurrent func read(_ path: String, tag: String? = nil) async throws -> (json: JSON, tag: String?)? {
        var r = try request(path)
        if let tag { r.setValue(tag, forHTTPHeaderField: "If-None-Match") }
        let (data, response) = try await session.data(for: r)
        let http = response as? HTTPURLResponse
        if http?.statusCode == 304 { return nil }
        try Net.check(http, data)
        return (try JSON.parse(data), http?.value(forHTTPHeaderField: "ETag"))
    }
    @concurrent func get(_ path: String) async throws -> JSON { try await read(path)!.json }

    /// A change. `any`: the answer is read whatever its status (an answer that failed says why in its own shape).
    @concurrent @discardableResult func post(_ path: String, _ body: JSON, any: Bool = false) async throws -> JSON {
        var r = try request(path)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = body.data
        // Some changes go to agents on other machines, one after the other.
        r.timeoutInterval = 120
        let (data, response) = try await session.data(for: r)
        let http = response as? HTTPURLResponse
        if any, http?.statusCode != 401, let said = try? JSON.parse(data), case .object = said { return said }
        try Net.check(http, data)
        return data.isEmpty ? .null : try JSON.parse(data)
    }

    @concurrent func data(_ path: String) async throws -> Data {
        let (data, response) = try await session.data(for: try request(path))
        try Net.check(response as? HTTPURLResponse, data)
        return data
    }

    @concurrent func download(_ path: String, to file: URL) async throws {
        let (temp, response) = try await session.download(for: try request(path))
        defer { try? FileManager.default.removeItem(at: temp) }
        try Net.check(response as? HTTPURLResponse, Data())
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? FileManager.default.removeItem(at: file)
        try FileManager.default.moveItem(at: temp, to: file)
    }

    private static func check(_ http: HTTPURLResponse?, _ data: Data) throws {
        guard let status = http?.statusCode, !(200..<300).contains(status) else { return }
        if status == 401 { throw DashError(text: "This dash wants its token", locked: true) }
        let said = (try? JSON.parse(data))?.strOrNil("error") ?? Words.line(String(decoding: data.prefix(400), as: UTF8.self), 200)
        throw DashError(text: said.isEmpty || said.hasPrefix("<") ? "The dash answered \(status)" : said)
    }

    /// An event stream, until it ends or its reader stops.
    func events(_ path: String, after id: String?) -> AsyncThrowingStream<(event: SSEEvent, retryMs: Int?), any Error> {
        AsyncThrowingStream { out in
            do {
                var r = try request(path)
                r.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                if let id { r.setValue(id, forHTTPHeaderField: "Last-Event-ID") }
                let task = streams.dataTask(with: r)
                let reader = Reader(out, id)
                task.delegate = reader
                out.onTermination = { _ in task.cancel() }
                task.resume()
            } catch { out.finish(throwing: error) }
        }
    }

    /// Follows no redirect to another origin: the token stays with the dash it is for.
    private final class Guardian: NSObject, URLSessionTaskDelegate {
        let at: Endpoint
        init(_ at: Endpoint) { self.at = at }
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                        completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(request.url.map(at.owns) == true ? request : nil)
        }
    }

    private final class Reader: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        // Touched on the session's own queue only, one callback at a time.
        private let out: AsyncThrowingStream<(event: SSEEvent, retryMs: Int?), any Error>.Continuation
        private var lines = LineSplitter()
        private var parser: SSEParser

        init(_ out: AsyncThrowingStream<(event: SSEEvent, retryMs: Int?), any Error>.Continuation, _ id: String?) { self.out = out; parser = SSEParser(lastID: id) }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            do { try Net.check(response as? HTTPURLResponse, Data()); completionHandler(.allow) }
            catch { out.finish(throwing: error); completionHandler(.cancel) }
        }
        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            for line in lines.feed(data) { if let e = parser.line(line) { out.yield((e, parser.retryMs)) } }
        }
        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) { out.finish(throwing: error) }
    }
}
