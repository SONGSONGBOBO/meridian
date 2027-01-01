#if os(iOS)
import AVFoundation
import UIKit
import WatchConnectivity

@MainActor
final class PhoneRemote: NSObject, WCSessionDelegate {
    static let shared = PhoneRemote()
    private weak var player: AVPlayer?
    private var session: WCSession?
    private var id: UUID?
    private var title = ""
    private var visible = false
    private var last: NowPlaying?

    func activate() {
        guard session == nil, UIDevice.current.userInterfaceIdiom == .phone, WCSession.isSupported() else { return }
        session = .default
        session?.delegate = self
        session?.activate()
    }

    func attach(_ player: AVPlayer, name: String) {
        guard session != nil else { return }
        self.player = player
        id = UUID()
        title = String(name.prefix(80))
        changed()
    }

    func detach(_ player: AVPlayer?) {
        guard self.player === player else { return }
        self.player = nil
        id = nil
        title = ""
        changed()
    }

    func visibilityChanged(_ active: Bool) {
        visible = active
        changed()
    }

    private var snapshot: NowPlaying {
        guard visible, let player, player.currentItem?.status != .failed else { return .idle }
        return NowPlaying(id: id, title: title, playing: player.rate != 0)
    }

    // Invalidate the visible watch UI only. Never queue commands or persist media metadata.
    func changed() {
        guard let session, session.activationState == .activated, session.isReachable else {
            last = nil
            return
        }
        let current = snapshot
        guard last != current else { return }
        last = current
        session.sendMessageData(Data([1]), replyHandler: nil)
    }

    private func handle(_ request: RemoteRequest) -> NowPlaying {
        guard visible, UIApplication.shared.applicationState == .active else { return .idle }
        if request.controls(id), let player, let item = player.currentItem, item.status == .readyToPlay {
            switch request.action {
            case .status: break
            case .play:
                if item.duration.seconds.isFinite && player.currentTime().seconds >= item.duration.seconds {
                    player.seek(to: .zero)
                }
                player.play()
            case .pause: player.pause()
            case .forward, .backward:
                if let target = request.destination(at: player.currentTime().seconds, duration: item.duration.seconds) {
                    player.seek(to: CMTime(seconds: target, preferredTimescale: 600))
                }
            }
        }
        return snapshot
    }

    nonisolated func session(_ session: WCSession, didReceiveMessageData data: Data,
                             replyHandler: @escaping (Data) -> Void) {
        guard let request = try? JSONDecoder().decode(RemoteRequest.self, from: data) else {
            replyHandler(Data())
            return
        }
        Task { @MainActor in
            replyHandler((try? JSONEncoder().encode(handle(request))) ?? Data())
        }
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {}
    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}
    nonisolated func sessionDidDeactivate(_ session: WCSession) { session.activate() }
}
#endif
