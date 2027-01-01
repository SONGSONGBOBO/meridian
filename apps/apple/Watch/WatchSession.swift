import Foundation
import WatchConnectivity

@MainActor
final class WatchSession: NSObject, WatchTransport, WCSessionDelegate {
    var onChange: (() -> Void)?
    private var activating = false

    #if targetEnvironment(simulator)
    // On a newly installed simulator the connectivity daemon may not have
    // registered the bundle yet. An early activate() can then hang indefinitely.
    // Count from installation, not each launch. Physical watches skip this.
    private let registrationDeadline: Date = {
        let home = URL(fileURLWithPath: NSHomeDirectory())
        let installed = try? home.resourceValues(forKeys: [.creationDateKey]).creationDate
        return min(installed ?? Date(), Date()).addingTimeInterval(60)
    }()
    #endif

    var state: WatchLink {
        #if targetEnvironment(simulator)
        if registrationDeadline > Date() { return .preparing(until: registrationDeadline) }
        #endif
        let session = WCSession.default
        guard session.activationState == .activated else { return .notActivated }
        if session.iOSDeviceNeedsUnlockAfterRebootForReachability { return .locked }
        return session.isReachable ? .reachable : .unreachable
    }

    func activate() {
        guard !activating else { return }
        activating = true
        let session = WCSession.default
        session.delegate = self
        session.activate()
    }

    func send(_ request: RemoteRequest, reply: @escaping @MainActor (NowPlaying?) -> Void) {
        guard let data = try? JSONEncoder().encode(request) else { reply(nil); return }
        WCSession.default.sendMessageData(data) { response in
            let value = try? JSONDecoder().decode(NowPlaying.self, from: response)
            Task { @MainActor in reply(value) }
        } errorHandler: { _ in
            Task { @MainActor in reply(nil) }
        }
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        Task { @MainActor in
            activating = false
            // A failed activation already has a retry scheduled. Don't spin.
            if state == .activated { onChange?() }
        }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor in onChange?() }
    }
    nonisolated func sessionCompanionAppInstalledDidChange(_ session: WCSession) {
        Task { @MainActor in onChange?() }
    }
    nonisolated func session(_ session: WCSession, didReceiveMessageData messageData: Data) {
        Task { @MainActor in onChange?() }
    }
    nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        guard applicationContext["refresh"] is String else { return }
        Task { @MainActor in onChange?() }
    }
}
