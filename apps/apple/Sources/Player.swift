import SwiftUI
import AVKit

@MainActor @Observable
final class Playback {
    private(set) var player: AVPlayer?
    private(set) var failure: String?
    private(set) var diagnostic = VideoDiagnostics.general
    private var stream: Stream?
    private var playing: Entry?
    private var timer: Any?
    private var status: NSKeyValueObservation?
    private var rate: NSKeyValueObservation?

    func start(connection: Connection, entry: Entry, resume: Bool, shelf: Shelf) async {
        do {
            #if !os(macOS)
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
            #endif
            let client = connection.client
            guard try await client.capabilities().scope == connection.caps.scope else { throw ClientError.changed }
            let file = try await client.inspect(entry)
            try Task.checkCancellation()
            let source = try Stream(client: client, entry: file)
            stream = source
            guard try await source.asset.load(.isPlayable) else { throw ClientError.unsupported }
            try Task.checkCancellation()
            let item = AVPlayerItem(asset: source.asset)
            item.preferredForwardBufferDuration = 12
            let player = AVPlayer(playerItem: item)
            self.player = player
            playing = file
            status = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
                Task { @MainActor in
                    guard let self, self.player?.currentItem === item else { return }
                    if item.status == .failed {
                        self.failure = ClientError.unsupported.errorDescription
                        #if os(iOS)
                        PhoneRemote.shared.detach(self.player)
                        #endif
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
            if resume, let record = shelf.checkpoint(file) {
                await player.seek(to: CMTime(seconds: record.seconds, preferredTimescale: 600))
            }
            try Task.checkCancellation()
            timer = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 10, preferredTimescale: 1),
                                                   queue: .main) { [weak self] _ in
                Task { @MainActor in self?.save(to: shelf) }
            }
            #if os(iOS)
            PhoneRemote.shared.attach(player, name: file.name)
            #endif
            rate = player.observe(\.rate, options: .new) { [weak self] player, _ in
                let paused = player.rate == 0
                Task { @MainActor in
                    if paused { self?.save(to: shelf) }
                    #if os(iOS)
                    PhoneRemote.shared.changed()
                    #endif
                }
            }
            player.play()
        } catch {
            if !Task.isCancelled { failure = (error as? ClientError ?? .unsupported).errorDescription }
        }
    }

    func save(to shelf: Shelf) {
        guard let playing, let player, let duration = player.currentItem?.duration.seconds else { return }
        shelf.record(playing, seconds: player.currentTime().seconds, duration: duration)
    }

    func stop(shelf: Shelf) {
        #if os(iOS)
        PhoneRemote.shared.detach(player)
        #endif
        status = nil
        rate = nil
        if let timer { player?.removeTimeObserver(timer) }
        timer = nil
        save(to: shelf)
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
    @State private var showDiagnostic = false

    var body: some View {
        VStack(spacing: 0) {
            #if !os(tvOS)
            HStack {
                Button("完成") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Text(entry.name).font(.headline).lineLimit(1)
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
                    VStack(spacing: 20) {
                        Text(failure)
                        Button("返回详情") { dismiss() }
                    }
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
            if entry.kind == "video", showDiagnostic {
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
        .task { await playback.start(connection: connection, entry: entry, resume: resume, shelf: shelf) }
        .onChange(of: phase) { _, next in
            if next == .background {
                playback.player?.pause()
                playback.save(to: shelf)
            }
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
        controller.allowsPictureInPicturePlayback = false
        return controller
    }
    func updateUIViewController(_ view: AVPlayerViewController, context: Context) {}
}
#endif
