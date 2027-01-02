import Foundation

enum LiveIssue: Error, LocalizedError {
    case address, manifest, empty, tooLarge, encoding, invalid, noVideo, stalled, unsupported, ended, notReady

    var errorDescription: String? {
        switch self {
        case .address: "请使用 HTTPS 地址或局域网 IPv4 的 HTTP 地址，不要包含用户名、密码或临时播放票据。"
        case .manifest: "这是单个 HLS 流，请选择「直播地址」直接播放。"
        case .empty: "列表中没有可用频道。请检查 M3U / TXT 内容和链接格式。"
        case .tooLarge: "列表超过 4 MiB 或 5,000 个频道，请拆分后再试。"
        case .encoding: "无法读取频道列表，请使用 UTF-8 编码的 M3U 或 TXT 文件。"
        case .invalid: "直播数据无效，请刷新频道或检查主机版本。"
        case .noVideo: "未检测到连续视频帧。请换一条线路或检查编码格式。"
        case .stalled: "视频画面已停滞。请检查网络或更换线路。"
        case .unsupported: "无法播放这条线路。请检查地址、网络和系统支持的媒体格式。"
        case .ended: "播放结束"
        case .notReady: "当前没有可播放的线路或已完成的录像。"
        }
    }
}

struct LiveLine: Decodable, Identifiable, Sendable, Equatable {
    let id: String
    let name: String
    let transport: String
    let directUrl: String?
    let sourceId: String
    var enabled: Bool?

    enum CodingKeys: String, CodingKey {
        case id, name, transport = "protocol", directUrl, sourceId, enabled
    }

    var direct: URL? { directUrl.flatMap { LiveURL.external($0) } }
    var label: String {
        let title = LiveURL.displayName(name, fallback: "线路")
        guard !transport.isEmpty, transport.utf8.count <= 12,
              transport.utf8.allSatisfy({ (48...57).contains($0) || (97...122).contains($0) })
        else { return title }
        return "\(title) · \(transport.uppercased())"
    }
}

struct LiveChannel: Decodable, Identifiable, Sendable, Equatable {
    let id: String
    let name: String
    let number: Int
    let group: String
    let tvgId: String
    let logo: String?
    var lines: [LiveLine]

    var title: String { LiveURL.displayName(name, fallback: "频道 \(number)") }
    var heading: String { number > 0 ? "\(number)  \(title)" : title }
    var category: String { LiveURL.displayName(group, fallback: "未分组") }

    func matches(_ term: String) -> Bool {
        let text = term.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty || Int(text) == number || title.localizedCaseInsensitiveContains(text)
            || category.localizedCaseInsensitiveContains(text) || tvgId.localizedCaseInsensitiveContains(text)
    }
}

struct LiveProgram: Decodable, Sendable, Equatable {
    let title: String
    let start: Int64
    let end: Int64
    let description: String
    let catchup: Bool

    func isCurrent(at now: Int64) -> Bool { start <= now && now < end }
    func canReplay(at now: Int64) -> Bool { catchup && start < end && end <= now }
}

struct LiveGuide: Decodable, Sendable {
    let programs: [LiveProgram]
}

struct LiveRecording: Decodable, Identifiable, Sendable, Equatable {
    let id: String
    let channelId: String
    let title: String
    let start: Int64
    let end: Int64
    let status: String
    let error: String?

    var state: String {
        switch status {
        case "scheduled": "已预约"
        case "recording": "录制中"
        case "ready": "可回放"
        case "failed": "录制失败"
        case "cancelled": "已取消"
        default: "未知状态"
        }
    }
}

struct LiveCatalog: Decodable, Sendable {
    struct Settings: Decodable, Sendable {
        let software: Bool?
        let timeshiftMinutes: Int?
    }

    let workspaceId: String
    var channels: [LiveChannel]
    let recordings: [LiveRecording]
    let settings: Settings?
    let ffmpeg: Bool?

    // Only decode viewer data. Administrative source URLs never become playback URLs.
    func validate() throws {
        guard Self.validWorkspace(workspaceId),
              Set(channels.map(\.id)).count == channels.count,
              Set(recordings.map(\.id)).count == recordings.count,
              channels.allSatisfy({ channel in
                  !channel.id.isEmpty && Set(channel.lines.map(\.id)).count == channel.lines.count
                      && channel.lines.allSatisfy { !$0.id.isEmpty }
              }) else { throw LiveIssue.invalid }
    }

    static func validWorkspace(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 512 && value.utf8.allSatisfy { (33...126).contains($0) }
    }
}

enum LiveMode: String, Sendable {
    case auto, proxy, remux, audio, hardware, software, timeshift

    var label: String {
        switch self {
        case .auto: "自动"
        case .proxy: "代理"
        case .remux: "重新封装"
        case .audio: "转换音轨"
        case .hardware: "主机硬件转码"
        case .software: "主机软件转码"
        case .timeshift: "主机时移"
        }
    }
}

struct LivePlayRequest: Encodable, Sendable, Equatable {
    var channelId: String?
    var lineId: String?
    var mode: LiveMode.RawValue?
    var start: Int64?
    var end: Int64?
    var recordingId: String?
}

enum LiveTarget: Sendable, Equatable {
    case channel(LiveChannel, program: LiveProgram? = nil)
    case recording(LiveRecording)

    var channel: LiveChannel? {
        if case .channel(let channel, _) = self { return channel }
        return nil
    }

    var title: String {
        switch self {
        case .channel(let channel, let program):
            return program.map { "\(channel.heading) · \($0.title)" } ?? channel.heading
        case .recording(let recording):
            return LiveURL.displayName(recording.title, fallback: "录像回放")
        }
    }

    var isLive: Bool {
        if case .channel(_, nil) = self { return true }
        return false
    }
}

struct LiveAttempt: Sendable, Equatable {
    enum Source: Sendable, Equatable {
        case native(URL)
        case host(LivePlayRequest)
    }

    let line: LiveLine?
    let source: Source

    var label: String {
        let method: String
        switch source {
        case .native: method = "本机直连"
        case .host(let request):
            method = request.mode.flatMap(LiveMode.init(rawValue:))?.label ?? "录像回放"
        }
        return line.map { "\($0.label) · \(method)" } ?? method
    }

    static func plan(for target: LiveTarget, catalog: LiveCatalog?, preferred: String? = nil,
                     direct: Bool = false, timeshift: Bool = false) -> [Self] {
        switch target {
        case .recording(let recording):
            guard catalog != nil, recording.status == "ready", !recording.id.isEmpty else { return [] }
            return [Self(line: nil, source: .host(LivePlayRequest(recordingId: recording.id)))]
        case .channel(let channel, let program):
            var lines = channel.lines
            if let preferred, let index = lines.firstIndex(where: { $0.id == preferred }) {
                lines.insert(lines.remove(at: index), at: 0)
            }
            guard let first = lines.first else { return [] }
            func hosted(_ line: LiveLine, _ mode: LiveMode) -> Self {
                Self(line: line, source: .host(LivePlayRequest(channelId: channel.id, lineId: line.id,
                    mode: mode.rawValue, start: program?.start, end: program?.end)))
            }
            let native = lines.compactMap { line in
                line.direct.map { Self(line: line, source: .native($0)) }
            }
            guard let catalog else { return program == nil && !timeshift ? native : [] }
            if timeshift {
                guard program == nil, catalog.ffmpeg != false else { return [] }
                return lines.map { hosted($0, .timeshift) }
            }
            var result = direct && program == nil ? native : []
            result += lines.map { hosted($0, .auto) }
            if catalog.ffmpeg != false {
                var modes: [LiveMode] = [.remux, .audio, .hardware]
                if catalog.settings?.software != false { modes.append(.software) }
                result += modes.map { hosted(first, $0) }
            }
            return result
        }
    }
}

// Persist only opaque identifiers, never URLs, paths, signed ticket data or titles.
struct LiveHistory: Codable, Equatable {
    private(set) var favorites = [String]()
    private(set) var recent = [String]()

    mutating func toggle(_ id: String) {
        if let index = favorites.firstIndex(of: id) {
            favorites.remove(at: index)
        } else {
            favorites.insert(id, at: 0)
            favorites = Array(favorites.prefix(500))
        }
    }

    mutating func watched(_ id: String) {
        recent.removeAll { $0 == id }
        recent.insert(id, at: 0)
        recent = Array(recent.prefix(40))
    }

    mutating func remove(_ id: String) {
        favorites.removeAll { $0 == id }
        recent.removeAll { $0 == id }
    }

    static func neighbor(of id: String, in channels: [LiveChannel], step: Int) -> LiveChannel? {
        guard !channels.isEmpty, let index = channels.firstIndex(where: { $0.id == id }) else { return nil }
        let delta = step < 0 ? -1 : 1
        return channels[(index + delta + channels.count) % channels.count]
    }
}

struct LiveWindow: Equatable {
    let start: Double
    let end: Double
    let current: Double

    init?(start: Double, end: Double, current: Double) {
        guard start.isFinite, end.isFinite, current.isFinite, end - start >= 2 else { return nil }
        self.start = start
        // Stay inside the seekable range rather than seeking to its exclusive upper bound.
        self.end = end - 1
        self.current = min(max(current, start), self.end)
    }

    func seek(by delta: Double) -> Double { min(end, max(start, current + delta)) }
}
