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
    if let issue = error as? SyncIssue { return issue.message }
    return (error as? LiveIssue)?.errorDescription ?? (error as? ClientError)?.errorDescription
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

// Build lookups once off the UI actor. The list may contain 5,000 channels,
// while the recent and favorites sections only need a small ordered subset.
private struct ChannelIndex: Sendable {
    var identifiers: [String: String] = [:]
    var positions: [String: Int] = [:]
    var groups: [String] = []

    static func digest(_ value: String) -> String {
        Data(SHA256.hash(data: Data(value.utf8))).base64EncodedString()
    }

    static func make(_ channels: [LiveChannel]) async throws -> Self {
        var index = Self()
        var groups = Set<String>()
        for (position, channel) in channels.enumerated() {
            try Task.checkCancellation()
            let key = digest(channel.id)
            guard index.positions.updateValue(position, forKey: key) == nil else { throw LiveIssue.invalid }
            index.identifiers[channel.id] = key
            groups.insert(channel.category)
        }
        index.groups = groups.sorted()
        return index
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
    private(set) var channels: [LiveChannel] = [] { didSet { personalIDs = nil } }
    @ObservationIgnored private var personalIDs: [String: Int]?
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
    @ObservationIgnored private var index = ChannelIndex()
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var started = false
    private enum Request {
        case host
        case bookmark(LiveBookmark, remember: Bool)
        case text(String)
    }
    @ObservationIgnored private var request: Request?
    @ObservationIgnored private var userCancelled = false
    private static let directScope = "saved-direct-channels"

    init(connection: Connection?, store: UserDefaults = .standard, hostGateway: LiveGateway? = nil) {
        self.connection = connection
        self.store = store
        gateway = connection?.caps.liveTv == true ? hostGateway ?? connection?.client.live : nil
        hostSelected = gateway != nil
        if connection?.shared != nil {
            // A temporary group viewer never loads this device's saved addresses.
            started = true
            loadHost()
        }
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
        if hostSelected, connection?.personal.restoring == true, section == .favorites || section == .recent {
            return []
        }
        if let personal, section == .favorites || section == .recent {
            if personalIDs == nil {
                personalIDs = Dictionary(uniqueKeysWithValues: channels.enumerated().map { (SyncKey.live($1.id), $0) })
            }
            let kind = section == .favorites ? "favorite" : "history"
            return personal.journal.keys(kind, media: "live").compactMap { key in
                guard let index = personalIDs?[key] else { return nil }
                let channel = channels[index]
                return (group == nil || group == channel.category) && channel.matches(query) ? channel : nil
            }
        }
        let rows: [LiveChannel]
        switch section {
        case .all: rows = channels
        case .favorites, .recent:
            let order = section == .favorites ? history.favorites : history.recent
            rows = order.compactMap { key in index.positions[key].map { channels[$0] } }
        case .recordings: return []
        }
        if group == nil && query.isEmpty { return rows }
        return rows.filter { (group == nil || group == $0.category) && $0.matches(query) }
    }

    func start() async {
        if started { resume(); return }
        #if DEBUG && targetEnvironment(simulator)
        if Session.fixturePort != nil {
            started = true
            if hostSelected { loadHost() }
            return
        }
        #endif
        let saved = await vault.load([LiveBookmark].self) ?? []
        guard !Task.isCancelled, !started else { return }
        started = true
        bookmarks = saved
        guard !loading, !userCancelled else { return }
        if request != nil { resume(); return }
        if hostSelected { loadHost() }
        else if current == nil, channels.isEmpty, let first = saved.first { load(first) }
    }

    func suspend(background: Bool = false) {
        work?.cancel()
        work = nil
        loading = false
        if background, hostSelected, !userCancelled { request = .host }
    }

    func resume() {
        guard !loading, !Task.isCancelled, let request else { return }
        switch request {
        case .host: loadHost()
        case .bookmark(let input, let remember): load(input, remember: remember)
        case .text(let text): paste(text)
        }
    }

    func cancel() {
        suspend()
        request = nil
        userCancelled = true
    }

    private func prepare(host: Bool, input: LiveBookmark? = nil) {
        suspend()
        userCancelled = false
        request = nil
        if host != hostSelected || current?.id != input?.id || (!host && input == nil) {
            catalog = nil
            current = input
            hostSelected = host
            channels = []
            groups = []
            index = ChannelIndex()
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
        request = .host
        work = Task {
            do {
                let fetched = try await gateway.catalog()
                let value = try connection.shared?.filter(fetched) ?? fetched
                try Task.checkCancellation()
                let scope = connection.caps.scope + "/" + value.workspaceId
                try await apply(value.channels, scope: scope)
                catalog = value
            } catch {
                if !Task.isCancelled {
                    if connection.shared != nil || Self.denied(error) {
                        catalog = nil
                        clearChannels()
                    }
                    fail(error)
                }
            }
        }
    }

    func load(_ input: LiveBookmark, remember: Bool = false) {
        prepare(host: false, input: input)
        request = .bookmark(input, remember: remember)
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
                    try await apply(LiveBookmark.lineup(in: bookmarks), scope: Self.directScope)
                } else {
                    let saved = bookmarks.contains { $0.id == input.id }
                    try await apply(rows, scope: saved ? input.id.uuidString : nil)
                }
            } catch {
                if !Task.isCancelled { fail(error) }
            }
        }
    }

    func paste(_ text: String) {
        prepare(host: false)
        request = .text(text)
        work = Task {
            do {
                let rows = try await LocalList.pasted(text)
                try Task.checkCancellation()
                try await apply(rows, scope: nil)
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
                saved.remove(ChannelIndex.digest(input.id.uuidString))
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
            clearChannels()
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

    private func clearChannels() {
        index = ChannelIndex()
        channels = []
        groups = []
        history = LiveHistory()
        key = nil
        loading = false
        request = nil
    }

    private func apply(_ rows: [LiveChannel], scope: String?) async throws {
        let prepared = try await ChannelIndex.make(rows)
        try Task.checkCancellation()
        index = prepared
        channels = rows
        groups = prepared.groups
        if let group, !groups.contains(group) { self.group = nil }
        key = scope.map { historyKey((connection?.shared?.historyScope ?? "") + $0) }
        history = key.flatMap { store.data(forKey: $0) }
            .flatMap { try? JSONDecoder().decode(LiveHistory.self, from: $0) } ?? LiveHistory()
        loading = false
        work = nil
        request = nil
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
        request = nil
    }

    private func historyKey(_ scope: String) -> String { "Meridian.live." + ChannelIndex.digest(scope) }
    private func identifier(_ channel: LiveChannel) -> String {
        index.identifiers[channel.id] ?? ChannelIndex.digest(channel.id)
    }

    func favorite(_ channel: LiveChannel) -> Bool { history.favorites.contains(identifier(channel)) }

    func displayedFavorite(_ channel: LiveChannel) -> Bool {
        if hostSelected && connection?.personal.restoring == true { return false }
        if let personal { return personal.favorite(SyncKey.live(channel.id), media: "live") }
        return favorite(channel)
    }

    func toggle(_ channel: LiveChannel) {
        if let personal {
            personal.toggle(SyncKey.live(channel.id), media: "live")
            return
        }
        if hostSelected && connection?.personal.restoring == true { return }
        history.toggle(identifier(channel))
        persistHistory()
    }

    func watched(_ channel: LiveChannel) {
        if let personal {
            personal.watched(channel.id)
            return
        }
        if hostSelected && connection?.personal.restoring == true { return }
        history.watched(identifier(channel))
        persistHistory()
    }

    private static func denied(_ error: Error) -> Bool {
        if case ClientError.http(let code) = error { return [401, 403, 404, 409].contains(code) }
        return false
    }

    private var personal: PersonalSync? {
        guard hostSelected, catalog != nil, let sync = connection?.personal, sync.enabled else { return nil }
        return sync
    }

    private func persistHistory() {
        if let key, let data = try? JSONEncoder().encode(history) { store.set(data, forKey: key) }
    }
}
