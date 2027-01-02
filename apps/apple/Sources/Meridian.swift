import SwiftUI

#if !CHECKS
@main
struct Meridian: App {
    var body: some Scene {
        #if os(macOS)
        Window("Meridian", id: "viewer") {
            RootView().frame(minWidth: 640, minHeight: 500)
        }
        .defaultSize(width: 1120, height: 740)
        #else
        WindowGroup { RootView() }
        #endif
    }
}
#endif

struct RootView: View {
    @State private var session = Session()
    @State private var standalone = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if standalone {
                NavigationStack {
                    LiveTVView(connection: nil) { standalone = false }
                        .navigationTitle("直播")
                }
            } else if let connection = session.active {
                Workspace(session: session, connection: connection)
                    .id(connection.id)
                    .onChange(of: phase) { _, next in
                        if next == .active { Task { await session.revalidate(connection) } }
                    }
            } else {
                PairingView(session: session) {
                    session.cancel()
                    standalone = true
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
    @State private var paths: [Destination: [Entry]] = [:]
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var size
    #endif

    init(session: Session, connection: Connection) {
        self.session = session
        self.connection = connection
        _shelf = State(initialValue: Shelf(scope: connection.caps.scope))
        _selection = State(initialValue: connection.caps.library ? .library : .files)
    }

    private var destinations: [Destination] {
        Destination.allCases.filter { $0 != .library || connection.caps.library }
    }

    var body: some View {
        Group {
            #if os(macOS)
            split
            #elseif os(iOS)
            if size == .regular { split } else { tabs }
            #else
            tabs.preferredColorScheme(.dark)
            #endif
        }.environment(shelf)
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
            section(selection).id(selection)
        }
    }
    #endif

    #if !os(macOS)
    private var tabs: some View {
        TabView(selection: $selection) {
            ForEach(destinations) { item in
                section(item)
                    .tabItem { Label(item.rawValue, systemImage: item.symbol) }
                    .tag(item)
            }
        }
    }
    #endif

    private func section(_ item: Destination) -> some View {
        NavigationStack(path: Binding(
            get: { paths[item] ?? [] },
            set: { paths[item] = $0 }
        )) {
            Group {
                switch item {
                case .library:
                    BrowserView(connection: connection, source: .library) { selection = .files }
                case .files:
                    BrowserView(connection: connection, source: .directory("@locations"))
                case .live:
                    LiveTVView(connection: connection)
                case .saved:
                    SavedView(connection: connection)
                case .host:
                    HostView(session: session, connection: connection)
                }
            }
            .navigationTitle(item.rawValue)
            .navigationDestination(for: Entry.self) { entry in
                if entry.isFolder {
                    BrowserView(connection: connection, source: .directory(entry.path))
                        .navigationTitle(entry.name)
                } else {
                    DetailView(connection: connection, entry: entry)
                }
            }
        }
    }
}

struct HostView: View {
    let session: Session
    let connection: Connection
    @State private var confirming = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: television ? 32 : 18) {
                Image(systemName: "desktopcomputer").font(.largeTitle).foregroundStyle(.tint)
                Text(connection.client.endpoint.address).font(.title.monospacedDigit())
                Text(connection.remembered ? "此设备已在钥匙串中保存授权。" : "钥匙串不可用，本次连接仅在应用运行期间有效。")
                Text("客户端以只读方式访问文件。请仅在可信局域网中使用。")
                    .foregroundStyle(.secondary)
                Divider()
                Button("切换电脑") { session.disconnect() }
                if connection.remembered {
                    Button("忘记这台电脑", role: .destructive) { confirming = true }
                        .confirmationDialog("移除本设备保存的令牌？电脑端授权和本地收藏会保留。",
                                            isPresented: $confirming, titleVisibility: .visible) {
                            Button("忘记连接", role: .destructive) { Task { await session.forget() } }
                        }
                }
            }
            .frame(maxWidth: television ? 1000 : 540, alignment: .leading)
            .padding(32)
            .frame(maxWidth: .infinity)
        }
        #if !os(tvOS)
        .buttonStyle(.bordered).controlSize(.large)
        #endif
    }
}
