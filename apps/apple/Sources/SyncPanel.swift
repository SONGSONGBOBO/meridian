import SwiftUI

struct PersonalLifecycle: ViewModifier {
    let sync: PersonalSync
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content.task(id: phase) {
            if phase == .background { sync.suspend(); return }
            guard phase == .active else { return }
            sync.resume()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
                sync.resume()
            }
        }
    }
}

struct SyncEntry: View {
    let connection: Connection
    @State private var showing = false

    var body: some View {
        Button { showing = true } label: {
            VStack(spacing: 4) {
                Label("共享组与个人同步", systemImage: "person.2")
                if connection.personal.restoring {
                    Text("个人记录待核对").font(.caption).foregroundStyle(.secondary)
                }
            }.frame(minHeight: television ? 54 : 38)
        }
        .accessibilityIdentifier("sync.open")
        #if os(tvOS)
        .fullScreenCover(isPresented: $showing) { SyncPanel(connection: connection) }
        #else
        .buttonStyle(.bordered)
        .sheet(isPresented: $showing) { SyncPanel(connection: connection) }
        #endif
    }
}

private struct SyncPanel: View {
    let connection: Connection
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var groups: [SharedDirectory.Group] = []
    @State private var revision = 0
    @State private var loading = false
    @State private var issue: String?
    @State private var opening: Task<Void, Never>?
    @State private var live: LiveDirectory?

    var body: some View {
        Group {
            if let live {
                LiveTVView(sharedDirectory: live) {
                    live.cancel()
                    self.live = nil
                    revision += 1
                }
            } else {
                directory
            }
        }
        #if os(macOS)
        .frame(minWidth: 520, idealWidth: 680, minHeight: 440, idealHeight: 640)
        #endif
        .onChange(of: phase) { _, next in
            if next == .background {
                cancel()
                groups = []
            } else if next == .active, live == nil {
                revision += 1
            }
        }
        .onDisappear { cancel() }
    }

    private var directory: some View {
        VStack(spacing: television ? 32 : 14) {
            HStack {
                Text("共享组与个人同步").font(.title2.bold())
                Spacer()
                Button("完成") { dismiss() }
                    #if !os(tvOS)
                    .keyboardShortcut(.cancelAction)
                    #endif
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: television ? 32 : 16) {
                    PersonalControls(sync: connection.personal)
                    Divider()
                    HStack {
                        Label("共享来源", systemImage: "rectangle.connected.to.line.below").font(.headline)
                        Spacer()
                        Button("刷新") { revision += 1 }.disabled(loading || opening != nil)
                    }
                    if loading { ProgressView("正在读取共享目录…") }
                    if let issue { Label(issue, systemImage: "exclamationmark.circle").foregroundStyle(.orange) }
                    if opening != nil {
                        HStack {
                            ProgressView("正在核对共享授权…")
                            Spacer()
                            Button("取消") { cancel() }
                        }
                    } else if !loading && issue == nil && groups.isEmpty {
                        Text("主机暂无可供这台设备访问的共享来源。").foregroundStyle(.secondary)
                    }
                    ForEach(groups) { group in
                        Text(syncLabel(group.name, fallback: "共享组"))
                            .font(.title3.bold()).accessibilityAddTraits(.isHeader)
                        ForEach(group.entries) { entry in
                            publication(entry, group: group.id)
                        }
                        Divider()
                    }
                }
                .padding(.horizontal, television ? 34 : 3)
                .padding(.vertical, television ? 28 : 6)
            }
        }
        .padding(television ? 54 : 20)
        .frame(maxWidth: television ? 1400 : .infinity)
        #if os(tvOS)
        .onExitCommand { if opening != nil { cancel() } else { dismiss() } }
        #endif
        .task(id: revision) { await load() }
    }

    private func publication(_ entry: SharedDirectory.Publication, group: String) -> some View {
        VStack(alignment: .leading, spacing: television ? 20 : 10) {
            Text(entry.title).font(.headline).lineLimit(2)
            Text("\(entry.type) · \(entry.count) 项").font(.callout).foregroundStyle(.secondary)
            if !entry.supported {
                Text("此客户端暂不支持打开\(entry.type)。").foregroundStyle(.secondary)
            } else if !entry.available {
                Text("来源暂不可用。").foregroundStyle(.secondary)
            } else if entry.isList {
                PublishedLines(api: connection.client.sync, group: group, entry: entry)
            } else {
                ForEach(entry.nodes.indices, id: \.self) { index in
                    let node = entry.nodes[index]
                    Button { open(group, entry, node) } label: {
                        HStack {
                            Image(systemName: entry.kind == "guide" ? "calendar" : "tv")
                            Text(index == 0 ? "在「\(node.label)」打开" : "备用主机 · \(node.label)")
                                .multilineTextAlignment(.leading).lineLimit(2)
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.forward")
                        }
                        .frame(minHeight: television ? 54 : 42).contentShape(Rectangle())
                    }
                    .disabled(opening != nil || loading)
                    .accessibilityIdentifier(index == 0 ? "sync.source" : "sync.alternate")
                }
            }
        }
        .padding(television ? 26 : 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 16))
    }

    private func load() async {
        loading = true
        issue = nil
        groups = []
        defer { if !Task.isCancelled { loading = false } }
        do {
            let result = try await connection.client.sync.directory()
            if !Task.isCancelled { groups = result.groups.filter { !$0.entries.isEmpty } }
        } catch {
            if !Task.isCancelled { issue = (error as? SyncIssue)?.message ?? message(for: error) }
        }
    }

    private func open(_ group: String, _ entry: SharedDirectory.Publication, _ node: SharedDirectory.Node) {
        guard opening == nil else { return }
        issue = nil
        opening = Task {
            defer { if !Task.isCancelled { opening = nil } }
            do {
                let target = try await connection.openShared(group: group, entry: entry, node: node)
                if Task.isCancelled { target.cancel(); return }
                live = target
            } catch {
                if !Task.isCancelled {
                    issue = (error as? SyncIssue)?.message ?? "无法打开该主机的直播，请检查授权或尝试备用主机。"
                }
            }
        }
    }

    private func cancel() {
        opening?.cancel()
        opening = nil
    }
}

private struct PublishedLines: View {
    let api: SyncGateway
    let group: String
    let entry: SharedDirectory.Publication
    @State private var expanded = false
    @State private var result: SharedLines?
    @State private var issue: String?

    var body: some View {
        Button { expanded.toggle() } label: {
            Label(expanded ? "收起内容" : "查看内容", systemImage: expanded ? "chevron.up" : "chevron.down")
                .frame(minHeight: television ? 54 : 42)
        }
        .accessibilityIdentifier("sync.list")
        if expanded {
            VStack(alignment: .leading, spacing: television ? 20 : 10) {
                if let result {
                    Text("第 \(result.revision) 版 · \(result.lines.count) 项").foregroundStyle(.secondary)
                    LazyVStack(alignment: .leading, spacing: television ? 22 : 10) {
                        ForEach(result.lines.indices, id: \.self) { index in
                            Text(verbatim: "\(index + 1).  " + result.lines[index])
                                .fixedSize(horizontal: false, vertical: true)
                                .focusable(television)
                        }
                    }
                } else if let issue {
                    Text(issue).foregroundStyle(.orange)
                } else {
                    ProgressView("正在读取内容…")
                }
            }
            .task {
                do {
                    let value = try await api.lines(group: group, entry: entry)
                    if !Task.isCancelled { result = value }
                } catch {
                    if !Task.isCancelled { issue = (error as? SyncIssue)?.message ?? message(for: error) }
                }
            }
            .onDisappear { result = nil; issue = nil }
        }
    }
}

private struct PersonalControls: View {
    let sync: PersonalSync
    @State private var confirmDisable = false

    var body: some View {
        VStack(alignment: .leading, spacing: television ? 20 : 12) {
            Label("个人同步", systemImage: "person.crop.circle").font(.headline)
            if let profile = sync.active {
                Text("正在为「\(profile.name)」同步影片进度、收藏和观看记录。")
                if sync.pending > 0 { Text("待发送 \(sync.pending) 项").foregroundStyle(.secondary) }
                if sync.conflict {
                    Text("有其他设备的更新，已保留主机记录。重新打开影片后可继续记录进度。")
                        .foregroundStyle(.orange)
                    Button("知道了") { sync.acknowledgeNotice() }
                }
                Button("立即同步") { sync.refresh() }.disabled(sync.busy)
            } else if let profile = sync.candidate {
                Text("请确认「\(profile.name)」是你的用户。启用后同步新产生的影片进度、影片与主机频道收藏和观看记录。")
                Text("已有本机记录和本机订阅不会上传。").foregroundStyle(.secondary)
                Button("确认为「\(profile.name)」启用同步") { sync.confirm(profile) }
                    .accessibilityIdentifier("sync.confirm").disabled(sync.busy)
                Button("重新核对") { sync.refresh() }.disabled(sync.busy)
            } else {
                Text("在主机为此设备绑定用户，再核对姓名。启用前不会上传本机记录。")
                    .foregroundStyle(.secondary)
                Button("核对绑定用户") { sync.refresh() }
                    .accessibilityIdentifier("sync.check").disabled(sync.busy)
            }
            if sync.enabled || sync.restoring {
                Button("在本机停用同步", role: .destructive) { confirmDisable = true }
                    .confirmationDialog("停用后会清除本机个人缓存和未发送的修改。主机与原有本机记录将保留。",
                                        isPresented: $confirmDisable, titleVisibility: .visible) {
                        Button("停用并清除缓存", role: .destructive) { sync.disable() }
                    }
            }
            if sync.busy { ProgressView() }
            if sync.cacheFailed { Text("本机缓存写入失败，退出前请确认修改已同步。").foregroundStyle(.orange) }
            if let notice = sync.notice { Text(notice).foregroundStyle(.secondary) }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}
