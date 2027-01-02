import Combine
import Foundation

@MainActor
protocol WatchTransport: AnyObject {
    var state: WatchLink { get }
    var onChange: (() -> Void)? { get set }
    func activate()
    func send(_ request: RemoteRequest, reply: @escaping @MainActor (NowPlaying?) -> Void)
}

enum WatchLink: Equatable {
    case preparing(until: Date), notActivated, locked, unreachable, reachable
}

@MainActor
final class WatchRemote: ObservableObject {
    enum State: Equatable {
        case preparing(until: Date), connecting, confirming, unlock, disconnected, openPhone, connected(NowPlaying)
    }

    @Published private(set) var state = State.connecting
    @Published private(set) var busy = false
    private let transport: WatchTransport
    private var active = false
    private var sequence = 0
    private var needsRefresh = false
    private var retry = RemoteRetry()
    private var timer: Task<Void, Never>?

    init(transport: WatchTransport) {
        self.transport = transport
        transport.onChange = { [weak self] in self?.sync() }
    }

    var item: NowPlaying? {
        if case .connected(let value) = state { return value }
        return nil
    }

    func visible(_ value: Bool) {
        active = value
        invalidate()
        state = .connecting
        refresh()
    }

    func refresh() {
        retry = RemoteRetry()
        sync()
    }

    private func invalidate() {
        sequence += 1
        timer?.cancel()
        timer = nil
        busy = false
        needsRefresh = false
    }

    // A single timer covers activation, retry backoff or one in-flight request.
    private func schedule(after delay: Duration, _ work: @escaping @MainActor (WatchRemote) -> Void) {
        timer?.cancel()
        timer = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self, !Task.isCancelled, active else { return }
            timer = nil
            work(self)
        }
    }

    private func reconnect(_ reason: State) {
        invalidate()
        state = reason
        if let delay = retry.next() {
            schedule(after: delay) { $0.sync() }
        } else if reason == .connecting || reason == .confirming {
            state = .disconnected
        }
    }

    private func sync() {
        guard active else { return }
        switch transport.state {
        case .preparing(let until):
            state = .preparing(until: until)
            schedule(after: .seconds(max(0, until.timeIntervalSinceNow))) { $0.sync() }
        case .notActivated:
            reconnect(.connecting)
            transport.activate()
        case .locked: reconnect(.unlock)
        case .unreachable: reconnect(.connecting)
        case .reachable:
            if busy { needsRefresh = true }
            else { send(.status) }
        }
    }

    func send(_ action: RemoteRequest.Action) {
        guard active, !busy, action == .status || item?.id != nil else { return }
        let request = RemoteRequest(action: action, id: item?.id)
        guard action == .status || request.controls(item ?? .idle) else { return }
        guard transport.state == .reachable else { sync(); return }
        busy = true
        sequence += 1
        let current = sequence
        let failure: State = action == .status && state != .confirming ? .connecting : .confirming
        schedule(after: .seconds(RemoteRequest.timeout)) { $0.finish(current, nil, failure) }
        transport.send(request) { [weak self] reply in
            self?.finish(current, reply, failure)
        }
    }

    private func finish(_ current: Int, _ value: NowPlaying?, _ failure: State) {
        guard current == sequence, active else { return }
        let refreshPending = needsRefresh
        invalidate()
        guard transport.state == .reachable else { sync(); return }
        guard let value else { reconnect(failure); return }
        if value.phoneInactive == true {
            reconnect(.openPhone)
        } else {
            retry = RemoteRetry()
            state = .connected(value)
        }
        if refreshPending { sync() }
    }
}
