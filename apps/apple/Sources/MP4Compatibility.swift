import Foundation

// Some Apple decoders reject the hev1 sample entry even when the MP4 already
// contains the HEVC parameter sets they need. Only adapt the sample description
// in the player's virtual file. Media bytes, chunk offsets and file size stay put.
struct MP4Compatibility: Sendable {
    private let entries: [Int64]

    static func inspect(size: Int64, read: @escaping (Range<Int64>) async throws -> Data) async throws -> Self? {
        guard size > 0 else { return nil }
        let reader = BoxReader(size: size, read: read)
        do {
            let entries = try await reader.hevcEntries()
            return entries.isEmpty ? nil : Self(entries: entries)
        } catch BoxReader.Invalid.file {
            return nil
        }
    }

    // AVFoundation can split or re-request any part of the four-character code.
    func apply(to bytes: inout Data, at offset: Int64) throws {
        guard offset >= 0, offset <= Int64.max - Int64(bytes.count) else { throw ClientError.invalid }
        let span = offset..<(offset + Int64(bytes.count))
        for entry in entries where span.overlaps(entry..<(entry + 4)) {
            let overlap = span.clamped(to: entry..<(entry + 4))
            let tag = Int(overlap.lowerBound - entry)..<Int(overlap.upperBound - entry)
            let start = bytes.startIndex + Int(overlap.lowerBound - offset)
            let range = start..<(start + overlap.count)
            guard bytes[range].elementsEqual(Array("hev1".utf8)[tag]) else { throw ClientError.mediaChanged }
            bytes.replaceSubrange(range, with: Array("hvc1".utf8)[tag])
        }
    }
}

// Walk just the ISO BMFF box headers. Skip mdat and long sample tables by their
// declared lengths, including 64-bit extended sizes. Bound work on untrusted files.
private final class BoxReader {
    enum Invalid: Error { case file }
    private struct Box {
        let name: String
        let typeOffset: Int64
        let payload: Range<Int64>
    }

    private let size: Int64
    private let read: (Range<Int64>) async throws -> Data
    private var window = Data()
    private var base: Int64 = 0
    private var remainingReads = 16
    private var remainingBoxes = 512

    init(size: Int64, read: @escaping (Range<Int64>) async throws -> Data) {
        self.size = size
        self.read = read
    }

    func hevcEntries() async throws -> [Int64] {
        var entries = [Int64]()
        guard let movie = try await children("moov", in: 0..<size, first: true).first else { return [] }
        for track in try await children("trak", in: movie.payload) {
            guard let media = try await children("mdia", in: track.payload, first: true).first,
                  let handler = try await children("hdlr", in: media.payload, first: true).first,
                  handler.payload.count >= 12,
                  try await bytes(at: handler.payload.lowerBound + 8, count: 4).elementsEqual("vide".utf8),
                  let info = try await children("minf", in: media.payload, first: true).first,
                  let table = try await children("stbl", in: info.payload, first: true).first,
                  let samples = try await children("stsd", in: table.payload, first: true).first,
                  samples.payload.count >= 8 else { continue }
            let header = try await bytes(at: samples.payload.lowerBound, count: 8)
            guard header[0] == 0 else { continue }
            let list = (samples.payload.lowerBound + 8)..<samples.payload.upperBound
            let descriptions = try await children(nil, in: list)
            guard descriptions.count == header[4...].bigEndianValue else { throw Invalid.file }
            for record in descriptions where record.name == "hev1" {
                // VisualSampleEntry has a 78-byte fixed part before its child boxes.
                guard record.payload.count >= 78 else { throw Invalid.file }
                let extensions = (record.payload.lowerBound + 78)..<record.payload.upperBound
                let boxes = try await children(nil, in: extensions)
                guard !boxes.contains(where: { $0.name == "sinf" }),
                      let config = boxes.first(where: { $0.name == "hvcC" }),
                      (23...65536).contains(config.payload.count),
                      try await hasParameterSets(config.payload) else { continue }
                entries.append(record.typeOffset)
            }
        }
        return entries
    }

    private func children(_ name: String?, in range: Range<Int64>, first: Bool = false) async throws -> [Box] {
        var result = [Box]()
        var position = range.lowerBound
        while position < range.upperBound {
            let available = range.upperBound - position
            guard remainingBoxes > 0, available >= 8 else { throw Invalid.file }
            remainingBoxes -= 1
            let header = try await bytes(at: position, count: 8)
            let type = String(decoding: header[4...], as: UTF8.self)
            var length = header[..<4].bigEndianValue
            var headerLength: Int64 = 8
            if length == 1 {
                guard available >= 16 else { throw Invalid.file }
                length = try await bytes(at: position + 8, count: 8).bigEndianValue
                headerLength = 16
            } else if length == 0 {
                length = UInt64(available)
            }
            guard length >= headerLength, length <= available else { throw Invalid.file }
            let end = position + Int64(length)
            if name == nil || type == name {
                result.append(Box(name: type, typeOffset: position + 4, payload: (position + headerLength)..<end))
                if first { break }
            }
            position = end
        }
        return result
    }

    private func bytes(at offset: Int64, count: Int) async throws -> Data {
        try Task.checkCancellation()
        if offset < base || offset - base + Int64(count) > window.count {
            guard remainingReads > 0 else { throw Invalid.file }
            remainingReads -= 1
            let end = offset + min(size - offset, Int64(max(8192, count)))
            window = try await read(offset..<end)
            guard window.count == end - offset, window.count >= count else { throw Invalid.file }
            base = offset
        }
        let start = window.startIndex + Int(offset - base)
        return window.subdata(in: start..<(start + count))
    }

    // hev1 can carry all parameter sets in-band. Leave those files alone.
    private func hasParameterSets(_ range: Range<Int64>) async throws -> Bool {
        let data = try await bytes(at: range.lowerBound, count: range.count)
        guard data[0] == 1, data[21] & 3 != 2 else { return false }
        var required: Set<UInt8> = [32, 33, 34] // VPS, SPS, PPS
        var i = 23
        for _ in 0..<data[22] {
            guard i + 3 <= data.count else { return false }
            let type = data[i] & 0x3f
            let count = Int(data[i + 1]) * 256 + Int(data[i + 2])
            i += 3
            for _ in 0..<count {
                guard i + 2 <= data.count else { return false }
                let length = Int(data[i]) * 256 + Int(data[i + 1])
                i += 2
                guard length > 2, i + length <= data.count, data[i] >> 1 == type,
                      data[i + 1] & 7 != 0 else { return false }
                required.remove(type)
                i += length
            }
        }
        return required.isEmpty && i == data.count
    }
}

private extension Data {
    var bigEndianValue: UInt64 { reduce(0) { ($0 << 8) | UInt64($1) } }
}
