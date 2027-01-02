import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

enum SyncIssue: Error, Equatable {
    case http(Int), invalid, expired, unavailable

    var message: String {
        switch self {
        case .expired, .http(401), .http(403), .http(409):
            "授权或工作区已变化，请回到主机重新确认。"
        case .http(404): "主机暂未支持此功能。"
        case .unavailable: "这个来源当前不可用，请刷新目录或选择备用主机。"
        case .invalid: "主机返回的数据不完整，请刷新后重试。"
        case .http: "无法连接主机，请稍后重试。"
        }
    }
}

private func validID(_ text: String) -> Bool {
    !text.isEmpty && text.utf8.count <= 512 && text.utf8.allSatisfy { (33...126).contains($0) }
}

private func validHexID(_ text: String) -> Bool {
    text.utf8.count == 32 && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

func syncLabel(_ raw: String, fallback: String) -> String {
    let label = LiveURL.displayName(raw, fallback: fallback)
    let lower = raw.lowercased()
    guard !raw.contains("/"), !raw.contains("\\"), !raw.contains("="),
          !["mg1.", "cookie:", "authorization:", "token:", "bearer "].contains(where: lower.contains)
    else { return fallback }
    return label
}

struct SharedDirectory: Decodable, Sendable {
    struct Node: Decodable, Sendable, Equatable {
        let peer: String?
        let owner: String
        let localId: String?

        var label: String { syncLabel(owner, fallback: peer == nil ? "主机" : "成员电脑") }
    }

    struct Publication: Decodable, Identifiable, Sendable {
        let id: String
        let kind: String
        let name: String
        let count: Int
        let owner: String
        let peer: String?
        let localId: String?
        let available: Bool
        let alternates: [Node]?
        let revision: Int64?

        var title: String { syncLabel(name, fallback: type) }
        var type: String {
            switch kind {
            case "live": "直播"
            case "guide": "节目单"
            case "book": "书籍"
            case "music": "音乐"
            case "vod": "点播"
            case "playlist": "歌单"
            case "list": "推荐清单"
            case "collection": "合集"
            case "tag": "标签"
            default: "其他来源"
            }
        }
        var isList: Bool { ["list", "tag", "playlist", "collection"].contains(kind) }
        var isLive: Bool { kind == "live" || kind == "guide" }
        var supported: Bool { isLive || isList }
        var nodes: [Node] { [Node(peer: peer, owner: owner, localId: localId)] + (alternates ?? []) }
    }

    struct Group: Decodable, Identifiable, Sendable {
        let id: String
        let name: String
        let host: String
        let entries: [Publication]
    }
    let groups: [Group]

    func validate() throws {
        guard Set(groups.map(\.id)).count == groups.count, groups.allSatisfy({ group in
            validID(group.id) && Set(group.entries.map(\.id)).count == group.entries.count
                && group.entries.allSatisfy { row in
                    validID(row.id) && row.count >= 0 && row.nodes.allSatisfy {
                        $0.peer.map(validID) != false && $0.localId.map(validID) != false
                    }
                }
        }) else { throw SyncIssue.invalid }
    }
}

struct SharedLines: Decodable, Sendable {
    let id: String
    let kind: String
    let name: String
    let revision: Int64
    let lines: [String]

    static func safe(_ text: String) -> Bool {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.count <= 160,
              text.rangeOfCharacter(from: .controlCharacters) == nil else { return false }
        let lower = text.lowercased()
        return !["/", "\\", "@", "?", "#", "www.", "mg1.", "password=", "username=", "secret=",
                 "token=", "key=", "cookie:", "authorization:", "bearer ", "data:", "file:"].contains(where: lower.contains)
    }
}

struct SharedLiveSource: Sendable {
    let title: String
    let owner: String
    let sourceID: String?
    let guide: Bool
    let workspace: String
    let historyScope: String

    // Only expose enabled lines of this publication. A channel may aggregate
    // lines from several sources. Guide feeds have no line → feed mapping.
    func filter(_ catalog: LiveCatalog) throws -> LiveCatalog {
        guard catalog.workspaceId == workspace else { throw SyncIssue.expired }
        let channels = catalog.channels.compactMap { channel -> LiveChannel? in
            var row = channel
            row.lines = channel.lines.compactMap { line in
                guard line.enabled != false, sourceID == nil || line.sourceId == sourceID else { return nil }
                // Always use the selected server's revocable live ticket in a group.
                return LiveLine(id: line.id, name: line.name, transport: line.transport, directUrl: nil,
                                sourceId: line.sourceId, enabled: line.enabled)
            }
            return row.lines.isEmpty ? nil : row
        }
        let allowed = Set(channels.map(\.id))
        return LiveCatalog(workspaceId: workspace, channels: channels,
                           recordings: catalog.recordings.filter { allowed.contains($0.channelId) },
                           settings: catalog.settings, ffmpeg: catalog.ffmpeg)
    }
}

struct SharedGrant: Decodable, Sendable {
    let origin: String
    let token: String

    func validate(peer: String, expectedOrigin: String) throws {
        let parts = token.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "mg1", String(parts[1]) == peer,
              validHexID(peer),
              parts[2].utf8.count == 64, parts[2].utf8.allSatisfy(\.isHex),
              expectedOrigin == origin, origin.hasPrefix("http://") else { throw SyncIssue.invalid }
        let fields = origin.dropFirst(7).split(separator: ":", omittingEmptySubsequences: false)
        guard (1...2).contains(fields.count), LiveURL.isLAN(String(fields[0])) else { throw SyncIssue.invalid }
        if fields.count == 2 {
            guard let port = UInt16(fields[1]), port > 0, String(port) == fields[1] else { throw SyncIssue.invalid }
        }
    }
}

private extension UInt8 {
    var isHex: Bool { (48...57).contains(self) || (65...70).contains(self) || (97...102).contains(self) }
}

struct SyncProfile: Decodable, Sendable, Equatable {
    let profileId: String
    let name: String
    let bindingId: String
    let spaceId: String
    let revision: Int64

    func matches(_ other: Self) -> Bool {
        spaceId == other.spaceId && profileId == other.profileId && bindingId == other.bindingId
    }
}

// The caller supplies the paired client's authenticated request builder and
// bounded, non-redirecting transport. No device, user, or token query parameters.
struct SyncGateway: Sendable {
    let request: @Sendable (String) throws -> URLRequest
    let fetch: @Sendable (URLRequest, Int) async throws -> Data

    private func send<T: Decodable>(_ route: String, body: Data? = nil, workspace: String? = nil,
                                    limit: Int = 1024 * 1024) async throws -> T {
        try Task.checkCancellation()
        var req = try request(route)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if let body {
            req.httpMethod = "POST"
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let workspace {
            guard validID(workspace) else { throw SyncIssue.invalid }
            req.setValue(workspace, forHTTPHeaderField: "X-Meridian-Workspace")
        }
        let data = try await fetch(req, limit)
        try Task.checkCancellation()
        guard data.count <= limit, let result = try? JSONDecoder().decode(T.self, from: data)
        else { throw SyncIssue.invalid }
        return result
    }

    func workspace() async throws -> String {
        struct System: Decodable { let workspaceId: String }
        let system: System = try await send("system")
        guard validID(system.workspaceId) else { throw SyncIssue.invalid }
        return system.workspaceId
    }

    func directory() async throws -> SharedDirectory {
        do {
            let result: SharedDirectory = try await send("sync/directory", limit: 4 * 1024 * 1024)
            try result.validate()
            return result
        } catch SyncIssue.http(404) {
            return SharedDirectory(groups: [])
        }
    }

    func lines(group: String, entry: SharedDirectory.Publication) async throws -> SharedLines {
        func safeSegment(_ id: String) -> Bool {
            !id.isEmpty && id.utf8.count <= 128 && id.utf8.allSatisfy {
                (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
            }
        }
        guard entry.isList, entry.available, safeSegment(group), safeSegment(entry.id) else { throw SyncIssue.invalid }
        let result: SharedLines = try await send("sync/directory/\(group)/\(entry.id)", limit: 256 * 1024)
        guard result.id == entry.id, result.kind == entry.kind, result.revision >= (entry.revision ?? 0),
              SharedLines.safe(result.name), (1...1000).contains(result.lines.count),
              result.lines.allSatisfy(SharedLines.safe) else { throw SyncIssue.invalid }
        return result
    }

    func grant(group: String, peer: String) async throws -> SharedGrant {
        struct Listing: Decodable {
            struct Group: Decodable {
                struct Server: Decodable { let id: String; let origin: String }
                let id: String
                let servers: [Server]
            }
            let active: String?
            let groups: [Group]
        }
        guard validHexID(peer) else { throw SyncIssue.invalid }
        let listing: Listing = try await send("share-groups")
        let servers = listing.groups.filter { $0.id == group }.flatMap(\.servers).filter { $0.id == peer }
        guard listing.active == nil, servers.count == 1, let server = servers.first else { throw SyncIssue.expired }
        let grant: SharedGrant = try await send("share-groups/launch",
            body: JSONEncoder().encode(["peer": peer]), limit: 4096)
        try grant.validate(peer: peer, expectedOrigin: server.origin)
        return grant
    }

    func profile() async throws -> SyncProfile {
        let result: SyncProfile = try await send("sync/me", limit: 8192)
        guard validHexID(result.spaceId), validHexID(result.profileId), validHexID(result.bindingId),
              result.revision >= 0, result.name.count <= 24, !result.name.isEmpty,
              syncLabel(result.name, fallback: "") == result.name else { throw SyncIssue.invalid }
        return result
    }

    func pull(_ profile: SyncProfile, workspace: String, after: Int64) async throws -> SyncPage {
        struct Pull: Encodable { let bindingId: String; let after: Int64 }
        return try await send("sync/me/pull", body: JSONEncoder().encode(Pull(bindingId: profile.bindingId,
                                                                              after: after)), workspace: workspace)
    }

    func push(_ profile: SyncProfile, workspace: String, changes: [SyncChange]) async throws -> SyncReceipt {
        struct Push: Encodable { let bindingId: String; let changes: [SyncChange] }
        guard (1...100).contains(changes.count), Set(changes.map(\.id)).count == changes.count,
              changes.allSatisfy(\.valid) else { throw SyncIssue.invalid }
        return try await send("sync/me/push", body: JSONEncoder().encode(Push(bindingId: profile.bindingId,
                                                                              changes: changes)), workspace: workspace)
    }
}
