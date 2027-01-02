#if os(macOS)
import AppKit
import Foundation
import Observation

struct SigningDevice: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let kind: String
    let model: String
    let platform: String
    let osVersion: String
    let online: Bool
    let activity: String
    let version: String?
    let installed: Bool?
    let enabled: Bool?
    let expiry: TimeInterval?
    let candidate: TimeInterval?
    let submitted: Bool?
    let next: TimeInterval?
    let checked: TimeInterval?
    let verified: TimeInterval?
    let lastAction: TimeInterval?
    let outcome: String?
    let message: String?
    let issue: String?
    let historical: Bool?

    var managed: Bool { enabled == true }
    var watch: Bool { platform == "watchOS" }
    var icon: String {
        switch kind {
        case "Apple TV": "appletv.fill"
        case "Apple Watch": "applewatch"
        case "iPad": "ipad"
        default: "iphone"
        }
    }

    var title: String { name.isEmpty ? kind : name }
    var canInstall: Bool { online && activity == "idle" && issue == nil && submitted != true && !watch }
    var canRenew: Bool { online && installed == true && expiry != nil && issue == nil && submitted != true && !watch }
    var expires: Date? { expiry.map(Date.init(timeIntervalSince1970:)) }
    var renewAfter: Date? { expires?.addingTimeInterval(-48 * 3600) }

    var menuStatus: String {
        if !online { return "设备离线" }
        if submitted == true { return "安装待核实" }
        if issue != nil { return "需要检查" }
        if outcome == "changed" { return "请重新确认设备" }
        if candidate != nil {
            if activity == "running" { return "等待应用退出" }
            if activity == "unknown" { return "等待确认设备状态" }
            return "待安装"
        }
        if let expires, expires <= Date() { return "签名已到期" }
        if outcome == "unchanged" { return "等待新签名" }
        return managed ? "自动续签" : "未开启自动续签"
    }

    var protection: String {
        if !online { return "设备离线，重新连接后再检查。" }
        switch activity {
        case "idle": return "未检测到 Meridian 进程。安装前会间隔 12 秒再次确认。"
        case "running": return "Meridian 正在运行，暂停播放或退到后台也会推迟安装。"
        default: return "无法确认应用是否退出，已暂停安装。"
        }
    }
}

struct SigningReport: Decodable, Sendable {
    let devices: [SigningDevice]
    let message: String
    let error: String?
}

enum SigningCommand: String, Sendable {
    case status, tick, enable, disable, prepare, install, update, discard

    var label: String {
        switch self {
        case .status: "正在读取设备与签名"
        case .tick: "正在检查自动续签"
        case .enable: "正在验证并保存工程"
        case .disable: "正在关闭自动续签"
        case .prepare: "正在请求签名并验证安装包"
        case .install: "正在检查运行状态并安全安装"
        case .update: "正在构建并检查安装条件"
        case .discard: "正在清除本机待安装包"
        }
    }

    func run(helper: URL?, target: String?, project: URL?) -> SigningReport {
        let failure = SigningReport(devices: [], message: "",
                                    error: "签名工具不可用，请检查 Mac 客户端是否完整，并确认已安装 Xcode。")
        guard let helper, helper.isFileURL else { return failure }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
        var args = ["-IB", helper.path, rawValue]
        if let target { args.append(contentsOf: ["--target", target]) }
        if let project { args.append(contentsOf: ["--project", project.path]) }
        process.arguments = args
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.standardInput = FileHandle.nullDevice
        do {
            try process.run()
            let bytes = output.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            let response = try JSONDecoder().decode(SigningReport.self, from: bytes)
            guard process.terminationStatus == 0 || response.error != nil else { return failure }
            return response
        } catch { return failure }
    }
}

@MainActor @Observable
final class SigningCenter {
    static let shared = SigningCenter()
    static let windowID = "device-signing"
    private(set) var devices = [SigningDevice]()
    private(set) var working: SigningCommand?
    private(set) var project: URL?
    private(set) var warning: String?
    private(set) var menuVisible = false
    var selection: String?
    @ObservationIgnored private var timer: Task<Void, Never>?
    @ObservationIgnored private var wake: NSObjectProtocol?
    @ObservationIgnored private var refreshPending = false

    var selected: SigningDevice? { devices.first { $0.id == selection } ?? devices.first }
    var managedCount: Int { devices.filter(\.managed).count }

    init() {
        if let saved = UserDefaults.standard.url(forKey: "Meridian.viewerProject") {
            project = Self.findRoot(saved)
        }
        if project == nil { project = Self.findRoot(Bundle.main.bundleURL) }
    }

    static func findRoot(_ start: URL) -> URL? {
        var folder = start.resolvingSymlinksInPath()
        for _ in 0..<7 {
            let file = folder.appendingPathComponent("apps/apple/Meridian.xcodeproj/project.pbxproj")
            if FileManager.default.fileExists(atPath: file.path) { return folder }
            folder.deleteLastPathComponent()
        }
        return nil
    }

    func chooseProject() {
        let panel = NSOpenPanel()
        panel.prompt = "选择工程"
        panel.title = "选择可信的本机 Meridian 工程目录"
        panel.message = "选择包含 apps/apple 的工程目录，或其中的 Meridian.xcodeproj。签名时会通过 Xcode 构建此工程。"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.treatsFilePackagesAsDirectories = true
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        guard let root = Self.findRoot(url) else {
            warning = "未找到 apps/apple/Meridian.xcodeproj。请先将完整工程解压到 Mac。"
            return
        }
        project = root
        UserDefaults.standard.set(root, forKey: "Meridian.viewerProject")
        warning = nil
    }

    func start() {
        guard wake == nil else { return }
        wake = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.run(.tick) }
        }
        run(.tick)
    }

    func run(_ action: SigningCommand, device: SigningDevice? = nil) {
        if working != nil {
            if action == .status { refreshPending = true }
            return
        }
        timer?.cancel()
        working = action
        warning = nil
        let root = project
        let helper = Bundle.main.url(forResource: "MeridianSigning", withExtension: "py")
        let target = device?.id
        Task {
            let response = await Task.detached(priority: action == .tick ? .utility : .userInitiated) {
                action.run(helper: helper, target: target, project: root)
            }.value
            self.working = nil
            self.accept(response)
            if refreshPending {
                refreshPending = false
                run(.status)
            } else {
                scheduleNextCheck()
            }
        }
    }

    func accept(_ response: SigningReport) {
        warning = response.error
        if response.error == nil || !response.devices.isEmpty {
            devices = response.devices
            selection = selected?.id
        }
        menuVisible = managedCount > 0
    }

    // In-process only. Re-evaluate wall time on wake. A tick before the next
    // deadline reads local state only, without polling a sleeping television.
    private func scheduleNextCheck() {
        let due = devices.filter(\.managed).compactMap(\.next).min()
        guard let due = due ?? (warning != nil ? Date().timeIntervalSince1970 + 900 : nil) else { return }
        let delay = min(3600, max(warning == nil ? 5 : 900, due - Date().timeIntervalSince1970))
        timer = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            self?.run(.tick)
        }
    }
}

final class SigningAppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        SigningCenter.shared.start()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        let center = SigningCenter.shared
        return !center.menuVisible && center.working == nil
    }
}
#endif
