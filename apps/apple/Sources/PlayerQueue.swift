import Foundation
import Observation

typealias PlaybackQueueLoader = @MainActor (
    _ path: String, _ kind: String, _ around: String?, _ offset: Int
) async throws -> FolderMediaPage

struct PlaybackQueueTarget: Equatable {
    let entry: Entry
    let index: Int
}

struct PlaybackGeneration: Equatable {
    private(set) var value: UInt64 = 0

    @discardableResult
    mutating func next() -> UInt64 {
        value &+= 1
        return value
    }

    mutating func invalidate() {
        value &+= 1
    }

    func accepts(_ token: UInt64) -> Bool {
        token == value
    }
}

enum PlaybackAdvance {
    static func nextIndex(current: Int?, total: Int, enabled: Bool) -> Int? {
        guard enabled, let current, current >= 0, total > 1, current < total - 1 else { return nil }
        return current + 1
    }
}

enum PlayerSeek {
    static func destination(current: Double, delta: Double, duration: Double) -> Double? {
        guard current.isFinite, delta.isFinite else { return nil }
        let raw = current + delta
        guard raw.isFinite else { return nil }
        let upper = duration.isFinite ? max(0, duration) : max(max(0, current), raw)
        return min(max(0, raw), upper)
    }
}

@MainActor @Observable
final class PlaybackQueue {
    private static let cachedPageLimit = 3

    let folderPath: String
    let kind: String
    let anchor: Entry
    private(set) var pages: [Int: [Entry]] = [:]
    private(set) var total = 0
    private(set) var visibleOffset = 0
    private(set) var currentIndex: Int?
    private(set) var currentEntry: Entry
    private(set) var initialLoading = false
    private(set) var initialFailure: String?
    private(set) var loadedInitial = false
    private(set) var pageLoading = false
    private(set) var pageFailure: String?
    var autoContinue = true

    @ObservationIgnored private let load: PlaybackQueueLoader
    @ObservationIgnored private var initialGeneration = 0
    @ObservationIgnored private var viewGeneration = 0

    init(folderPath: String, kind: String, anchor: Entry,
         loader: @escaping PlaybackQueueLoader) {
        self.folderPath = folderPath
        self.kind = kind
        self.anchor = anchor
        self.currentEntry = anchor
        self.load = loader
    }

    var visibleEntries: [Entry] { pages[visibleOffset] ?? [] }
    var currentNumber: Int? { currentIndex.map { Self.saturatedAdd($0, 1) } }
    var canPrevious: Bool {
        guard let currentIndex else { return false }
        return currentIndex > 0
    }
    var canNext: Bool {
        guard let currentIndex, currentIndex >= 0, total > 1 else { return false }
        return currentIndex < total - 1
    }
    var hasPreviousPage: Bool { visibleOffset > 0 }
    var hasNextPage: Bool {
        guard total > 0, visibleOffset >= 0, visibleOffset < total else { return false }
        return total - visibleOffset > FolderMediaPage.pageSize
    }
    var pageCount: Int {
        guard total > 0 else { return 0 }
        return total / FolderMediaPage.pageSize + (total % FolderMediaPage.pageSize == 0 ? 0 : 1)
    }
    var visiblePageNumber: Int { visibleOffset / FolderMediaPage.pageSize + 1 }
    var visibleRange: ClosedRange<Int>? {
        if !visibleEntries.isEmpty {
            let start = Self.saturatedAdd(visibleOffset, 1)
            let end = Self.saturatedAdd(visibleOffset, visibleEntries.count)
            return start <= end ? start...end : nil
        }
        guard total > 0, visibleOffset < total else { return nil }
        let remaining = total - visibleOffset
        let count = min(remaining, FolderMediaPage.pageSize)
        let start = Self.saturatedAdd(visibleOffset, 1)
        let end = Self.saturatedAdd(visibleOffset, count)
        return start <= end ? start...end : nil
    }

    static func pageOffset(for index: Int) -> Int {
        max(0, index) / FolderMediaPage.pageSize * FolderMediaPage.pageSize
    }

    func normalizedPageOffset(_ offset: Int) -> Int {
        let aligned = max(0, offset) / FolderMediaPage.pageSize * FolderMediaPage.pageSize
        guard total > 0 else { return aligned }
        if aligned >= total { return Self.pageOffset(for: total - 1) }
        return aligned
    }

    func loadAroundCurrent() async {
        if initialLoading { return }
        if loadedInitial { return }
        initialGeneration &+= 1
        let token = initialGeneration
        initialLoading = true
        initialFailure = nil
        do {
            let page = try await load(folderPath, kind, anchor.path, 0)
            guard token == initialGeneration else { return }
            if Task.isCancelled {
                initialLoading = false
                return
            }
            installInitial(page)
            initialLoading = false
        } catch {
            guard token == initialGeneration else { return }
            initialLoading = false
            if !Task.isCancelled { initialFailure = Self.message(for: error) }
        }
    }

    func retryInitial() async {
        await loadAroundCurrent()
    }

    func showPage(at offset: Int) async {
        let previousOffset = visibleOffset
        let target = normalizedPageOffset(offset)
        visibleOffset = target
        viewGeneration &+= 1
        let token = viewGeneration
        pageFailure = nil
        prunePages()
        if pages[target] != nil {
            pageLoading = false
            return
        }
        pageLoading = true
        do {
            let page = try await load(folderPath, kind, nil, target)
            guard token == viewGeneration else { return }
            if Task.isCancelled {
                pageLoading = false
                visibleOffset = previousOffset
                return
            }
            installPage(page)
            visibleOffset = max(0, page.offset)
            pageLoading = false
            pageFailure = nil
            prunePages()
        } catch {
            guard token == viewGeneration else { return }
            pageLoading = false
            if Task.isCancelled {
                visibleOffset = previousOffset
            } else {
                pageFailure = Self.message(for: error)
            }
        }
    }

    func retryVisiblePage() async {
        pageFailure = nil
        await showPage(at: visibleOffset)
    }

    func previousPage() async {
        guard hasPreviousPage else { return }
        await showPage(at: visibleOffset - FolderMediaPage.pageSize)
    }

    func nextPage() async {
        guard hasNextPage else { return }
        await showPage(at: visibleOffset + FolderMediaPage.pageSize)
    }

    func cachedTarget(at index: Int) -> PlaybackQueueTarget? {
        guard index >= 0, index < total else { return nil }
        let offset = Self.pageOffset(for: index)
        guard let entries = pages[offset] else { return nil }
        let local = index - offset
        guard entries.indices.contains(local) else { return nil }
        return PlaybackQueueTarget(entry: entries[local], index: index)
    }

    func target(at index: Int) async -> PlaybackQueueTarget? {
        guard total > 0, index >= 0, index < total else { return nil }
        if let cached = cachedTarget(at: index) { return cached }
        await showPage(at: Self.pageOffset(for: index))
        return cachedTarget(at: index)
    }

    func cachedNeighbor(step: Int) -> PlaybackQueueTarget? {
        guard let currentIndex else { return nil }
        let (wanted, overflow) = currentIndex.addingReportingOverflow(step)
        guard !overflow else { return nil }
        return cachedTarget(at: wanted)
    }

    func neighbor(step: Int) async -> PlaybackQueueTarget? {
        guard let currentIndex else { return nil }
        let (wanted, overflow) = currentIndex.addingReportingOverflow(step)
        guard !overflow else { return nil }
        return await target(at: wanted)
    }

    func nextDistinctTarget(from index: Int, excluding path: String) async -> PlaybackQueueTarget? {
        guard total > 0, index >= 0, index < total else { return nil }
        var candidate = index
        while candidate < total {
            guard let target = await target(at: candidate) else { return nil }
            if target.entry.path != path { return target }
            guard candidate < Int.max else { return nil }
            candidate += 1
        }
        return nil
    }

    func adopt(_ target: PlaybackQueueTarget) {
        currentIndex = target.index
        currentEntry = target.entry
        visibleOffset = Self.pageOffset(for: target.index)
        viewGeneration &+= 1
        pageLoading = false
        pageFailure = nil
        prunePages()
    }

    func focusCurrentPage() {
        viewGeneration &+= 1
        pageLoading = false
        pageFailure = nil
        if let currentIndex {
            visibleOffset = Self.pageOffset(for: currentIndex)
        }
        prunePages()
    }

    private func installInitial(_ page: FolderMediaPage) {
        let entries = Array(page.entries)
        let offset = max(0, page.offset)
        pages[offset] = entries
        total = max(page.total, Self.saturatedAdd(offset, entries.count))
        visibleOffset = offset
        currentIndex = entries.firstIndex(where: { $0.path == anchor.path }).map {
            Self.saturatedAdd(offset, $0)
        }
        currentEntry = anchor
        loadedInitial = true
        initialFailure = nil
        pageFailure = nil
        pageLoading = false
        prunePages()
    }

    private func installPage(_ page: FolderMediaPage) {
        let entries = Array(page.entries)
        let offset = max(0, page.offset)
        pages[offset] = entries
        total = max(page.total, Self.saturatedAdd(offset, entries.count))
        prunePages()
    }

    private func prunePages() {
        var keep: [Int] = []
        func remember(_ offset: Int?) {
            guard let offset, pages[offset] != nil, !keep.contains(offset) else { return }
            keep.append(offset)
        }
        if let currentIndex { remember(Self.pageOffset(for: currentIndex)) }
        remember(visibleOffset)
        if visibleOffset >= FolderMediaPage.pageSize {
            remember(visibleOffset - FolderMediaPage.pageSize)
        }
        if hasNextPage {
            remember(visibleOffset + FolderMediaPage.pageSize)
        }
        let allowed = Set(keep.prefix(Self.cachedPageLimit))
        pages = pages.filter { allowed.contains($0.key) }
    }

    private static func saturatedAdd(_ lhs: Int, _ rhs: Int) -> Int {
        let (sum, overflow) = lhs.addingReportingOverflow(rhs)
        return overflow ? Int.max : sum
    }

    private static func message(for error: Error) -> String {
        if let network = error as? URLError {
            return network.code == .timedOut ? "读取目录队列超时。" : "无法读取目录队列。"
        }
        if let localized = error as? LocalizedError,
           let text = localized.errorDescription, !text.isEmpty {
            return text
        }
        let text = error.localizedDescription
        return text.isEmpty ? "无法读取目录队列。" : text
    }
}
