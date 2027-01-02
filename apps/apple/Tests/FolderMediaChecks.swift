import Foundation

private func folderFile(_ path: String, kind: String = "video", size: Int64 = 100,
                        isDir: Bool = false) -> [String: Any] {
    [
        "name": (path as NSString).lastPathComponent,
        "path": path,
        "kind": kind,
        "size": size,
        "modifiedAt": 1_000,
        "isDir": isDir
    ]
}

private func folderListing(path: String, matched: Int, previewIndex: Int? = nil,
                           entries: [[String: Any]]) throws -> FolderMediaListing {
    var value: [String: Any] = ["path": path, "matched": matched, "entries": entries]
    if let previewIndex {
        value["previewIndex"] = previewIndex
    }
    let data = try JSONSerialization.data(withJSONObject: value)
    return try JSONDecoder().decode(FolderMediaListing.self, from: data)
}

private func queryValues(_ request: URLRequest) throws -> [String: String] {
    guard let url = request.url,
          let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
          let items = components.queryItems else { throw ClientError.invalid }
    return Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
}

private func expectInvalid(_ reason: String, _ operation: () throws -> Void) throws {
    do {
        try operation()
        try check(false, reason)
    } catch ClientError.invalid {
    }
}

extension Checks {
    static func folderMediaChecks() throws {
        let client = try Client(Login(address: "10.0.0.1", token: "test-access"))

        for (path, parent) in [("movie.mp4", ""),
                               ("中文 + 音乐/曲目 #1.flac", "中文 + 音乐"),
                               ("@root/extra/music/song.mp3", "@root/extra/music")] {
            let entry = Entry(path: path, name: (path as NSString).lastPathComponent,
                              kind: "audio", size: 10, modifiedAt: 1)
            try check(entry.folderPath == parent, "Entry folder path: \(path)")
        }

        let rootRequest = try client.folderMediaRequest(path: "", kind: "video")
        try check(rootRequest.url?.path == "/api/media/folder" &&
                  (rootRequest.httpMethod == nil || rootRequest.httpMethod == "GET") &&
                  rootRequest.value(forHTTPHeaderField: "Authorization") == "Bearer test-access",
                  "Folder media request route and authorization")
        try check(try queryValues(rootRequest) ==
                  ["path": "", "kind": "video", "offset": "0", "limit": "60"],
                  "Root folder media query")

        let directory = "@root/extra/中文 + 音乐"
        let around = directory + "/曲目 125 + 海 #1.mp3"
        let sharedRequest = try client.folderMediaRequest(path: directory, kind: "audio",
                                                           around: around, offset: 120)
        let sharedQuery = try queryValues(sharedRequest)
        try check(sharedQuery["path"] == directory && sharedQuery["kind"] == "audio" &&
                  sharedQuery["around"] == around && sharedQuery["offset"] == "120" &&
                  sharedQuery["limit"] == "60", "Shared-root Unicode query")
        try check(sharedRequest.url?.absoluteString.contains("%2B") == true &&
                  sharedRequest.url?.absoluteString.contains("%23") == true,
                  "Folder media query escaping")
        let normalizedRequest = try client.folderMediaRequest(
            path: "folder\\子 + 目录/", kind: "audio",
            around: "folder\\子 + 目录//曲目 #1.mp3"
        )
        let normalizedQuery = try queryValues(normalizedRequest)
        try check(normalizedQuery["path"] == "folder/子 + 目录" &&
                  normalizedQuery["around"] == "folder/子 + 目录/曲目 #1.mp3",
                  "Folder media path normalization")

        let entries = (120..<180).map {
            folderFile(directory + "/曲目 \($0) + 海 #1.mp3", kind: "audio")
        }
        let listing = try folderListing(path: directory, matched: 240, previewIndex: 125,
                                        entries: entries)
        let page = try listing.page(path: directory, kind: "audio", around: around, offset: 0)
        try check(page.offset == 120 && page.total == 240 && page.entries.count == 60 &&
                  page.entries.first?.path == directory + "/曲目 120 + 海 #1.mp3" &&
                  page.entries.last?.path == directory + "/曲目 179 + 海 #1.mp3",
                  "Anchor page offset and natural order")
        try check(page.entries.firstIndex { $0.path == around } == 5, "Anchor index lookup")

        let tailListing = try folderListing(path: directory, matched: 61,
                                            entries: [folderFile(directory + "/曲目 61.mp3", kind: "audio")])
        let tailPage = try tailListing.page(path: directory, kind: "audio", around: nil, offset: 60)
        try check(tailPage.offset == 60 && tailPage.total == 61 &&
                  tailPage.entries.map(\.path) == [directory + "/曲目 61.mp3"], "Tail page")

        let empty = try folderListing(path: "empty", matched: 0, entries: [])
        try check(try empty.page(path: "empty", kind: "video", around: nil, offset: 0).entries.isEmpty,
                  "Empty folder media page")

        let audio = folderFile("music/a.mp3", kind: "audio")
        let wrongKind = try folderListing(path: "music", matched: 1,
                                          entries: [folderFile("music/a.mp4", kind: "video")])
        try expectInvalid("Old service returned the wrong media kind") {
            _ = try wrongKind.page(path: "music", kind: "audio", around: nil, offset: 0)
        }
        let mixed = try folderListing(path: "music", matched: 2,
                                      entries: [audio, folderFile("music/b.mp4", kind: "video")])
        try expectInvalid("Mixed media kinds accepted") {
            _ = try mixed.page(path: "music", kind: "audio", around: nil, offset: 0)
        }
        let duplicate = try folderListing(path: "music", matched: 2, entries: [audio, audio])
        try expectInvalid("Duplicate entries accepted") {
            _ = try duplicate.page(path: "music", kind: "audio", around: nil, offset: 0)
        }
        let emptyFile = try folderListing(path: "music", matched: 1,
                                          entries: [folderFile("music/a.mp3", kind: "audio", size: 0)])
        try expectInvalid("Empty media entry accepted") {
            _ = try emptyFile.page(path: "music", kind: "audio", around: nil, offset: 0)
        }
        let folder = try folderListing(path: "music", matched: 1,
                                       entries: [folderFile("music/sub", kind: "audio", isDir: true)])
        try expectInvalid("Directory entry accepted as media") {
            _ = try folder.page(path: "music", kind: "audio", around: nil, offset: 0)
        }
        let short = try folderListing(path: "music", matched: 61, entries: [audio])
        try expectInvalid("Short page accepted") {
            _ = try short.page(path: "music", kind: "audio", around: nil, offset: 0)
        }
        let outside = try folderListing(path: "music", matched: 1,
                                        entries: [folderFile("other/a.mp3", kind: "audio")])
        try expectInvalid("Entry outside directory accepted") {
            _ = try outside.page(path: "music", kind: "audio", around: nil, offset: 0)
        }
        let wrongDirectory = try folderListing(path: "other", matched: 1,
                                               entries: [folderFile("other/a.mp3", kind: "audio")])
        try expectInvalid("Wrong listing directory accepted") {
            _ = try wrongDirectory.page(path: "music", kind: "audio", around: nil, offset: 0)
        }

        let ten = (0..<10).map { folderFile("music/a\($0).mp3", kind: "audio") }
        let missingAnchor = try folderListing(path: "music", matched: 10, entries: ten)
        try expectInvalid("Missed around anchor accepted") {
            _ = try missingAnchor.page(path: "music", kind: "audio",
                                       around: "music/missing.mp3", offset: 0)
        }
        let shiftedAnchor = try folderListing(path: "music", matched: 10, previewIndex: 0,
                                              entries: ten)
        try expectInvalid("Mismatched preview index accepted") {
            _ = try shiftedAnchor.page(path: "music", kind: "audio",
                                       around: "music/a1.mp3", offset: 0)
        }
        let previewWithoutAnchor = try folderListing(path: "music", matched: 10, previewIndex: 0,
                                                     entries: ten)
        try expectInvalid("Preview index without around accepted") {
            _ = try previewWithoutAnchor.page(path: "music", kind: "audio", around: nil, offset: 0)
        }
        let badPreview = try folderListing(path: "music", matched: 10, previewIndex: 10,
                                           entries: ten)
        try expectInvalid("Out-of-range preview index accepted") {
            _ = try badPreview.page(path: "music", kind: "audio",
                                    around: "music/a0.mp3", offset: 0)
        }
        let pastEnd = try folderListing(path: "music", matched: 1, entries: [])
        try expectInvalid("Offset beyond total accepted") {
            _ = try pastEnd.page(path: "music", kind: "audio", around: nil, offset: 2)
        }

        let overflowEntries = (0..<8).map { folderFile("many/a\($0).mp4") }
        let overflow = try folderListing(path: "many", matched: Int.max, entries: overflowEntries)
        let boundary = Int.max - 8
        let boundaryPage = try overflow.page(path: "many", kind: "video", around: nil,
                                             offset: boundary)
        try check(boundaryPage.offset == boundary && boundaryPage.total == Int.max &&
                  boundaryPage.entries.count == 8, "Offset boundary")
        let tooMany = try folderListing(path: "many", matched: Int.max,
                                        entries: overflowEntries + [folderFile("many/a8.mp4")])
        try expectInvalid("Offset page overflow not rejected") {
            _ = try tooMany.page(path: "many", kind: "video", around: nil, offset: boundary)
        }

        for kind in ["", "image", "VIDEO"] {
            try expectInvalid("Invalid media kind: \(kind)") {
                _ = try client.folderMediaRequest(path: "", kind: kind)
            }
        }
        for path in ["../x", "/root", "@root", "@root/", "@locations/sub", "a:b"] {
            try expectInvalid("Invalid directory: \(path)") {
                _ = try client.folderMediaRequest(path: path, kind: "video")
            }
        }
        for around in ["", "other/movie.mp4", "music/sub/movie.mp4"] {
            try expectInvalid("Invalid anchor: \(around)") {
                _ = try client.folderMediaRequest(path: "music", kind: "video", around: around)
            }
        }
        try expectInvalid("Negative offset") {
            _ = try client.folderMediaRequest(path: "", kind: "video", offset: -1)
        }
        _ = try client.folderMediaRequest(path: directory, kind: "audio", around: around, offset: 60)

        print("Passed folder media request, validation, pagination and anchor checks")
    }
}
