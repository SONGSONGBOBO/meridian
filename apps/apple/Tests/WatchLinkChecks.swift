import Foundation

@MainActor
private final class TestWatch: WatchTransport {
    var state = WatchLink.notActivated
    var onChange: (() -> Void)?
    var activations = 0
    var requests: [RemoteRequest] = []
    var replies: [@MainActor (NowPlaying?) -> Void] = []

    func activate() { activations += 1 }
    func send(_ request: RemoteRequest, reply: @escaping @MainActor (NowPlaying?) -> Void) {
        requests.append(request)
        replies.append(reply)
    }
    func update(_ value: WatchLink) {
        state = value
        onChange?()
    }
    func waitForRequest(_ count: Int) async throws {
        let deadline = ContinuousClock.now + .seconds(8)
        while requests.count < count && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        try check(requests.count == count, "Unexpected Watch request count")
    }
}

extension Checks {
    static func watchLink() async throws {
        var retry = RemoteRetry()
        for seconds in [1, 2, 4, 8, 15, 30] {
            try check(retry.next() == .seconds(seconds), "Unexpected backoff")
        }
        try check(retry.next() == nil, "Unbounded retries")
        let link = TestWatch()
        let remote = WatchRemote(transport: link)
        let first = NowPlaying(id: UUID(), title: "A", playing: true)
        let second = NowPlaying(id: UUID(), title: "B", playing: false)
        remote.visible(true)
        try check(link.activations == 1 && link.requests.isEmpty, "Early request before activation")
        // A missed callback must not require the user to relaunch or tap Refresh.
        link.state = .reachable
        try await link.waitForRequest(1)
        try check(link.requests.map(\.action) == [.status], "Missed first connection")
        link.replies[0](first)
        remote.send(.forward)
        try check(link.requests.last?.controls(first.id) == true, "Wrong playback session")
        link.replies[1](nil)
        try check(remote.state == .confirming && !remote.busy, "Failed command retained controls")
        remote.send(.backward)
        try await link.waitForRequest(3)
        try check(link.requests.map(\.action) == [.status, .forward, .status], "Replayed failed command")
        link.update(.unreachable)
        link.replies[2](first)
        try check(remote.item == nil && !remote.busy, "Late reply after disconnect")
        link.update(.locked)
        try check(remote.state == .unlock, "Unlock hint")
        link.update(.reachable)
        link.replies[3](.inactive)
        try check(remote.state == .openPhone && remote.item == nil, "Inactive phone")
        link.update(.reachable)
        for _ in 0..<10 { link.onChange?() }
        try check(link.requests.count == 5, "Overlapping refresh")
        link.replies[4](.idle)
        try check(link.requests.count == 6, "Invalidations not coalesced")
        link.replies[5](second)
        link.replies[2](first)
        try check(remote.item == second, "Stale movie overwrote new session")
        remote.send(.play)
        remote.visible(false)
        link.replies[6](first)
        link.update(.reachable)
        try check(remote.item == nil && !remote.busy && link.requests.count == 7, "Background leak")
        remote.visible(true)
        try check(link.requests.count == 8 && link.requests.last?.id == nil, "No refresh on wake")
        link.replies[7](.idle)
        try check(remote.item == .idle && !remote.busy, "Idle after wake")
        remote.refresh()
        try await link.waitForRequest(10)
        link.replies[8](first)
        try check(remote.item == nil && remote.busy, "Timed-out reply accepted")
        link.replies[9](second)
        try check(remote.item == second && !remote.busy, "Timeout did not recover")
        let station = NowPlaying(id: UUID(), title: "7  山海", playing: true, live: true, buffering: false)
        remote.refresh()
        link.replies[10](station)
        remote.send(.forward)
        try check(link.requests.count == 11 && !remote.busy, "Seek dispatched on a live station")
        remote.send(.nextChannel)
        try check(link.requests[11].action == .nextChannel && link.requests[11].controls(station), "Watch channel change")
        link.replies[11](second)
        remote.send(.previousChannel)
        try check(link.requests.count == 12 && !remote.busy, "Channel change dispatched for a movie")
        var replay = NowPlaying(id: UUID(), title: "回看", playing: false, live: false, canSeek: false)
        link.onChange?()
        link.replies[12](replay)
        remote.send(.forward)
        remote.send(.backward)
        try check(link.requests.count == 13 && !remote.busy, "Seek dispatched before replay was ready")
        replay.canSeek = true
        link.onChange?()
        link.replies[13](replay)
        remote.send(.backward)
        try check(link.requests.last?.action == .backward && link.requests.last?.controls(replay) == true,
                  "Replay seek missing after a window became available")
        link.replies[14](replay)
        try check(remote.item == replay && !remote.busy, "Skipping resumed a paused replay")
        print("Passed Watch first activation, reconnection, backoff, stale replies and foreground checks")
    }
}
