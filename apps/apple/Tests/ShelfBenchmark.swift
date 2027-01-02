import Foundation

extension Checks {
    // Local wall time only. Compare optimized builds on the same machine.
    static func shelfBenchmark() throws {
        let suite = UUID().uuidString
        let store = UserDefaults(suiteName: suite)!
        defer { store.removePersistentDomain(forName: suite) }
        let shelf = Shelf(scope: "bench", store: store)
        for index in 0..<300 {
            let entry = Entry(path: "folder/\(index).mp4", name: "随笔 \(index)",
                              kind: "video", size: 42_000_000, modifiedAt: 1)
            shelf.toggle(entry)
            if index < 60 { shelf.record(entry, seconds: 45, duration: 3000) }
        }
        let playing = shelf.recent[0].entry
        var elapsed = [TimeInterval]()
        for step in 0..<80 {
            let start = ProcessInfo.processInfo.systemUptime
            for _ in 0..<3 {
                shelf.record(playing, seconds: 500 + Double(step), duration: 3000)
            }
            elapsed.append((ProcessInfo.processInfo.systemUptime - start) * 1000)
        }
        elapsed.sort()
        let saved = Shelf(scope: "bench", store: store)
        try check(saved.checkpoint(playing)?.seconds == 579 && saved.recent.count == 60 &&
                  saved.favorites.count == 300, "Lost data while recording progress")
        print(String(format: "80 groups of 3 saves, median %.3f ms, P95 %.3f ms", elapsed[40], elapsed[75]))
    }
}
