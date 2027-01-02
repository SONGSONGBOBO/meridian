import Foundation
#if canImport(CryptoKit)
import CryptoKit
#endif

enum SyncKey {
    static func digest(_ text: String) -> String {
        #if canImport(CryptoKit)
        let bytes = SHA256.hash(data: Data(text.utf8))
        #elseif SYNC_PORTABLE_TESTS
        let bytes = portableSHA256(Data(text.utf8))
        #endif
        let hex = Array("0123456789abcdef".utf8)
        return String(decoding: bytes.flatMap { [hex[Int($0 >> 4)], hex[Int($0 & 15)]] }, as: UTF8.self)
    }

    static func valid(_ key: String) -> Bool {
        key.utf8.count == 64 && key.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func video(path: String, size: Int64, modifiedAt: Int64) -> String? {
        guard size > 0, modifiedAt > 0,
              let name = path.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "/" || $0 == "\\" }).last,
              !name.isEmpty else { return nil }
        return digest("video\n\(name)\n\(size)\n\(modifiedAt)")
    }

    static func live(_ id: String) -> String { digest("live\n" + id) }
}

// Only the two Viewer payloads are encodable. Media URLs, paths, titles and
// credentials have no representation in this journal or on the wire.
struct SyncValue: Codable, Equatable, Sendable {
    var media: String?
    var seconds: Double?
    var duration: Double?

    func valid(for kind: String) -> Bool {
        switch kind {
        case "favorite", "history":
            return (media == "video" || media == "live") && seconds == nil && duration == nil
        case "playback":
            guard media == nil, let seconds, let duration else { return false }
            return (0.001...604_800).contains(duration) && (0...(duration + 1)).contains(seconds)
        default:
            return false
        }
    }
}

struct SyncItem: Codable, Sendable, Equatable {
    let kind: String
    let key: String
    let value: SyncValue?
    let revision: Int64
    let updatedAt: Int64
    var id: String { kind + ":" + key }

    var supported: Bool {
        ["favorite", "history", "playback"].contains(kind) && (value?.valid(for: kind) ?? true)
    }
}

extension SyncItem {
    private enum CodingKeys: String, CodingKey { case kind, key, value, revision, updatedAt }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        kind = try fields.decode(String.self, forKey: .kind)
        key = try fields.decode(String.self, forKey: .key)
        // A missing property is malformed, never an instruction to delete.
        value = try fields.decode(SyncValue?.self, forKey: .value)
        revision = try fields.decode(Int64.self, forKey: .revision)
        updatedAt = try fields.decode(Int64.self, forKey: .updatedAt)
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(kind, forKey: .kind)
        try fields.encode(key, forKey: .key)
        try fields.encode(value, forKey: .value)
        try fields.encode(revision, forKey: .revision)
        try fields.encode(updatedAt, forKey: .updatedAt)
    }
}

struct SyncChange: Codable, Sendable, Equatable {
    let kind: String
    let key: String
    let base: Int64
    let value: SyncValue?
    var id: String { kind + ":" + key }
    var valid: Bool {
        base >= 0 && SyncKey.valid(key) && ["favorite", "history", "playback"].contains(kind)
            && (value?.valid(for: kind) ?? true)
    }

    func encode(to encoder: Encoder) throws {
        var body = encoder.container(keyedBy: CodingKeys.self)
        try body.encode(kind, forKey: .kind)
        try body.encode(key, forKey: .key)
        try body.encode(base, forKey: .base)
        try body.encode(value, forKey: .value) // Explicit JSON null is a tombstone.
    }
}

struct SyncPage: Decodable, Sendable {
    let items: [SyncItem]
    let cursor: Int64
    let more: Bool
}

struct SyncReceipt: Decodable, Sendable {
    let applied: [SyncItem]
    let conflicts: [SyncItem]
}

struct SyncJournal: Codable, Sendable {
    private(set) var cursor: Int64 = 0
    private(set) var items: [String: SyncItem] = [:]
    private(set) var pending: [String: SyncChange] = [:]
    private var order: [String] = []

    var batch: [SyncChange] { order.prefix(100).compactMap { pending[$0] } }

    func validate() throws {
        guard cursor >= 0, order.count == pending.count, Set(order) == Set(pending.keys),
              pending.allSatisfy({ $0.key == $0.value.id && $0.value.valid }),
              items.allSatisfy({ $0.key == $0.value.id && SyncKey.valid($0.value.key)
                  && $0.value.revision >= 0 && $0.value.supported })
        else { throw SyncIssue.invalid }
    }

    func value(_ kind: String, _ key: String) -> SyncValue? {
        let id = kind + ":" + key
        if let change = pending[id] { return change.value }
        return items[id]?.value
    }

    func keys(_ kind: String, media: String? = nil) -> [String] {
        let local = order.reversed().compactMap { id -> String? in
            guard let change = pending[id], change.kind == kind, let value = change.value, value.media == media
            else { return nil }
            return change.key
        }
        let remote = items.values.filter {
            $0.kind == kind && pending[$0.id] == nil && $0.value != nil && $0.value?.media == media
        }.sorted { $0.revision > $1.revision }
        return local + remote.map(\.key)
    }

    @discardableResult
    mutating func edit(_ kind: String, _ key: String, _ next: SyncValue?, revisit: Bool = false) -> Bool {
        let id = kind + ":" + key
        let base = pending[id]?.base ?? items[id]?.revision ?? 0
        let change = SyncChange(kind: kind, key: key, base: base, value: next)
        let touch = revisit && kind == "history" && next != nil && pending[id] == nil
        let missingDelete = next == nil && pending[id] == nil && items[id] == nil
        guard change.valid, touch || missingDelete || value(kind, key) != next else { return false }
        if pending.updateValue(change, forKey: id) != nil { order.removeAll { $0 == id } }
        order.append(id)
        return true
    }

    mutating func pull(_ page: SyncPage) throws {
        var previous = cursor
        guard page.items.count <= 200, page.cursor >= cursor, !page.more || page.cursor > cursor,
              (page.items.last?.revision ?? cursor) == page.cursor
        else { throw SyncIssue.invalid }
        for row in page.items {
            guard row.revision > previous, row.revision <= page.cursor, SyncKey.valid(row.key)
            else { throw SyncIssue.invalid }
            previous = row.revision
        }
        for row in page.items where row.supported {
            if row.revision > (items[row.id]?.revision ?? 0) { items[row.id] = row }
        }
        cursor = page.cursor
    }

    mutating func acknowledge(_ receipt: SyncReceipt, sent: [SyncChange]) throws {
        let rows = receipt.applied + receipt.conflicts
        let requests = Dictionary(sent.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        guard rows.count == sent.count, requests.count == sent.count,
              Set(rows.map(\.id)) == Set(requests.keys),
              rows.allSatisfy({ $0.supported && $0.revision >= 0 && ($0.revision > 0 || $0.value == nil) }),
              receipt.applied.allSatisfy({ $0.revision > 0 && $0.value == requests[$0.id]?.value })
        else { throw SyncIssue.invalid }

        let conflicts = Set(receipt.conflicts.map(\.id))
        for row in rows {
            if conflicts.contains(row.id) || row.revision >= (items[row.id]?.revision ?? 0) { items[row.id] = row }
            if !conflicts.contains(row.id), let latest = pending[row.id], latest != requests[row.id] {
                // A newer local edit arrived while our OWN write was acknowledged.
                // Only that positive acknowledgement can advance its base.
                pending[row.id] = SyncChange(kind: latest.kind, key: latest.key, base: row.revision, value: latest.value)
            } else {
                pending.removeValue(forKey: row.id)
            }
        }
        order.removeAll { pending[$0] == nil }
        // Never advance the pull cursor from a push receipt.
    }
}
