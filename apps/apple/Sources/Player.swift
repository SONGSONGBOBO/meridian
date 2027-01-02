import SwiftUI
import AVKit

// A screen can retry the same file. "From beginning" ignores the old bookmark
// until this session has recorded a position of its own.
@MainActor
struct PlaybackProgress {
    private var recorded: Entry?
    private var file: Entry?
    private var canSave = false

    mutating func begin(_ file: Entry, resume: Bool, shelf: Shelf) -> Double? {
        self.file = file
        let restore = resume || recorded?.sameVersion(as: file) == true
        let target = restore ? shelf.checkpoint(file)?.seconds : nil
        canSave = target == nil
        return target
    }

    mutating func finishResume(_ finished: Bool) {
        canSave = finished
    }

    mutating func save(seconds: Double, duration: Double, shelf: Shelf) {
        guard canSave, let file, seconds.isFinite, seconds >= 0, duration.isFinite, duration > 0 else { return }
        shelf.record(file, seconds: seconds, duration: duration)
        recorded = file
    }
}

@MainActor @Observable
final class Playback {
    private(set) var player: AVPlayer?
    private(set) var failure: String?
    private(set) var diagnostic = VideoDiagnostics.general
    private var stream: Stream?
    private var progress = PlaybackProgress()
    private var timer: Any?
    private var status: NSKeyValueObservation?
    private var rate: NSKeyValueObservation?
    private var interruption: NSObjectProtocol?
    private var background = false

    // AVPlayer treats this as a hint. Preserve 12 s for ordinary bitrates and
    // aim for 24 MiB of forward data on larger streams, with a 6 s floor.
    private static let bufferTarget: Int64 = 24 * 1024 * 1024
    static func forwardBuffer(bytes: Int64, seconds: Double?) -> TimeInterval {
        guard bytes > 0, let seconds, seconds > 0, seconds.isFinite else { return 12 }
        return min(12, max(6, Double(bufferTarget) * seconds / Double(bytes)))
    }

    func setBackground(_ value: Bool, shelf: Shelf) {
        background = value
        if value {
            player?.pause()
            save(to: shelf)
        }
    }

    func start(connection: Connection, entry: Entry, resume: Bool, shelf: Shelf) async {
        failure = nil
        diagnostic = VideoDiagnostics.general
        do {
            #if !os(macOS)
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
            #endif
            let client = connection.client
            guard try await client.capabilities().scope == connection.caps.scope else { throw ClientError.changed }
            let file = try await client.inspect(entry)
            try Task.checkCancellation()
            shelf.begin(file)
            let source = try Stream(client: client, entry: file)
            stream = source
            try await source.prepare()
            try Task.checkCancellation()
            let item = AVPlayerItem(asset: source.asset)
            #if os(tvOS)
            let title = AVMutableMetadataItem()
            title.identifier = .commonIdentifierTitle
            title.value = file.mediaTitle as NSString
            title.extendedLanguageTag = "und"
            item.externalMetadata = [title]
            #endif
            var duration = file.duration
            if file.kind == "video", file.size > Self.bufferTarget, duration == nil {
                duration = try? await source.asset.load(.duration).seconds
                try Task.checkCancellation()
            }
            item.preferredForwardBufferDuration = Self.forwardBuffer(bytes: file.size, seconds: duration)
            let player = AVPlayer(playerItem: item)
            let target = progress.begin(file, resume: resume, shelf: shelf)
            self.player = player
            interruption = NotificationCenter.default.addObserver(
                forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main
            ) { [weak self, weak item] notification in
                let error = notification.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
                Task { @MainActor in
                    guard let self, let item, self.player?.currentItem === item else { return }
                    self.failure = Self.failureMessage(self.stream?.failure ?? error ?? item.error)
                    self.stop(shelf: shelf)
                }
            }
            status = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
                Task { @MainActor in
                    guard let self, self.player?.currentItem === item else { return }
                    if item.status == .failed {
                        self.failure = Self.failureMessage(self.stream?.failure ?? item.error)
                        self.stop(shelf: shelf)
                        return
                    }
                    if item.status == .readyToPlay, file.kind == "video" {
                        let result = await VideoDiagnostics.inspect(item)
                        guard self.player?.currentItem === item else { return }
                        self.diagnostic = result
                    }
                    #if os(iOS)
                    if item.status == .readyToPlay { PhoneRemote.shared.changed() }
                    #endif
                }
            }
            var finished = true
            if let target {
                finished = await player.seek(to: CMTime(seconds: target, preferredTimescale: 600))
            }
            try Task.checkCancellation()
            guard self.player === player else { return }
            progress.finishResume(finished)
            guard finished else {
                failure = (stream?.failure ?? item.error).map(Self.failureMessage) ?? "未能恢复播放位置，请重试。"
                stop(shelf: shelf)
                return
            }
            timer = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 10, preferredTimescale: 1),
                                                   queue: .main) { [weak self, weak player] _ in
                Task { @MainActor in
                    guard let self, let player, self.player === player else { return }
                    self.save(to: shelf)
                }
            }
            #if os(iOS)
            PhoneRemote.shared.attach(player, name: file.mediaTitle)
            #endif
            rate = player.observe(\.rate, options: .new) { [weak self] player, _ in
                let paused = player.rate == 0
                Task { @MainActor in
                    guard let self, self.player === player else { return }
                    if paused { self.save(to: shelf) }
                    #if os(iOS)
                    PhoneRemote.shared.changed()
                    #endif
                }
            }
            // Loading and the resume seek both suspend. The app may have
            // entered the background before the player was available to pause.
            if !background { player.play() }
        } catch {
            guard !Task.isCancelled else { return }
            failure = Self.failureMessage(stream?.failure ?? error)
            stop(shelf: shelf)
        }
    }

    static func failureMessage(_ error: Error?) -> String {
        if let client = error as? ClientError {
            switch client {
            case .tooLarge, .http(416): return ClientError.mediaChanged.localizedDescription
            default: return client.localizedDescription
            }
        }
        if let network = error as? URLError {
            return network.code == .timedOut
                ? "读取影片超时。请检查网络速度和电脑端共享状态。"
                : "无法读取影片。请确认电脑已开启共享，且两台设备连接到同一网络。"
        }
        return ClientError.unsupported.localizedDescription
    }

    func save(to shelf: Shelf) {
        guard let player, let item = player.currentItem, item.status == .readyToPlay else { return }
        progress.save(seconds: player.currentTime().seconds, duration: item.duration.seconds, shelf: shelf)
    }

    func stop(shelf: Shelf) {
        #if os(iOS)
        PhoneRemote.shared.detach(player)
        #endif
        status = nil
        rate = nil
        if let interruption { NotificationCenter.default.removeObserver(interruption) }
        interruption = nil
        if let timer { player?.removeTimeObserver(timer) }
        timer = nil
        save(to: shelf)
        shelf.endPlayback()
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        stream?.stop()
        stream = nil
    }
}

struct PlayerScreen: View {
    let connection: Connection
    let entry: Entry
    let resume: Bool
    @Environment(Shelf.self) private var shelf
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var playback = Playback()
    @State private var attempt = 0
    @State private var showDiagnostic = false

    var body: some View {
        VStack(spacing: 0) {
            #if !os(tvOS)
            HStack {
                Button("完成") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Text(entry.mediaTitle).font(.headline).lineLimit(1)
                if entry.kind == "video" {
                    Button { showDiagnostic.toggle() } label: {
                        Image(systemName: "info.circle")
                    }.accessibilityLabel("解码信息")
                }
            }.padding(.horizontal).frame(minHeight: 48)
            if showDiagnostic {
                Text(playback.diagnostic).font(.caption).padding(.horizontal).padding(.bottom, 8)
            }
            #endif
            Group {
                if let failure = playback.failure {
                    VStack(spacing: television ? 36 : 20) {
                        Text(failure)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: television ? 960 : 440)
                        HStack(spacing: television ? 48 : 24) {
                            Button("重试") {
                                playback.stop(shelf: shelf)
                                attempt += 1
                            }
                            .accessibilityIdentifier("player.retry")
                            Button("返回详情") { dismiss() }
                        }
                    }
                    .padding()
                } else if let player = playback.player {
                    SystemPlayer(player: player)
                } else {
                    ProgressView("正在打开原片…")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Color.black.ignoresSafeArea())
        .preferredColorScheme(.dark)
        #if os(tvOS)
        .ignoresSafeArea()
        .overlay(alignment: .top) {
            if entry.kind == "video", playback.player != nil, showDiagnostic {
                Text(playback.diagnostic)
                    .font(.caption).padding().background(.black.opacity(0.75), in: Capsule())
                    .padding(.top, 72).allowsHitTesting(false)
            }
        }
        .task(id: playback.diagnostic) {
            showDiagnostic = true
            do { try await Task.sleep(for: .seconds(6)) } catch { return }
            showDiagnostic = false
        }
        .onExitCommand { dismiss() }
        #elseif os(macOS)
        .frame(minWidth: 600, idealWidth: 960, minHeight: 400, idealHeight: 600)
        #endif
        .task(id: attempt) { await playback.start(connection: connection, entry: entry, resume: resume, shelf: shelf) }
        .onChange(of: phase, initial: true) { _, next in
            if next != .inactive { playback.setBackground(next == .background, shelf: shelf) }
        }
        .onDisappear { playback.stop(shelf: shelf) }
    }
}

#if os(macOS)
struct SystemPlayer: NSViewRepresentable {
    let player: AVPlayer
    func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.player = player
        view.controlsStyle = .floating
        view.showsFullScreenToggleButton = true
        return view
    }
    func updateNSView(_ view: AVPlayerView, context: Context) {
        if view.player !== player { view.player = player }
    }
}
#else
private struct SystemPlayer: UIViewControllerRepresentable {
    let player: AVPlayer
    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        controller.view.accessibilityIdentifier = "player.video"
        controller.allowsPictureInPicturePlayback = false
        return controller
    }
    func updateUIViewController(_ view: AVPlayerViewController, context: Context) {
        if view.player !== player { view.player = player }
    }
}
#endif
