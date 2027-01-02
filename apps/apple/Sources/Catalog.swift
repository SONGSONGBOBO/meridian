import Foundation
import Observation

struct Entry: Identifiable, Codable, Hashable, Sendable {
    let path: String
    let name: String
    let kind: String
    var size: Int64
    var modifiedAt: Int64
    var poster: Int64?
    var duration: Double?
    var fallbackIndex: Int?

    var id: String { path }
    var isFolder: Bool { kind == "folder" }
    var canPlay: Bool { kind == "video" || kind == "audio" }
    // Preserve catalog titles. Only suppress a redundant extension on a filename.
    var mediaTitle: String {
        guard canPlay, (path as NSString).lastPathComponent == name else { return name }
        let base = (name as NSString).deletingPathExtension
        return base.isEmpty ? name : base
    }
    var hasCover: Bool { kind == "video" || kind == "image" }
    var symbol: String {
        switch kind {
        case "folder": "folder.fill"
        case "image": "photo"
        case "video": "film"
        case "audio": "music.note"
        case "text": "doc.text"
        case "pdf": "doc.richtext"
        case "archive": "archivebox"
        default: "doc"
        }
    }
    var fileSize: String { ByteCountFormatter.string(fromByteCount: size, countStyle: .file) }

    func sameVersion(as other: Entry) -> Bool {
        path == other.path && size == other.size && modifiedAt == other.modifiedAt
    }
}

enum Source: Hashable {
    case library
    case directory(String)

    var searchable: Bool { self != .directory("@locations") }

    var supportsFolderFilter: Bool {
        if case let .directory(path) = self { return path != "@locations" }
        return false
    }
}

enum FolderFilter: String, CaseIterable, Identifiable, Hashable, Sendable {
    case all
    case video
    case audio

    var id: Self { self }

    var title: String {
        switch self {
        case .all: "全部"
        case .video: "视频"
        case .audio: "音乐"
        }
    }

    var symbol: String {
        switch self {
        case .all: "square.grid.2x2"
        case .video: "film"
        case .audio: "music.note"
        }
    }

    var kind: String? { self == .all ? nil : rawValue }
}

struct Page {
    var entries: [Entry]
    var next: Int?
    var truncated = false
}

struct LibraryPage: Decodable {
    struct Record: Decodable {
        struct File: Decodable {
            let fileRel: String
            let fileName: String
            let exists: Bool
            let size: Int64?
            let modifiedAt: Int64?
        }
        let id: Int64
        let title: String
        let durationSecs: Double?
        let thumbnailUrl: String?
        let fileModifiedAt: Int64?
        let localFiles: [File]
    }
    let items: [Record]
    let total: Int

    func page(offset: Int) -> Page {
        var entries = [Entry]()
        for item in items {
            let files = item.localFiles.filter { $0.exists && ($0.size ?? 0) > 0 }
            for file in files {
                let useTitle = files.count == 1 && !item.title.isEmpty
                entries.append(Entry(path: file.fileRel, name: useTitle ? item.title : file.fileName,
                                     kind: "video", size: file.size ?? 0,
                                     modifiedAt: file.modifiedAt ?? item.fileModifiedAt ?? 0,
                                     poster: item.id > 0 && item.thumbnailUrl?.isEmpty == false ? item.id : nil,
                                     duration: item.durationSecs))
            }
        }
        // One archive row may have several playable files. The cursor counts rows.
        let end = offset + items.count
        return Page(entries: entries, next: !items.isEmpty && end < total ? end : nil)
    }
}

struct DirectoryPage: Decodable {
    struct File: Decodable {
        let name: String
        let path: String
        let kind: String
        let size: Int64
        let modifiedAt: Int64
        let isDir: Bool

        var entry: Entry {
            Entry(path: path, name: name, kind: isDir ? "folder" : kind, size: size, modifiedAt: modifiedAt)
        }
    }
    let entries: [File]?
    let items: [File]?
    let matched: Int?
    let total: Int
    let truncated: Bool?
}

extension Client {
    func page(_ source: Source, query: String, offset: Int, refresh: Bool = false) async throws -> Page {
        switch source {
        case .library:
            let result: LibraryPage = try await Transport.json(request("library", [
                "playableOnly": "true", "category": "video", "q": query,
                "limit": "24", "offset": String(offset)
            ]))
            return result.page(offset: offset)

        case .directory(let path):
            let search = !query.isEmpty && source.searchable
            var params = ["path": path, "limit": search ? "120" : "60"]
            if search { params["q"] = query } else { params["offset"] = String(offset) }
            if refresh { params["refresh"] = "true" }
            let result: DirectoryPage = try await Transport.json(request(search ? "files/search" : "files", params))
            guard let files = search ? result.items : result.entries else { throw ClientError.invalid }
            let end = offset + files.count
            let more = !search && !files.isEmpty && end < (result.matched ?? result.total)
            return Page(entries: files.map(\.entry), next: more ? end : nil, truncated: result.truncated == true)
        }
    }
}

// The split view and tab view have different SwiftUI identities. Keep browser
// state with the connection's active navigation paths, not the transient views.
@MainActor
final class BrowsingHistory {
    private var pages: [Source: Catalog] = [:]

    func page(_ source: Source) -> Catalog {
        if let page = pages[source] { return page }
        let page = Catalog(source: source)
        pages[source] = page
        return page
    }

    func retain(folders: Set<String>) {
        pages = pages.filter { source, _ in
            if case let .directory(path) = source { return path == "@locations" || folders.contains(path) }
            return true
        }
    }
}

@MainActor @Observable
final class Catalog {
    let source: Source
    var search = ""
    var filter = FolderFilter.all
    var query: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }
    private(set) var loadedQuery: String?
    private(set) var loadedFilter: FolderFilter?
    private(set) var revision = 0
    @ObservationIgnored private var handledRevision = 0
    private(set) var entries: [Entry] = []
    private(set) var next: Int?
    private(set) var loading = false
    private(set) var failure: String?
    private(set) var truncated = false
    @ObservationIgnored private var seen = Set<String>()
    @ObservationIgnored private var generation = 0

    init(source: Source) { self.source = source }

    func refresh() {
        loadedQuery = nil
        loadedFilter = nil
        revision += 1
    }

    func show(client: Client) async {
        let activeFilter = effectiveFilter(for: query)
        guard loadedQuery != query || loadedFilter != activeFilter, !Task.isCancelled else { return }
        let manual = handledRevision != revision
        handledRevision = revision
        await load(client: client, query: query, filter: activeFilter, refresh: manual)
    }

    func load(client: Client, query: String, offset: Int = 0, refresh: Bool = false) async {
        let activeFilter = effectiveFilter(for: query)
        if offset != 0 && (loading || offset != next || loadedQuery != query || loadedFilter != activeFilter) {
            return
        }
        await load(client: client, query: query, filter: activeFilter, offset: offset, refresh: refresh)
    }

    private func effectiveFilter(for query: String) -> FolderFilter {
        source.supportsFolderFilter && query.isEmpty ? filter : .all
    }

    private func load(client: Client, query: String, filter: FolderFilter, offset: Int = 0,
                      refresh: Bool = false) async {
        generation += 1
        let current = generation
        loading = true
        failure = nil
        if offset == 0 {
            loadedQuery = nil
            loadedFilter = nil
            seen.removeAll(keepingCapacity: true)
            entries.removeAll(keepingCapacity: true)
            next = nil
            truncated = false
        }
        defer { if current == generation { loading = false } }
        do {
            let result: Page
            if case let .directory(path) = source, let kind = filter.kind {
                let media = try await client.folderMedia(path: path, kind: kind, offset: offset)
                let remaining = media.total - media.offset
                let following = remaining > FolderMediaPage.pageSize
                    ? media.offset + FolderMediaPage.pageSize : nil
                result = Page(entries: media.entries, next: following)
            } else {
                if offset == 0 && !query.isEmpty && !refresh {
                    try await Task.sleep(for: .milliseconds(330))
                }
                result = try await client.page(source, query: query, offset: offset, refresh: refresh)
            }
            guard current == generation, !Task.isCancelled else { return }
            var page = result.entries.filter { seen.insert($0.path).inserted }
            // Keep the illustration with the item through navigation and favorites.
            for index in page.indices where page[index].kind == "video" {
                page[index].fallbackIndex = entries.count + index
            }
            entries.append(contentsOf: page)
            loadedQuery = query
            loadedFilter = filter
            next = result.next
            truncated = result.truncated
        } catch {
            if current == generation && !Task.isCancelled { failure = message(for: error) }
        }
    }
}
