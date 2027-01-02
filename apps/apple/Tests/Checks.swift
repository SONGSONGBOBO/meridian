import AVFoundation
import SwiftUI

func check(_ ok: Bool, _ reason: String) throws {
    if !ok { throw NSError(domain: "Meridian", code: 1, userInfo: [NSLocalizedDescriptionKey: reason]) }
}

@main @MainActor
struct Checks {
    static func main() async {
        do {
            let args = CommandLine.arguments
            switch args.dropFirst().first {
            case "--screens": try await screens(URL(fileURLWithPath: args[2]))
            case "--movie": try await movie(URL(fileURLWithPath: args[2]))
            case "--live": try await live(address: args[2])
            default:
                try unit()
                try await LiveChecks.run()
                try await liveViewer()
                try await watchLink()
            }
        } catch {
            print("FAILED", error.localizedDescription)
            exit(1)
        }
    }

    static func unit() throws {
        let oldHost = try JSONDecoder().decode(Capabilities.self,
            from: Data(#"{"serverId":"host","rootId":"root","library":true}"#.utf8))
        let newHost = try JSONDecoder().decode(Capabilities.self,
            from: Data(#"{"serverId":"host","rootId":"root","library":false,"liveTv":true}"#.utf8))
        try check(oldHost.liveTv == nil && newHost.liveTv == true, "Live capability compatibility")
        let id = UUID()
        let now = NowPlaying(id: id, title: "电影", playing: true)
        let payload = try JSONEncoder().encode(now)
        let decoded = try JSONDecoder().decode(NowPlaying.self, from: payload)
        try check(decoded == now && payload.count < 256, "Watch snapshot")
        let sent = Date()
        let skip = RemoteRequest(action: .forward, id: id, now: sent)
        let received = try JSONDecoder().decode(RemoteRequest.self, from: JSONEncoder().encode(skip))
        try check(received.controls(id, now: sent) && !skip.controls(UUID()) && !skip.controls(nil), "Stale session")
        try check(!received.controls(id, now: sent.addingTimeInterval(RemoteRequest.timeout)) &&
                  !received.controls(id, now: sent.addingTimeInterval(-30)), "Expired control")
        let undated = Data("{\"action\":\"play\",\"id\":\"\(id)\"}".utf8)
        try check(!JSONDecoder().decode(RemoteRequest.self, from: undated).controls(id), "Undated control")
        try check(!RemoteRequest(action: .play, id: nil).controls(nil), "Idle session")
        try check(skip.destination(at: 92, duration: 100) == 100 && skip.destination(at: 1, duration: .nan) == nil,
                  "Seek upper bound")
        try check(RemoteRequest(action: .backward, id: id).destination(at: 8, duration: 100) == 0, "Seek lower bound")
        try check((try? JSONDecoder().decode(RemoteRequest.self, from: Data(#"{"action":"unknown"}"#.utf8))) == nil,
                  "Invalid remote action")
        for invalid in ["0.0.0.0", "1.1.1.1", "192.168.1.1@evil.test", "10.1.0.1:0", "10.0.0.1:65536",
                        "10.00.0.1", "http://10.0.0.1/a", "10.0.0.1?#", "100.128.0.1", "localhost"] {
            try check((try? Endpoint(invalid)) == nil, "Invalid address accepted")
        }
        let origin = try Endpoint(" １９２.１６８.１.１：９００１ ")
        try check(origin.address == "192.168.1.1:9001", "Full-width address")
        let client = try Client(Login(address: "10.0.0.1", token: "test-access"))
        var tune = try client.request("live/play")
        try check(Transport.livePool(for: tune) === Transport.main, "Non-POST received longer live timeout")
        tune.httpMethod = "POST"
        let opening = Transport.livePool(for: tune)
        try check(opening !== Transport.main && opening.configuration.timeoutIntervalForRequest == 42 &&
                  opening.configuration.timeoutIntervalForResource == 45, "FFmpeg opening resource deadline")
        for route in ["live/stop", "live/catalog", "live/guide", "files/raw"] {
            var normal = try client.request(route)
            if route == "live/stop" { normal.httpMethod = "POST" }
            try check(Transport.livePool(for: normal) === Transport.main &&
                      Transport.main.configuration.timeoutIntervalForRequest == 15 &&
                      Transport.main.configuration.timeoutIntervalForResource == 35, "Unexpected extended timeout")
        }
        let request = try client.request("files/raw", ["path": "星空 + 海 #1 & %.mp4"])
        let url = request.url!.absoluteString
        try check(!url.contains("test-access") && url.contains("%2B") && url.contains("%23")
                  && url.contains("%26") && url.contains("%25"), "Unsafe URL")
        try check(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-access", "Bearer")
        try check((try? Client(Login(address: "10.0.0.1", token: "a\nx"))) == nil, "Unsafe credential")
        let rows = Data(#"{"total":26,"totalIsExact":false,"items":[{"id":1,"title":"Title","localFiles":[{"fileRel":"a","fileName":"A","size":1,"exists":true},{"fileRel":"b","fileName":"B","size":3,"exists":true},{"fileRel":"c","fileName":"C","exists":false}]}]}"#.utf8)
        let page = try JSONDecoder().decode(LibraryPage.self, from: rows).page(offset: 24)
        try check(page.next == 25 && page.entries.map(\.name) == ["A", "B"], "Cursor follows archives")
        let scope = UUID().uuidString
        let store = UserDefaults(suiteName: scope)!
        defer { store.removePersistentDomain(forName: scope) }
        let shelf = Shelf(scope: "server/a", store: store)
        var entry = page.entries[0]
        shelf.toggle(entry)
        shelf.record(entry, seconds: 57, duration: 150)
        let restored = Shelf(scope: "server/a", store: store)
        try check(restored.saved(entry) && restored.checkpoint(entry)?.seconds == 57, "Restore")
        try check(Shelf(scope: "server/b", store: store).recent.isEmpty, "Root isolation")
        entry.modifiedAt += 1
        try check(restored.checkpoint(entry) == nil, "Changed file")
        restored.record(entry, seconds: 148, duration: 150)
        try check(restored.recent.isEmpty, "Completed item")
        print("Passed Watch protocol, address, request, pagination, favorites and resume checks")
    }

    static func movie(_ url: URL) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 320, AVVideoHeightKey: 180
        ])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: 320, kCVPixelBufferHeightKey as String: 180
        ])
        writer.add(input)
        try check(writer.startWriting(), "Cannot encode fixture")
        writer.startSession(atSourceTime: .zero)
        for frame in 0..<120 {
            while !input.isReadyForMoreMediaData {
                try check(writer.status == .writing, "Writer stopped")
                try await Task.sleep(for: .milliseconds(5))
            }
            var buffer: CVPixelBuffer?
            CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer)
            let pixel = buffer!
            CVPixelBufferLockBaseAddress(pixel, [])
            memset(CVPixelBufferGetBaseAddress(pixel), Int32(frame), CVPixelBufferGetDataSize(pixel))
            CVPixelBufferUnlockBaseAddress(pixel, [])
            try check(adaptor.append(pixel, withPresentationTime: CMTime(value: Int64(frame), timescale: 12)),
                      "Cannot write frame")
        }
        input.markAsFinished()
        await writer.finishWriting()
        try check(writer.status == .completed, "Cannot finish fixture")
    }

    static func liveViewer() async throws {
        let directory = LiveDirectory(connection: nil)
        directory.paste("一组,#genre#\n测试一,https://example.invalid/1.m3u8\n测试二,https://example.invalid/2.m3u8")
        while directory.loading { try await Task.sleep(for: .milliseconds(10)) }
        try check(directory.channels.count == 2 && directory.groups == ["一组"], "Standalone list")
        let second = directory.channels[1]
        directory.toggle(second)
        directory.watched(second)
        directory.section = .favorites
        try check(directory.visible == [second], "Isolated live favorites")
        directory.section = .recent
        try check(directory.visible == [second], "Isolated live history")
        directory.query = "1"
        try check(directory.visible.isEmpty, "Channel filter")

        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp4")
        defer { try? FileManager.default.removeItem(at: url) }
        try await movie(url)
        let item = AVPlayerItem(url: url)
        let output = LiveFrames(item: item)
        let player = AVPlayer(playerItem: item)
        defer {
            player.pause()
            item.remove(output.output)
            player.replaceCurrentItem(with: nil)
        }
        var sample = LiveHeartbeat(now: ProcessInfo.processInfo.systemUptime)
        player.play()
        for _ in 0..<160 {
            try Task.checkCancellation()
            try check(item.status != .failed, "Video output setup")
            let time = player.currentTime()
            let frame = output.timestamp(at: time)
            let state = sample.sample(now: ProcessInfo.processInfo.systemUptime, seconds: time.seconds,
                                      frame: frame, paused: false)
            if state == .playing { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        try check(sample.confirmed, "Live frame monitor did not receive advancing video timestamps")
        let diagnostic = await VideoDiagnostics.inspect(item)
        try check(diagnostic.contains("视频轨 H.264") && diagnostic.contains("实际解码器未知"), "Decoder diagnostic")
        print("Passed isolated live browsing and synthetic H.264 frame output checks")
    }

    static func live(address: String) async throws {
        let endpoint = try Endpoint(address)
        let ticket = try await Transport.apply(endpoint, name: "Meridian Apple probe")
        var token: String?
        while token == nil {
            try await Task.sleep(for: .milliseconds(100))
            token = try await Transport.poll(endpoint, ticket: ticket)
        }
        let client = try Client(Login(address: endpoint.address, token: token!))
        let caps = try await client.capabilities()
        try check(caps.library, "No library")
        do {
            _ = try await Transport.poll(endpoint, ticket: ticket)
            throw ClientError.invalid
        } catch ClientError.http(410) {}
        let roots = try await client.page(.directory("@locations"), query: "", offset: 0)
        try check(roots.entries.contains { $0.isFolder && $0.path == "" }, "Missing share")
        let catalog = Catalog()
        let stale = Task { await catalog.load(client: client, source: .directory(""), query: "none") }
        try await Task.sleep(for: .milliseconds(20))
        let start = ContinuousClock.now
        repeat {
            await catalog.load(client: client, source: .directory(""), query: "", offset: catalog.next ?? 0)
        } while catalog.next != nil && catalog.failure == nil
        print("128 entries across three pages", start.duration(to: .now))
        await stale.value
        try check(catalog.entries.count == 128, "File pagination and stale search")
        let firstStart = ContinuousClock.now
        let first = try await client.page(.directory("large"), query: "", offset: 0)
        let deepStart = ContinuousClock.now
        let last = try await client.page(.directory("large"), query: "", offset: 1980)
        print("2,000 files, first 60", firstStart.duration(to: deepStart), "last 20", deepStart.duration(to: .now))
        try check(first.entries.count == 60 && first.next == 60 && last.entries.count == 20
                  && last.next == nil && last.entries.last?.name == "item1999.txt", "Deep page")
        try check(try await client.text("identity.txt") == "Meridian", "Text")
        let search = try await client.page(.directory(""), query: "星空", offset: 0)
        let library = try await client.page(.library, query: "", offset: 0)
        guard let item = library.entries.first else { throw ClientError.invalid }
        try check(search.entries.first?.path == item.path && item.path == "星空 + 海 #1.mp4", "Search")
        let file = try await client.inspect(item)
        let prefix = try await client.segment(file, start: 0, end: 12)
        try check(String(decoding: prefix[4..<8], as: UTF8.self) == "ftyp", "Range header")
        do {
            _ = try await Transport.fetch(client.request("files/raw", ["path": file.path]), limit: 12)
            throw ClientError.invalid
        } catch ClientError.tooLarge {}
        let stream = try Stream(client: client, entry: file)
        defer { stream.stop() }
        let generator = AVAssetImageGenerator(asset: stream.asset)
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        for second in [8, 1] {
            let (image, time) = try await generator.image(at: CMTime(value: Int64(second), timescale: 1))
            try check(image.width == 320 && time.seconds == Double(second), "Decode and seek")
        }
        let playback = Playback()
        let shelf = Shelf(scope: caps.scope)
        defer { UserDefaults.standard.removeObject(forKey: "Meridian.shelf." + caps.scope) }
        shelf.record(file, seconds: 6, duration: 10)
        await playback.start(connection: Connection(client: client, caps: caps, remembered: false),
                             entry: file, resume: true, shelf: shelf)
        guard let player = playback.player else { throw ClientError.unsupported }
        for _ in 0..<100 {
            if player.currentTime().seconds > 6.15 { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        let position = player.currentTime().seconds
        playback.stop(shelf: shelf)
        try check(position > 6.15 && shelf.checkpoint(file) != nil, "Player did not resume")
        print("Passed read-only pairing, search, data limits, Range, H.264 seeks and AVPlayer resume")
    }
}

extension Checks {
    static func screens(_ directory: URL) async throws {
        _ = NSApplication.shared
        let session = Session()
        session.address = "192.168.1.20:9001"
        for (width, height) in [(1120, 740), (390, 760)] {
            try await capture(PairingView(session: session), CGSize(width: width, height: height),
                              directory.appendingPathComponent("pair-\(width).png"))
        }
        let scope = UUID().uuidString
        let shelf = Shelf(scope: scope)
        defer { UserDefaults.standard.removeObject(forKey: "Meridian.shelf." + scope) }
        let client = try Client(Login(address: "127.0.0.1:1", token: "test"))
        let connection = Connection(client: client, caps: Capabilities(serverId: scope, rootId: "root", library: true),
                                    remembered: false)
        for (index, title) in ["北岸漫游", "日落时分", "山与湖", "沿海公路"].enumerated() {
            let entry = Entry(path: "\(index).mp4", name: title, kind: "video", size: 504710000, modifiedAt: 42)
            shelf.toggle(entry)
            if index == 0 { shelf.record(entry, seconds: 75, duration: 540) }
        }
        try await capture(NavigationStack { SavedView(connection: connection).navigationTitle("我的") }
            .environment(shelf).background(Color(nsColor: .windowBackgroundColor)),
            CGSize(width: 820, height: 740), directory.appendingPathComponent("saved.png"))
    }

    static func capture<V: View>(_ view: V, _ size: CGSize, _ url: URL) async throws {
        let hosting = NSHostingView(rootView: view.frame(width: size.width, height: size.height))
        let window = NSWindow(contentRect: CGRect(origin: .zero, size: size), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = hosting
        window.orderBack(nil)
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(600))
        guard let bitmap = hosting.bitmapImageRepForCachingDisplay(in: hosting.bounds) else { throw ClientError.invalid }
        hosting.cacheDisplay(in: hosting.bounds, to: bitmap)
        guard let data = bitmap.representation(using: .png, properties: [:]) else { throw ClientError.invalid }
        try data.write(to: url)
    }
}
