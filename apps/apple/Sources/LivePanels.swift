import SwiftUI

struct LiveInputView: View {
    private enum Input: String, CaseIterable {
        case direct = "直播地址"
        case subscription = "订阅链接"
        case pasted = "粘贴列表"
    }

    let directory: LiveDirectory
    @Environment(\.dismiss) private var dismiss
    @State private var kind = Input.direct
    @State private var name = ""
    @State private var address = ""
    @State private var text = ""
    @State private var remember = false
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: television ? 32 : 18) {
                HStack {
                    Text("添加本机直播").font(.title2.bold())
                    Spacer()
                    Button("取消") { dismiss() }
                        #if !os(tvOS)
                        .keyboardShortcut(.cancelAction)
                        #endif
                }
                Picker("类型", selection: $kind) {
                    ForEach(Input.allCases, id: \.self) { mode in Text(mode.rawValue).tag(mode) }
                }.pickerStyle(.segmented)
                if kind == .pasted {
                    Text("粘贴 UTF-8 的 M3U 或 TXT 列表。TXT 每行写「频道名,地址」，分组写「组名,#genre#」。")
                        .foregroundStyle(.secondary)
                    #if os(tvOS)
                    TextField("粘贴频道列表", text: $text).privacySensitive()
                    #else
                    TextEditor(text: $text)
                        .font(.body.monospaced()).frame(minHeight: 170)
                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(.secondary.opacity(0.4)))
                        .autocorrectionDisabled().privacySensitive().accessibilityLabel("频道列表")
                        .accessibilityIdentifier("live.playlist")
                    #endif
                    Text("临时列表只在本次打开期间可用。").font(.callout)
                } else {
                    Text(kind == .direct ? "填写一条系统播放器支持的直播地址，推荐 HLS。" :
                            "填写可直接访问的 M3U / TXT 订阅链接。单个 HLS 视频请选择「直播地址」。")
                        .foregroundStyle(.secondary)
                    TextField("名称（可选）", text: $name)
                    TextField(kind == .direct ? "https://…/index.m3u8" : "https://…/channels.m3u", text: $address)
                        .privacySensitive()
                        #if os(iOS)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                        #endif
                    Toggle("将名称和地址保存到本机钥匙串", isOn: $remember)
                    Text(remember ? "再次进入本机直播时会打开最近添加的源。订阅刷新会重新访问该地址。" :
                            "切换直播源或结束本次会话时，临时地址和观看记录会清除。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                Label("请只使用可信且有权观看的来源。优先 HTTPS，局域网 IPv4 的 HTTP 传输未加密。", systemImage: "lock.shield")
                    .font(.callout).fixedSize(horizontal: false, vertical: true)
                if let error {
                    Label(error, systemImage: "exclamationmark.circle").foregroundStyle(.orange)
                }
                Button(kind == .direct ? "添加频道" : "读取频道") { submit() }
                    .accessibilityIdentifier("live.submit")
                    .disabled(kind == .pasted ? text.isEmpty : address.isEmpty)
                    #if !os(tvOS)
                    .buttonStyle(.borderedProminent).controlSize(.large)
                    #endif
            }
            .frame(maxWidth: television ? 1150 : 620, alignment: .leading)
            .padding(television ? 50 : 24).frame(maxWidth: .infinity)
            #if !os(tvOS)
            .textFieldStyle(.roundedBorder).controlSize(.large)
            #endif
        }
        .onChange(of: kind) { _, _ in error = nil }
        #if os(macOS)
        .frame(minWidth: 480, idealWidth: 580, minHeight: 520)
        #elseif os(tvOS)
        .onExitCommand { dismiss() }
        #endif
    }

    private func submit() {
        if kind == .pasted {
            directory.paste(text)
        } else {
            do {
                let mode: LiveBookmark.Kind = kind == .direct ? .direct : .subscription
                let old = directory.bookmarks.first {
                    $0.kind == mode && $0.address == LiveURL.external(address)?.absoluteString
                }
                let input = try LiveBookmark(name: name, kind: mode, address: address, id: old?.id ?? UUID())
                directory.load(old ?? input, remember: remember)
            } catch {
                self.error = liveMessage(error)
                return
            }
        }
        dismiss()
    }
}

struct LiveGuideView: View {
    let channel: LiveChannel
    let gateway: LiveGateway
    let choose: (LiveTarget) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var programs: [LiveProgram]?
    @State private var error: String?
    @State private var revision = 0

    var body: some View {
        VStack(alignment: .leading, spacing: television ? 22 : 12) {
            HStack {
                Text(channel.heading).font(.title2.bold()).lineLimit(2)
                Spacer()
                Button("完成") { dismiss() }
                    #if !os(tvOS)
                    .keyboardShortcut(.cancelAction)
                    #endif
            }
            HStack {
                Button("看直播") { play(.channel(channel)) }
                Button("刷新节目单") { revision += 1 }
            }
            if let error {
                Text(error).foregroundStyle(.orange)
            } else if let programs {
                if programs.isEmpty {
                    Text("暂无节目单，请检查主机的节目表来源和频道匹配。").foregroundStyle(.secondary)
                } else {
                    TimelineView(.periodic(from: .now, by: 60)) { context in
                        let now = Int64(context.date.timeIntervalSince1970)
                        ScrollViewReader { reader in
                            ScrollView {
                                LazyVStack(alignment: .leading, spacing: television ? 26 : 14) {
                                    ForEach(programs.indices, id: \.self) { index in
                                        row(programs[index], now: now).id(index)
                                    }
                                }.padding(.horizontal, television ? 24 : 2)
                            }
                            .onAppear {
                                if let index = programs.firstIndex(where: { $0.end > now }) {
                                    reader.scrollTo(index, anchor: .top)
                                }
                            }
                        }
                    }
                }
            } else {
                ProgressView("正在读取节目单…")
            }
            Spacer(minLength: 0)
        }
        .padding(television ? 44 : 22)
        .task(id: revision) {
            error = nil
            programs = nil
            do {
                let result = try await gateway.guide(for: channel)
                if !Task.isCancelled { programs = result }
            } catch {
                if !Task.isCancelled { self.error = liveMessage(error) }
            }
        }
        #if os(macOS)
        .frame(minWidth: 460, idealWidth: 600, minHeight: 440, idealHeight: 660)
        #elseif os(tvOS)
        .onExitCommand { dismiss() }
        #endif
    }

    private func row(_ program: LiveProgram, now: Int64) -> some View {
        let current = program.isCurrent(at: now)
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(programTime(program.start, program.end)).font(.caption.monospacedDigit())
                if current { Text("正在播出").foregroundStyle(.tint).font(.caption.bold()) }
                Spacer()
                if program.canReplay(at: now) {
                    Button("回看") { play(.channel(channel, program: program)) }
                }
            }
            Text(program.title).font(.headline)
            if !program.description.isEmpty {
                Text(program.description).font(.callout).foregroundStyle(.secondary).lineLimit(4)
            }
            Divider()
        }
        #if os(tvOS)
        .focusable(!program.canReplay(at: now))
        #endif
    }

    private func play(_ target: LiveTarget) {
        choose(target)
        dismiss()
    }
}
