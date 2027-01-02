import Foundation

enum LiveURL {
    static func isLAN(_ host: String) -> Bool {
        let octets = host.split(separator: ".", omittingEmptySubsequences: false)
        let ip = octets.compactMap { UInt8($0) }
        guard octets.count == 4, ip.count == 4, ip.map(String.init).joined(separator: ".") == host else {
            return false
        }
        return ip[0] == 10 || ip[0] == 127 || (ip[0] == 192 && ip[1] == 168)
            || (ip[0] == 172 && (16...31).contains(ip[1])) || (ip[0] == 100 && (64...127).contains(ip[1]))
    }

    // Never feed a Meridian session back into a saved source, or accept a URL
    // carrying HTTP Basic credentials. Only the Viewer has LAN ATS exceptions.
    static func external(_ input: String, relativeTo base: URL? = nil, watch: Bool = false) -> URL? {
        let raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty, raw.utf8.count <= 8192, !raw.contains("\\"),
              raw.rangeOfCharacter(from: .controlCharacters) == nil,
              let url = URL(string: raw, relativeTo: base)?.absoluteURL,
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.user == nil, parts.password == nil, parts.fragment == nil,
              let host = parts.host, !host.isEmpty, !host.contains("%"),
              parts.port.map({ (1...65535).contains($0) }) ?? true,
              let scheme = parts.scheme?.lowercased(),
              scheme == "https" || (!watch && scheme == "http" && isLAN(host)),
              !watch || parts.query == nil else { return nil }
        let path = parts.path.lowercased().split(separator: "/").filter { $0 != "." }.joined(separator: "/")
        guard !path.contains("api/live/stream/"), !path.contains("%"), !path.contains("\\") else { return nil }
        return url
    }

    static func displayName(_ input: String, fallback: String) -> String {
        let name = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !name.contains("://"), !name.contains("?"), !name.contains("/api/"),
              !name.lowercased().contains("bearer "), name.rangeOfCharacter(from: .controlCharacters) == nil
        else { return fallback }
        return String(name.prefix(80))
    }
}

// Wall-clock watchdog: an AVPlayer periodic time observer stops firing on a
// stall. A changing media clock on its own could just be an audio track.
struct LiveHeartbeat {
    enum State: Equatable {
        case starting, playing, paused, buffering, noVideo, stalled
    }

    static let startupTimeout: TimeInterval = 18
    static let stallTimeout: TimeInterval = 12
    private var since: TimeInterval
    private var lastFrame: Double?
    private var lastClock: Double?
    private(set) var confirmed = false

    init(now: TimeInterval) {
        since = now
    }

    mutating func sample(now: TimeInterval, seconds: Double, frame: Double?, paused: Bool) -> State {
        if paused {
            since = now
            lastFrame = nil
            lastClock = nil
            return .paused
        }
        if let frame, frame.isFinite, seconds.isFinite {
            if let lastFrame, let lastClock, frame > lastFrame, seconds > lastClock {
                confirmed = true
                since = now
            }
            self.lastFrame = frame
            self.lastClock = seconds
        }
        if !confirmed { return now - since >= Self.startupTimeout ? .noVideo : .starting }
        if now - since >= Self.stallTimeout { return .stalled }
        return now - since >= 2 ? .buffering : .playing
    }
}
