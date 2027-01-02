import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

struct LiveBookmark: Codable, Sendable, Identifiable, Equatable {
    enum Kind: String, Codable, CaseIterable {
        case direct = "直播地址"
        case subscription = "订阅链接"
    }

    let id: UUID
    let name: String
    let kind: Kind
    let address: String

    init(name: String, kind: Kind, address: String, id: UUID = UUID()) throws {
        guard let url = LiveURL.external(address) else { throw LiveIssue.address }
        self.id = id
        self.name = LiveURL.displayName(name, fallback: kind.rawValue)
        self.kind = kind
        self.address = url.absoluteString
    }

    var channel: LiveChannel? {
        guard kind == .direct, let url = LiveURL.external(address) else { return nil }
        let line = LivePlaylist.line(url: url, ordinal: 1)
        return LiveChannel(id: id.uuidString, name: name, number: 1, group: "直连", tvgId: "", logo: nil, lines: [line])
    }

    // Saved inputs are newest first. Number direct channels in the order in
    // which they were added, using the bookmark ID for stable favorites.
    static func lineup(in inputs: [Self]) -> [LiveChannel] {
        inputs.reversed().compactMap(\.channel).enumerated().map { offset, row in
            LiveChannel(id: row.id, name: row.name, number: offset + 1, group: row.group,
                        tvgId: "", logo: nil, lines: row.lines)
        }
    }

    func request() throws -> URLRequest {
        guard kind == .subscription, let url = LiveURL.external(address) else { throw LiveIssue.address }
        // Never derive a subscription request from the authenticated Client.
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpShouldHandleCookies = false
        return request
    }
}

enum LivePlaylist {
    static let limit = 4 * 1024 * 1024
    static let maxChannels = 5_000
    static let maxLines = 16

    private struct Info {
        var title = ""
        var group = ""
        var number: Int?
        var tvg = ""
    }

    private static let attribute = try! NSRegularExpression(
        pattern: #"(?i)(tvg-id|tvg-name|tvg-chno|channel-number|group-title)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))"#)

    private static func metadata(_ value: String) -> Info {
        var result = Info()
        var quote: Character?
        var fields = value
        for index in value.indices {
            let c = value[index]
            if let active = quote {
                if active == c { quote = nil }
            } else if c == "\"" || c == "'" { quote = c }
            else if c == "," {
                fields = String(value[..<index])
                result.title = String(value[value.index(after: index)...]).trimmingCharacters(in: .whitespaces)
                break
            }
        }

        let full = NSRange(fields.startIndex..., in: fields)
        for match in attribute.matches(in: fields, range: full) {
            guard let key = Range(match.range(at: 1), in: fields),
                  let contents = (2...4).compactMap({ Range(match.range(at: $0), in: fields) }).first else { continue }
            let field = String(fields[contents]).trimmingCharacters(in: .whitespaces)
            switch fields[key].lowercased() {
            case "group-title": result.group = field
            case "tvg-id": result.tvg = String(field.prefix(120))
            case "tvg-name" where result.title.isEmpty: result.title = field
            case "tvg-chno", "channel-number": result.number = Int(field)
            default: break
            }
        }
        return result
    }

    static func line(url: URL, ordinal: Int, name: String = "") -> LiveLine {
        let kind: String
        switch url.pathExtension.lowercased() {
        case "m3u8": kind = "hls"
        case "mp4", "mov", "ts", "flv": kind = url.pathExtension.lowercased()
        default: kind = "http"
        }
        return LiveLine(id: String(ordinal), name: LiveURL.displayName(name, fallback: "线路 \(ordinal)"),
                        transport: kind, directUrl: url.absoluteString, sourceId: "")
    }

    static func parse(_ data: Data, base: URL? = nil) throws -> [LiveChannel] {
        guard data.count <= limit else { throw LiveIssue.tooLarge }
        guard let text = String(data: data, encoding: .utf8) else { throw LiveIssue.encoding }
        var channels = [LiveChannel]()
        var positions = [String: Int]()
        var currentGroup = ""
        var pending: Info?
        var numbers = Set<Int>()
        var next = 1
        let trim = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{feff}"))
        for row in text.split(whereSeparator: \.isNewline) {
            try Task.checkCancellation()
            let value = row.trimmingCharacters(in: trim)
            guard !value.isEmpty else { continue }
            guard value.utf8.count <= 16_384 else { pending = nil; continue }
            if value.hasPrefix("#") {
                let tag = value.prefix(32).uppercased()
                if tag.hasPrefix("#EXT-X-STREAM-INF:") || tag.hasPrefix("#EXT-X-TARGETDURATION:")
                    || tag.hasPrefix("#EXT-X-MEDIA-SEQUENCE:") || tag.hasPrefix("#EXT-X-ENDLIST") {
                    throw LiveIssue.manifest
                }
                if tag.hasPrefix("#EXTINF:") { pending = metadata(value) }
                if tag.hasPrefix("#EXTGRP:") {
                    if pending == nil { pending = Info() }
                    pending?.group = String(value.dropFirst(8)).trimmingCharacters(in: trim)
                }
                continue
            }
            var addresses = value
            var info = pending ?? Info()
            let fromM3U = pending != nil
            pending = nil
            if !fromM3U, !value.lowercased().hasPrefix("https://"), !value.lowercased().hasPrefix("http://"),
               let comma = value.firstIndex(where: { $0 == "," || $0 == "，" }) {
                info.title = String(value[..<comma]).trimmingCharacters(in: trim)
                addresses = String(value[value.index(after: comma)...]).trimmingCharacters(in: trim)
                if addresses.lowercased() == "#genre#" {
                    currentGroup = info.title
                    continue
                }
            }
            let name = LiveURL.displayName(info.title, fallback: "频道 \(channels.count + 1)")
            let group = LiveURL.displayName(info.group.isEmpty ? currentGroup : info.group, fallback: "未分组")
            let key = (group + "\u{1f}" + (info.tvg.isEmpty ? name : info.tvg)).lowercased()
            for (offset, part) in addresses.split(separator: "#").prefix(maxLines).enumerated() {
                var address = part.trimmingCharacters(in: trim)
                // A URI fragment isn't another relative M3U entry. In TXT,
                // accept $line only outside a query to preserve signed URLs.
                if offset > 0 && !address.lowercased().hasPrefix("https://")
                    && !address.lowercased().hasPrefix("http://") { continue }
                var alias = ""
                if !fromM3U, !address.contains("?"), let dollar = address.firstIndex(of: "$") {
                    alias = String(address[address.index(after: dollar)...])
                    address = String(address[..<dollar])
                }
                guard let url = LiveURL.external(address, relativeTo: fromM3U ? base : nil) else { continue }
                let index: Int
                if let existing = positions[key] {
                    index = existing
                } else {
                    guard channels.count < maxChannels else { throw LiveIssue.tooLarge }
                    index = channels.count
                    positions[key] = index
                    while numbers.contains(next) { next += 1 }
                    let number = info.number.flatMap { (1...999_999).contains($0) && !numbers.contains($0) ? $0 : nil } ?? next
                    numbers.insert(number)
                    channels.append(LiveChannel(id: key, name: name, number: number, group: group,
                                                tvgId: info.tvg, logo: nil, lines: []))
                }
                guard channels[index].lines.count < maxLines,
                      !channels[index].lines.contains(where: { $0.directUrl == url.absoluteString }) else { continue }
                let ordinal = channels[index].lines.count + 1
                channels[index].lines.append(line(url: url, ordinal: ordinal, name: alias))
            }
        }
        guard !channels.isEmpty else { throw LiveIssue.empty }
        return channels.sorted { $0.number < $1.number }
    }
}
