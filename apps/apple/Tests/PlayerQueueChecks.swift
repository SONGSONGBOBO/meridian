import Foundation

private struct QueueFailure: LocalizedError {
    var errorDescription: String? { "queue unavailable" }
}

@MainActor
private final class MockFolderLoader {
    let entries: [Entry]
    var failingInitial = false
    var failingOffsets = Set<Int>()
    var requests: [Int] = []
    var aroundRequests: [String] = []

    init(_ entries: [Entry]) {
        self.entries = entries
    }

    func load(path: String, kind: String, around: String?, offset: Int) async throws -> FolderMediaPage {
        if let around {
            aroundRequests.append(around)
            if failingInitial { throw QueueFailure() }
            guard let index = entries.firstIndex(where: { $0.path == around }) else { throw QueueFailure() }
            return page(at: PlaybackQueue.pageOffset(for: index))
        }
        requests.append(offset)
        if failingOffsets.contains(offset) { throw QueueFailure() }
        return page(at: offset)
    }

    func page(at offset: Int) -> FolderMediaPage {
        let start = min(max(0, offset), entries.count)
        let end = min(entries.count, start + FolderMediaPage.pageSize)
        return FolderMediaPage(entries: Array(entries[start..<end]), offset: start, total: entries.count)
    }
}

@MainActor
private final class ControlledFolderLoader {
    let entries: [Entry]
    var requests: [Int] = []
    private var pending: [Int: [CheckedContinuation<FolderMediaPage, Error>]] = [:]

    init(_ entries: [Entry]) {
        self.entries = entries
    }

    func load(path: String, kind: String, around: String?, offset: Int) async throws -> FolderMediaPage {
        if let around {
            guard let index = entries.firstIndex(where: { $0.path == around }) else { throw QueueFailure() }
            return page(at: PlaybackQueue.pageOffset(for: index))
        }
        requests.append(offset)
        return try await withCheckedThrowingContinuation { continuation in
            pending[offset, default: []].append(continuation)
        }
    }

    func page(at offset: Int) -> FolderMediaPage {
        let start = min(max(0, offset), entries.count)
        let end = min(entries.count, start + FolderMediaPage.pageSize)
        return FolderMediaPage(entries: Array(entries[start..<end]), offset: start, total: entries.count)
    }

    func complete(_ offset: Int) {
        let waiters = pending.removeValue(forKey: offset) ?? []
        let result = page(at: offset)
        for waiter in waiters { waiter.resume(returning: result) }
    }
}

enum PlayerQueueChecks {
    @MainActor
    static func run() async throws {
        try await pagingAndAutomaticAdvance()
        try await pageBrowsingAndFailures()
        try await cacheBoundsAndLargeTotals()
        try await stalePageTasks()
        try await missingAnchor()
        try generationAndSeek()
        print("Passed player queue pagination, auto-continue, failure isolation and generation checks")
    }

    @MainActor
    private static func pagingAndAutomaticAdvance() async throws {
        let entries = makeEntries(count: 135)
        let anchor = entries[59]
        let loader = MockFolderLoader(entries)
        let queue = PlaybackQueue(folderPath: "movies", kind: "video", anchor: anchor) { path, kind, around, offset in
            try await loader.load(path: path, kind: kind, around: around, offset: offset)
        }

        try check(queue.autoContinue, "Auto-continue must default on")
        try check(!queue.loadedInitial && queue.currentIndex == nil, "Queue must load independently")
        await queue.loadAroundCurrent()
        try check(queue.loadedInitial && queue.initialFailure == nil, "Initial around load failed")
        try check(loader.aroundRequests == [anchor.path], "Initial load did not anchor at current file")
        try check(queue.total == 135 && queue.visibleOffset == 0, "Around page total or offset")
        try check(queue.visibleEntries.count == 60, "First page must contain 60 items")
        try check(queue.currentIndex == 59 && queue.currentNumber == 60, "Current file position")
        try check(queue.canNext && queue.canPrevious, "Boundary state at item 60")
        try check(queue.hasNextPage && !queue.hasPreviousPage, "Page boundary state")
        try check(queue.pageCount == 3 && queue.visiblePageNumber == 1, "Page numbering")

        let next = try require(await queue.neighbor(step: 1), "Item 61 must be reachable across pages")
        try check(next.index == 60 && next.entry.path == entries[60].path, "Wrong cross-page next item")
        try check(queue.visibleOffset == 60 && queue.visibleEntries.count == 60, "Second page load")
        try check(queue.pages[0]?.count == 60, "First page should remain cached")
        try check(queue.currentIndex == 59, "Position changes only when target is adopted")
        queue.adopt(next)
        try check(queue.currentIndex == 60 && queue.currentNumber == 61, "Adopted item 61 position")
        try check(queue.canPrevious && queue.canNext, "Middle item navigation")

        let tail = try require(await queue.target(at: 134), "Tail page item")
        try check(tail.index == 134 && queue.visibleOffset == 120, "Tail page offset")
        try check(queue.visibleEntries.count == 15, "Tail page entry count")
        queue.adopt(tail)
        try check(!queue.canNext && queue.canPrevious, "Last item navigation state")
        try check(await queue.neighbor(step: 1) == nil, "Queue must not wrap at the end")
        try check(PlaybackAdvance.nextIndex(current: 59, total: 135, enabled: true) == 60,
                  "Auto-continue did not advance sequentially")
        try check(PlaybackAdvance.nextIndex(current: 134, total: 135, enabled: true) == nil,
                  "Auto-continue must stop at the last item")
        try check(PlaybackAdvance.nextIndex(current: 59, total: 135, enabled: false) == nil,
                  "Auto-continue must honor disabled toggle")
        try check(PlaybackAdvance.nextIndex(current: nil, total: 135, enabled: true) == nil,
                  "Auto-continue must stop when anchor is not in queue")
        queue.autoContinue = false
        try check(!queue.autoContinue, "Auto-continue toggle")

        await queue.showPage(at: 60)
        await queue.showPage(at: 999)
        try check(queue.visibleOffset == 120, "Cached last page should be reused")
        try check(loader.requests == [60, 120], "Cached pages should not be refetched")
    }

    @MainActor
    private static func pageBrowsingAndFailures() async throws {
        let entries = makeEntries(count: 90)
        let anchor = entries[2]
        let loader = MockFolderLoader(entries)
        let queue = PlaybackQueue(folderPath: "movies", kind: "video", anchor: anchor) { path, kind, around, offset in
            try await loader.load(path: path, kind: kind, around: around, offset: offset)
        }

        loader.failingInitial = true
        await queue.loadAroundCurrent()
        try check(queue.initialFailure != nil, "Queue failure was not reported")
        try check(!queue.loadedInitial && queue.pages.isEmpty && queue.total == 0,
                  "Failed queue should not fabricate entries")
        try check(queue.anchor.path == anchor.path && queue.currentEntry.path == anchor.path,
                  "Queue failure must preserve anchor")
        try check(!queue.canPrevious && !queue.canNext, "Navigation must stay disabled after failure")

        loader.failingInitial = false
        await queue.retryInitial()
        try check(queue.loadedInitial && queue.initialFailure == nil, "Queue retry did not recover")
        try check(queue.currentIndex == 2 && queue.currentNumber == 3, "Anchor position after retry")

        let boundary = try require(await queue.target(at: 59), "Last item of first page")
        queue.adopt(boundary)
        try check(queue.visibleOffset == 0 && queue.currentIndex == 59,
                  "Adopting an item must focus its page")
        loader.failingOffsets = [60]
        let blocked = await queue.neighbor(step: 1)
        try check(blocked == nil, "Failed page must not yield a target")
        try check(queue.pageFailure != nil, "Failed page must expose a retryable error")
        try check(queue.currentIndex == 59 && queue.pages[0]?.count == 60,
                  "Page failure must preserve current item and cached page")

        loader.failingOffsets = []
        await queue.retryVisiblePage()
        try check(queue.pageFailure == nil && queue.visibleOffset == 60, "Visible page retry did not recover")
        try check(queue.visibleEntries.count == 30, "Recovered tail page count")

        queue.focusCurrentPage()
        await queue.previousPage()
        try check(queue.visibleOffset == 0 && queue.visibleEntries.count == 60, "Previous page")
        await queue.nextPage()
        try check(queue.currentIndex == 59, "Page browsing must not switch the playing item")
        try check(queue.visibleOffset == 60 && queue.visibleEntries.count == 30, "Next page")
        await queue.nextPage()
        try check(queue.visibleOffset == 60, "Next page must not pass the tail")
        queue.focusCurrentPage()
        try check(queue.visibleOffset == 0 && queue.currentIndex == 59,
                  "Returning to current must restore the playing page")
        await queue.nextPage()
        try check(queue.visibleOffset == 60 && queue.currentIndex == 59,
                  "Page browsing must leave the playing item selected")

        let picked = try require(await queue.target(at: 75), "Arbitrary page selection")
        queue.adopt(picked)
        try check(queue.currentNumber == 76 && picked.entry.path == entries[75].path, "Selected item position")
        try check(queue.visibleOffset == 60, "Adopted item page")

        let shifted = makeEntries(count: 125)
        let shiftedQueue = PlaybackQueue(folderPath: "movies", kind: "video", anchor: shifted[59]) {
            _, _, around, offset in
            if around != nil {
                return FolderMediaPage(entries: Array(shifted[0..<60]), offset: 0, total: shifted.count)
            }
            var page = Array(shifted[60..<120])
            page[0] = shifted[59]
            return FolderMediaPage(entries: page, offset: offset, total: shifted.count)
        }
        await shiftedQueue.loadAroundCurrent()
        shiftedQueue.adopt(PlaybackQueueTarget(entry: shifted[59], index: 59))
        let afterShift = try require(
            await shiftedQueue.nextDistinctTarget(from: 60, excluding: shifted[59].path),
            "Automatic advance must skip a repeated current item"
        )
        try check(afterShift.index == 61 && afterShift.entry.path == shifted[61].path,
                  "Directory shift repeated the current item across a page boundary")
    }

    @MainActor
    private static func cacheBoundsAndLargeTotals() async throws {
        let entries = makeEntries(count: 365)
        let loader = MockFolderLoader(entries)
        let queue = PlaybackQueue(folderPath: "movies", kind: "video", anchor: entries[0]) {
            path, kind, around, offset in
            try await loader.load(path: path, kind: kind, around: around, offset: offset)
        }
        await queue.loadAroundCurrent()
        for expected in [60, 120, 180, 240, 300, 360] {
            await queue.nextPage()
            try check(queue.visibleOffset == expected, "Unexpected browsed page offset")
            try check(queue.pages.count <= 3, "Page cache must stay bounded")
            try check(queue.pages[0] != nil, "Playing page must stay cached while browsing")
        }
        try check(queue.pages[360] != nil && queue.pages[300] != nil && queue.pages[60] == nil,
                  "Old browse pages were not evicted")
        queue.focusCurrentPage()
        try check(queue.visibleOffset == 0 && queue.pages.count == 1 && queue.pages[0] != nil,
                  "Closing to current must keep the playing page")

        let anchor = Entry(path: "huge/x.mp4", name: "x.mp4", kind: "video",
                           size: 10, modifiedAt: 1)
        let huge = PlaybackQueue(folderPath: "huge", kind: "video", anchor: anchor) {
            _, _, _, _ in FolderMediaPage(entries: [], offset: 0, total: Int.max)
        }
        await huge.loadAroundCurrent()
        let expectedPages = Int.max / FolderMediaPage.pageSize
            + (Int.max % FolderMediaPage.pageSize == 0 ? 0 : 1)
        try check(huge.total == Int.max && huge.pageCount == expectedPages,
                  "Large total page count overflowed")
        try check(huge.hasNextPage && huge.visibleRange == 1...FolderMediaPage.pageSize,
                  "Large total page range")
        let farOffset = huge.normalizedPageOffset(Int.max)
        try check(farOffset >= 0 && farOffset % FolderMediaPage.pageSize == 0,
                  "Large offset normalization overflowed")
        try check(PlaybackQueue.pageOffset(for: Int.max)
                    == Int.max / FolderMediaPage.pageSize * FolderMediaPage.pageSize,
                  "Page offset calculation overflowed")
    }

    @MainActor
    private static func stalePageTasks() async throws {
        let entries = makeEntries(count: 185)
        let loader = ControlledFolderLoader(entries)
        let queue = PlaybackQueue(folderPath: "movies", kind: "video", anchor: entries[59]) {
            path, kind, around, offset in
            try await loader.load(path: path, kind: kind, around: around, offset: offset)
        }
        await queue.loadAroundCurrent()
        try check(queue.currentIndex == 59 && queue.visibleOffset == 0, "Controlled initial page")

        let first = Task { @MainActor in await queue.showPage(at: 60) }
        try await waitUntil { loader.requests.contains(60) }
        let second = Task { @MainActor in await queue.showPage(at: 120) }
        try await waitUntil { loader.requests.contains(120) }
        loader.complete(120)
        await second.value
        try check(queue.visibleOffset == 120 && queue.visibleEntries.first?.path == entries[120].path,
                  "Latest page request did not win")
        try check(!queue.pageLoading && queue.pageFailure == nil, "Latest page did not settle")

        loader.complete(60)
        await first.value
        try check(queue.visibleOffset == 120 && queue.visibleEntries.first?.path == entries[120].path,
                  "Stale page task replaced the latest page")
        try check(queue.pages[60] == nil && queue.pages[120]?.count == 60,
                  "Stale page task installed outdated entries")

        let cancelled = Task { @MainActor in await queue.showPage(at: 60) }
        try await waitUntil { loader.requests.filter { $0 == 60 }.count == 2 }
        cancelled.cancel()
        loader.complete(60)
        await cancelled.value
        try check(queue.visibleOffset == 120 && queue.pages[60] == nil,
                  "Cancelled page task installed entries or changed the page")
        try check(!queue.pageLoading && queue.pageFailure == nil,
                  "Cancelled page task left loading active")
    }

    @MainActor
    private static func missingAnchor() async throws {
        let other = makeEntries(count: 1)[0]
        let anchor = Entry(path: "movies/missing.mp4", name: "missing.mp4", kind: "video",
                           size: 10, modifiedAt: 1)
        let queue = PlaybackQueue(folderPath: "movies", kind: "video", anchor: anchor) {
            _, _, _, _ in FolderMediaPage(entries: [other], offset: 0, total: 1)
        }
        await queue.loadAroundCurrent()
        try check(queue.loadedInitial && queue.currentIndex == nil,
                  "Missing anchor should leave the position unset")
        try check(!queue.canPrevious && !queue.canNext, "Missing anchor should disable stepping")
        let only = try require(await queue.target(at: 0), "Selectable queue item")
        queue.adopt(only)
        try check(queue.currentIndex == 0 && queue.currentNumber == 1,
                  "Selecting a queue item should establish its position")
        try check(!queue.canPrevious && !queue.canNext, "Single item should have no neighbors")
    }

    private static func generationAndSeek() throws {
        var generation = PlaybackGeneration()
        let first = generation.next()
        try check(generation.accepts(first), "Current session token should be accepted")
        let second = generation.next()
        try check(!generation.accepts(first) && generation.accepts(second),
                  "New switch must invalidate older task token")
        generation.invalidate()
        try check(!generation.accepts(second), "Exit must invalidate in-flight task token")

        try check(PlayerSeek.destination(current: 30, delta: 10, duration: 100) == 40, "Forward 10 seconds")
        try check(PlayerSeek.destination(current: 30, delta: -10, duration: 100) == 20, "Backward 10 seconds")
        try check(PlayerSeek.destination(current: 30, delta: 60, duration: 100) == 90, "Forward 60 seconds")
        try check(PlayerSeek.destination(current: 30, delta: -60, duration: 100) == 0, "Backward 60 seconds")
        try check(PlayerSeek.destination(current: 95, delta: 10, duration: 100) == 100, "Clamp forward")
        try check(PlayerSeek.destination(current: 2, delta: -10, duration: 100) == 0, "Clamp backward")
        try check(PlayerSeek.destination(current: .nan, delta: 10, duration: 100) == nil, "Reject NaN position")
        try check(PlayerSeek.destination(current: 50, delta: .infinity, duration: 100) == nil,
                  "Reject infinite delta")
        try check(PlayerSeek.destination(current: 50, delta: 60, duration: .nan) == 110,
                  "Unknown duration should allow forward jump")
        try check(PlayerSeek.destination(current: 50, delta: -60, duration: .infinity) == 0,
                  "Unknown duration should clamp backward at zero")
    }

    private static func makeEntries(count: Int, folder: String = "movies") -> [Entry] {
        (0..<count).map { index in
            let name = String(format: "%03d.mp4", index)
            return Entry(path: "\(folder)/\(name)", name: name, kind: "video",
                         size: 1024, modifiedAt: 1)
        }
    }

    private static func require<T>(_ value: T?, _ reason: String) throws -> T {
        guard let value else {
            try check(false, reason)
            throw QueueFailure()
        }
        return value
    }

    @MainActor
    private static func waitUntil(_ predicate: @MainActor () -> Bool) async throws {
        for _ in 0..<10_000 {
            if predicate() { return }
            await Task.yield()
        }
        throw QueueFailure()
    }
}
