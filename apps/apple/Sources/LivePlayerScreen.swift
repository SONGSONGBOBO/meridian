import AVKit
import SwiftUI

#if !os(macOS)
private final class LiveSurface: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
}

private struct NativeVideo: UIViewRepresentable {
    let player: AVPlayer

    func makeUIView(context: Context) -> LiveSurface {
        let view = LiveSurface()
        (view.layer as? AVPlayerLayer)?.player = player
        return view
    }

    func updateUIView(_ view: LiveSurface, context: Context) {
        if let layer = view.layer as? AVPlayerLayer, layer.player !== player { layer.player = player }
    }

    static func dismantleUIView(_ view: LiveSurface, coordinator: ()) {
        (view.layer as? AVPlayerLayer)?.player = nil
    }
}
#endif

struct LivePlayerScreen: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @State private var playback: LivePlayback
    @State private var controls = true
    @State private var guide = false
    @State private var details = false
    @State private var autoHide: Task<Void, Never>?

    init(directory: LiveDirectory, target: LiveTarget) {
        _playback = State(initialValue: LivePlayback(directory: directory, target: target))
    }

    var body: some View {
        Group {
            #if os(macOS)
            VStack(spacing: 0) {
                header
                ZStack {
                    SystemPlayer(player: playback.player)
                    message
                }
                footer
            }
            .frame(minWidth: 590, idealWidth: 1000, minHeight: 440, idealHeight: 650)
            #else
            ZStack {
                NativeVideo(player: playback.player).ignoresSafeArea().allowsHitTesting(false)
                #if os(iOS)
                Color.clear.contentShape(Rectangle()).onTapGesture { reveal(!controls) }
                #else
                if !controls {
                    Button { reveal(true) } label: {
                        Rectangle().fill(Color.clear).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("显示直播控制")
                    .onMoveCommand { direction in
                        switch direction {
                        case .up: playback.step(-1)
                        case .down: playback.step(1)
                        default: reveal(true)
                        }
                    }
                }
                #endif
                message
                if controls || playback.finished || playback.failure != nil {
                    VStack(spacing: 0) {
                        header
                        Spacer(minLength: 0)
                        footer
                    }
                }
            }
            #endif
        }
        .background(Color.black.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .onAppear { playback.start() }
        .onDisappear {
            autoHide?.cancel()
            playback.stop()
        }
        .onChange(of: phase) { _, next in
            if next == .background { exit() }
        }
        .onChange(of: playback.phase) { _, state in
            if state == .playing { scheduleHide() }
            else if state == .paused { reveal(true) }
        }
        .onChange(of: playback.failure) { _, failure in
            if failure != nil { reveal(true) }
        }
        .sheet(isPresented: $guide) {
            if let channel = playback.target.channel, let gateway = playback.directory.gateway {
                LiveGuideView(channel: channel, gateway: gateway) { target in
                    playback.change(target)
                    reveal(true)
                }
            }
        }
        #if os(tvOS)
        .onPlayPauseCommand { playback.setPaused(!playback.paused) }
        .onExitCommand {
            if controls { exit() } else { reveal(true) }
        }
        #endif
    }

    private func exit() {
        autoHide?.cancel()
        playback.stop()
        dismiss()
    }

    private func reveal(_ visible: Bool) {
        controls = visible
        if visible { scheduleHide() }
        else { autoHide?.cancel() }
    }

    private func scheduleHide() {
        #if os(iOS)
        autoHide?.cancel()
        guard !voiceOver, !details, !guide, playback.phase == .playing else { return }
        autoHide = Task {
            do { try await Task.sleep(for: .seconds(6)) } catch { return }
            if playback.phase == .playing, !guide, !details { controls = false }
        }
        #endif
    }

    private var header: some View {
        HStack(spacing: television ? 30 : 12) {
            Button { exit() } label: { Image(systemName: "xmark").frame(minWidth: 32, minHeight: 44) }
                .accessibilityLabel("停止并退出")
                #if os(macOS)
                .keyboardShortcut(.cancelAction)
                #endif
            VStack(alignment: .leading, spacing: 4) {
                Text(playback.target.title).font(.headline).lineLimit(1)
                if !playback.attempt.isEmpty {
                    Text(playback.attempt).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 2)
            if let channel = playback.target.channel {
                let saved = playback.directory.displayedFavorite(channel)
                Button { playback.directory.toggle(channel) } label: {
                    Image(systemName: saved ? "star.fill" : "star").frame(minWidth: 32, minHeight: 44)
                }.accessibilityLabel(saved ? "取消收藏" : "收藏频道")
                if playback.directory.catalog != nil {
                    Button { guide = true } label: {
                        Image(systemName: "calendar").frame(minWidth: 32, minHeight: 44)
                    }.accessibilityLabel("节目单和回看")
                }
            }
            options
        }
        .padding(.horizontal, television ? 38 : 14)
        .padding(.vertical, television ? 28 : 6)
        .background(.black.opacity(0.72))
    }

    private var options: some View {
        Menu {
            if let channel = playback.target.channel {
                ForEach(channel.lines) { line in
                    Button(line.label) {
                        playback.start(preferred: line.id, direct: playback.direct && line.direct != nil,
                                       timeshift: playback.timeshift)
                    }
                }
                if playback.canDirect {
                    Button(playback.direct ? "通过电脑播放" : "尝试允许直连的线路") {
                        playback.start(preferred: playback.line?.id, direct: !playback.direct)
                    }
                }
                if playback.canShift && !playback.timeshift {
                    Button("开启主机时移") { playback.start(preferred: playback.line?.id, timeshift: true) }
                }
                if !playback.target.isLive || playback.timeshift {
                    Button("返回直播") { playback.backToLive() }
                }
            }
            Button(details ? "隐藏播放信息" : "显示播放信息") { details.toggle() }
            Button("重新连接") { playback.retry() }
        } label: {
            Image(systemName: "ellipsis.circle").frame(minWidth: 32, minHeight: 44)
        }.accessibilityLabel("线路、时移和播放信息")
    }

    @ViewBuilder private var message: some View {
        if playback.failure != nil || playback.finished {
            VStack(spacing: television ? 24 : 12) {
                Text(playback.failure ?? "播放结束").multilineTextAlignment(.center).font(.headline)
                Button(playback.finished ? "再次播放" : "重试") { playback.retry() }
            }.padding().frame(maxWidth: television ? 780 : 380)
        } else if playback.waiting && !playback.paused {
            ProgressView(playback.phase == .buffering ? "正在缓冲…" : "正在等待视频帧…")
                .padding().background(.black.opacity(0.6), in: RoundedRectangle(cornerRadius: 12))
                .allowsHitTesting(false)
        }
    }

    private var footer: some View {
        VStack(spacing: television ? 20 : 6) {
            if details {
                Text(playback.route).font(.caption)
                Text(playback.diagnostics).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            if let window = playback.window {
                HStack {
                    Text(playback.target.isLive ? "可回退 \(clockText(window.current - window.start))" :
                            clockText(window.current - window.start))
                    ProgressView(value: window.current - window.start, total: window.end - window.start)
                    if playback.target.isLive {
                        Button(window.end - window.current < 4 ? "直播中" : "回到直播") {
                            playback.backToLive()
                        }.disabled(window.end - window.current < 4 && !playback.timeshift)
                    } else {
                        Text(clockText(window.end - window.start))
                    }
                }.font(.caption.monospacedDigit())
            } else if playback.timeshift {
                Text("正在积累可回退的时移内容…").font(.caption)
            }
            HStack(spacing: television ? 36 : 10) {
                if playback.canStep {
                    icon("backward.end.fill", "上一频道") { playback.step(-1) }
                }
                if let window = playback.window {
                    icon("gobackward.30", "后退 30 秒") { playback.seek(to: window.seek(by: -30)) }
                }
                icon(playback.paused ? "play.fill" : "pause.fill", playback.paused ? "播放" : "暂停") {
                    playback.setPaused(!playback.paused)
                }
                .disabled(!playback.ready)
                #if os(macOS)
                .keyboardShortcut(.space, modifiers: [])
                #endif
                if let window = playback.window {
                    icon("goforward.30", "前进 30 秒") { playback.seek(to: window.seek(by: 30)) }
                }
                if playback.canStep {
                    icon("forward.end.fill", "下一频道") { playback.step(1) }
                }
                #if os(tvOS)
                icon("rectangle.expand.vertical", "隐藏控制，方向键上下换台") { reveal(false) }
                #endif
            }
            #if os(tvOS)
            Text("隐藏控制后上下换台，按确认键显示控制。").font(.caption).foregroundStyle(.secondary)
            #endif
        }
        .padding(.horizontal, television ? 40 : 14).padding(.vertical, television ? 24 : 8)
        .frame(maxWidth: .infinity).background(.black.opacity(0.72))
    }

    private func icon(_ symbol: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button { action(); scheduleHide() } label: {
            Image(systemName: symbol).font(.title3).frame(minWidth: 44, minHeight: 44)
        }.accessibilityLabel(Text(label))
    }
}
