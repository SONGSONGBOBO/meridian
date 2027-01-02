import Foundation

struct FolderMediaPage {
    static let pageSize = 60

    let entries: [Entry]
    let offset: Int
    let total: Int
}

extension Entry {
    var folderPath: String {
        folderParentPath(path)
    }
}

private func folderParentPath(_ path: String) -> String {
    guard let slash = path.lastIndex(of: "/") else { return "" }
    return String(path[..<slash])
}

struct FolderMediaListing: Decodable {
    let path: String
    let entries: [DirectoryPage.File]
    let matched: Int
    let previewIndex: Int?
}

extension Client {
    func folderMedia(path: String, kind: String, around: String? = nil,
                     offset: Int = 0) async throws -> FolderMediaPage {
        let target = try FolderMediaRules.target(path: path, kind: kind, around: around, offset: offset)
        let request = try folderMediaRequest(path: target.path, kind: kind, around: target.around, offset: offset)
        let listing: FolderMediaListing = try await Transport.json(request)
        return try listing.page(path: target.path, kind: kind, around: target.around, offset: offset)
    }

    func folderMediaRequest(path: String, kind: String, around: String? = nil,
                            offset: Int = 0) throws -> URLRequest {
        let target = try FolderMediaRules.target(path: path, kind: kind, around: around, offset: offset)
        var query = [
            "path": target.path,
            "kind": kind,
            "offset": String(offset),
            "limit": String(FolderMediaPage.pageSize)
        ]
        if let around = target.around {
            query["around"] = around
        }
        return try request("media/folder", query)
    }
}

private struct FolderMediaTarget {
    let path: String
    let around: String?
}

private enum FolderMediaRules {
    static let maximumPathBytes = 4096

    static func target(path: String, kind: String, around: String?, offset: Int) throws -> FolderMediaTarget {
        guard (kind == "video" || kind == "audio"),
              offset >= 0 else { throw ClientError.invalid }
        let normalizedPath = try normalize(path, directory: true)
        var normalizedAround: String?
        if let around {
            let value = try normalize(around, directory: false)
            guard folderParentPath(value) == normalizedPath else { throw ClientError.invalid }
            normalizedAround = value
        }
        return FolderMediaTarget(path: normalizedPath, around: normalizedAround)
    }

    static func validFile(_ path: String) -> Bool {
        (try? normalize(path, directory: false)) == path
    }

    private static func normalize(_ raw: String, directory: Bool) throws -> String {
        guard raw.utf8.count <= maximumPathBytes, !raw.contains("\0") else { throw ClientError.invalid }
        if raw == "@locations" || raw == "@locations/" {
            guard directory else { throw ClientError.invalid }
            return "@locations"
        }
        if raw.hasPrefix("@root/") {
            let rest = raw.dropFirst("@root/".count)
            let pieces = rest.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
            let id = pieces.first.map(String.init) ?? ""
            guard !id.isEmpty, id != ".", id != ".." else { throw ClientError.invalid }
            let remainder = pieces.count > 1 ? String(pieces[1]) : ""
            let normalized = try normalizeRelative(remainder)
            return normalized.isEmpty ? "@root/\(id)" : "@root/\(id)/\(normalized)"
        }
        let normalized = try normalizeRelative(raw)
        if !directory && normalized.isEmpty { throw ClientError.invalid }
        let first = normalized.split(separator: "/", maxSplits: 1).first.map(String.init) ?? ""
        if ["@root", "@locations", ".meridian-downloads", ".meridian-uploads"].contains(where: {
            first.caseInsensitiveCompare($0) == .orderedSame
        }) {
            throw ClientError.invalid
        }
        return normalized
    }

    private static func normalizeRelative(_ input: String) throws -> String {
        let raw = input.replacingOccurrences(of: "\\", with: "/")
        guard !raw.hasPrefix("/") else { throw ClientError.invalid }
        var parts = [String]()
        for part in raw.split(separator: "/", omittingEmptySubsequences: false) {
            if part.isEmpty || part == "." { continue }
            guard part != "..", !part.contains(":"),
                  part.unicodeScalars.count <= 255 else { throw ClientError.invalid }
            parts.append(String(part))
        }
        return parts.joined(separator: "/")
    }
}

extension FolderMediaListing {
    func page(path: String, kind: String, around: String?, offset: Int) throws -> FolderMediaPage {
        let target = try FolderMediaRules.target(path: path, kind: kind, around: around, offset: offset)
        guard self.path == target.path, matched >= 0 else { throw ClientError.invalid }

        let pageOffset: Int
        if target.around != nil {
            guard let previewIndex, previewIndex >= 0, previewIndex < matched else {
                throw ClientError.invalid
            }
            pageOffset = previewIndex - previewIndex % FolderMediaPage.pageSize
        } else {
            guard previewIndex == nil, offset <= matched else { throw ClientError.invalid }
            pageOffset = offset
        }

        let remaining = matched - pageOffset
        let expected = min(FolderMediaPage.pageSize, remaining)
        guard entries.count == expected else { throw ClientError.invalid }
        var seen = Set<String>()
        for file in entries {
            guard FolderMediaRules.validFile(file.path),
                  folderParentPath(file.path) == target.path,
                  !file.isDir, file.kind == kind, file.size > 0,
                  seen.insert(file.path).inserted else { throw ClientError.invalid }
        }
        if let around = target.around, let previewIndex {
            let index = previewIndex - pageOffset
            guard entries.indices.contains(index), entries[index].path == around else {
                throw ClientError.invalid
            }
        }

        return FolderMediaPage(entries: entries.map(\.entry), offset: pageOffset, total: matched)
    }
}
