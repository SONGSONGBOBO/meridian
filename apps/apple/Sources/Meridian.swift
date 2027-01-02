import SwiftUI

#if !CHECKS
@main
struct Meridian: App {
    #if os(macOS)
    @NSApplicationDelegateAdaptor(SigningAppDelegate.self) private var delegate
    @State private var signing = SigningCenter.shared
    #endif
    var body: some Scene {
        #if os(macOS)
        Window("Meridian", id: "viewer") {
            ViewerWindow()
        }
        .defaultSize(width: 1120, height: 740)
        .commands {
            CommandMenu("设备") {
                SigningEntry().keyboardShortcut("d", modifiers: [.command, .shift])
            }
        }
        Window("Apple 设备签名", id: SigningCenter.windowID) {
            SigningView(center: signing).onAppear { signing.run(.status) }
        }
        .defaultSize(width: 946, height: 658)
        MenuBarExtra("Meridian 签名", systemImage: "checkmark.shield",
                     isInserted: Binding(get: { signing.menuVisible }, set: { _ in })) {
            SigningMenu(center: signing)
        }
        #else
        WindowGroup { RootView() }
        #endif
    }
}
#endif

#if os(macOS)
private struct ViewerWindow: View {
    @Environment(\.openWindow) private var openWindow
    var body: some View {
        RootView().frame(minWidth: 640, minHeight: 500)
            .toolbar {
                ToolbarItem(placement: .primaryAction) { SigningEntry() }
            }
            .onAppear {
                if CommandLine.arguments.contains("--device-signing") {
                    openWindow(id: SigningCenter.windowID)
                }
            }
    }
}
#endif

struct RootView: View {
    @State private var session = Session()
    @State private var standalone: LiveDirectory?
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if let standalone {
                NavigationStack {
                    LiveTVView(directory: standalone) { self.standalone = nil }
                        .navigationTitle("直播")
                }
            } else if let connection = session.active {
                Workspace(session: session, connection: connection)
                    .modifier(PersonalLifecycle(sync: connection.personal))
                    .id(connection.id)
                    .onChange(of: phase) { _, next in
                        if next == .active { Task { await session.revalidate(connection) } }
                    }
            } else {
                PairingView(session: session) {
                    session.cancel()
                    standalone = LiveDirectory(connection: nil)
                }
            }
        }
        #if os(iOS)
        .onChange(of: phase, initial: true) { _, value in
            PhoneRemote.shared.visibilityChanged(value == .active)
        }
        #endif
        .task { await session.restore() }
    }
}

enum Destination: String, Identifiable, CaseIterable {
    case library = "资料库"
    case files = "文件"
    case live = "直播"
    case saved = "我的"
    case host = "连接"

    var id: Self { self }
    var symbol: String {
        switch self {
        case .library: "play.rectangle.on.rectangle"
        case .files: "folder"
        case .live: "tv"
        case .saved: "bookmark"
        case .host: "network"
        }
    }
}

struct Workspace: View {
    let session: Session
    let connection: Connection
    @State private var shelf: Shelf
    @State private var selection: Destination
    @State private var history = BrowsingHistory()
    @State private var live: LiveDirectory
    @State private var paths: [Destination: [Entry]] = [:]
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var size
    #endif

    init(session: Session, connection: Connection) {
        self.session = session
        self.connection = connection
        _shelf = State(initialValue: Shelf(scope: connection.caps.scope))
        // Keep temporary channels and filters across tab and split-view changes.
        // The surrounding connection identity resets them when switching hosts.
        _live = State(initialValue: LiveDirectory(connection: connection))
        _selection = State(initialValue: connection.caps.library ? .library : .files)
    }

    private var destinations: [Destination] {
        Destination.allCases.filter { $0 != .library || connection.caps.library }
    }

    var body: some View {
        content
            .onAppear { shelf.attach(connection.personal) }
            .onChange(of: connection.personal.active?.bindingId) { _, binding in
                if binding == nil { shelf.resetMatches() }
            }
    }

    private var content: some View {
        Group {
            #if os(macOS)
            split
            #elseif os(iOS)
            if size == .regular { split } else { tabs }
            #else
            tabs.preferredColorScheme(.dark)
            #endif
        }
        .environment(shelf)
        .onChange(of: paths) { _, newPaths in
            history.retain(folders: Set(newPaths.values.joined().filter(\.isFolder).map(\.path)))
        }
    }

    #if !os(tvOS)
    private var split: some View {
        NavigationSplitView {
            List(destinations, selection: Binding<Destination?>(
                get: { selection }, set: { if let new = $0 { selection = new } }
            )) { item in
                Label(item.rawValue, systemImage: item.symbol)
                    .font(.headline).padding(.vertical, 6).tag(item)
            }
            .navigationTitle("Meridian")
            .navigationSplitViewColumnWidth(min: 176, ideal: 212, max: 280)
            .safeAreaInset(edge: .bottom) {
                Label(connection.client.endpoint.address, systemImage: "desktopcomputer")
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary).padding()
            }
        } detail: {
            NavigationStack(path: Binding(
                get: { paths[selection] ?? [] },
                set: { paths[selection] = $0 }
            )) {
                root(selection)
            }
        }
        #if os(iOS)
        // UIKit may retain a pushed detail even after the path becomes empty.
        // Scope the split controller to the selected sidebar item. Paths and
        // loaded pages live above it so switching sections restores both.
        .id(selection)
        #endif
    }
    #endif

    #if !os(macOS)
    private var tabs: some View {
        TabView(selection: $selection) {
            ForEach(destinations) { item in
                NavigationStack(path: Binding(
                    get: { paths[item] ?? [] },
                    set: { paths[item] = $0 }
                )) {
                    root(item)
                }
                .tabItem { Label(item.rawValue, systemImage: item.symbol) }
                .tag(item)
            }
        }
    }
    #endif

    private func root(_ item: Destination) -> some View {
        Group {
            switch item {
            case .library:
                BrowserView(connection: connection, catalog: history.page(.library)) { selection = .files }
            case .files:
                BrowserView(connection: connection, catalog: history.page(.directory("@locations")))
            case .live:
                LiveTVView(directory: live)
            case .saved:
                SavedView(connection: connection)
            case .host:
                HostView(session: session, connection: connection)
            }
        }
        #if !os(tvOS)
        .navigationTitle(item.rawValue)
        #endif
        .navigationDestination(for: Entry.self) { entry in
            if entry.isFolder {
                BrowserView(connection: connection, catalog: history.page(.directory(entry.path)))
                    .navigationTitle(entry.name)
            } else {
                DetailView(connection: connection, entry: entry)
            }
        }
    }
}

struct HostView: View {
    let session: Session
    let connection: Connection

    var body: some View {
        HostSettings(session: session, connection: connection)
            .safeAreaInset(edge: .top) {
                SyncEntry(connection: connection).disabled(session.busy).padding(.vertical, 8)
            }
    }
}

private struct HostSettings: View {
    let session: Session
    let connection: Connection
    @State private var confirming = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ScrollView {
            #if os(tvOS)
            HStack(alignment: .top, spacing: 48) {
                current
                    .frame(width: 620, alignment: .leading)
                nearby
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 72).padding(.vertical, 64)
            .frame(maxWidth: 1750)
            .frame(maxWidth: .infinity)
            #else
            VStack(alignment: .leading, spacing: 24) {
                current
                Divider()
                nearby
            }
            .frame(maxWidth: 560, alignment: .leading)
            .padding(24)
            #endif
        }
        #if os(tvOS)
        .background {
            Landscape().overlay(Color.ocean.opacity(0.70)).ignoresSafeArea()
        }
        .onExitCommand(perform: session.busy ? { session.cancel() } : nil)
        #else
        .buttonStyle(.bordered).controlSize(.large)
        #endif
        .onChange(of: phase) { _, next in
            if next == .background { cancelPairing() }
        }
        .onDisappear { cancelPairing() }
    }

    private func cancelPairing() {
        if session.active?.id == connection.id && session.busy { session.cancel() }
    }

    private var current: some View {
        VStack(alignment: .leading, spacing: television ? 28 : 16) {
            Label("当前电脑", systemImage: "desktopcomputer")
                .font(television ? .title3.bold() : .headline)
                .accessibilityAddTraits(.isHeader)
            Text(connection.client.endpoint.address)
                .font(.title2.monospacedDigit().bold())
                .lineLimit(1).minimumScaleFactor(0.6)
                .accessibilityIdentifier("session.current")
            Text(connection.remembered ? "已保存授权 · 只读访问" : "只读访问 · 本次连接结束后需要重新配对")
                .font(.callout).foregroundStyle(Color.primary.opacity(0.82))
            Divider()
            Button("手动切换电脑") { session.disconnect() }
                .accessibilityIdentifier("session.switch")
            if connection.remembered {
                Button("忘记这台电脑", role: .destructive) { confirming = true }
                    .confirmationDialog("移除本设备保存的令牌？电脑端授权和本地收藏会保留。",
                                        isPresented: $confirming, titleVisibility: .visible) {
                        Button("忘记连接", role: .destructive) { Task { await session.forget() } }
                    }
            }
            Text("仅在可信局域网使用，HTTP 传输未加密。")
                .font(.caption).foregroundStyle(Color.primary.opacity(0.76))
        }
        .disabled(session.busy)
        .frame(maxWidth: .infinity, alignment: .leading)
        #if os(tvOS)
        .padding(42)
        .background(Color.ocean.opacity(0.88), in: RoundedRectangle(cornerRadius: 26))
        #endif
    }

    private var nearby: some View {
        VStack(alignment: .leading, spacing: television ? 28 : 16) {
            if let ticket = session.pending {
                PairingApproval(session: session, ticket: ticket)
            } else if session.busy {
                ProgressView("正在连接…")
                Button("取消") { session.cancel() }
            } else {
                NearbyComputers(current: connection.client.endpoint.address) { host in
                    session.pair(with: host)
                }
                if let failure = session.failure {
                    Label(failure, systemImage: "exclamationmark.circle").foregroundStyle(.orange)
                }
                Text("与其他电脑配对成功后，将切换连接并更新本机保存的授权。")
                    .font(.callout).foregroundStyle(Color.primary.opacity(0.82))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        #if os(tvOS)
        .padding(42)
        .background(Color.ocean.opacity(0.88), in: RoundedRectangle(cornerRadius: 26))
        #endif
    }
}
