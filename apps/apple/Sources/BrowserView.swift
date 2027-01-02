import SwiftUI

struct BrowserView: View {
    let connection: Connection
    @Bindable var catalog: Catalog
    var openFiles: (() -> Void)?
    @Environment(Shelf.self) private var shelf
    @Environment(\.dynamicTypeSize) private var typeSize
    private var source: Source { catalog.source }
    private var query: String { catalog.query }
    private var searchPrompt: String { source == .library ? "搜索影片" : "搜索此目录" }
    private var cardWidth: CGFloat { television ? 360 : (typeSize.isAccessibilitySize ? 280 : 152) }
    @State private var featured: Entry?
    @State private var playing: Entry?
    #if os(tvOS)
    @FocusState private var focused: Entry?
    #endif

    private var inset: CGFloat { television ? 44 : 18 }

    var body: some View {
        Group {
            #if os(tvOS)
            content
            #else
            if source.searchable {
                #if os(iOS)
                content.searchable(text: $catalog.search, placement: .navigationBarDrawer(displayMode: .always),
                                   prompt: Text(searchPrompt))
                #else
                content.searchable(text: $catalog.search, prompt: Text(searchPrompt))
                #endif
            } else {
                content
            }
            #endif
        }
        #if os(macOS)
        .sheet(item: $playing) { entry in
            PlayerScreen(connection: connection, entry: entry, resume: true)
        }
        #else
        .fullScreenCover(item: $playing) { entry in
            PlayerScreen(connection: connection, entry: entry, resume: true)
        }
        #endif
        .task(id: "\(catalog.revision):\(catalog.filter.rawValue):" + query) {
            if catalog.loadedQuery != query { featured = nil }
            await catalog.show(client: connection.client)
        }
        #if !os(tvOS)
        .toolbar {
            Button {
                catalog.refresh()
            } label: {
                Label("刷新", systemImage: "arrow.clockwise")
            }
            .keyboardShortcut("r", modifiers: .command)
            .disabled(catalog.loading)
        }
        #else
        .task(id: focused) {
            guard let focused else { return }
            try? await Task.sleep(for: .milliseconds(180))
            if !Task.isCancelled { featured = focused }
        }
        #endif
        .onChange(of: catalog.entries, initial: true) { _, entries in shelf.observe(entries) }
        .onChange(of: shelf.personal?.active?.bindingId) { _, _ in
            shelf.observe(catalog.entries)
        }
    }

    #if os(tvOS)
    // .searchable permanently occupies the first row with the tvOS keyboard.
    // A native field opens text entry only after the viewer selects it.
    private var tvTitle: String {
        if !query.isEmpty { return "搜索结果" }
        if source == .library { return "所有影片" }
        return source.searchable ? "文件" : "共享位置"
    }

    private var tvHeader: some View {
        HStack(spacing: 26) {
            Text(tvTitle)
                .font(.title2.bold())
            Spacer()
            if source.searchable {
                TextField(searchPrompt, text: $catalog.search, prompt: Text(searchPrompt).foregroundColor(.secondary))
                    .frame(width: 500)
                    .accessibilityLabel(searchPrompt)
                if !catalog.search.isEmpty {
                    Button("清除") { catalog.search = "" }
                }
            }
            Button { catalog.refresh() } label: { Image(systemName: "arrow.clockwise") }
                .accessibilityLabel("刷新")
                .disabled(catalog.loading)
        }
    }
    #endif

    private var content: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: television ? 30 : 16) {
                if source == .library && query.isEmpty, let item = featured ?? shelf.recent.first?.entry ?? catalog.entries.first {
                    Spotlight(connection: connection, entry: item)
                }
                #if os(tvOS)
                tvHeader
                #endif
                folderControls
                if !catalog.entries.isEmpty {
                    if source == .library {
                        #if !os(tvOS)
                        Text(query.isEmpty ? "所有影片" : "搜索结果").font(.title2.bold())
                        #endif
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: cardWidth),
                                                     spacing: television ? 40 : 14)],
                                  spacing: television ? 44 : 22) {
                            ForEach(catalog.entries) { entry in
                                FilmCard(connection: connection, entry: entry)
                                    #if os(tvOS)
                                    .focused($focused, equals: entry)
                                    #endif
                            }
                        }
                    } else {
                        #if !os(tvOS)
                        if !source.searchable { Text("共享位置").font(.title2.bold()) }
                        #endif
                        ForEach(catalog.entries) { entry in
                            FileRow(connection: connection, entry: entry, showPath: !query.isEmpty)
                        }
                    }
                }
                if let failure = catalog.failure {
                    Label(failure, systemImage: "wifi.exclamationmark").foregroundStyle(.secondary)
                    if let offset = catalog.next {
                        Button("重试加载") { Task { await more(offset) } }
                    } else {
                        Button("重试") { catalog.refresh() }
                    }
                } else if let offset = catalog.next {
                    Button("加载更多") { Task { await more(offset) } }
                        .frame(maxWidth: .infinity)
                        .disabled(catalog.loading)
                        #if !os(tvOS)
                        .task(id: offset) { await more(offset) }
                        #endif
                } else if catalog.loading {
                    ProgressView().padding().frame(maxWidth: .infinity)
                } else if catalog.entries.isEmpty && catalog.loadedQuery != nil {
                    empty
                }
                if catalog.truncated {
                    Text("结果已截断，请缩小搜索范围。").font(.callout).foregroundStyle(.secondary)
                }
            }
            .padding(inset)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private var showsFolderFilter: Bool {
        source.supportsFolderFilter && query.isEmpty
    }

    @ViewBuilder private var folderControls: some View {
        if showsFolderFilter {
            #if os(tvOS)
            HStack(spacing: 24) {
                filterControls
                Spacer(minLength: 16)
                playAllButton
            }
            #else
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) {
                    filterControls.frame(width: 300)
                    Spacer(minLength: 12)
                    playAllButton
                }
                VStack(alignment: .leading, spacing: 12) {
                    filterControls.frame(maxWidth: .infinity)
                    playAllButton
                }
            }
            #endif
        }
    }

    @ViewBuilder private var filterControls: some View {
        #if os(tvOS)
        HStack(spacing: 18) {
            ForEach(FolderFilter.allCases) { item in
                Button {
                    catalog.filter = item
                } label: {
                    Label(item.title, systemImage: catalog.filter == item ? "checkmark.circle.fill" : item.symbol)
                        .font(.headline)
                        .padding(.horizontal, 8)
                        .frame(minHeight: 52)
                }
                .buttonStyle(.card)
                .accessibilityIdentifier("folder.filter.\(item.rawValue)")
                .accessibilityAddTraits(catalog.filter == item ? .isSelected : [])
            }
        }
        #else
        Picker("目录筛选", selection: $catalog.filter) {
            ForEach(FolderFilter.allCases) { item in
                Text(item.title).tag(item)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .accessibilityLabel("目录筛选")
        .accessibilityIdentifier("folder.filter")
        #endif
    }

    @ViewBuilder private var playAllButton: some View {
        if let entry = playAllEntry {
            Button {
                playing = entry
            } label: {
                Label(playAllTitle, systemImage: "play.fill")
            }
            .accessibilityIdentifier("folder.playAll")
            #if os(tvOS)
            .buttonStyle(.card)
            #else
            .buttonStyle(.borderedProminent).controlSize(.large)
            #endif
        }
    }

    private var playAllEntry: Entry? {
        guard let kind = catalog.filter.kind,
              catalog.loadedFilter == catalog.filter,
              catalog.loadedQuery == query else { return nil }
        return catalog.entries.first { $0.kind == kind && $0.size > 0 }
    }

    private var playAllTitle: String {
        catalog.filter == .audio ? "播放全部音乐" : "播放全部视频"
    }

    private func more(_ offset: Int) async {
        await catalog.load(client: connection.client, query: query, offset: offset)
    }

    @ViewBuilder private var empty: some View {
        if !query.isEmpty {
            ContentUnavailableView.search(text: query)
        } else if source == .library {
            ContentUnavailableView {
                Label("还没有已索引的影片", systemImage: "film.stack")
            } description: {
                Text("在电脑的「媒体来源」中扫描，或直接从共享目录打开影片。")
            } actions: {
                Button("浏览文件") { openFiles?() }
            }
        } else {
            switch catalog.filter {
            case .all:
                ContentUnavailableView("目录为空", systemImage: "folder")
            case .video:
                ContentUnavailableView("此目录没有视频", systemImage: "film",
                                       description: Text("可切换到「全部」查看其他文件。"))
            case .audio:
                ContentUnavailableView("此目录没有音乐", systemImage: "music.note",
                                       description: Text("可切换到「全部」查看其他文件。"))
            }
        }
    }
}

struct Cover: View {
    let connection: Connection
    let entry: Entry
    var size = 480
    var scenic = false
    @State private var image: CGImage?
    @State private var decorative = false

    var body: some View {
        LinearGradient(colors: [.ocean, Color(red: 0.12, green: 0.27, blue: 0.36)],
                       startPoint: .bottomLeading, endPoint: .topTrailing)
        .overlay {
            if let image {
                Image(decorative: image, scale: 1).resizable().scaledToFill()
            } else if scenic {
                Landscape()
            } else {
                Image(systemName: entry.symbol).font(.title2).foregroundStyle(.white.opacity(0.7))
            }
        }
        .clipped()
        .overlay(alignment: .topLeading) {
            if decorative && !scenic && size > 192 {
                Image(systemName: "film").font(.caption).foregroundStyle(.white)
                    .padding(5).background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 6))
                    .padding(8)
            }
        }
        .accessibilityHidden(true)
        .task(id: entry) {
            image = nil
            decorative = false
            guard entry.hasCover else { return }
            let poster = await connection.images.image(client: connection.client, entry: entry, size: size)
            guard !Task.isCancelled else { return }
            if poster == nil && entry.kind == "video" {
                let tile = await connection.images.placeholder(for: entry)
                guard !Task.isCancelled else { return }
                image = tile
                decorative = tile != nil
            } else {
                image = poster
            }
        }
        .onDisappear { image = nil }
    }
}

struct Spotlight: View {
    let connection: Connection
    let entry: Entry
    @Environment(Shelf.self) private var shelf

    var body: some View {
        NavigationLink(value: entry) {
            ZStack(alignment: .bottomLeading) {
                Cover(connection: connection, entry: entry, size: 1600, scenic: true)
                LinearGradient(colors: [.black.opacity(0.78), .black.opacity(0.08)],
                               startPoint: .bottomLeading, endPoint: .topTrailing)
                VStack(alignment: .leading, spacing: television ? 18 : 9) {
                    if let progress = shelf.checkpoint(entry) {
                        Label("继续播放 · \(clockText(progress.seconds))", systemImage: "play.fill")
                            .foregroundStyle(Color.tide)
                    } else {
                        Label("影片详情", systemImage: "play.circle.fill").foregroundStyle(Color.tide)
                    }
                    Text(entry.mediaTitle).font(.title.bold())
                        .lineLimit(2).multilineTextAlignment(.leading)
                }
                .font(.headline).foregroundStyle(.white)
                .padding(television ? 48 : 20)
            }
            .frame(minHeight: television ? 290 : 215)
            .clipShape(RoundedRectangle(cornerRadius: television ? 24 : 18))
            .contentShape(Rectangle())
        }
        .accessibilityIdentifier("browser.spotlight")
        .mediaStyle()
    }
}

struct FilmCard: View {
    let connection: Connection
    let entry: Entry
    @Environment(Shelf.self) private var shelf

    var body: some View {
        let progress = shelf.checkpoint(entry)
        NavigationLink(value: entry) {
            VStack(alignment: .leading, spacing: television ? 14 : 8) {
                Cover(connection: connection, entry: entry)
                    .aspectRatio(16 / 9, contentMode: .fit)
                    .overlay(alignment: .bottomTrailing) {
                        if let duration = progress?.seconds ?? entry.duration, duration > 0 {
                            Text(clockText(duration)).font(.caption.monospacedDigit())
                                .padding(4).background(.black.opacity(0.7), in: RoundedRectangle(cornerRadius: 5))
                                .foregroundStyle(.white).padding(7)
                        }
                    }
                    .overlay(alignment: .bottom) {
                        if let progress {
                            GeometryReader { track in
                                Color.tide.frame(width: track.size.width * progress.fraction)
                            }.frame(height: television ? 7 : 4).background(.black.opacity(0.5))
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: television ? 16 : 10))
                Text(entry.mediaTitle).font(.headline)
                    .lineLimit(2, reservesSpace: true)
                    .multilineTextAlignment(.leading)
                    .padding(.horizontal, television ? 18 : 0)
                    .padding(.bottom, television ? 12 : 0)
            }.contentShape(Rectangle())
        }
        .accessibilityIdentifier("browser.movie")
        .accessibilityLabel(entry.mediaTitle)
        .accessibilityValue(progress.map { "已播放 \(clockText($0.seconds))，共 \(clockText($0.duration))" }
            ?? entry.duration.map { "时长 \(clockText($0))" } ?? "")
        .mediaStyle()
    }
}

struct FileRow: View {
    let connection: Connection
    let entry: Entry
    var showPath = false
    @Environment(Shelf.self) private var shelf

    var body: some View {
        NavigationLink(value: entry) {
            HStack(spacing: television ? 30 : 14) {
                Group {
                    if entry.hasCover {
                        Cover(connection: connection, entry: entry, size: 192)
                    } else {
                        RoundedRectangle(cornerRadius: 10)
                            .fill(.tint.opacity(0.1))
                            .overlay { Image(systemName: entry.symbol).font(.title2).foregroundStyle(.tint) }
                    }
                }
                .frame(width: television ? 120 : 58, height: television ? 86 : 48)
                .clipShape(RoundedRectangle(cornerRadius: 10))
                VStack(alignment: .leading, spacing: 4) {
                    Text(entry.name).font(.headline).lineLimit(2)
                    if let progress = shelf.checkpoint(entry) {
                        Text("继续播放 · \(clockText(progress.seconds))").font(.subheadline).foregroundStyle(.secondary)
                    } else if showPath || !entry.isFolder {
                        Text(showPath ? entry.path : entry.fileSize)
                            .font(.subheadline).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                    }
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").foregroundStyle(.secondary).font(.caption)
            }
            .padding(television ? 18 : 4).contentShape(Rectangle())
        }
        .accessibilityIdentifier("browser.file")
        .mediaStyle()
    }
}

extension View {
    @ViewBuilder func mediaStyle() -> some View {
        #if os(tvOS)
        buttonStyle(.card)
        #elseif os(macOS)
        buttonStyle(.plain).modifier(HoverFeedback())
        #else
        buttonStyle(.plain)
        #endif
    }
}

#if os(macOS)
private struct HoverFeedback: ViewModifier {
    @State private var hovered = false

    func body(content: Content) -> some View {
        content
            .background(.primary.opacity(hovered ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 12))
            .onHover { hovered = $0 }
    }
}
#endif

struct SavedView: View {
    let connection: Connection
    @Environment(Shelf.self) private var shelf
    @State private var confirmClear = false
    @State private var matching = false
    @State private var matchFailed = false

    var body: some View {
        records
            .safeAreaInset(edge: .top) {
                VStack(spacing: 8) {
                    SyncEntry(connection: connection)
                    if matching { ProgressView("正在匹配有权访问的影片…") }
                    if matchFailed { Text("未能匹配全部影片，请检查主机连接。").foregroundStyle(.secondary) }
                }.padding(.vertical, 8)
            }
            .task(id: shelf.personal?.active?.bindingId) {
                matchFailed = false
                guard connection.caps.library, shelf.personal != nil else { matching = false; return }
                matching = true
                do { try await shelf.matchLibrary(connection.client) }
                catch { if !Task.isCancelled { matchFailed = true } }
                if !Task.isCancelled { matching = false }
            }
    }

    @ViewBuilder private var records: some View {
        if shelf.recent.isEmpty && shelf.favorites.isEmpty {
            ContentUnavailableView("还没有收藏或播放记录", systemImage: "bookmark",
                                   description: Text("在详情页添加收藏。未看完的影片和音频会自动出现在这里。"))
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: television ? 30 : 16) {
                    if !shelf.recent.isEmpty {
                        HStack {
                            Text("继续播放").font(.title2.bold())
                            Spacer()
                            Button("清除记录") { confirmClear = true }
                                .disabled(connection.personal.restoring)
                                .confirmationDialog(shelf.personal == nil ? "清除这台设备上当前共享位置的播放进度？"
                                                    : "清除所有设备同步的影片进度和观看历史，以及本机音频播放进度？",
                                                    isPresented: $confirmClear, titleVisibility: .visible) {
                                    Button("清除记录", role: .destructive) { shelf.clearVisibleHistory() }
                                }
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            LazyHStack(spacing: television ? 44 : 18) {
                                ForEach(shelf.recent, id: \.entry.path) { record in
                                    FilmCard(connection: connection, entry: record.entry)
                                        .frame(width: television ? 380 : 236)
                                }
                            }
                            .padding(television ? 32 : 4)
                        }
                    }
                    if !shelf.favorites.isEmpty {
                        Text("我的收藏").font(.title2.bold())
                        ForEach(shelf.favorites) { entry in
                            FileRow(connection: connection, entry: entry)
                        }
                    }
                }
                .padding(television ? 44 : 18)
            }
        }
    }
}
