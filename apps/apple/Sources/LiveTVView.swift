import SwiftUI

private struct LivePresentation: Identifiable {
    let id = UUID()
    let target: LiveTarget
}

struct LiveTVView: View {
    let directory: LiveDirectory
    @State private var visible = false
    @State private var adding = false
    @State private var guide: LiveChannel?
    @State private var pending: LiveTarget?
    @State private var presentation: LivePresentation?
    @State private var removing: LiveBookmark?
    @Environment(\.scenePhase) private var phase
    private let close: (() -> Void)?

    init(directory: LiveDirectory, close: (() -> Void)? = nil) {
        self.directory = directory
        self.close = close
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: television ? 28 : 14) {
                toolbar
                if directory.connection != nil && directory.gateway == nil {
                    Text("这台电脑未开启直播共享，仍可添加本机直播。")
                        .font(.callout).foregroundStyle(.secondary)
                }
                if let notice = directory.notice { Label(notice, systemImage: "key") }
                if directory.loading {
                    HStack {
                        ProgressView("正在读取频道…")
                        Spacer()
                        Button("取消") { directory.cancel() }
                    }
                }
                if let issue = directory.issue {
                    Label(issue, systemImage: "exclamationmark.circle").foregroundStyle(.orange)
                }
                if directory.catalog != nil || !directory.channels.isEmpty {
                    filters
                    if directory.section == .recordings {
                        recordings
                    } else {
                        channels
                    }
                } else if !directory.loading && directory.connection?.shared == nil {
                    empty
                }
            }
            .padding(.horizontal, television ? 46 : 18)
            .padding(.vertical, television ? 32 : 12)
            .frame(maxWidth: television ? 1640 : 1140, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .task { await directory.start() }
        .onAppear { visible = true }
        .onDisappear {
            visible = false
            directory.suspend()
        }
        .onChange(of: phase) { _, next in
            if next == .background { directory.suspend(background: true) }
            if visible, next == .active { directory.resume() }
        }
        .confirmationDialog("从本机钥匙串移除这个地址及其直播记录？", isPresented: Binding(
            get: { removing != nil }, set: { if !$0 { removing = nil } }
        ), titleVisibility: .visible) {
            if let input = removing {
                Button("移除「\(input.name)」", role: .destructive) {
                    Task { await directory.remove(input) }
                }
            }
        }
        .sheet(isPresented: $adding) { LiveInputView(directory: directory) }
        .sheet(item: $guide, onDismiss: {
            if let pending { present(pending) }
            pending = nil
        }) { channel in
            if let gateway = directory.gateway {
                LiveGuideView(channel: channel, gateway: gateway) { pending = $0 }
            }
        }
        #if os(macOS)
        .sheet(item: $presentation) { item in
            LivePlayerScreen(directory: directory, target: item.target)
        }
        #else
        .fullScreenCover(item: $presentation) { item in
            LivePlayerScreen(directory: directory, target: item.target)
        }
        #if os(tvOS)
        .onExitCommand(perform: close)
        #endif
        #endif
    }

    private func present(_ target: LiveTarget) { presentation = LivePresentation(target: target) }

    init(sharedDirectory: LiveDirectory, back: @escaping () -> Void) {
        self.directory = sharedDirectory
        self.close = back
    }

    @ViewBuilder private var toolbar: some View {
        if let source = directory.connection?.shared {
            HStack(spacing: television ? 30 : 12) {
                Button { close?() } label: { Label("返回主机", systemImage: "chevron.backward") }
                    .accessibilityIdentifier("sync.home")
                Spacer()
                Button { directory.refresh() } label: { Label("刷新", systemImage: "arrow.clockwise") }
                    .disabled(directory.loading)
            }
            Text(source.title).font(.title2.bold())
            Label(source.owner, systemImage: "desktopcomputer").foregroundStyle(.secondary)
            if source.guide {
                Text("点频道旁的日历查看主机为该频道匹配的节目单。").foregroundStyle(.secondary)
            } else if source.sourceID == nil {
                Text("该来源未提供频道筛选标识，以下是该主机已授权的频道。").foregroundStyle(.secondary)
            }
        } else {
            regularToolbar
            if let connection = directory.connection { SyncEntry(connection: connection) }
        }
    }

    @ViewBuilder private var regularToolbar: some View {
        if let close {
            Button(action: close) { Label("返回连接", systemImage: "chevron.backward") }
                .frame(minHeight: 44)
        }
        HStack(spacing: television ? 30 : 12) {
            Menu {
                if directory.gateway != nil {
                    Button("电脑共享") { directory.loadHost() }
                }
                if let first = directory.bookmarks.first(where: { $0.kind == .direct }) {
                    Button("本机频道") { directory.load(first) }
                }
                ForEach(directory.bookmarks.filter { $0.kind == .subscription }) { source in
                    Button(source.name) { directory.load(source) }
                }
                Button("添加直播源") { adding = true }
                if !directory.bookmarks.isEmpty {
                    Menu("管理已保存的地址") {
                        ForEach(directory.bookmarks) { source in
                            Button("移除 \(source.name)", role: .destructive) { removing = source }
                        }
                    }
                }
            } label: {
                Label(directory.sourceName, systemImage: directory.hostSelected ? "desktopcomputer" : "tv")
                    .font(.headline).lineLimit(1).frame(minHeight: 44)
            }
            .disabled(directory.saving)
            Spacer(minLength: 2)
            if directory.hostSelected || directory.current != nil {
                Button { directory.refresh() } label: {
                    Image(systemName: "arrow.clockwise").frame(minWidth: 36, minHeight: 44)
                }
                .accessibilityLabel("刷新频道和录像")
                .disabled(directory.loading || directory.saving)
                #if os(macOS)
                .keyboardShortcut("r", modifiers: .command)
                #endif
            }
            Button { adding = true } label: {
                Label("添加", systemImage: "plus").frame(minHeight: 44)
            }
            .disabled(directory.saving)
            .accessibilityIdentifier("live.add")
        }
    }

    @ViewBuilder private var filters: some View {
        @Bindable var model = directory
        Picker("查看", selection: $model.section) {
            ForEach(LiveDirectory.Section.allCases, id: \.self) { section in
                if section != .recordings || directory.catalog != nil {
                    Text(section.rawValue).tag(section)
                }
            }
        }
        .pickerStyle(.segmented)
        if directory.section != .recordings {
            HStack(spacing: television ? 30 : 12) {
                TextField("频道名或台号", text: $model.query)
                    .onSubmit {
                        let number = Int(directory.query.trimmingCharacters(in: .whitespacesAndNewlines))
                        if let match = directory.visible.first(where: { $0.number == number }) {
                            present(.channel(match))
                        } else if directory.visible.count == 1, let only = directory.visible.first {
                            present(.channel(only))
                        }
                    }
                    #if !os(tvOS)
                    .textFieldStyle(.roundedBorder)
                    .controlSize(.large)
                    #endif
                if !directory.query.isEmpty {
                    Button { directory.query = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                    }.accessibilityLabel("清除搜索")
                }
                if !directory.groups.isEmpty {
                    Menu {
                        Button("全部分组") { directory.group = nil }
                        ForEach(directory.groups, id: \.self) { group in
                            Button(group) { directory.group = group }
                        }
                    } label: {
                        Label(directory.group ?? "全部分组", systemImage: "line.3.horizontal.decrease.circle")
                            .lineLimit(1).frame(minHeight: 44)
                    }
                }
            }
        }
    }

    @ViewBuilder private var channels: some View {
        let rows = directory.visible
        if rows.isEmpty {
            if directory.channels.isEmpty {
                Text("没有共享给这台设备的频道。请在电脑上检查直播源和设备权限。")
            } else if directory.group != nil || !directory.query.isEmpty {
                Button("没有匹配的频道，清除筛选") {
                    directory.query = ""
                    directory.group = nil
                }
            } else {
                Text(directory.section == .recent ? "成功播放后会在这里显示最近看的频道。" : "点频道旁的星标加入收藏。")
                    .foregroundStyle(.secondary)
            }
        } else {
            ForEach(rows) { row in
                LiveChannelRow(channel: row, directory: directory, play: { present(.channel(row)) },
                               openGuide: { guide = row })
            }
        }
    }

    @ViewBuilder private var recordings: some View {
        let entries = (directory.catalog?.recordings ?? []).sorted { $0.start > $1.start }
        if entries.isEmpty {
            Text("暂无录像。可在电脑上安排录制，完成后在这里回放。")
                .foregroundStyle(.secondary)
        }
        ForEach(entries) { entry in
            Button { present(.recording(entry)) } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(LiveURL.displayName(entry.title, fallback: "录像")).font(.headline).lineLimit(2)
                        Text(programTime(entry.start, entry.end)).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Label(entry.state, systemImage: entry.status == "ready" ? "play.fill" : "clock")
                        .font(.callout)
                }.frame(minHeight: 60).contentShape(Rectangle())
            }
            .disabled(entry.status != "ready")
            #if !os(tvOS)
            .buttonStyle(.plain)
            #endif
        }
    }

    private var empty: some View {
        VStack(spacing: television ? 30 : 16) {
            Image(systemName: "tv").font(.system(size: television ? 86 : 50)).foregroundStyle(.tint)
            Text("在这台设备上看直播").font(.title2.bold())
            Text("添加你有权观看的直播地址，或订阅 M3U / TXT 频道列表。无需电脑，推荐使用 HTTPS 的 HLS 直播。")
                .multilineTextAlignment(.center).foregroundStyle(.secondary)
                .frame(maxWidth: television ? 840 : 420).fixedSize(horizontal: false, vertical: true)
            Button("添加直播源") { adding = true }
                #if !os(tvOS)
                .buttonStyle(.borderedProminent).controlSize(.large)
                #endif
        }.padding(.vertical, television ? 72 : 36).frame(maxWidth: .infinity)
    }
}

private struct LiveChannelRow: View {
    let channel: LiveChannel
    let directory: LiveDirectory
    let play: () -> Void
    let openGuide: () -> Void
    @State private var logo: CGImage?

    var body: some View {
        let favorite = directory.displayedFavorite(channel)
        HStack(spacing: television ? 32 : 8) {
            Button(action: play) {
                HStack(spacing: television ? 26 : 10) {
                    Text("\(channel.number)").font(.headline.monospacedDigit())
                        .lineLimit(1).minimumScaleFactor(0.6).frame(width: television ? 96 : 42)
                    if let logo {
                        Image(decorative: logo, scale: 1).resizable().scaledToFit()
                            .frame(width: television ? 86 : 40, height: television ? 60 : 32)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(channel.title).font(.headline).lineLimit(2)
                        Text("\(channel.category) · \(channel.lines.count) 条线路")
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "play.fill").font(.caption)
                }.frame(minHeight: television ? 78 : 52).contentShape(Rectangle())
            }
            .disabled(channel.lines.isEmpty)
            .accessibilityIdentifier("live.channel")
            #if !os(tvOS)
            .buttonStyle(.plain)
            #endif
            if directory.hostSelected {
                Button(action: openGuide) {
                    Image(systemName: "calendar").frame(minWidth: 36, minHeight: 44)
                }.accessibilityLabel("节目单和回看")
            }
            Button { directory.toggle(channel) } label: {
                Image(systemName: favorite ? "star.fill" : "star")
                    .frame(minWidth: 36, minHeight: 44)
            }
            .accessibilityLabel(favorite ? "取消收藏" : "收藏频道")
            .accessibilityIdentifier("live.favorite")
        }
        .task(id: [directory.catalog?.workspaceId, channel.logo]) {
            logo = nil
            guard directory.hostSelected, let gateway = directory.gateway, let workspace = directory.catalog?.workspaceId,
                  let images = directory.connection?.images
            else { return }
            let image = await images.liveLogo(channel, workspace: workspace, gateway: gateway)
            if !Task.isCancelled { logo = image }
        }
        .onDisappear { logo = nil }
    }
}

func programTime(_ start: Int64, _ end: Int64) -> String {
    let first = Date(timeIntervalSince1970: TimeInterval(start))
    let last = Date(timeIntervalSince1970: TimeInterval(end))
    let day = Calendar.current.isDate(first, inSameDayAs: last)
    return first.formatted(date: .abbreviated, time: .shortened) + " – "
        + last.formatted(date: day ? .omitted : .abbreviated, time: .shortened)
}
