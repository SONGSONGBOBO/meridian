import Foundation

// Only the small, locally generated AVAssetWriter fixture is edited on disk.
// Its VisualSampleEntry has a fixed 78-byte body followed by the hvcC box.
func markFixtureAsHEV1(_ url: URL) throws {
    var file = try Data(contentsOf: url)
    guard let config = file.range(of: Data("hvcC".utf8)), config.lowerBound >= 86 else {
        throw ClientError.invalid
    }
    let tag = (config.lowerBound - 86)..<(config.lowerBound - 82)
    try check(file[tag].elementsEqual("hvc1".utf8), "Missing HEVC sample entry")
    file.replaceSubrange(tag, with: "hev1".utf8)
    try file.write(to: url)
}

private func number<T: FixedWidthInteger>(_ value: T) -> Data {
    withUnsafeBytes(of: value.bigEndian) { Data($0) }
}

private func box(_ type: String, _ payload: Data) -> Data {
    number(UInt32(payload.count + 8)) + Data(type.utf8) + payload
}

private func movie(tag: String = "hev1", handler: String = "vide", types: [UInt8] = [32, 33, 34],
                   encrypted: Bool = false) -> Data {
    var config = Data([1]) + Data(count: 20) + Data([3, UInt8(types.count)])
    for type in types {
        config.append(contentsOf: [type, 0, 1, 0, 3, type << 1, 1, 0x80])
    }
    let protection = encrypted ? box("sinf", Data()) : Data()
    let entry = box(tag, Data(count: 78) + box("hvcC", config) + protection)
    let samples = box("stsd", Data(count: 4) + number(UInt32(1)) + entry)
    let media = box("hdlr", Data(count: 8) + Data(handler.utf8)) + box("minf", box("stbl", samples))
    return box("moov", box("trak", box("mdia", media)))
}

@MainActor
func checkMP4Compatibility() async throws {
    let tail = movie()
    let video = box("mdat", Data("hev1".utf8) + tail)
    let file = video + tail
    func inspect(_ file: Data) async throws -> MP4Compatibility? {
        try await MP4Compatibility.inspect(size: Int64(file.count)) { file.subdata(in: Int($0.lowerBound)..<Int($0.upperBound)) }
    }
    guard let patch = try await inspect(file) else { throw ClientError.invalid }
    var result = file
    try patch.apply(to: &result, at: 0)
    try check(result == video + movie(tag: "hvc1"), "Edited media payload or offsets")
    try check(try await inspect(result) == nil, "Rewrote native hvc1")
    for sample in [movie(tag: "avc1"), movie(handler: "soun"), movie(types: [32, 33]), movie(encrypted: true),
                   movie(tag: "encv"), Data(tail.dropLast()), number(UInt32(2)) + Data("moov".utf8),
                   number(UInt32(1)) + Data("moov".utf8) + number(UInt64.max)] {
        try check(try await inspect(sample) == nil, "Unexpected repair of non-HEVC, incomplete or protected data")
    }

    let huge: Int64 = 5 * 1024 * 1024 * 1024
    let header = number(UInt32(1)) + Data("mdat".utf8) + number(UInt64(huge))
    let sparse = try await MP4Compatibility.inspect(size: huge + Int64(tail.count)) { range in
        if range.lowerBound == 0, range.count <= 8192 { return header + Data(count: range.count - header.count) }
        guard range.lowerBound == huge, range.count == tail.count else { throw ClientError.invalid }
        return tail
    }
    guard let sparse else { throw ClientError.invalid }
    var split = Data()
    for (i, byte) in tail.enumerated() {
        var piece = Data([byte])
        try sparse.apply(to: &piece, at: huge + Int64(i))
        split.append(piece)
    }
    try check(split == movie(tag: "hvc1"), "Split 64-bit range")
    do {
        var changed = movie(tag: "avc1")
        try sparse.apply(to: &changed, at: huge)
        throw ClientError.invalid
    } catch ClientError.mediaChanged {}
    do {
        _ = try await MP4Compatibility.inspect(size: 2048) { _ in throw ClientError.http(401) }
        throw ClientError.invalid
    } catch ClientError.http(401) {}
    try check(Playback.failureMessage(ClientError.http(401)).contains("授权") &&
              Playback.failureMessage(URLError(.timedOut)).contains("超时") &&
              Playback.failureMessage(ClientError.http(416)).contains("刷新"), "Playback error handling")
    try checkSeekBuffer()
    try await checkSharedReads()
    print("Passed HEVC sample entries, 64-bit seeks, split responses, unchanged mdat and playback errors")
}

@MainActor
private func checkSharedReads() async throws {
    // Hold the response until all readers have subscribed. The timeout only
    // bounds a broken test, never determines which request wins a race.
    func waitFor(_ reason: String, _ ready: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(3)
        while !ready() {
            try check(ContinuousClock.now < deadline, reason)
            await Task.yield()
        }
    }
    func cancelled(_ task: Task<Data, Error>) async throws {
        do {
            _ = try await task.value
            try check(false, "Cancelled waiter received bytes")
        } catch is CancellationError {}
    }

    let page: Int64 = 65536
    let base: Int64 = 5 * 1024 * 1024 * 1024
    var releases = [AsyncStream<Void>.Continuation]()
    defer { for release in releases { release.finish() } }
    var requests = [Range<Int64>]()
    var cancellations = 0
    let reads = StreamReads(size: base + 32 * page) { range in
        requests.append(range)
        if range.lowerBound != base {
            let (gate, release) = AsyncStream<Void>.makeStream()
            releases.append(release)
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
            if Task.isCancelled {
                cancellations += 1
                throw CancellationError()
            }
        }
        var data = Data()
        for index in 0..<(range.count / Int(page)) {
            data.append(Data(repeating: UInt8(index + 1), count: Int(page)))
        }
        return data
    }
    defer { reads.cancelAll() }
    reads.clearBuffer()
    _ = try await reads.read(base..<(base + page))
    let first = (base + page)..<(base + 2 * page)
    let inside = (base + 4 * page)..<(base + 5 * page)
    let owner = Task { try await reads.read(first) }
    try await waitFor("Read-ahead never started") { requests.count == 2 }
    let duplicate = Task { try await reads.read(first) }
    let covered = Task { try await reads.read(inside) }
    try await waitFor("Missing covering waiters") { reads.waiterCount == 3 }
    owner.cancel()
    try await waitFor("Cancelled owner still subscribed") { reads.waiterCount == 2 }
    try await cancelled(owner)
    try check(cancellations == 0 && requests.count == 2 && requests.last == first.lowerBound..<(base + 9 * page),
              "Cancelling one waiter cancelled or duplicated the shared transfer")
    releases[0].yield(())
    try check(try await duplicate.value == Data(repeating: 1, count: Int(page)), "Wrong duplicate slice")
    try check(try await covered.value == Data(repeating: 4, count: Int(page)), "Wrong covered slice")
    try check(requests.count == 2 && reads.waiterCount == 0, "Shared read leaked or duplicated")

    let next = (base + 9 * page)..<(base + 10 * page)
    let a = Task { try await reads.read(next) }
    let b = Task { try await reads.read(next) }
    try await waitFor("Missing final pair") { requests.count == 3 && reads.waiterCount == 2 }
    a.cancel()
    b.cancel()
    try await waitFor("Final cancellation did not reach fetch") { cancellations == 1 && reads.waiterCount == 0 }
    try await cancelled(a)
    try await cancelled(b)
    let replacement = Task { try await reads.read(next) }
    try await waitFor("Cancelled span was retained") { requests.count == 4 }
    reads.cancelAll()
    try await cancelled(replacement)
    try await waitFor("Stop did not cancel fetch") { cancellations == 2 && reads.waiterCount == 0 }
    print("Passed concurrent covering reads, independent cancellation, final cancellation and stop")
}

private func checkSeekBuffer() throws {
    var buffer = StreamBuffer()
    let page: Int64 = 65536
    let destination: Int64 = 5 * 1024 * 1024 * 1024
    let size = destination + page * 12
    let data = Data(repeating: 42, count: Int(page))
    buffer.remember(data, for: 0..<page)
    try check(buffer.bytes(in: 80..<100) == Data(repeating: 42, count: 20), "Startup range reuse")
    buffer.clear()
    try check(buffer.bytes(in: 80..<100) == nil, "Startup data retained")
    var requests = 0
    for i: Int64 in 0..<12 {
        for base in [0, destination] {
            let start = base + i * page
            let range = start..<(start + page)
            if buffer.bytes(in: range) == nil {
                let fetch = buffer.readRange(for: range, size: size)
                try check(fetch.upperBound <= size && fetch.count <= 512 * 1024, "Unbounded read-ahead")
                if i == 0 { try check(fetch == range, "Read-ahead on isolated seek") }
                buffer.remember(Data(repeating: base == 0 ? 1 : 2, count: fetch.count), for: range)
                requests += 1
            }
            let value = buffer.bytes(in: range)
            try check(value?.count == Int(page) && value?.first == (base == 0 ? 1 : 2), "Seek returned wrong bytes")
        }
    }
    try check(requests == 6, "Sequential seek pages did not coalesce")
    buffer.clear()
    try check(buffer.bytes(in: (size - page)..<size) == nil, "Seek bytes retained on exit")
}
