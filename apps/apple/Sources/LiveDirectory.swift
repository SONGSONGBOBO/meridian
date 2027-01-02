import CryptoKit
import Foundation
import Observation

extension Client {
    var live: LiveGateway {
        LiveGateway(request: { route, query in try self.request(route, query) },
                    fetch: { request, limit in
                        try await Transport.fetch(request, limit: limit, pool: Transport.livePool(for: request)).0
                    })
    }
}

func liveMessage(_ error: Error) -> String {
    (error as? LiveIssue)?.errorDescription ?? (error as? ClientError)?.errorDescription
        ?? "无法连接，请检查直播地址、网络、证书和本地网络权限。"
}

private enum LocalList {
    static func channels(_ input: LiveBookmark) async throws -> [LiveChannel] {
        if let channel = input.channel { return [channel] }
        let request = try input.request()
        let (data, _) = try await Transport.fetch(request, limit: LivePlaylist.limit)
        return try LivePlaylist.parse(data, base: request.url)
    }

    static func pasted(_ text: String) async throws -> [LiveChannel] {
        try LivePlaylist.parse(Data(text.utf8))
    }
}

@MainActor @Observable
final class LiveDirectory {
    enum Section: String, CaseIterable {
        case all = "频道"
        case favorites = "收藏"
        case recent = "最近"
        case recordings = "录像"
    }

    let connection: Connection?
    let gateway: LiveGateway?
    private(set) var catalog: LiveCatalog?
    private(set) var bookmarks: [LiveBookmark] = []
    private(set) var channels: [LiveChannel] = []
    private(set) var groups: [String] = []
    private(set) var current: LiveBookmark?
    private(set) var history = LiveHistory()
    private(set) var hostSelected: Bool
    private(set) var loading = false
    private(set) var saving = false
    private(set) var issue: String?
    private(set) var notice: String?
    var section = Section.all
    var query = ""
    var group: String?

    @ObservationIgnored private let vault = Keychain(account: "live-addresses")
    @ObservationIgnored private let store: UserDefaults
    @ObservationIgnored private var key: String?
    @ObservationIgnored private var identifiers: [String: String] = [:]
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var started = false
    private static let directScope = "saved-direct-channels"

    init(connection: Connection?, store: UserDefaults = .standard) {
        self.connection = connection
        self.store = store
        gateway = connection?.caps.liveTv == true ? connection?.client.live : nil
        hostSelected = gateway != nil
    }

    var sourceName: String {
        if hostSelected { return "电脑共享" }
        if savedDirect { return "本机频道" }
        return current?.name ?? (channels.isEmpty ? "本机直播" : "临时列表")
    }

    private var savedDirect: Bool {
        current?.kind == .direct && bookmarks.contains { $0.id == current?.id }
    }

    var visible: [LiveChannel] {
        let rows: [LiveChannel]
        switch section {
        case .all: rows = channels
        case .favorites, .recent:
            let order = section == .favorites ? history.favorites : history.recent
            let map = Dictionary(uniqueKeysWithValues: channels.map { (identifier($0), $0) })
            rows = order.compactMap { map[$0] }
        case .recordings: return []
        }
        if group == nil && query.isEmpty { return rows }
        return rows.filter { (group == nil || group == $0.category) && $0.matches(query) }
    }

    func start() async {
        guard !started else { return }
        let saved = await vault.load([LiveBookmark].self) ?? []
        guard !Task.isCancelled, !started else { return }
        started = true
        bookmarks = saved
        if hostSelected { loadHost() }
        else if current == nil, channels.isEmpty, !loading, let first = saved.first { load(first) }
    }

    func cancel() {
        work?.cancel()
        work = nil
        loading = false
    }

    private func prepare(host: Bool, input: LiveBookmark? = nil) {
        cancel()
        if host != hostSelected || current?.id != input?.id || (!host && input == nil) {
            catalog = nil
            current = input
            hostSelected = host
            channels = []
            groups = []
            key = nil
            section = .all
            history = LiveHistory()
            group = nil
            query = ""
        }
        loading = true
        notice = nil
        issue = nil
    }

    func refresh() {
        if hostSelected { loadHost() }
        else if let current { load(current) }
    }

    func loadHost() {
        guard let gateway, let connection else { return }
        prepare(host: true)
        work = Task {
            do {
                let value = try await gateway.catalog()
                try Task.checkCancellation()
                catalog = value
                let scope = connection.caps.scope + "/" + value.workspaceId
                apply(value.channels.sorted { $0.number < $1.number }, scope: scope)
            } catch {
                if !Task.isCancelled {
                    if case ClientError.http(let code) = error, [401, 403, 404].contains(code) {
                        catalog = nil
                        apply([], scope: nil)
                    }
                    fail(error)
                }
            }
        }
    }

    func load(_ input: LiveBookmark, remember: Bool = false) {
        prepare(host: false, input: input)
        work = Task {
            do {
                let rows = try await LocalList.channels(input)
                try Task.checkCancellation()
                if remember && !bookmarks.contains(where: { $0.id == input.id }) {
                    let next = [input] + bookmarks.filter { $0.address != input.address || $0.kind != input.kind }
                    await persist(next)
                    try Task.checkCancellation()
                }
                if savedDirect {
                    apply(LiveBookmark.lineup(in: bookmarks), scope: Self.directScope)
                } else {
                    let saved = bookmarks.contains { $0.id == input.id }
                    apply(rows, scope: saved ? input.id.uuidString : nil)
                }
            } catch {
                if !Task.isCancelled { fail(error) }
            }
        }
    }

    func paste(_ text: String) {
        prepare(host: false)
        work = Task {
            do {
                let rows = try await LocalList.pasted(text)
                try Task.checkCancellation()
                apply(rows, scope: nil)
            } catch {
                if !Task.isCancelled { fail(error) }
            }
        }
    }

    func remove(_ input: LiveBookmark) async {
        guard !saving else { return }
        let directActive = savedDirect
        await persist(bookmarks.filter { $0.id != input.id })
        guard !bookmarks.contains(where: { $0.id == input.id }) else { return }
        if input.kind == .direct {
            let groupKey = historyKey(Self.directScope)
            let remaining = bookmarks.first { $0.kind == .direct }
            if remaining == nil {
                store.removeObject(forKey: groupKey)
            } else if let data = store.data(forKey: groupKey),
                      var saved = try? JSONDecoder().decode(LiveHistory.self, from: data) {
                saved.remove(digest(input.id.uuidString))
                store.set(try? JSONEncoder().encode(saved), forKey: groupKey)
            }
            if directActive, let remaining {
                load(remaining)
                return
            }
        } else {
            store.removeObject(forKey: historyKey(input.id.uuidString))
        }
        if current?.id == input.id {
            prepare(host: false)
            apply([], scope: nil)
        }
    }

    private func persist(_ next: [LiveBookmark]) async {
        saving = true
        let success = next.isEmpty ? await vault.forget() : await vault.save(next)
        if success { bookmarks = next }
        else {
            if let current, !bookmarks.contains(where: { $0.id == current.id }) { key = nil }
            notice = "钥匙串写入失败，已保存的地址未改变。本次打开的频道仍可使用。"
        }
        saving = false
    }

    private func apply(_ rows: [LiveChannel], scope: String?) {
        identifiers = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, digest($0.id)) })
        channels = rows
        groups = Set(rows.map(\.category)).sorted()
        if let group, !groups.contains(group) { self.group = nil }
        key = scope.map(historyKey)
        history = key.flatMap { store.data(forKey: $0) }
            .flatMap { try? JSONDecoder().decode(LiveHistory.self, from: $0) } ?? LiveHistory()
        loading = false
        work = nil
    }

    private func fail(_ error: Error) {
        if !hostSelected, case ClientError.http(let code) = error {
            issue = "订阅服务返回 HTTP \(code)，请检查链接是否可直接访问。"
        } else if !hostSelected, case ClientError.tooLarge = error {
            issue = LiveIssue.tooLarge.errorDescription
        } else {
            issue = liveMessage(error)
        }
        loading = false
        work = nil
    }

    private func digest(_ value: String) -> String {
        Data(SHA256.hash(data: Data(value.utf8))).base64EncodedString()
    }

    private func historyKey(_ scope: String) -> String { "Meridian.live." + digest(scope) }
    private func identifier(_ channel: LiveChannel) -> String { identifiers[channel.id] ?? digest(channel.id) }

    func favorite(_ channel: LiveChannel) -> Bool { history.favorites.contains(identifier(channel)) }

    func toggle(_ channel: LiveChannel) {
        history.toggle(identifier(channel))
        persistHistory()
    }

    func watched(_ channel: LiveChannel) {
        history.watched(identifier(channel))
        persistHistory()
    }

    private func persistHistory() {
        if let key, let data = try? JSONEncoder().encode(history) { store.set(data, forKey: key) }
    }
}
