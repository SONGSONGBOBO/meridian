import Foundation

struct NowPlaying: Codable, Equatable, Sendable {
    let id: UUID?
    let title: String
    let playing: Bool

    static let idle = NowPlaying(id: nil, title: "", playing: false)
}

struct RemoteRequest: Codable, Sendable {
    enum Action: String, Codable, Sendable { case status, play, pause, backward, forward }
    let action: Action
    let id: UUID?

    func controls(_ current: UUID?) -> Bool {
        action != .status && id != nil && id == current
    }

    func destination(at seconds: Double, duration: Double) -> Double? {
        guard action == .backward || action == .forward, seconds.isFinite,
              duration.isFinite, duration > 0 else { return nil }
        return min(duration, max(0, seconds + (action == .forward ? 10 : -10)))
    }
}
