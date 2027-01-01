import SwiftUI
import WatchConnectivity

@main
struct MeridianWatch: App {
    @Environment(\.scenePhase) private var phase
    @StateObject private var remote = WatchRemote()

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                ScrollView {
                    VStack(spacing: 8) {
                        if let item = remote.item, item.id != nil {
                            Text(item.playing ? "正在播放" : "已暂停").font(.caption2).foregroundStyle(.mint)
                            Text(item.title).font(.headline).lineLimit(2).truncationMode(.middle)
                                .privacySensitive()
                            HStack(spacing: 4) {
                                control(.backward, "gobackward.10", "后退 10 秒")
                                control(item.playing ? .pause : .play, item.playing ? "pause.fill" : "play.fill",
                                        item.playing ? "暂停" : "播放").tint(.mint)
                                control(.forward, "goforward.10", "前进 10 秒")
                            }
                        } else {
                            Image(systemName: remote.item == nil ? "iphone.slash" : "play.rectangle")
                                .font(.title2).foregroundStyle(.mint).accessibilityHidden(true)
                            Text(remote.item == nil ? "连接 iPhone" : "等待播放").font(.headline)
                            Text(remote.item == nil ? "请打开手机端应用" : "请在 iPhone 上播放影片")
                                .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            Button("刷新") { remote.visible(true) }.tint(.mint)
                        }
                    }
                    .multilineTextAlignment(.center)
                    .disabled(remote.busy)
                }
                .navigationTitle("Meridian")
            }
            .onChange(of: phase, initial: true) { _, phase in remote.visible(phase == .active) }
        }
    }

    private func control(_ action: RemoteRequest.Action, _ symbol: String, _ label: String) -> some View {
        Button { remote.send(action) } label: {
            Image(systemName: symbol).frame(maxWidth: .infinity, minHeight: 44)
        }
        .buttonStyle(.bordered).buttonBorderShape(.circle).accessibilityLabel(Text(label))
    }
}

@MainActor
private final class WatchRemote: NSObject, ObservableObject, WCSessionDelegate {
    @Published private(set) var item: NowPlaying?
    @Published private(set) var busy = false
    private var active = false
    private var sequence = 0
    private var needsRefresh = false
    private var timeout: Task<Void, Never>?

    func visible(_ value: Bool) {
        active = value
        reset()
        guard active else { return }
        let session = WCSession.default
        session.delegate = self
        if session.activationState == .activated { send(.status) } else { session.activate() }
    }

    private func reset() {
        sequence += 1
        timeout?.cancel()
        busy = false
        needsRefresh = false
        item = nil
    }

    func send(_ action: RemoteRequest.Action) {
        let session = WCSession.default
        guard active, session.activationState == .activated, session.isReachable else { reset(); return }
        if busy {
            if action == .status { needsRefresh = true }
            return
        }
        guard let data = try? JSONEncoder().encode(RemoteRequest(action: action, id: item?.id)) else { return }
        busy = true
        sequence += 1
        let request = sequence
        timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            self?.finish(request, nil)
        }
        session.sendMessageData(data) { [weak self] data in
            let value = try? JSONDecoder().decode(NowPlaying.self, from: data)
            Task { @MainActor in self?.finish(request, value) }
        } errorHandler: { [weak self] _ in
            Task { @MainActor in self?.finish(request, nil) }
        }
    }

    private func finish(_ request: Int, _ value: NowPlaying?) {
        guard request == sequence else { return }
        sequence += 1
        timeout?.cancel()
        busy = false
        item = value
        if needsRefresh {
            needsRefresh = false
            send(.status)
        }
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        Task { @MainActor in send(.status) }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor in send(.status) }
    }
    nonisolated func session(_ session: WCSession, didReceiveMessageData messageData: Data) {
        Task { @MainActor in send(.status) }
    }
}
