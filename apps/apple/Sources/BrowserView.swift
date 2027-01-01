import SwiftUI

struct BrowserView: View {
    let connection: Connection
    let source: Source
    var openFiles: (() -> Void)?
    @Environment(Shelf.self) private var shelf
    @State private var catalog = Catalog()
    @State private var search = ""
    @State private var loadedQuery: String?
    @State private var revision = 0
    @State private var handledRevision = 0
    @State private var featured: Entry?
    #if os(tvOS)
    @FocusState private var focused: Entry?
    #endif

    private var query: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var inset: CGFloat { television ? 44 : 18 }

    var body: some View {
        Group {
            if source.searchable {
                content.searchable(text: $search, prompt: source == .library ? "搜索影片" : "搜索此目录")
            } else {
                content
            }
        }
        .task(id: "\(revision):" + query) {
            guard loadedQuery != query else { return }
            loadedQuery = nil
            featured = nil
            let manualRefresh = handledRevision != revision
            handledRevision = revision
            await catalog.load(client: connection.client, source: source, query: query, refresh: manualRefresh)
            if !Task.isCancelled && catalog.failure == nil { loadedQuery = query }
        }
        #if !os(tvOS)
        .toolbar {
            Button {
                refresh()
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
    }

    private func refresh() {
        loadedQuery = nil
        revision += 1
    }

    private var content: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: television ? 30 : 16) {
                if source == .library && query.isEmpty, let item = featured ?? shelf.recent.first?.entry ?? catalog.entries.first {
                    Spotlight(connection: connection, entry: item)
                }
                if !catalog.entries.isEmpty {
                    if source == .library {
                        Text(query.isEmpty ? "所有影片" : "搜索结果").font(.title2.bold())
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: television ? 360 : 152),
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
                        if !source.searchable { Text("共享位置").font(.title2.bold()) }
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
                        Button("重试") { refresh() }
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
                } else if catalog.entries.isEmpty && loadedQuery != nil {
                    empty
                }
                if catalog.truncated {
                    Text("结果已截断，请缩小搜索范围。").font(.callout).foregroundStyle(.secondary)
                }
                #if os(tvOS)
                Button("刷新") { refresh() }.disabled(catalog.loading)
                #endif
            }
            .padding(inset)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private func more(_ offset: Int) async {
        await catalog.load(client: connection.client, source: source, query: query, offset: offset)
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
            ContentUnavailableView("目录为空", systemImage: "folder")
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
            if decorative && size > 192 {
                Image(systemName: "film").font(.caption).foregroundStyle(.white)
                    .padding(5).background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 6))
                    .padding(8)
            }
        }
        .accessibilityHidden(true)
        .task(id: entry) {
            if !scenic { image = nil }
            decorative = false
            guard entry.hasCover else { return }
            do { try await Task.sleep(for: .milliseconds(80)) } catch { return }
            let poster = await connection.images.image(client: connection.client, entry: entry, size: size)
            guard !Task.isCancelled else { return }
            if poster == nil && entry.kind == "video" && !scenic {
                let tile = await connection.images.placeholder(for: entry.path)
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
                LinearGradient(colors: [.black.opacity(0.04), .black.opacity(0.85)],
                               startPoint: .top, endPoint: .bottom)
                VStack(alignment: .leading, spacing: television ? 18 : 9) {
                    if let progress = shelf.checkpoint(entry) {
                        Label("继续播放 · \(clockText(progress.seconds))", systemImage: "play.fill")
                            .foregroundStyle(Color.tide)
                    } else {
                        Label("影片详情", systemImage: "play.circle.fill").foregroundStyle(Color.tide)
                    }
                    Text(entry.name).font(television ? .largeTitle.bold() : .title.bold())
                        .lineLimit(2).multilineTextAlignment(.leading)
                }
                .font(.headline).foregroundStyle(.white)
                .padding(television ? 48 : 20)
            }
            .frame(height: television ? 380 : 215)
            .clipShape(RoundedRectangle(cornerRadius: television ? 24 : 18))
            .contentShape(Rectangle())
        }
        .mediaStyle()
    }
}

struct FilmCard: View {
    let connection: Connection
    let entry: Entry
    @Environment(Shelf.self) private var shelf

    var body: some View {
        NavigationLink(value: entry) {
            VStack(alignment: .leading, spacing: television ? 14 : 8) {
                Cover(connection: connection, entry: entry)
                    .aspectRatio(16 / 9, contentMode: .fit)
                    .overlay(alignment: .bottomTrailing) {
                        if let duration = shelf.checkpoint(entry)?.seconds ?? entry.duration, duration > 0 {
                            Text(clockText(duration)).font(.caption.monospacedDigit())
                                .padding(4).background(.black.opacity(0.7), in: RoundedRectangle(cornerRadius: 5))
                                .foregroundStyle(.white).padding(7)
                        }
                    }
                    .overlay(alignment: .bottom) {
                        if let progress = shelf.checkpoint(entry) {
                            GeometryReader { track in
                                Color.tide.frame(width: track.size.width * progress.fraction)
                            }.frame(height: television ? 7 : 4).background(.black.opacity(0.5))
                            .accessibilityLabel("播放进度")
                            .accessibilityValue(progress.fraction.formatted(.percent))
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: television ? 16 : 10))
                Text(entry.name).font(.headline).lineLimit(2, reservesSpace: true).multilineTextAlignment(.leading)
            }.contentShape(Rectangle())
        }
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

    var body: some View {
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
                                .confirmationDialog("清除这台设备上当前共享位置的播放进度？",
                                                    isPresented: $confirmClear, titleVisibility: .visible) {
                                    Button("清除记录", role: .destructive) { shelf.clearHistory() }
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
