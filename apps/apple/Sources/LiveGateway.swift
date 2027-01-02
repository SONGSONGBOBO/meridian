import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

struct LiveTicket: Decodable, Sendable {
    let sessionId: String
    let path: String
    let format: String
    let mode: String
    let encoder: String?

    static func validID(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 256 && value.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }
    }

    func mediaURL(on api: URL) throws -> URL {
        let prefix = "/api/live/stream/\(sessionId)/"
        guard Self.validID(sessionId), path.hasPrefix(prefix),
              var parts = URLComponents(url: api, resolvingAgainstBaseURL: false),
              parts.host != nil, parts.user == nil, parts.password == nil else { throw LiveIssue.invalid }
        let file = path.dropFirst(prefix.count)
        guard (format == "hls" && file == "index.m3u8") || (format == "mp4" && file == "recording.mp4")
        else { throw LiveIssue.invalid }
        // Replace the path of the known origin. Never resolve a service-supplied
        // URL reference, copy a query token, or give AVPlayer API request headers.
        parts.path = path
        parts.query = nil
        parts.fragment = nil
        guard let url = parts.url else { throw LiveIssue.invalid }
        return url
    }

    var gatewayDescription: String {
        let transport = LiveMode(rawValue: mode)?.label ?? (format == "mp4" ? "录像回放" : "主机转发")
        guard let encoder, Self.validID(encoder) else { return transport }
        return "\(transport) · 主机编码 \(encoder.prefix(40))"
    }
}

actor LiveLease {
    let url: URL
    let description: String
    private var finish: (@Sendable () async -> Void)?
    private var closing: Task<Void, Never>?

    init(url: URL, description: String, finish: @escaping @Sendable () async -> Void) {
        self.url = url
        self.description = description
        self.finish = finish
    }

    func close() async {
        if let finish {
            self.finish = nil
            closing = Task { await finish() }
        }
        await closing?.value
    }
}

struct LiveGateway: Sendable {
    // Source identification and starting a transcode can take over 30s.
    static let openTimeout: TimeInterval = 42
    typealias Request = @Sendable (String, [String: String]) throws -> URLRequest
    typealias Fetch = @Sendable (URLRequest, Int) async throws -> Data
    let request: Request
    let fetch: Fetch

    private func read<T: Decodable>(_ route: String, query: [String: String] = [:]) async throws -> T {
        let data = try await fetch(request(route, query), 8 * 1024 * 1024)
        try Task.checkCancellation()
        guard let value = try? JSONDecoder().decode(T.self, from: data) else { throw LiveIssue.invalid }
        return value
    }

    func catalog() async throws -> LiveCatalog {
        let result: LiveCatalog = try await read("live/catalog")
        try result.validate()
        var active = result
        active.channels = result.channels.compactMap { channel in
            var row = channel
            row.lines.removeAll { $0.enabled == false }
            return row.lines.isEmpty ? nil : row
        }
        active.channels.sort { $0.number < $1.number }
        return active
    }

    func guide(for channel: LiveChannel) async throws -> [LiveProgram] {
        let result: LiveGuide = try await read("live/guide", query: ["channelId": channel.id])
        return result.programs.filter { $0.end > $0.start }.sorted { $0.start < $1.start }
    }

    func logoRequest(_ channel: LiveChannel) throws -> URLRequest {
        guard let path = channel.logo, path.hasPrefix("/api/live/logo/"),
              LiveTicket.validID(String(path.dropFirst("/api/live/logo/".count))) else { throw LiveIssue.invalid }
        return try request(String(path.dropFirst("/api/".count)), [:])
    }

    private func post<T: Encodable>(_ route: String, workspace: String, body: T) throws -> URLRequest {
        guard LiveCatalog.validWorkspace(workspace) else { throw LiveIssue.invalid }
        var req = try request("live/" + route, [:])
        req.httpMethod = "POST"
        if route == "play" { req.timeoutInterval = Self.openTimeout }
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(workspace, forHTTPHeaderField: "X-Meridian-Workspace")
        req.httpBody = try JSONEncoder().encode(body)
        return req
    }

    private func stop(_ sessionID: String, workspace: String) async {
        guard LiveTicket.validID(sessionID),
              var req = try? post("stop", workspace: workspace, body: ["sessionId": sessionID]) else { return }
        req.timeoutInterval = 5
        _ = try? await fetch(req, 64 * 1024)
    }

    func open(_ body: LivePlayRequest, workspace: String) async throws -> LiveLease {
        try Task.checkCancellation()
        let req = try post("play", workspace: workspace, body: body)
        guard let api = req.url else { throw LiveIssue.invalid }
        // /play allocates server state. If a channel changes during the request,
        // let it finish in its own task so even a late ticket can be closed.
        let data = try await Task { try await fetch(req, 64 * 1024) }.value
        struct Receipt: Decodable { let sessionId: String }
        let decoder = JSONDecoder()
        guard let receipt = try? decoder.decode(Receipt.self, from: data),
              LiveTicket.validID(receipt.sessionId) else { throw LiveIssue.invalid }
        let close: @Sendable () async -> Void = { await self.stop(receipt.sessionId, workspace: workspace) }
        do {
            try Task.checkCancellation()
            let ticket = try decoder.decode(LiveTicket.self, from: data)
            return LiveLease(url: try ticket.mediaURL(on: api), description: ticket.gatewayDescription, finish: close)
        } catch {
            await Task { await close() }.value
            throw error
        }
    }
}
