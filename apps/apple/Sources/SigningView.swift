#if os(macOS)
import SwiftUI

struct SigningEntry: View {
    @Environment(\.openWindow) private var openWindow
    var body: some View {
        Button {
            NSApp.activate(ignoringOtherApps: true)
            openWindow(id: SigningCenter.windowID)
        } label: {
            Label("Apple 设备签名", systemImage: "checkmark.shield")
        }
        .help("管理设备签名、自动续签和安全安装")
        .accessibilityIdentifier("signing.open")
    }
}

struct SigningMenu: View {
    let center: SigningCenter
    var body: some View {
        SigningEntry()
        Divider()
        ForEach(center.devices.filter(\.managed)) { device in
            Text("\(device.title) · \(device.menuStatus)")
        }
        Button("检查设备") { center.run(.status) }.disabled(center.working != nil)
        Divider()
        Button("退出 Meridian") { NSApp.terminate(nil) }.disabled(center.working != nil)
    }
}

struct SigningView: View {
    let center: SigningCenter
    @State private var confirmation: SigningCommand?
    @State private var target: SigningDevice?

    private static let accent = Color(red: 0.02, green: 0.51, blue: 0.50)

    private var prompt: String {
        switch confirmation {
        case .enable: "开启自动续签？"
        case .discard: "清除本机待安装包？"
        default: "签名并覆盖安装当前工程？"
        }
    }

    var body: some View {
        HStack(spacing: 0) {
            sidebar
            Divider()
            VStack(spacing: 0) {
                if let warning = center.warning {
                    Label(warning, systemImage: "exclamationmark.triangle.fill")
                        .font(.callout).foregroundStyle(.orange).padding(.horizontal, 24).padding(.vertical, 12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(.orange.opacity(0.08))
                }
                if let device = center.selected {
                    ScrollView {
                        details(device).padding(26)
                    }
                    Divider()
                    actions(device)
                } else if center.working != nil {
                    ProgressView("正在查找已配对的设备…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ContentUnavailableView {
                        Label("还没有已配对的设备", systemImage: "appletv")
                    } description: {
                        Text("请在本机安装 Xcode，登录 Apple 账号并在 Device Hub 中配对设备。")
                    } actions: {
                        Button("重新检查") { center.run(.status) }
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(nsColor: .windowBackgroundColor))
        }
        .frame(minWidth: 856, minHeight: 595)
        .tint(Self.accent)
        .toolbar {
            ToolbarItem {
                Button { center.run(.status) } label: { Label("刷新设备", systemImage: "arrow.clockwise") }
                    .disabled(center.working != nil)
                    .help("读取已安装应用、描述文件和运行状态")
                    .accessibilityIdentifier("signing.refresh")
            }
        }
        .alert(prompt,
               isPresented: Binding(get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }),
               presenting: confirmation) { action in
            Button("取消", role: .cancel) {}
            if action == .discard {
                Button("清除", role: .destructive) {
                    if let target { center.run(action, device: target) }
                }
            } else {
                Button(action == .enable ? "开启" : "确认安装") {
                    if let target { center.run(action, device: target) }
                }
            }
        } message: { action in
            switch action {
            case .enable:
                Text("仅管理「\(target?.name ?? "")」上的 Meridian。将保存当前工程副本，到期前 48 小时开始尝试续签。应用运行时不会安装。请保持 Mac 客户端运行。")
            case .discard:
                Text(target?.submitted == true
                     ? "上次安装结果尚未核实。清除后将同时关闭「\(target?.name ?? "")」的自动续签，避免重复安装。请核实设备上的版本后再开启。"
                     : "仅移除 Mac 上为「\(target?.name ?? "")」准备的安装包。设备上的应用和数据将保留。")
            default:
                Text("将通过本机 Xcode 为「\(target?.name ?? "")」构建并安装所选工程，签名有效期可能不变。应用仍在运行时会推迟安装。请确认这是你信任的代码。")
            }
        }
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("已配对设备").font(.headline)
                Spacer()
                Text("\(center.devices.count)").foregroundStyle(.secondary).monospacedDigit()
            }.padding(.horizontal, 18)
            ScrollView {
                VStack(spacing: 6) {
                    ForEach(center.devices) { device in
                        let selected = device.id == center.selected?.id
                        Button {
                            center.selection = device.id
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: device.icon)
                                    .font(.title2).foregroundStyle(selected ? Self.accent : Color.secondary)
                                    .frame(width: 28)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(device.title).font(.headline).lineLimit(1)
                                    Text(device.kind + (device.managed ? " · \(device.menuStatus)" : ""))
                                        .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                                }
                                Spacer(minLength: 0)
                                Circle().fill(device.online ? Color.green : Color.secondary.opacity(0.6))
                                    .frame(width: 7, height: 7)
                            }
                            .padding(.horizontal, 12).padding(.vertical, 13)
                            .background(selected ? Self.accent.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 10))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                    }
                }
                .padding(.horizontal, 10)
            }
            VStack(alignment: .leading, spacing: 10) {
                Divider()
                Label("签名工程", systemImage: "folder").font(.headline)
                Text(center.project.map { ($0.path as NSString).abbreviatingWithTildeInPath } ?? "请选择本机 Meridian 工程")
                    .font(.caption).foregroundStyle(.secondary).lineLimit(3).truncationMode(.middle)
                    .help(center.project?.path ?? "")
                Button(center.project == nil ? "选择工程…" : "更换工程…") { center.chooseProject() }
                    .disabled(center.working != nil)
                Text("Mac 本机版无需续签").font(.caption).foregroundStyle(.secondary).padding(.top, 6)
            }.padding(.horizontal, 18)
        }
        .padding(.vertical, 22)
        .frame(width: 222)
        .background(.regularMaterial)
    }

    private func details(_ device: SigningDevice) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(device.title).font(.largeTitle.bold()).lineLimit(1).truncationMode(.middle)
                    Text("\(device.model)  ·  \(device.kind == "iPad" ? "iPadOS" : device.platform) \(device.osVersion)")
                        .font(.callout).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer()
                Label(device.online ? "已连接" : "离线", systemImage: device.online ? "checkmark.circle.fill" : "wifi.slash")
                    .font(.callout.weight(.medium))
                    .foregroundStyle(device.online ? Self.accent : Color.secondary)
            }
            signature(device)
            if device.watch {
                Label("手表伴侣随 iPhone 应用一起签名。请在配对的 iPhone 上管理并通过 Watch App 确认安装。", systemImage: "applewatch.watchface")
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                VStack(alignment: .leading, spacing: 12) {
                    Toggle(isOn: Binding(get: { device.managed }, set: { on in
                        if on {
                            target = device
                            confirmation = .enable
                        } else { center.run(.disable, device: device) }
                    })) {
                        Label("自动续签并覆盖安装", systemImage: "arrow.triangle.2.circlepath")
                            .font(.headline)
                    }
                    .toggleStyle(.switch)
                    .disabled(center.working != nil || (!device.managed && (!device.canRenew || center.project == nil)))
                    .accessibilityIdentifier("signing.auto")
                    Text("到期前 48 小时开始尝试。仅在 Mac 客户端运行时检查，获得更晚的到期时间后才会自动安装。")
                        .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    Divider()
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "checkmark.shield.fill").foregroundStyle(Self.accent).font(.title3)
                        VStack(alignment: .leading, spacing: 4) {
                            Text("播放保护始终开启").font(.headline)
                            Text(device.protection)
                                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 0)
                    }
                }
                .padding(17)
                .background(.background, in: RoundedRectangle(cornerRadius: 14))
                .overlay { RoundedRectangle(cornerRadius: 14).stroke(.primary.opacity(0.07)) }
            }

            VStack(alignment: .leading, spacing: 10) {
                if let next = device.renewAfter, device.managed {
                    row(next > Date() ? "开始尝试续签" : "下一次检查",
                        Self.date(next > Date() ? next : device.next.map(Date.init(timeIntervalSince1970:))))
                }
                if let candidate = device.candidate {
                    row("待安装签名到期", Self.date(Date(timeIntervalSince1970: candidate)))
                }
                if let verified = device.verified {
                    row("最近安装核验", Self.date(Date(timeIntervalSince1970: verified)))
                }
                if let info = device.issue ?? device.message {
                    let attention = device.issue != nil || device.submitted == true || device.outcome == "changed"
                    Label(info, systemImage: attention ? "exclamationmark.triangle" : "info.circle")
                        .font(.callout).foregroundStyle(attention ? Color.orange : .secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func signature(_ device: SigningDevice) -> some View {
        let hours = device.expires.map { max(0, Int(ceil($0.timeIntervalSinceNow / 3600))) }
        let text = hours.map { value in
            if value <= 0 { return "已到期" }
            if value <= 48 { return "\(value) 小时" }
            return "\(value / 24) 天" + (value % 24 == 0 ? "" : " \(value % 24) 小时")
        }
        let historical = !device.online || device.historical == true || device.issue != nil
        return HStack(spacing: 20) {
            Image(systemName: device.icon)
                .font(.system(size: 42, weight: .medium))
                .frame(width: 72, height: 72)
                .background(.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 17))
            VStack(alignment: .leading, spacing: 8) {
                Text("Meridian Viewer" + (device.version.map { "  ·  \($0)" } ?? ""))
                    .font(.headline).foregroundStyle(.white.opacity(0.85))
                if let text {
                    Text((hours == 0 ? "" : "剩余 ") + text)
                        .font(.system(size: 28, weight: .bold, design: .rounded))
                        .foregroundStyle((hours ?? 0) <= 48 ? Color.yellow : .white)
                    Text((historical ? "上次记录的到期时间  " : "签名到期  ") + Self.date(device.expires))
                        .font(.callout.monospacedDigit()).foregroundStyle(.white.opacity(0.86))
                } else {
                    Text(device.installed == false ? "未安装" : "签名待核实").font(.title2.bold())
                    Text("自动续签需要先核实设备上的开发版。").font(.callout)
                }
            }
            Spacer(minLength: 0)
        }
        .foregroundStyle(.white).padding(22)
        .background(LinearGradient(colors: [Color.ocean, Color(red: 0.05, green: 0.31, blue: 0.34)],
                                   startPoint: .leading, endPoint: .trailing),
                    in: RoundedRectangle(cornerRadius: 16))
    }

    private func actions(_ device: SigningDevice) -> some View {
        HStack(spacing: 12) {
            if let action = center.working {
                ProgressView().controlSize(.small)
                Text(action.label + "…").font(.callout)
            } else if let checked = device.checked {
                Text("上次检查  " + Self.date(Date(timeIntervalSince1970: checked)))
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            if !device.watch && center.working == nil {
                Menu("更多") {
                    Button("签名并安装当前工程…") {
                        target = device
                        confirmation = .update
                    }.disabled(center.project == nil || !device.canInstall)
                    Button("刷新设备") { center.run(.status) }
                    if device.candidate != nil {
                        Button("清除本机待安装包…") {
                            target = device
                            confirmation = .discard
                        }
                    }
                }.fixedSize()
                if device.candidate != nil {
                    Button(device.submitted == true ? "重新核验" : "安全安装") {
                        center.run(device.submitted == true ? .status : .install, device: device)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(device.submitted != true && !device.canInstall)
                } else {
                    Button("准备续签") { center.run(.prepare, device: device) }
                        .buttonStyle(.borderedProminent)
                        .disabled(!device.canRenew || (center.project == nil && !device.managed))
                }
            }
        }
        .controlSize(.large).padding(.horizontal, 26).padding(.vertical, 15)
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).foregroundStyle(.secondary)
            Spacer()
            Text(value).monospacedDigit()
        }.font(.callout)
    }

    private static func date(_ value: Date?) -> String {
        guard let value else { return "待检查" }
        let format = DateFormatter()
        format.dateFormat = "yyyy-MM-dd HH:mm"
        return format.string(from: value)
    }
}
#endif
