import Foundation

struct NowPlaying: Codable, Equatable, Sendable {
    let id: UUID?
    let title: String
    let playing: Bool
    // Optional so older viewers and watches can still exchange snapshots.
    var phoneInactive: Bool?
    var live: Bool?
    var buffering: Bool?
    var canStep: Bool?
    var canSeek: Bool?

    var supportsChannelChange: Bool { id != nil && live == true && canStep != false }
    var supportsSeeking: Bool { id != nil && live != true && canSeek != false }

    static let idle = NowPlaying(id: nil, title: "", playing: false)
    static let inactive = NowPlaying(id: nil, title: "", playing: false, phoneInactive: true)
}

// Only used for activation, state queries and invalidations. Never retry a command.
struct RemoteRetry {
    private static let seconds = [1, 2, 4, 8, 15, 30]
    private var index = 0

    mutating func next() -> Duration? {
        guard index < Self.seconds.count else { return nil }
        defer { index += 1 }
        return .seconds(Self.seconds[index])
    }
}

struct RemoteRequest: Codable, Sendable {
    enum Action: String, Codable, Sendable { case status, play, pause, backward, forward, previousChannel, nextChannel }
    static let timeout: TimeInterval = 5
    let action: Action
    let id: UUID?
    let sentAt: Date?

    init(action: Action, id: UUID?, now: Date = Date()) {
        self.action = action
        self.id = id
        sentAt = action == .status ? nil : now
    }

    // A live message can arrive after the watch has already timed out, even
    // if the same movie is still open. A status request never mutates playback.
    func controls(_ current: UUID?, now: Date = Date()) -> Bool {
        guard action != .status, id != nil, id == current, let sentAt else { return false }
        return abs(now.timeIntervalSince(sentAt)) < Self.timeout
    }

    func controls(_ snapshot: NowPlaying, now: Date = Date()) -> Bool {
        guard snapshot.phoneInactive != true, controls(snapshot.id, now: now) else { return false }
        switch action {
        case .previousChannel, .nextChannel: return snapshot.supportsChannelChange
        case .forward, .backward: return snapshot.supportsSeeking
        case .play, .pause: return true
        case .status: return false
        }
    }

    var seekOffset: Double? {
        switch action {
        case .forward: 10
        case .backward: -10
        default: nil
        }
    }

    func destination(at seconds: Double, duration: Double) -> Double? {
        guard let seekOffset, seconds.isFinite, duration.isFinite, duration > 0 else { return nil }
        return min(duration, max(0, seconds + seekOffset))
    }
}
