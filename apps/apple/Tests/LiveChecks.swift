import Foundation
#if CHECKS && canImport(AVFoundation)
import AVFoundation
#endif
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

#if LIVE_PORTABLE_TESTS
@main
struct PortableLiveChecks {
    static func main() async throws { try await LiveChecks.run() }
}
#endif

private func verifyLive(_ condition: Bool, _ reason: String) throws {
    if !condition {
        throw NSError(domain: "LiveChecks", code: 1, userInfo: [NSLocalizedDescriptionKey: reason])
    }
}

private actor LiveFixture {
    static let catalog = #"""
    {"admin":false,"workspaceId":"home.one","sources":[],"ffmpeg":true,"settings":{"software":false,"timeshiftMinutes":45},
    "channels":[{"id":"c","name":"一台","group":"本地","tvgId":"demo","number":7,"logo":"/api/live/logo/c","lines":[
      {"id":"a","name":"线路一","sourceId":"s","protocol":"hls","directUrl":"https://example.invalid/allowed.m3u8"},
      {"id":"b","name":"线路二","sourceId":"s","protocol":"ts","url":"https://example.invalid/private.ts"},
      {"id":"off","name":"已停用","sourceId":"s","protocol":"hls","enabled":false}]}],
    "recordings":[{"id":"r","channelId":"c","title":"录制","start":10,"end":20,"error":"","status":"ready"}]}
    """#

    private var captured: [URLRequest] = []
    private var deferred: CheckedContinuation<Void, Never>?
    private let hold: Bool
    private let corrupt: Bool

    init(hold: Bool = false, corrupt: Bool = false) {
        self.hold = hold
        self.corrupt = corrupt
    }

    var waiting: Bool { deferred != nil }
    func release() {
        deferred?.resume()
        deferred = nil
    }

    var requests: [URLRequest] { captured }

    nonisolated var gateway: LiveGateway {
        LiveGateway(request: { route, query in
            var components = URLComponents(string: "http://192.168.1.2:9001/api/\(route)")!
            if !query.isEmpty { components.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) } }
            var req = URLRequest(url: components.url!)
            req.setValue("Bearer fixture", forHTTPHeaderField: "Authorization")
            return req
        }, fetch: { req, limit in try await self.respond(req, limit: limit) })
    }

    private func respond(_ request: URLRequest, limit: Int) async throws -> Data {
        captured.append(request)
        let value: String
        switch request.url?.lastPathComponent {
        case "catalog": value = Self.catalog
        case "guide":
            value = #"{"programs":[{"start":100,"end":150,"catchup":true,"title":"前一节目","description":""}]}"#
        case "play":
            if hold { await withCheckedContinuation { deferred = $0 } }
            try Task.checkCancellation()
            value = corrupt ? #"{"sessionId":"abc","path":"//other.invalid/bad","mode":"proxy","format":"hls"}"# :
                #"{"sessionId":"abc","path":"/api/live/stream/abc/index.m3u8","mode":"proxy","format":"hls"}"#
        case "stop": value = #"{"stopped":true}"#
        default: throw LiveIssue.invalid
        }
        let data = Data(value.utf8)
        try verifyLive(limit >= data.count && limit <= 8 * 1024 * 1024, "API response bound")
        return data
    }
}

enum LiveChecks {
    static func run() async throws {
        try addresses()
        try playlists()
        try progress()
        try remote()
        try await gateway()
        try await delayedStop()
        print("Passed Apple live addresses, M3U/TXT, channel history, frame watchdog, Watch, API and ticket checks")
    }

    private static func addresses() throws {
        for invalid in ["file:///tmp/stream", "rtsp://test.invalid/a", "ftp://test.invalid", "https://",
                        "https://user:secret@test.invalid/stream", "https://user@test.invalid/",
                        "http://example.invalid/a", "http://192.168.2.3.example.invalid/stream",
                        "http://172.32.0.1/a", "https://test.invalid:65536/stream",
                        "https://test.invalid/a\nb", "https://test.invalid/\\bad", "//host.invalid/abc",
                        "http://10.1.1.2/api/live/stream/a/index.m3u8",
                        "https://example.invalid/api/./live//stream/a/index.m3u8",
                        "https://example.invalid/%61pi/live/stream/a/index.m3u8"] {
            try verifyLive(LiveURL.external(invalid) == nil, "Unsafe source accepted: \(invalid)")
        }
        try verifyLive(LiveURL.external("http://192.168.1.1/stream") != nil &&
                       LiveURL.external("https://example.invalid/api/live/list.m3u") != nil, "LAN/HTTPS URL rejected")
        try verifyLive(LiveURL.external("http://10.0.0.1/live", watch: true) == nil &&
                       LiveURL.external("https://example.invalid/a?token=secret", watch: true) == nil &&
                       LiveURL.external("https://example.invalid/a", watch: true) != nil, "Watch URL policy")
        try verifyLive(LiveURL.displayName("https://example.invalid/a?secret", fallback: "节目") == "节目",
                       "Watch title contains URL")
        let source = try LiveBookmark(name: "本机", kind: .subscription, address: "https://example.invalid/list.m3u")
        let req = try source.request()
        try verifyLive(req.value(forHTTPHeaderField: "Authorization") == nil && !req.httpShouldHandleCookies
                       && req.value(forHTTPHeaderField: "X-Meridian-Workspace") == nil, "Standalone headers")
        let direct = try LiveBookmark(name: "手动", kind: .direct, address: "https://example.invalid/a.m3u8")
        try verifyLive(direct.channel?.lines.first?.transport == "hls" && (try? direct.request()) == nil,
                       "Direct URL treated as subscription")
        let next = try LiveBookmark(name: "二台", kind: .direct, address: "https://example.invalid/b.m3u8")
        let channels = LiveBookmark.lineup(in: [next, source, direct])
        try verifyLive(channels.map(\.number) == [1, 2] && channels.map(\.id) == [direct.id.uuidString, next.id.uuidString],
                       "Saved direct channel numbers or subscription isolation")
    }

    private static func playlists() throws {
        let base = URL(string: "https://example.invalid/bundle/list.m3u")!
        let sample = """
        \u{feff}#EXTM3U
        #EXTINF:-1 tvg-id="C1" tvg-chno="18" group-title="地理,旅行",山海
        #EXTVLCOPT:http-user-agent=ignore
        ../main.m3u8
        #EXTINF:-1 tvg-id='C1' group-title="地理,旅行",山海
        https://example.invalid/reserve.m3u8
        #EXTINF:-1 tvg-name="中文频道" tvg-chno="2",
        #EXTGRP:音乐
        https://example.invalid/music
        体育,#genre#
        球赛,https://example.invalid/a.m3u8$高清#https://example.invalid/b.m3u8
        球赛,https://example.invalid/a.m3u8
        空链接,file:///example
        """
        let rows = try LivePlaylist.parse(Data(sample.replacingOccurrences(of: "\n", with: "\r\n").utf8), base: base)
        try verifyLive(rows.map(\.number) == [1, 2, 18], "Playlist numbering, grouping or malformed rows")
        try verifyLive(rows[0].lines.map(\.name) == ["高清", "线路 2"] && rows[0].category == "体育",
                       "TXT groups or alternate lines")
        try verifyLive(rows[1].title == "中文频道" && rows[1].category == "音乐", "EXTGRP/tvg-name fallback")
        try verifyLive(rows[2].category == "地理,旅行" && rows[2].lines.count == 2
                       && rows[2].lines[0].direct?.absoluteString == "https://example.invalid/main.m3u8",
                       "Quoted attributes, relative URL or duplicate merge")
        try verifyLive(rows[2].matches("18") && rows[2].matches("海") && !rows[2].matches("19"), "Channel lookup")
        let signed = try LivePlaylist.parse(Data("#EXTINF:-1,签名\nmedia.m3u8?sig=a$b#fragment".utf8), base: base)
        try verifyLive(signed[0].lines.count == 1 && signed[0].lines[0].direct?.query == "sig=a$b",
                       "Query truncated or fragment mistaken for another stream")
        try verifyLive(LiveHistory.neighbor(of: rows[0].id, in: rows, step: -1) == rows.last &&
                       LiveHistory.neighbor(of: rows[2].id, in: rows, step: 1) == rows.first, "Channel wrap")
        var history = LiveHistory()
        for i in 0..<55 { history.watched(String(i)) }
        history.watched("35")
        history.toggle("a")
        history.toggle("b")
        history.toggle("a")
        let saved = try JSONDecoder().decode(LiveHistory.self, from: JSONEncoder().encode(history))
        try verifyLive(saved.favorites == ["b"] && saved.recent.first == "35" &&
                       saved.recent.count == 40 && Set(saved.recent).count == 40, "History order, dedup or persistence")
        history.watched("b")
        history.remove("b")
        try verifyLive(!history.favorites.contains("b") && !history.recent.contains("b"), "Removed bookmark in history")
        for manifest in ["#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\npart.ts",
                         "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000\nlow.m3u8"] {
            do {
                _ = try LivePlaylist.parse(Data(manifest.utf8), base: base)
                try verifyLive(false, "HLS manifest parsed as channels")
            } catch LiveIssue.manifest {}
        }
        do {
            _ = try LivePlaylist.parse(Data(repeating: 0, count: LivePlaylist.limit + 1))
            try verifyLive(false, "Missing subscription size limit")
        } catch LiveIssue.tooLarge {}
        do {
            _ = try LivePlaylist.parse(Data([0xff, 0xff, 0xfe]))
            try verifyLive(false, "Non-UTF8 playlist accepted")
        } catch LiveIssue.encoding {}
        let plan = LiveAttempt.plan(for: .channel(rows[2]), catalog: nil, preferred: "2")
        try verifyLive(plan.count == 2 && plan.first?.line?.id == "2", "Standalone fallback priority")
    }

    private static func progress() throws {
        #if CHECKS && canImport(AVFoundation)
        let interruption = AVPlayer.RateDidChangeReason.audioSessionInterrupted.rawValue
        let failedRate = AVPlayer.RateDidChangeReason.setRateFailed.rawValue
        try verifyLive(LivePlayback.isAudioInterruption(interruption, rate: 0) &&
                       !LivePlayback.isAudioInterruption(interruption, rate: 1) &&
                       !LivePlayback.isAudioInterruption(failedRate, rate: 0) &&
                       !LivePlayback.isAudioInterruption(nil, rate: 0), "Stall or stale rate event treated as a pause")
        #endif
        var audio = LiveHeartbeat(now: 0)
        for i in 0..<18 {
            let state = audio.sample(now: Double(i), seconds: Double(i), frame: nil, paused: false)
            try verifyLive(state == .starting, "Audio only accepted as video")
        }
        try verifyLive(audio.sample(now: 18, seconds: 18, frame: nil, paused: false) == .noVideo, "Audio-only deadline")
        var frozen = LiveHeartbeat(now: 0)
        _ = frozen.sample(now: 1, seconds: 0, frame: 0, paused: false)
        try verifyLive(frozen.sample(now: 18, seconds: 16, frame: 0, paused: false) == .noVideo, "Frozen first frame")
        var video = LiveHeartbeat(now: 0)
        _ = video.sample(now: 1, seconds: 0, frame: 0, paused: false)
        try verifyLive(video.sample(now: 2, seconds: 1, frame: 1, paused: false) == .playing, "Missing frame progress")
        try verifyLive(video.sample(now: 5, seconds: 4, frame: 1, paused: false) == .buffering, "No buffering signal")
        try verifyLive(video.sample(now: 14, seconds: 13, frame: 1, paused: false) == .stalled, "Frozen video not stalled")
        try verifyLive(video.sample(now: 500, seconds: 13, frame: nil, paused: true) == .paused, "Pause started fallback")
        _ = video.sample(now: 501, seconds: 3, frame: 3, paused: false)
        try verifyLive(video.sample(now: 502, seconds: 4, frame: 4, paused: false) == .playing, "Resume after seek")
        try verifyLive(video.sample(now: 514, seconds: 4, frame: nil, paused: false) == .stalled,
                       "Watchdog did not restart after a pause")
        let range = LiveWindow(start: 90, end: 125, current: 100)
        try verifyLive(range?.seek(by: -30) == 90 && range?.seek(by: 30) == 124 &&
                       LiveWindow(start: .nan, end: 5, current: 0) == nil, "Time-shift clamping")
    }

    private static func remote() throws {
        let id = UUID()
        let now = Date()
        let channel = NowPlaying(id: id, title: "频道", playing: true, live: true, buffering: false)
        let old = NowPlaying(id: id, title: "影片", playing: true)
        let next = RemoteRequest(action: .nextChannel, id: id, now: now)
        let previous = RemoteRequest(action: .previousChannel, id: id, now: now)
        let skip = RemoteRequest(action: .backward, id: id, now: now)
        try verifyLive(next.controls(channel, now: now) && previous.controls(channel, now: now) &&
                       !next.controls(old) && !skip.controls(channel) && skip.controls(old), "Watch action isolation")
        let only = NowPlaying(id: id, title: "单台", playing: true, live: true, canStep: false)
        try verifyLive(!next.controls(only) && !skip.controls(only), "Single-channel controls")
        var replay = NowPlaying(id: id, title: "回看", playing: true, live: false, canSeek: false)
        let forward = RemoteRequest(action: .forward, id: id, now: now)
        let pause = RemoteRequest(action: .pause, id: id, now: now)
        try verifyLive(!skip.controls(replay, now: now) && !forward.controls(replay, now: now) &&
                       pause.controls(replay, now: now), "Replay controls before a seekable window")
        replay.canSeek = true
        guard let window = LiveWindow(start: 90, end: 113, current: 97),
              let backwardOffset = skip.seekOffset, let forwardOffset = forward.seekOffset else { throw LiveIssue.invalid }
        try verifyLive(skip.controls(replay, now: now) && forward.controls(replay, now: now) &&
                       !next.controls(replay, now: now) && pause.seekOffset == nil &&
                       skip.destination(at: 97, duration: .infinity) == nil &&
                       window.seek(by: backwardOffset) == 90 && window.seek(by: forwardOffset) == 107,
                       "Watch replay skips must use the moving window when duration is indefinite")
        let replayBytes = try JSONEncoder().encode(replay)
        try verifyLive(try JSONDecoder().decode(NowPlaying.self, from: replayBytes) == replay, "Replay capability")
        try verifyLive(!next.controls(channel, now: now.addingTimeInterval(6)) && !next.controls(UUID()), "Stale Watch")
        let data = try JSONEncoder().encode(channel)
        try verifyLive(try JSONDecoder().decode(NowPlaying.self, from: data) == channel && data.count < 256,
                       "Watch snapshot")
        let oldBytes = Data(#"{"title":"old","playing":false}"#.utf8)
        let legacy = try JSONDecoder().decode(NowPlaying.self, from: oldBytes)
        try verifyLive(legacy.live == nil && legacy.canSeek == nil && old.supportsSeeking, "Old Watch")
    }

    private static func gateway() async throws {
        let fixture = LiveFixture()
        let api = fixture.gateway
        let catalog = try await api.catalog()
        let channel = catalog.channels[0]
        try verifyLive(channel.lines.count == 2 && channel.lines[1].direct == nil, "Disabled/admin-only lines")
        let logo = try api.logoRequest(channel)
        try verifyLive(logo.url?.path == "/api/live/logo/c" && logo.url?.query == nil &&
                       logo.value(forHTTPHeaderField: "Authorization") == "Bearer fixture", "Logo authorization")
        let guide = try await api.guide(for: channel)
        let program = guide[0]
        try verifyLive(program.isCurrent(at: 100) && !program.canReplay(at: 149) && program.canReplay(at: 150),
                       "Guide boundary")
        let options = LiveAttempt.plan(for: .channel(channel, program: program), catalog: catalog,
                                       preferred: "b", direct: true)
        let calls: [LivePlayRequest] = options.compactMap {
            if case .host(let call) = $0.source { return call }
            return nil
        }
        try verifyLive(calls.count == options.count && calls.map(\.mode) == ["auto", "auto", "remux", "audio", "hardware"]
                       && calls[0].lineId == "b" && calls[1].lineId == "a"
                       && calls.allSatisfy { $0.start == 100 && $0.end == 150 }, "Replay lost range or mode order")
        let enabled = LiveCatalog(workspaceId: catalog.workspaceId, channels: [channel], recordings: [],
                                  settings: .init(software: true, timeshiftMinutes: 10), ffmpeg: true)
        let direct = LiveAttempt.plan(for: .channel(channel), catalog: enabled, direct: true)
        try verifyLive(direct.first?.source == .native(URL(string: "https://example.invalid/allowed.m3u8")!) &&
                       direct.filter { if case .native = $0.source { return true }; return false }.count == 1,
                       "Non-opted-in direct playback")
        guard case .host(let software) = direct.last?.source, software.mode == "software" else {
            throw LiveIssue.invalid
        }
        let shifts = LiveAttempt.plan(for: .channel(channel), catalog: enabled, timeshift: true)
        try verifyLive(shifts.count == 2 && shifts.allSatisfy {
            if case .host(let body) = $0.source { return body.mode == "timeshift" }
            return false
        }, "Time-shift fell through to live")
        let recording = LiveAttempt.plan(for: .recording(catalog.recordings[0]), catalog: catalog)
        guard case .host(let replay) = recording.first?.source else { throw LiveIssue.invalid }
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(replay)) as? [String: String]
        try verifyLive(json == ["recordingId": "r"], "Replay body must contain only recordingId")
        let lease = try await api.open(calls[0], workspace: catalog.workspaceId)
        try verifyLive(lease.url.absoluteString == "http://192.168.1.2:9001/api/live/stream/abc/index.m3u8",
                       "Ticket leaked credentials or origin changed")
        async let a: Void = lease.close()
        async let b: Void = lease.close()
        _ = await (a, b)
        let requests = await fixture.requests
        try verifyLive(requests.map { $0.url?.lastPathComponent } == ["catalog", "guide", "play", "stop"],
                       "Play/stop order or duplicate stop")
        try verifyLive(requests[2].timeoutInterval == 42 && requests[3].timeoutInterval == 5 &&
                       requests.prefix(2).allSatisfy { $0.timeoutInterval != LiveGateway.openTimeout },
                       "Only play should use the longer FFmpeg opening timeout")
        for request in requests.suffix(2) {
            try verifyLive(request.httpMethod == "POST" &&
                           request.value(forHTTPHeaderField: "X-Meridian-Workspace") == catalog.workspaceId &&
                           request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture" &&
                           request.value(forHTTPHeaderField: "Content-Type") == "application/json", "Missing API headers")
        }
        let stop = try JSONDecoder().decode([String: String].self, from: requests[3].httpBody!)
        try verifyLive(stop == ["sessionId": "abc"], "Session stop body")
        let origin = requests[2].url!
        for invalid in ["//external.invalid/a", "https://external.invalid/a", "/api/live/stream/other/index.m3u8",
                        "/api/live/stream/abc/index.m3u8?token=unsafe", "/api/live/stream/abc/../bad",
                        "/api/live/stream/abc/%2e%2e/index.m3u8", "/api/live/stream/abc/recording.mp4"] {
            let ticket = LiveTicket(sessionId: "abc", path: invalid, format: "hls", mode: "proxy", encoder: nil)
            try verifyLive((try? ticket.mediaURL(on: origin)) == nil, "Unsafe ticket path")
        }
        let ticket = LiveTicket(sessionId: "abc", path: "/api/live/stream/abc/recording.mp4", format: "mp4",
                                mode: "recording", encoder: nil)
        try verifyLive(try ticket.mediaURL(on: origin).lastPathComponent == "recording.mp4", "Recording ticket")
        do {
            _ = try await api.open(calls[0], workspace: "bad\nheader")
            try verifyLive(false, "Unsafe workspace")
        } catch LiveIssue.invalid {}
        let bad = LiveFixture(corrupt: true)
        do {
            _ = try await bad.gateway.open(calls[0], workspace: "ok")
            try verifyLive(false, "Corrupt ticket")
        } catch LiveIssue.invalid {}
        try verifyLive(await bad.requests.map { $0.url?.lastPathComponent } == ["play", "stop"],
                       "Invalid ticket not closed")
    }

    private static func delayedStop() async throws {
        let fixture = LiveFixture(hold: true)
        let job = Task {
            try await fixture.gateway.open(LivePlayRequest(channelId: "a", lineId: "b", mode: "auto"), workspace: "w")
        }
        for _ in 0..<200 {
            if await fixture.waiting { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        try verifyLive(await fixture.waiting, "No pending play")
        job.cancel()
        await fixture.release()
        do {
            _ = try await job.value
            try verifyLive(false, "Cancelled request returned a ticket")
        } catch is CancellationError {}
        try verifyLive(await fixture.requests.map { $0.url?.lastPathComponent } == ["play", "stop"],
                       "Late response left a ticket open")
    }
}
