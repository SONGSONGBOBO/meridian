import AVFoundation
import AVKit
import Combine
import SwiftUI

// This URL is entered on the watch. It never comes from a phone snapshot.
struct WatchLiveView: View {
    @Environment(\.scenePhase) private var phase
    @State private var address = ""
    @State private var player: AVPlayer?
    @State private var status = ""
    @State private var probe: Task<Void, Never>?

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                if let player {
                    VideoPlayer(player: player)
                        .aspectRatio(16 / 9, contentMode: .fit)
                        .privacySensitive()
                    Button("停止") { stop() }
                } else {
                    TextField("HTTPS 直播地址", text: $address)
                        .privacySensitive()
                    Button("在手表上试播") { start() }
                        .disabled(address.isEmpty)
                        .tint(.mint)
                    Text("只用公开的 HTTPS 视频地址，不含账号或查询参数。仅前台试播，兼容性取决于系统和视频源。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if !status.isEmpty {
                    Text(status).font(.footnote).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .navigationTitle("手表试播")
        .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.didPlayToEndTimeNotification)
            .receive(on: DispatchQueue.main)) { notification in
            guard let item = notification.object as? AVPlayerItem, player?.currentItem === item else { return }
            stop(message: "播放结束。")
        }
        .onChange(of: phase) { _, value in
            if value != .active, player != nil { stop() }
            if value == .background { address = "" }
        }
        .onDisappear {
            address = ""
            stop()
        }
    }

    private func start() {
        guard let url = LiveURL.external(address, watch: true) else {
            status = "请填写不含凭据和查询参数的 HTTPS 地址。"
            return
        }
        stop()
        address = ""
        status = "正在检查视频轨和播放进度…"
        let instance = AVPlayer(url: url)
        instance.currentItem?.preferredPeakBitRate = 300_000
        player = instance
        instance.play()
        probe = Task { @MainActor in
            var heartbeat = LiveHeartbeat(now: ProcessInfo.processInfo.systemUptime)
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                guard !Task.isCancelled, player === instance else { return }
                guard let item = instance.currentItem, item.status != .failed, instance.status != .failed else {
                    stop(message: "手表无法播放此视频。请改用 iPhone 播放并在手表上遥控。")
                    return
                }
                let time = instance.currentTime().seconds
                let size = item.presentationSize
                let video = size.width > 0 && size.height > 0 &&
                    item.tracks.contains { $0.isEnabled && $0.assetTrack?.mediaType == .video }
                // watchOS has VideoPlayer but no AVPlayerItemVideoOutput.
                // This verifies only the video track, dimensions and clock.
                let state = heartbeat.sample(now: ProcessInfo.processInfo.systemUptime, seconds: time,
                                             frame: video ? time : nil,
                                             paused: heartbeat.confirmed && instance.timeControlStatus == .paused)
                switch state {
                case .starting: break
                case .playing: status = "检测到视频轨，进度正常。"
                case .paused: status = "已暂停"
                case .buffering: status = "正在缓冲…"
                case .noVideo, .stalled:
                    stop(message: "未确认视频持续播放。请换用低码率 HLS 或在 iPhone 上播放。")
                    return
                }
            }
        }
    }

    private func stop(message: String = "") {
        probe?.cancel()
        probe = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        status = message
    }
}
