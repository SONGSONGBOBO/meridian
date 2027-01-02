import Foundation
import os

enum ClientError: LocalizedError, Equatable {
    case address, token, invalid, tooLarge, http(Int), changed, mediaChanged, unsupported

    var errorDescription: String? {
        switch self {
        case .address: "请填写局域网 IPv4 地址和端口，例如 192.168.1.20:9001"
        case .token: "访问令牌格式有误。"
        case .invalid: "收到的数据不完整，请检查电脑端版本。"
        case .tooLarge: "内容超过预览大小限制。"
        case .http(401): "授权已失效，请在「连接」中重新配对。"
        case .http(403): "无权访问，请检查电脑上的共享设置。"
        case .http(404): "找不到内容，请检查文件或更新电脑端。"
        case .http(410): "申请已过期或被拒绝，请重新配对。"
        case .http(429): "申请次数过多，请稍后重试。"
        case .http(let code): "连接未成功（HTTP \(code)）。"
        case .changed: "共享位置已变化，请重新连接。"
        case .mediaChanged: "影片数据与文件信息不一致，请刷新列表后重试。"
        case .unsupported: "当前设备无法解码此文件。请检查文件是否完整，或选择其他编码版本。"
        }
    }
}

func message(for error: Error) -> String {
    (error as? ClientError)?.errorDescription ?? "无法连接，请检查电脑地址、共享开关和本地网络权限。"
}

struct Endpoint: Equatable, Sendable {
    let address: String

    init(_ input: String) throws {
        var raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
            .applyingTransform(.fullwidthToHalfwidth, reverse: false) ?? ""
        let explicitHTTP = raw.hasPrefix("http://")
        if explicitHTTP { raw.removeFirst(7) }
        if raw.hasSuffix("/") { raw.removeLast() }
        let parts = raw.split(separator: ":", omittingEmptySubsequences: false)
        guard (1...2).contains(parts.count) else { throw ClientError.address }
        guard LiveURL.isLAN(String(parts[0])) else { throw ClientError.address }
        let port = parts.count == 2 ? String(parts[1]) : (explicitHTTP ? "80" : "9001")
        guard let number = UInt16(port), number > 0, String(number) == port else {
            throw ClientError.address
        }
        address = "\(parts[0]):\(number)"
    }

    func request(_ route: String, query: [String: String] = [:]) throws -> URLRequest {
        // Never use a media record, discovery hostname or redirect as a destination.
        var url = URLComponents(string: "http://\(address)")!
        url.path = "/api/\(route)"
        if !query.isEmpty {
            url.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
            // Axum decodes form-style queries, where a bare '+' is a space.
            url.percentEncodedQuery = url.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let value = url.url else { throw ClientError.invalid }
        return URLRequest(url: value)
    }
}

struct Login: Codable, Sendable {
    let address: String
    let token: String
}

struct Capabilities: Decodable, Sendable {
    let serverId: String
    let rootId: String
    let library: Bool
    var liveTv: Bool?

    var scope: String { serverId + "/" + rootId }
}

struct Ticket: Decodable, Sendable {
    let code: String
    let secret: String
    let expiresIn: Int
}

// URLSession delivers these callbacks on its serial delegate queue. Stop at the
// byte budget even for chunked responses or a host that ignores a Range.
private final class Receiver: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let limit: Int
    private var bytes = Data()
    private var failure: Error?
    private let result: CheckedContinuation<(Data, HTTPURLResponse), Error>

    init(limit: Int, result: CheckedContinuation<(Data, HTTPURLResponse), Error>) {
        self.limit = limit
        self.result = result
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            failure = ClientError.http(http.statusCode)
        } else if response.expectedContentLength > limit {
            failure = ClientError.tooLarge
        }
        completionHandler(failure == nil ? .allow : .cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard bytes.count + data.count <= limit else {
            failure = ClientError.tooLarge
            dataTask.cancel()
            return
        }
        bytes.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error = failure ?? error {
            result.resume(throwing: error)
        } else if let http = task.response as? HTTPURLResponse {
            if (200...299).contains(http.statusCode) {
                result.resume(returning: (bytes, http))
            } else {
                result.resume(throwing: ClientError.http(http.statusCode))
            }
        } else {
            result.resume(throwing: ClientError.invalid)
        }
    }
}

enum Transport {
    static let main = pool(6)
    static let images = pool(3)
    private static let liveOpenings = pool(3, requestTimeout: LiveGateway.openTimeout,
                                           resourceTimeout: LiveGateway.openTimeout + 3)

    // A URLRequest timeout alone cannot raise URLSession's resource deadline.
    // Keep catalog, guide and stop traffic off slow FFmpeg opening connections.
    static func livePool(for request: URLRequest) -> URLSession {
        request.httpMethod == "POST" && request.url?.path == "/api/live/play" ? liveOpenings : main
    }

    private static func pool(_ connections: Int, requestTimeout: TimeInterval = 15,
                             resourceTimeout: TimeInterval = 35) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.connectionProxyDictionary = [:]
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = requestTimeout
        config.timeoutIntervalForResource = resourceTimeout
        config.httpMaximumConnectionsPerHost = connections
        return URLSession(configuration: config)
    }

    static func fetch(_ request: URLRequest, limit: Int, pool: URLSession = main) async throws
        -> (Data, HTTPURLResponse) {
        try Task.checkCancellation()
        let active = OSAllocatedUnfairLock<URLSessionDataTask?>(initialState: nil)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { result in
                // Cancellation must never beat installation of the delegate.
                active.withLock { current in
                    guard !Task.isCancelled else {
                        result.resume(throwing: CancellationError())
                        return
                    }
                    let task = pool.dataTask(with: request)
                    task.delegate = Receiver(limit: limit, result: result)
                    current = task
                    task.resume()
                }
            }
        } onCancel: {
            active.withLock { $0 }?.cancel()
        }
    }

    static func json<T: Decodable>(_ request: URLRequest) async throws -> T {
        let (data, _) = try await fetch(request, limit: 8 * 1024 * 1024)
        try Task.checkCancellation()
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw ClientError.invalid }
    }

    private static func pair<T: Decodable>(_ endpoint: Endpoint, _ action: String,
                                           _ body: [String: String]) async throws -> T {
        var request = try endpoint.request("pair/\(action)")
        request.httpMethod = "POST"
        request.httpBody = try JSONEncoder().encode(body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return try await json(request)
    }

    static func apply(_ endpoint: Endpoint, name: String) async throws -> Ticket {
        let ticket: Ticket = try await pair(endpoint, "request", ["name": name])
        guard ticket.code.count == 6, ticket.code.utf8.allSatisfy({ (48...57).contains($0) }),
              !ticket.secret.isEmpty, (1...300).contains(ticket.expiresIn) else { throw ClientError.invalid }
        return ticket
    }

    static func poll(_ endpoint: Endpoint, ticket: Ticket) async throws -> String? {
        struct Result: Decodable { let status: String?; let token: String? }
        let result: Result = try await pair(endpoint, "poll", ["secret": ticket.secret])
        if result.status == "pending" { return nil }
        guard let token = result.token else { throw ClientError.invalid }
        return token
    }
}

struct Client: Sendable {
    let endpoint: Endpoint
    private let token: String

    var pairingScope: String { SyncKey.digest(endpoint.address + "\n" + token) }

    init(_ login: Login) throws {
        endpoint = try Endpoint(login.address)
        guard !login.token.isEmpty, login.token.utf8.allSatisfy({ (33...126).contains($0) }) else {
            throw ClientError.token
        }
        token = login.token
    }

    func request(_ route: String, _ query: [String: String] = [:]) throws -> URLRequest {
        var request = try endpoint.request(route, query: query)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }

    func capabilities() async throws -> Capabilities {
        try await Transport.json(request("capabilities"))
    }

    func inspect(_ item: Entry) async throws -> Entry {
        struct Info: Decodable { let size: Int64; let modifiedAt: Int64? }
        let info: Info = try await Transport.json(request("media/info", ["path": item.path]))
        guard info.size > 0 else { throw ClientError.unsupported }
        var updated = item
        updated.size = info.size
        updated.modifiedAt = info.modifiedAt ?? 0
        return updated
    }

    func text(_ path: String) async throws -> String {
        struct Document: Decodable { let content: String }
        let document: Document = try await Transport.json(request("files/text", ["path": path]))
        return document.content
    }
}
