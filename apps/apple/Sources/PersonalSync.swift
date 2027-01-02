import Foundation
import Observation

@MainActor @Observable
final class PersonalSync {
    private(set) var candidate: SyncProfile?
    private(set) var active: SyncProfile?
    private(set) var busy = false
    private(set) var notice: String?
    private(set) var conflict = false
    private(set) var cacheFailed = false
    private(set) var journal = SyncJournal()
    private(set) var restoring: Bool
    var enabled: Bool { active != nil }
    var pending: Int { journal.pending.count }

    @ObservationIgnored private let api: SyncGateway
    @ObservationIgnored private let store: UserDefaults
    @ObservationIgnored private let consent: String
    @ObservationIgnored private let folder: URL
    @ObservationIgnored private var cache: String?
    @ObservationIgnored private var workspace: String?
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var blocked = Set<String>()
    @ObservationIgnored private var playing: String?
    @ObservationIgnored private var newVisit = false

    init(api: SyncGateway, scope: String, store: UserDefaults = .standard, storage: URL? = nil) {
        self.api = api
        self.store = store
        #if os(tvOS)
        let directory = FileManager.SearchPathDirectory.cachesDirectory
        #else
        let directory = FileManager.SearchPathDirectory.applicationSupportDirectory
        #endif
        let root = storage ?? FileManager.default.urls(for: directory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        folder = root.appendingPathComponent("dev.meridian.viewer/Personal", isDirectory: true)
        consent = "Meridian.personal.enabled." + SyncKey.digest(scope)
        restoring = store.string(forKey: consent) != nil
    }

    private func key(_ profile: SyncProfile) -> String {
        let identity = [consent, profile.spaceId, profile.profileId, profile.bindingId].joined(separator: "\n")
        return SyncKey.digest("Meridian.personal.v1.\n" + identity)
    }

    func resume() {
        guard enabled || store.string(forKey: consent) != nil else { return }
        refresh()
    }

    func refresh() {
        guard !busy else { return }
        begin()
    }

    func confirm(_ profile: SyncProfile) {
        guard !busy, active == nil, profile == candidate else { return }
        begin(confirming: profile)
    }

    func suspend() {
        work?.cancel()
        work = nil
        busy = false
        candidate = nil
        active = nil
        cache = nil
        workspace = nil
        journal = SyncJournal()
        restoring = store.string(forKey: consent) != nil
        notice = nil
    }

    func disable() {
        if let old = store.string(forKey: consent), SyncKey.valid(old) {
            try? FileManager.default.removeItem(at: folder.appendingPathComponent(old))
        }
        store.removeObject(forKey: consent)
        suspend()
        blocked.removeAll()
        playing = nil
        conflict = false
        cacheFailed = false
    }

    private func begin(confirming profile: SyncProfile? = nil, debounce: Bool = false) {
        work?.cancel()
        busy = true
        notice = nil
        work = Task { [weak self] in
            if debounce {
                do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
            }
            await self?.synchronize(confirming: profile)
        }
    }

    private func synchronize(confirming proposed: SyncProfile?) async {
        defer {
            if !Task.isCancelled { busy = false; work = nil }
        }
        do {
            let profile = try await api.profile()
            try Task.checkCancellation()
            let identity = key(profile)
            if let proposed {
                guard proposed.matches(profile), proposed.name == profile.name else { throw SyncIssue.expired }
            } else if let saved = store.string(forKey: consent) {
                guard identity == saved, cache == nil || identity == cache else { throw SyncIssue.expired }
            } else if enabled {
                throw SyncIssue.expired
            } else {
                candidate = profile
                return
            }

            // Pin the API workspace separately from the persistent personal space.
            let current = try await api.workspace()
            try Task.checkCancellation()
            guard workspace == nil || workspace == current else { throw SyncIssue.expired }
            workspace = current
            if cache == nil {
                // No cache or queue is read before both consent and a fresh GET.
                let file = folder.appendingPathComponent(identity)
                if proposed != nil {
                    // Fresh consent must never resurrect an old, disabled outbox.
                    if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
                    store.set(identity, forKey: consent)
                    restoring = true
                } else if FileManager.default.fileExists(atPath: file.path) {
                    let data = try Data(contentsOf: file)
                    let restored = try JSONDecoder().decode(SyncJournal.self, from: data)
                    try restored.validate()
                    journal = restored
                }
                cache = identity
            }
            candidate = nil
            let previousCursor = journal.cursor
            var more: Bool
            repeat {
                let page = try await api.pull(profile, workspace: current, after: journal.cursor)
                try Task.checkCancellation()
                // A later timer tick must not silently overwrite another device's
                // progress or resurrect a deletion during this playback.
                if let playing, page.items.contains(where: {
                    $0.key == playing && ($0.kind == "playback" || $0.kind == "history") &&
                    $0.revision > (journal.items[$0.id]?.revision ?? 0) && journal.pending[$0.id] == nil
                }) {
                    blocked.insert(playing)
                    conflict = true
                }
                try journal.pull(page)
                more = page.more
            } while more
            if journal.cursor != previousCursor { persist() }
            active = profile
            restoring = false
            while !journal.pending.isEmpty {
                let batch = journal.batch
                let reply = try await api.push(profile, workspace: current, changes: batch)
                try Task.checkCancellation()
                try journal.acknowledge(reply, sent: batch)
                for row in reply.conflicts {
                    conflict = true
                    if row.kind == "playback" || row.kind == "history" && row.key == playing { blocked.insert(row.key) }
                }
                persist()
            }
        } catch {
            guard !Task.isCancelled else { return }
            switch error as? SyncIssue {
            case .expired, .http(401), .http(403), .http(409), .http(404):
                disable()
                switch error as? SyncIssue {
                case .http(403): notice = "尚未绑定或授权已停止，请在主机上为本设备绑定用户。"
                case .http(404): notice = "该主机暂不支持个人同步，本机记录仍可使用。"
                default: notice = SyncIssue.expired.message
                }
            default:
                if active == nil { candidate = nil }
                notice = enabled ? "同步中断，已保留待发送的修改。稍后会重试。" : "暂时无法核对用户，请稍后重试。"
            }
        }
    }

    private func persist() {
        // Keep the potentially large journal out of tvOS preferences. Only the
        // digest of the confirmed tuple lives in UserDefaults.
        guard let cache else { return }
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            #if os(iOS) || os(macOS)
            var target = folder
            var flags = URLResourceValues()
            flags.isExcludedFromBackup = true
            try target.setResourceValues(flags)
            #endif
            try JSONEncoder().encode(journal).write(to: folder.appendingPathComponent(cache), options: .atomic)
            cacheFailed = false
        } catch {
            cacheFailed = true
        }
    }

    private func saveEdits() {
        persist()
        if !busy { begin(debounce: true) }
    }

    func favorite(_ key: String, media: String) -> Bool {
        enabled && journal.value("favorite", key)?.media == media
    }

    func toggle(_ key: String, media: String) {
        guard enabled else { return }
        let value = favorite(key, media: media) ? nil : SyncValue(media: media)
        if journal.edit("favorite", key, value) { saveEdits() }
    }

    func watched(_ id: String) {
        guard enabled else { return }
        let key = SyncKey.live(id)
        if !blocked.contains(key), journal.edit("history", key, SyncValue(media: "live"), revisit: true) { saveEdits() }
    }

    func beginVideo(_ key: String) {
        playing = key
        blocked.remove(key)
        newVisit = true
    }

    func endVideo() {
        playing = nil
        newVisit = false
    }

    func record(_ key: String, seconds: Double, duration: Double) {
        guard enabled, !blocked.contains(key), seconds.isFinite, (0.001...604_800).contains(duration), seconds > 0
        else { return }
        let completed = duration - seconds <= min(duration * 0.05, 30)
        let point = SyncValue(seconds: completed ? 0 : seconds, duration: duration)
        let edited = journal.edit("playback", key, point)
        let visit = journal.edit("history", key, SyncValue(media: "video"), revisit: newVisit)
        newVisit = false
        if visit || edited { saveEdits() }
    }

    func clearVideos(matching visible: Set<String>) {
        guard enabled else { return }
        // "playback" is shared with music. Only clear a video history row or
        // a fingerprint independently matched against an authorized video.
        let matched = visible.intersection(journal.keys("playback"))
        let keys = matched.union(journal.keys("history", media: "video"))
        for key in keys {
            if playing == key { blocked.insert(key) }
            journal.edit("playback", key, nil)
            journal.edit("history", key, nil)
        }
        if !keys.isEmpty { saveEdits() }
    }

    func acknowledgeNotice() { conflict = false }

    #if CHECKS || SYNC_PORTABLE_TESTS
    func waitForIdle() async { await work?.value }
    #endif
}
