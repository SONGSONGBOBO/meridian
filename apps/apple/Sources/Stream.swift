import AVFoundation
import UniformTypeIdentifiers

extension Client {
    func segment(_ entry: Entry, start: Int64, end: Int64) async throws -> Data {
        guard start >= 0, start < end, end <= entry.size, end - start <= 1024 * 1024 else {
            throw ClientError.invalid
        }
        var req = try request("files/raw", ["path": entry.path])
        req.setValue("bytes=\(start)-\(end - 1)", forHTTPHeaderField: "Range")
        req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let (data, response) = try await Transport.fetch(req, limit: Int(end - start))
        guard response.statusCode == 206, data.count == end - start,
              response.value(forHTTPHeaderField: "Content-Range") == "bytes \(start)-\(end - 1)/\(entry.size)"
        else { throw ClientError.mediaChanged }
        return data
    }
}

// Raw, per-open bytes only. AVFoundation may ask for two interleaved sequences
// of 64 KiB blocks (the beginning and the seek destination). Combine adjacent
// reads only after a sequence is observed, never on a lone random access.
struct StreamBuffer {
    private static let page = 64 * 1024
    private var spans: [(range: Range<Int64>, bytes: Data)] = []
    private var opening = true

    func bytes(in range: Range<Int64>) -> Data? {
        for (span, data) in spans where span.lowerBound <= range.lowerBound && span.upperBound >= range.upperBound {
            if span == range { return data }
            let first = data.startIndex + Int(range.lowerBound - span.lowerBound)
            return data.subdata(in: first..<(first + range.count))
        }
        return nil
    }

    func readRange(for request: Range<Int64>, size: Int64) -> Range<Int64> {
        guard !opening, request.count == Self.page,
              spans.contains(where: { $0.range.upperBound == request.lowerBound }) else { return request }
        let count = min(size - request.lowerBound, 512 * 1024)
        return request.lowerBound..<(request.lowerBound + count)
    }

    mutating func remember(_ bytes: Data, for request: Range<Int64>) {
        if opening {
            // Retain at most six original 1 MiB responses until format selection.
            guard spans.count < 6 else { return }
        } else {
            guard request.count == Self.page else { return }
            spans.removeAll { $0.range.upperBound == request.lowerBound }
            if spans.count == 2 { spans.removeFirst() }
        }
        let start = request.lowerBound
        spans.append((start..<(start + Int64(bytes.count)), bytes))
    }

    mutating func clear() {
        spans.removeAll()
        opening = false
    }
}

// Share raw bytes only within this open. Each AVFoundation request still owns
// its own cancellation and gets exactly the slice it asked for.
@MainActor
final class StreamReads {
    private struct Pending {
        let task: Task<Void, Never>
        var waiters: [UUID: CheckedContinuation<Data, Error>] = [:]
    }

    private let size: Int64
    private let fetch: @MainActor (Range<Int64>) async throws -> Data
    private var buffer = StreamBuffer()
    private var pending = [Range<Int64>: Pending]()

    init(size: Int64, fetch: @escaping @MainActor (Range<Int64>) async throws -> Data) {
        self.size = size
        self.fetch = fetch
    }

    #if CHECKS
    var waiterCount: Int { pending.values.reduce(0) { $0 + $1.waiters.count } }
    #endif

    func read(_ range: Range<Int64>) async throws -> Data {
        try Task.checkCancellation()
        if let cached = buffer.bytes(in: range) { return cached }
        let span = pending.keys.first { $0.lowerBound <= range.lowerBound && $0.upperBound >= range.upperBound }
            ?? buffer.readRange(for: range, size: size)
        let id = UUID()
        let bytes: Data = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                guard !Task.isCancelled else {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                pending[span, default: start(span, for: range)].waiters[id] = continuation
            }
        } onCancel: {
            Task { @MainActor in self.cancel(id, in: span) }
        }
        try Task.checkCancellation()
        let offset = bytes.startIndex + Int(range.lowerBound - span.lowerBound)
        return bytes[offset..<(offset + range.count)]
    }

    private func start(_ span: Range<Int64>, for request: Range<Int64>) -> Pending {
        let task = Task { [weak self, fetch] in
            let result: Result<Data, Error>
            do {
                try Task.checkCancellation()
                let data = try await fetch(span)
                guard data.count == span.count else { throw ClientError.mediaChanged }
                result = .success(data)
            } catch {
                result = .failure(error)
            }
            // A cancelled transfer may finish after a replacement for the same span.
            guard !Task.isCancelled, let self,
                  let transfer = self.pending.removeValue(forKey: span) else { return }
            if case let .success(data) = result { self.buffer.remember(data, for: request) }
            for waiter in transfer.waiters.values { waiter.resume(with: result) }
        }
        return Pending(task: task)
    }

    private func cancel(_ id: UUID, in span: Range<Int64>) {
        guard let waiter = pending[span]?.waiters.removeValue(forKey: id) else { return }
        if pending[span]?.waiters.isEmpty == true { pending.removeValue(forKey: span)?.task.cancel() }
        waiter.resume(throwing: CancellationError())
    }

    func cancelAll() {
        for transfer in pending.values {
            transfer.task.cancel()
            for waiter in transfer.waiters.values { waiter.resume(throwing: CancellationError()) }
        }
        pending.removeAll()
    }

    func clearBuffer() { buffer.clear() }
}

// AVPlayer sees a local, opaque asset URL. The device credential stays in
// URLSession header fields, including on seeks and requests for the file tail.
@MainActor
final class Stream: NSObject, @preconcurrency AVAssetResourceLoaderDelegate {
    private(set) var asset: AVURLAsset
    private(set) var failure: Error?
    private let reads: StreamReads
    private let entry: Entry
    private let type: UTType
    private var jobs = [ObjectIdentifier: Task<Void, Never>]()
    private var compatibility: MP4Compatibility?

    private static func makeAsset(_ suffix: String) throws -> AVURLAsset {
        guard let url = URL(string: "meridian://play/\(UUID().uuidString)") else { throw ClientError.invalid }
        return AVURLAsset(url: url.appendingPathExtension(suffix))
    }

    init(client: Client, entry: Entry) throws {
        let suffix = (entry.path as NSString).pathExtension
        guard let type = UTType(filenameExtension: suffix), type.conforms(to: .audiovisualContent) else {
            throw ClientError.unsupported
        }
        reads = StreamReads(size: entry.size) { range in
            try await client.segment(entry, start: range.lowerBound, end: range.upperBound)
        }
        self.entry = entry
        self.type = type
        asset = try Self.makeAsset(suffix)
        super.init()
        asset.resourceLoader.setDelegate(self, queue: .main)
    }

    func prepare() async throws {
        let suffix = (entry.path as NSString).pathExtension
        let mp4 = entry.kind == "video" && ["mp4", "m4v", "mov"].contains(suffix.lowercased())
        defer { reads.clearBuffer() }

        // No extra reads or container parsing for natively playable movies.
        if try await asset.load(.isPlayable) { return }
        try Task.checkCancellation()
        if let failure { throw failure }
        guard mp4, try await !asset.load(.hasProtectedContent) else {
            throw ClientError.unsupported
        }
        let patch = try await MP4Compatibility.inspect(size: entry.size) { [reads] range in
            try await reads.read(range)
        }
        try Task.checkCancellation()
        guard let patch else { throw ClientError.unsupported }

        // An AVURLAsset caches format decisions. Give the corrected view a fresh
        // identity, reusing the original Range responses only during this open.
        cancelRequests()
        compatibility = patch
        asset = try Self.makeAsset(suffix)
        asset.resourceLoader.setDelegate(self, queue: .main)
        guard try await asset.load(.isPlayable) else { throw failure ?? ClientError.unsupported }
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                        shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
        if let info = request.contentInformationRequest {
            info.contentType = type.identifier
            info.contentLength = entry.size
            info.isByteRangeAccessSupported = true
        }
        guard let data = request.dataRequest else {
            request.finishLoading()
            return true
        }
        let id = ObjectIdentifier(request)
        jobs[id] = Task { [weak self, entry] in
            defer { self?.jobs[id] = nil }
            do {
                let start = data.requestedOffset
                guard start >= 0, start <= entry.size, data.requestedLength >= 0 else {
                    throw ClientError.invalid
                }
                let end = data.requestsAllDataToEndOfResource ? entry.size :
                    start + min(Int64(data.requestedLength), entry.size - start)
                var cursor = max(start, data.currentOffset)
                while cursor < end {
                    let next = cursor + min(1024 * 1024, end - cursor)
                    guard let self, !Task.isCancelled, !request.isCancelled else { return }
                    var bytes = try await self.reads.read(cursor..<next)
                    guard !Task.isCancelled, !request.isCancelled else { return }
                    try self.compatibility?.apply(to: &bytes, at: cursor)
                    data.respond(with: bytes)
                    cursor = next
                    if cursor < end { await Task.yield() }
                }
                if !request.isCancelled { request.finishLoading() }
            } catch {
                guard !Task.isCancelled, !request.isCancelled else { return }
                self?.failure = error
                request.finishLoading(with: error)
            }
        }
        return true
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                        didCancel request: AVAssetResourceLoadingRequest) {
        jobs.removeValue(forKey: ObjectIdentifier(request))?.cancel()
    }

    func stop() {
        reads.clearBuffer()
        cancelRequests()
    }

    private func cancelRequests() {
        asset.cancelLoading()
        asset.resourceLoader.setDelegate(nil, queue: nil)
        for task in jobs.values { task.cancel() }
        jobs.removeAll()
        reads.cancelAll()
    }
}
