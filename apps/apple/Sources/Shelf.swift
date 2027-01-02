import Foundation
import Observation

struct Checkpoint: Codable {
    let entry: Entry
    let seconds: Double
    let duration: Double

    var fraction: Double { duration > 0 ? min(1, seconds / duration) : 0 }
}

extension Entry {
    var personalKey: String? {
        kind == "video" ? SyncKey.video(path: path, size: size, modifiedAt: modifiedAt) : nil
    }
}

@Observable @MainActor
final class Shelf {
    private struct Records: Codable {
        var favorites: [Entry] = []
        var recent: [Checkpoint] = []
    }
    private let key: String
    private let store: UserDefaults
    private var records: Records
    private var sync: PersonalSync?
    private var visible: [String: Entry] = [:]

    var personal: PersonalSync? { sync?.enabled == true ? sync : nil }

    var favorites: [Entry] {
        if sync?.restoring == true { return records.favorites.filter { $0.personalKey == nil } }
        guard let personal else { return records.favorites }
        let synced = personal.journal.keys("favorite", media: "video").compactMap { visible[$0] }
        return synced + records.favorites.filter { $0.personalKey == nil }
    }

    var recent: [Checkpoint] {
        if sync?.restoring == true { return records.recent.filter { $0.entry.personalKey == nil } }
        guard let personal else { return records.recent }
        let synced = personal.journal.keys("playback").compactMap { visible[$0] }.compactMap(checkpoint)
        return Array(synced.prefix(60)) + records.recent.filter { $0.entry.personalKey == nil }
    }

    init(scope: String, store: UserDefaults = .standard) {
        key = "Meridian.shelf." + scope
        self.store = store
        records = store.data(forKey: key).flatMap { try? JSONDecoder().decode(Records.self, from: $0) } ?? Records()
    }

    func attach(_ personal: PersonalSync) { sync = personal }

    // Resolve opaque keys only from this connection's successful media responses.
    // The personal cache never stores an Entry, title or path.
    func observe(_ entries: [Entry]) {
        guard personal != nil else { return }
        for entry in entries {
            if let key = entry.personalKey, visible[key] != entry { visible[key] = entry }
        }
    }

    func begin(_ entry: Entry) {
        if let personal, let key = entry.personalKey { personal.beginVideo(key) }
    }

    func endPlayback() { sync?.endVideo() }

    func resetMatches() { visible.removeAll() }

    func matchLibrary(_ client: Client) async throws {
        guard let personal else { return }
        let journal = personal.journal
        let unfinished = journal.keys("history", media: "video").filter { (journal.value("playback", $0)?.seconds ?? 0) > 0 }
        let wanted = Set(journal.keys("favorite", media: "video") + unfinished)
        var offset = 0
        while !wanted.isSubset(of: visible.keys) {
            let page = try await client.page(.library, query: "", offset: offset)
            try Task.checkCancellation()
            guard personal.enabled else { return }
            observe(page.entries.filter { $0.personalKey.map(wanted.contains) == true })
            guard let next = page.next, next > offset else { return }
            offset = next
        }
    }

    func saved(_ entry: Entry) -> Bool {
        if sync?.restoring == true, entry.personalKey != nil { return false }
        if let personal, let key = entry.personalKey { return personal.favorite(key, media: "video") }
        return records.favorites.contains { $0.path == entry.path }
    }

    func toggle(_ entry: Entry) {
        if let sync, sync.enabled || sync.restoring, let key = entry.personalKey {
            if let personal {
                observe([entry])
                personal.toggle(key, media: "video")
            }
            return
        }
        if saved(entry) {
            records.favorites.removeAll { $0.path == entry.path }
        } else {
            records.favorites.insert(entry, at: 0)
        }
        persist()
    }

    func checkpoint(_ entry: Entry) -> Checkpoint? {
        if sync?.restoring == true, entry.personalKey != nil { return nil }
        if let personal, let key = entry.personalKey {
            guard let value = personal.journal.value("playback", key),
                  let seconds = value.seconds, let duration = value.duration, seconds > 0, seconds < duration
            else { return nil }
            return Checkpoint(entry: entry, seconds: seconds, duration: duration)
        }
        return records.recent.first { $0.entry.sameVersion(as: entry) }
    }

    func record(_ entry: Entry, seconds: Double, duration: Double) {
        if let sync, sync.enabled || sync.restoring, let key = entry.personalKey {
            if let personal {
                observe([entry])
                personal.record(key, seconds: seconds, duration: duration)
            }
            return
        }
        guard seconds.isFinite, seconds >= 0, duration.isFinite, duration > 0 else { return }
        // Pause, backgrounding and dismissal can report exactly the same time.
        // Avoid notifying all visible cards and re-encoding an unchanged shelf.
        let keep = seconds >= 5 && duration - seconds > min(duration * 0.05, 30)
        if keep {
            if let latest = recent.first, latest.entry == entry,
               latest.seconds == seconds, latest.duration == duration { return }
        } else if !recent.contains(where: { $0.entry.path == entry.path }) {
            return
        }
        records.recent.removeAll { $0.entry.path == entry.path }
        if keep {
            records.recent.insert(Checkpoint(entry: entry, seconds: seconds, duration: duration), at: 0)
            if records.recent.count > 60 { records.recent.removeLast() }
        }
        persist()
    }

    func clearVisibleHistory() {
        guard sync?.restoring != true else { return }
        guard let personal else { clearHistory(); return }
        personal.clearVideos(matching: Set(visible.keys))
        records.recent.removeAll { $0.entry.personalKey == nil }
        persist()
    }

    func clearHistory() {
        guard !recent.isEmpty else { return }
        records.recent = []
        persist()
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(records) { store.set(data, forKey: key) }
    }
}

func clockText(_ value: Double) -> String {
    guard value.isFinite, value > 0, value < 1e10 else { return "0:00" }
    let t = Int(value)
    return t < 3600 ? String(format: "%d:%02d", t / 60, t % 60)
        : String(format: "%d:%02d:%02d", t / 3600, t / 60 % 60, t % 60)
}
