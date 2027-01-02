import Foundation
import Observation

struct Checkpoint: Codable {
    let entry: Entry
    let seconds: Double
    let duration: Double

    var fraction: Double { duration > 0 ? min(1, seconds / duration) : 0 }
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
    var favorites: [Entry] { records.favorites }
    var recent: [Checkpoint] { records.recent }

    init(scope: String, store: UserDefaults = .standard) {
        key = "Meridian.shelf." + scope
        self.store = store
        records = store.data(forKey: key).flatMap { try? JSONDecoder().decode(Records.self, from: $0) } ?? Records()
    }

    func saved(_ entry: Entry) -> Bool {
        favorites.contains { $0.path == entry.path }
    }

    func toggle(_ entry: Entry) {
        if saved(entry) {
            records.favorites.removeAll { $0.path == entry.path }
        } else {
            records.favorites.insert(entry, at: 0)
        }
        persist()
    }

    func checkpoint(_ entry: Entry) -> Checkpoint? {
        recent.first { $0.entry.sameVersion(as: entry) }
    }

    func record(_ entry: Entry, seconds: Double, duration: Double) {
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
