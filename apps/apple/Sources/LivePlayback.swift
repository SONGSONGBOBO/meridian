import AVFoundation
import Foundation
import Observation

@MainActor @Observable
final class LivePlayback {
    let directory: LiveDirectory
    private(set) var player = AVPlayer()
    private(set) var target: LiveTarget
    private(set) var line: LiveLine?
    private(set) var phase = LiveHeartbeat.State.starting
    private(set) var failure: String?
    private(set) var finished = false
    private(set) var attempt = ""
    private(set) var route = ""
    private(set) var diagnostics = VideoDiagnostics.general
    private(set) var window: LiveWindow?
    private(set) var direct = false
    private(set) var timeshift = false
    private(set) var ready = false
    private(set) var paused = false

    @ObservationIgnored private var run: Task<Void, Never>?
    @ObservationIgnored private var observer: [NSObjectProtocol] = []
    @ObservationIgnored private var inspect: Task<Void, Never>?
    @ObservationIgnored private var ended = false
    @ObservationIgnored private var failedToFinish = false
    @ObservationIgnored private var sought = false
    @ObservationIgnored private var resumeAt: Double?
    @ObservationIgnored private let lineup: [LiveChannel]

    init(directory: LiveDirectory, target: LiveTarget) {
        self.directory = directory
        self.target = target
        let visible = directory.visible.filter { !$0.lines.isEmpty }
        lineup = visible.count > 1 && visible.contains(where: { $0.id == target.channel?.id })
            ? visible : directory.channels.filter { !$0.lines.isEmpty }
        player.allowsExternalPlayback = false
    }

    var waiting: Bool { phase == .starting || phase == .buffering }
    var canStep: Bool { target.channel != nil && lineup.count > 1 }
    var canSeek: Bool { !target.isLive && ready && window != nil }
    var canShift: Bool { target.isLive && directory.catalog != nil && directory.catalog?.ffmpeg != false }
    var canDirect: Bool { target.isLive && directory.catalog != nil && target.channel?.lines.contains { $0.direct != nil } == true }

    func step(_ delta: Int) {
        guard canStep, let id = target.channel?.id,
              let next = LiveHistory.neighbor(of: id, in: lineup, step: delta) else { return }
        target = .channel(next)
        start()
    }

    func change(_ value: LiveTarget) {
        target = value
        start()
    }

    func retry() {
        start(preferred: line?.id, direct: direct, timeshift: timeshift)
    }

    func start(preferred: String? = nil, direct: Bool = false, timeshift: Bool = false) {
        stop()
        failure = nil
        finished = false
        attempt = ""
        line = nil
        self.direct = direct
        self.timeshift = timeshift
        resumeAt = nil
        let attempts = LiveAttempt.plan(for: target, catalog: directory.catalog,
                                        preferred: preferred, direct: direct, timeshift: timeshift)
        guard !attempts.isEmpty else { failure = LiveIssue.notReady.errorDescription; return }
        #if !os(macOS)
        do { try AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback) }
        catch { failure = "系统音频会话不可用，请稍后重试。"; return }
        #endif
        run = Task {
            var last: Error = LiveIssue.unsupported
            for (index, option) in attempts.enumerated() {
                if Task.isCancelled { return }
                line = option.line
                attempt = option.label
                if index > 0 { attempt += " · 重试 \(index)/\(attempts.count - 1)" }
                var lease: LiveLease?
                do {
                    let url: URL
                    switch option.source {
                    case .native(let directURL):
                        url = directURL
                        route = "本机直连"
                    case .host(let request):
                        guard let api = directory.gateway, let catalog = directory.catalog else {
                            throw LiveIssue.invalid
                        }
                        let issued = try await api.open(request, workspace: catalog.workspaceId)
                        lease = issued
                        try Task.checkCancellation()
                        url = issued.url
                        route = issued.description
                    }
                    try await play(url)
                } catch { last = error }
                if !Task.isCancelled { unload() }
                if let lease { await lease.close() }
                if Task.isCancelled { return }
                if case LiveIssue.ended = last {
                    finished = true
                    break
                }
                if case ClientError.http(let code) = last, code == 401 || code == 409 { break }
            }
            if !finished { failure = liveMessage(last) }
            run = nil
        }
    }

    private func play(_ url: URL) async throws {
        try Task.checkCancellation()
        if player.status == .failed {
            player = AVPlayer()
            player.allowsExternalPlayback = false
        }
        // No bearer, custom resource loader, persistent URL cache of our own,
        // or forced software conversion. AVFoundation chooses its native decoder.
        let item = AVPlayerItem(url: url)
        let frames = LiveFrames(item: item)
        observe(item)
        player.replaceCurrentItem(with: item)
        // Automatic fallback must not undo a pause on the previous line.
        if !paused { player.play() }
        #if os(iOS)
        PhoneRemote.shared.attach(player, name: target.title, live: self)
        #endif
        var heartbeat = LiveHeartbeat(now: ProcessInfo.processInfo.systemUptime)
        var inspected = false
        var recorded = false
        var restored = false
        defer { item.remove(frames.output) }
        while true {
            try await Task.sleep(for: .milliseconds(400))
            try Task.checkCancellation()
            guard player.currentItem === item else { throw CancellationError() }
            if failedToFinish || item.status == .failed || player.status == .failed { throw LiveIssue.unsupported }
            if ended { throw target.isLive ? LiveIssue.stalled : LiveIssue.ended }
            let now = ProcessInfo.processInfo.systemUptime
            #if os(iOS)
            let couldSeek = canSeek
            #endif
            if item.status == .readyToPlay {
                if !ready { ready = true }
                #if os(macOS)
                // AVPlayerView also exposes pause and resume in its own full-screen controls.
                if heartbeat.confirmed {
                    let userPause = player.timeControlStatus == .paused
                    if userPause != paused { paused = userPause }
                }
                #endif
                if !restored, let resumeAt, !target.isLive {
                    restored = true
                    seek(to: resumeAt)
                }
                if !inspected && item.presentationSize.width > 0 {
                    inspected = true
                    inspect = Task {
                        let result = await VideoDiagnostics.inspect(item)
                        if !Task.isCancelled, player.currentItem === item { diagnostics = result }
                    }
                }
            }
            if sought {
                heartbeat = LiveHeartbeat(now: now)
                sought = false
            }
            let time = player.currentTime()
            let seconds = time.seconds
            updateWindow(item, current: seconds)
            let previous = phase
            let frame = frames.timestamp(at: time)
            let next = heartbeat.sample(now: now, seconds: seconds, frame: frame, paused: paused)
            if next != previous { phase = next }
            #if os(iOS)
            if next != previous || couldSeek != canSeek { PhoneRemote.shared.changed() }
            #endif
            switch next {
            case .noVideo: throw LiveIssue.noVideo
            case .stalled: throw LiveIssue.stalled
            case .playing:
                if !recorded, let channel = target.channel {
                    recorded = true
                    directory.watched(channel)
                }
                if !target.isLive, seconds.isFinite, seconds > 0 { resumeAt = seconds }
            case .paused, .buffering, .starting: break
            }
        }
    }

    // Buffer starvation and failed rate changes must still run the watchdog.
    nonisolated static func isAudioInterruption(_ reason: String?, rate: Float) -> Bool {
        rate == 0 && reason == AVPlayer.RateDidChangeReason.audioSessionInterrupted.rawValue
    }

    private func observe(_ item: AVPlayerItem) {
        let center = NotificationCenter.default
        observer = [
            center.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main) {
                [weak self, weak item] _ in
                Task { @MainActor in
                    if let self, let item, self.player.currentItem === item { self.ended = true }
                }
            },
            center.addObserver(forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main) {
                [weak self, weak item] _ in
                Task { @MainActor in
                    if let self, let item, self.player.currentItem === item { self.failedToFinish = true }
                }
            }
        ]
        #if !os(macOS)
        observer.append(center.addObserver(forName: AVPlayer.rateDidChangeNotification, object: player,
                                           queue: .main) { [weak self, weak item] note in
            let reason = note.userInfo?[AVPlayer.rateDidChangeReasonKey] as? String
            Task { @MainActor in
                guard let self, let item, self.player.currentItem === item,
                      Self.isAudioInterruption(reason, rate: self.player.rate) else { return }
                self.setPaused(true)
            }
        })
        observer.append(center.addObserver(forName: AVAudioSession.routeChangeNotification,
                                           object: AVAudioSession.sharedInstance(), queue: .main) {
            [weak self, weak item] note in
            guard let reason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
                  let previous = note.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription
            else { return }
            let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
            guard previous.outputs.contains(where: { old in !outputs.contains { $0.uid == old.uid } }) else { return }
            Task { @MainActor in
                guard let self, let item, self.player.currentItem === item else { return }
                self.setPaused(true)
            }
        })
        #endif
    }

    private func updateWindow(_ item: AVPlayerItem, current: Double) {
        let ranges = item.seekableTimeRanges.map(\.timeRangeValue)
        let active = ranges.last { current >= $0.start.seconds && current <= $0.end.seconds } ?? ranges.last
        var value = active.flatMap { LiveWindow(start: $0.start.seconds, end: $0.end.seconds, current: current) }
        if value == nil && !target.isLive {
            value = LiveWindow(start: 0, end: item.duration.seconds, current: current)
        }
        if window != value { window = value }
    }

    func seek(to seconds: Double) {
        guard ready, seconds.isFinite else { return }
        sought = true
        player.seek(to: CMTime(seconds: seconds, preferredTimescale: 600))
    }

    func backToLive() {
        if timeshift || !target.isLive {
            if let channel = target.channel { change(.channel(channel)) }
        } else if let window {
            seek(to: window.end)
            setPaused(false)
        } else {
            retry()
        }
    }

    func setPaused(_ value: Bool) {
        guard player.currentItem != nil else { return }
        paused = value
        if value { player.pause() } else { player.play() }
        #if os(iOS)
        PhoneRemote.shared.changed()
        #endif
    }

    func stop() {
        run?.cancel()
        run = nil
        paused = false
        unload()
    }

    private func unload() {
        #if os(iOS)
        PhoneRemote.shared.detach(player)
        #endif
        inspect?.cancel()
        inspect = nil
        observer.forEach { NotificationCenter.default.removeObserver($0) }
        observer.removeAll()
        player.pause()
        player.replaceCurrentItem(with: nil)
        ready = false
        phase = paused ? .paused : .starting
        window = nil
        ended = false
        failedToFinish = false
        sought = false
        route = ""
        diagnostics = VideoDiagnostics.general
    }
}
