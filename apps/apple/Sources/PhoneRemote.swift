#if os(iOS)
import AVFoundation
import UIKit
import WatchConnectivity

@MainActor
final class PhoneRemote: NSObject, WCSessionDelegate {
    static let shared = PhoneRemote()
    private weak var player: AVPlayer?
    private weak var live: LivePlayback?
    private var session: WCSession?
    private var id: UUID?
    private var title = ""
    private var visible = false
    private var last: NowPlaying?
    private var wasReachable = false
    private var activating = false
    private var retry = RemoteRetry()
    private var pending: Task<Void, Never>?
    private var generation = 0

    private func activate() {
        guard UIDevice.current.userInterfaceIdiom == .phone, WCSession.isSupported() else { return }
        let session = WCSession.default
        if self.session == nil {
            self.session = session
            session.delegate = self
        }
        guard session.activationState == .notActivated, !activating else { return }
        activating = true
        session.activate()
    }

    func attach(_ player: AVPlayer, name: String, live: LivePlayback? = nil) {
        guard session != nil else { return }
        self.player = player
        self.live = live
        id = UUID()
        title = LiveURL.displayName(name, fallback: live == nil ? "影片" : "直播")
        changed()
    }

    func detach(_ player: AVPlayer?) {
        guard self.player === player else { return }
        self.player = nil
        live = nil
        id = nil
        title = ""
        changed()
    }

    func visibilityChanged(_ active: Bool) {
        // A message from the watch may launch the phone app in the background.
        // Activate to answer with .inactive, without granting playback control.
        if active || session == nil { activate() }
        guard visible != active else { return }
        visible = active
        pending?.cancel()
        if !active, player != nil { id = UUID() }
        retry = RemoteRetry()
        changed()
    }

    private var snapshot: NowPlaying {
        guard visible, UIApplication.shared.applicationState == .active else { return .inactive }
        guard let player else { return .idle }
        if let live {
            return NowPlaying(id: id, title: title, playing: !live.paused,
                              live: live.target.isLive, buffering: live.waiting, canStep: live.canStep,
                              canSeek: live.canSeek)
        }
        guard player.currentItem?.status == .readyToPlay else { return .idle }
        return NowPlaying(id: id, title: title, playing: player.rate != 0)
    }

    private func retryLater() {
        guard visible, let delay = retry.next() else { return }
        pending?.cancel()
        pending = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            self?.activate()
            self?.changed()
        }
    }

    // Only invalidate the watch UI. No player data is queued while offline.
    func changed() {
        guard let session, session.activationState == .activated,
              session.isPaired, session.isWatchAppInstalled else {
            last = nil
            return
        }
        let reachable = session.isReachable
        let current = snapshot
        guard last != current || reachable != wasReachable else { return }
        pending?.cancel()
        generation += 1
        let sent = generation
        last = current
        wasReachable = reachable
        guard reachable else {
            // The phone may not yet see an open watch after a reboot. Replace
            // the previous hint with an opaque nonce. Never queue a command,
            // a session identifier, or a title.
            do { try session.updateApplicationContext(["refresh": UUID().uuidString]) }
            catch {
                last = nil
                retryLater()
            }
            return
        }
        session.sendMessageData(Data([1]), replyHandler: nil) { [weak self] _ in
            Task { @MainActor in
                guard let self, sent == self.generation else { return }
                self.last = nil
                self.retryLater()
            }
        }
    }

    private func handle(_ request: RemoteRequest) async -> NowPlaying {
        guard session?.activationState == .activated else { return .inactive }
        guard request.controls(snapshot), let player, let item = player.currentItem else { return snapshot }
        switch request.action {
        case .status: break
        case .play:
            if let live { live.setPaused(false); break }
            if item.duration.seconds.isFinite && player.currentTime().seconds >= item.duration.seconds {
                guard await player.seek(to: .zero), request.controls(snapshot.id) else { return snapshot }
            }
            player.play()
        case .pause:
            if let live { live.setPaused(true) } else { player.pause() }
        case .previousChannel, .nextChannel:
            live?.step(request.action == .nextChannel ? 1 : -1)
        case .forward, .backward:
            if let live {
                // Catch-up HLS can have a moving seekable range and no finite duration.
                if let window = live.window, let offset = request.seekOffset {
                    live.seek(to: window.seek(by: offset))
                }
            } else if let target = request.destination(at: player.currentTime().seconds, duration: item.duration.seconds) {
                await player.seek(to: CMTime(seconds: target, preferredTimescale: 600),
                                  toleranceBefore: .zero, toleranceAfter: .zero)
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
            let value = await handle(request)
            // The reply already carries the new state. Avoid a second round
            // trip when AVPlayer's rate observer reports this same change.
            if session.activationState == .activated {
                last = value
                wasReachable = session.isReachable
                retry = RemoteRetry()
            }
            replyHandler((try? JSONEncoder().encode(value)) ?? Data())
        }
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        Task { @MainActor in
            activating = false
            if state == .activated { changed() }
            else if state == .notActivated { retryLater() }
        }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor in changed() }
    }
    nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
        Task { @MainActor in changed() }
    }
    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {
        Task { @MainActor in
            pending?.cancel()
            if player != nil { id = UUID() }
            last = nil
        }
    }
    nonisolated func sessionDidDeactivate(_ session: WCSession) {
        Task { @MainActor in
            activating = false
            activate()
        }
    }
}
#endif
