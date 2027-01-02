import SwiftUI

@main
struct MeridianWatch: App {
    @Environment(\.scenePhase) private var phase
    @StateObject private var remote = WatchRemote(transport: WatchSession())

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                ScrollView {
                    VStack(spacing: 7) {
                        if let item = remote.item, item.id != nil {
                            Text(status(item))
                                .font(.caption2).foregroundStyle(.mint)
                            Text(item.title).font(.headline).lineLimit(2).truncationMode(.middle)
                                .privacySensitive()
                            HStack(spacing: 4) {
                                if item.live == true {
                                    control(.previousChannel, "backward.end.fill", "上一频道")
                                        .disabled(!item.supportsChannelChange)
                                } else {
                                    control(.backward, "gobackward.10", "后退 10 秒")
                                        .disabled(!item.supportsSeeking)
                                }
                                control(item.playing ? .pause : .play, item.playing ? "pause.fill" : "play.fill",
                                        item.playing ? "暂停" : "播放").tint(.mint)
                                if item.live == true {
                                    control(.nextChannel, "forward.end.fill", "下一频道")
                                        .disabled(!item.supportsChannelChange)
                                } else {
                                    control(.forward, "goforward.10", "前进 10 秒")
                                        .disabled(!item.supportsSeeking)
                                }
                            }
                        } else {
                            connection
                        }
                    }
                    .multilineTextAlignment(.center)
                    .disabled(remote.busy)
                    NavigationLink("在手表上试播") { WatchLiveView() }
                        .font(.footnote)
                }
                .navigationTitle("Meridian")
            }
            .onChange(of: phase, initial: true) { _, phase in remote.visible(phase == .active) }
        }
    }

    private func status(_ item: NowPlaying) -> String {
        if remote.busy { return "正在同步…" }
        if !item.playing { return "已暂停" }
        if item.buffering == true { return "正在缓冲…" }
        return item.live == true ? "iPhone 直播" : "正在播放"
    }

    @ViewBuilder private var connection: some View {
        switch remote.state {
        case .preparing(let until):
            Text("正在准备模拟器").font(.headline)
            ProgressView(timerInterval: Date()...max(Date(), until), countsDown: true).tint(.mint)
            Text("首次安装后自动连接").font(.footnote).foregroundStyle(.secondary)
        case .connecting:
            message("antenna.radiowaves.left.and.right", "正在连接 iPhone", "请保持手机端在前台")
        case .confirming:
            message("arrow.triangle.2.circlepath", "正在核对状态", "不会重复发送操作")
        case .unlock:
            message("lock", "请解锁 iPhone", "解锁后自动连接")
        case .disconnected:
            message("iphone.slash", "未连接", "请让 iPhone 靠近手表")
        case .openPhone:
            message("iphone", "已连接 iPhone", "请在手机上打开 Meridian")
        case .connected:
            message("play.rectangle", "等待播放", "请在 iPhone 上播放影片或直播")
        }
    }

    @ViewBuilder private func message(_ icon: String, _ title: String, _ detail: String) -> some View {
        Image(systemName: icon).font(.title2).foregroundStyle(.mint).accessibilityHidden(true)
        Text(title).font(.headline)
        Text(detail).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        Button(remote.state == .disconnected ? "重新连接" : "刷新") { remote.refresh() }.tint(.mint)
    }

    private func control(_ action: RemoteRequest.Action, _ symbol: String, _ label: String) -> some View {
        Button { remote.send(action) } label: {
            Image(systemName: symbol).frame(maxWidth: .infinity, minHeight: 44)
        }
        .buttonStyle(.bordered).buttonBorderShape(.circle).accessibilityLabel(Text(label))
    }
}
