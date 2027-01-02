import SwiftUI

struct DetailView: View {
    let connection: Connection
    let entry: Entry
    @Environment(Shelf.self) private var shelf
    @Environment(\.dynamicTypeSize) private var typeSize
    #if os(iOS)
    @Environment(\.verticalSizeClass) private var verticalSize
    #endif
    @State private var preview: CGImage?
    @State private var text: String?
    @State private var failure: String?
    @State private var playback: Start?
    @State private var retry = 0

    private enum Start: String, Identifiable {
        case resume, beginning
        var id: Self { self }
    }

    var body: some View {
        GeometryReader { bounds in
            ScrollView {
                if entry.canPlay {
                    media(in: bounds.size)
                } else {
                    document
                }
            }
        }
        #if os(iOS)
        .toolbar(verticalSize == .compact && entry.canPlay ? .hidden : .automatic, for: .tabBar)
        #endif
        .task(id: retry) { await loadPreview() }
        #if os(macOS)
        .sheet(item: $playback) { start in
            PlayerScreen(connection: connection, entry: entry, resume: start == .resume)
        }
        #else
        .fullScreenCover(item: $playback) { start in
            PlayerScreen(connection: connection, entry: entry, resume: start == .resume)
        }
        #endif
    }

    private func media(in size: CGSize) -> some View {
        #if os(tvOS)
        VStack(alignment: .leading, spacing: 26) {
            Spacer(minLength: 60)
            summary
        }
        .padding(76)
        .frame(maxWidth: .infinity, minHeight: max(560, size.height - 80), alignment: .bottomLeading)
        .background {
            Cover(connection: connection, entry: entry, size: 1600, scenic: true)
                .overlay {
                    LinearGradient(colors: [.clear, .black.opacity(0.38), .black.opacity(0.92)],
                                   startPoint: .top, endPoint: .bottom)
                }
        }
        .clipShape(RoundedRectangle(cornerRadius: 32))
        .padding(40)
        #else
        let short = size.height < 510
        let wide = size.width >= 580 && short && !typeSize.isAccessibilitySize
        let controlsFirst = short && !wide
        let layout = wide ? AnyLayout(HStackLayout(spacing: 26))
                          : AnyLayout(VStackLayout(alignment: .leading, spacing: 22))
        return layout {
            if controlsFirst { summary }
            Cover(connection: connection, entry: entry, size: 1600, scenic: true)
                .aspectRatio(16 / 9, contentMode: .fit)
                .frame(width: wide ? min(390, size.width * 0.42) : nil)
                .clipShape(RoundedRectangle(cornerRadius: 18))
            if !controlsFirst { summary }
        }
        .padding(.horizontal, 22)
        .padding(.vertical, short ? 10 : 22)
        .frame(maxWidth: wide ? 980 : 840, alignment: .leading)
        .frame(maxWidth: .infinity)
        #endif
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: television ? 28 : 16) {
            Text(entry.mediaTitle)
                .font(television ? .largeTitle.bold() : .title.bold())
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            Text(details).font(.subheadline)
                .foregroundStyle(television ? Color.white.opacity(0.86) : .secondary)
                .fixedSize(horizontal: false, vertical: true)
            if let point = shelf.checkpoint(entry) {
                ProgressView(value: point.fraction)
                    .tint(television ? Color.tide : .accentColor)
                    .frame(maxWidth: television ? 760 : 440)
                    .accessibilityLabel("播放进度")
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: television ? 30 : 14) { actions }
                if entry.canPlay && shelf.checkpoint(entry) != nil {
                    VStack(alignment: .leading, spacing: 12) {
                        playButton
                        HStack(spacing: 14) { secondaryActions }
                    }
                }
                VStack(alignment: .leading, spacing: 12) { actions }
            }
            #if !os(tvOS)
            .controlSize(.large).buttonStyle(.bordered)
            #endif
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var document: some View {
        VStack(alignment: .leading, spacing: television ? 30 : 18) {
            if let preview {
                Image(decorative: preview, scale: 1).resizable().scaledToFit()
                    .accessibilityLabel(entry.name)
            }
            summary
            if let failure {
                Label(failure, systemImage: "exclamationmark.circle")
                Button("重新加载") { retry += 1 }
            } else if let text {
                Text(text)
                    .font(.system(.body, design: .monospaced))
                    .fixedSize(horizontal: false, vertical: true)
                    #if !os(tvOS)
                    .textSelection(.enabled)
                    #else
                    .focusable()
                    #endif
            } else if entry.kind == "image" && preview == nil || entry.kind == "text" {
                ProgressView()
            } else if entry.kind != "image" {
                Text("此格式暂不支持预览。").foregroundStyle(.secondary)
            }
        }
        .padding(television ? 40 : 22)
        .frame(maxWidth: television ? 1320 : 880, alignment: .leading)
        .frame(maxWidth: .infinity)
    }

    private func loadPreview() async {
        failure = nil
        if entry.kind == "image", preview == nil {
            let image = await connection.images.image(client: connection.client, entry: entry, size: 1600)
            guard !Task.isCancelled else { return }
            preview = image
            if image == nil { failure = "无法加载预览，请检查电脑端缩略图支持和文件大小。" }
        } else if entry.kind == "text", text == nil {
            do {
                let value = try await connection.client.text(entry.path)
                if !Task.isCancelled { text = value }
            } catch {
                if !Task.isCancelled { failure = message(for: error) }
            }
        }
    }

    private var details: String {
        var labels = [(entry.path as NSString).pathExtension.uppercased(), entry.fileSize]
        if let duration = entry.duration { labels.append(clockText(duration)) }
        if entry.modifiedAt > 0 {
            labels.append(Date(timeIntervalSince1970: Double(entry.modifiedAt) / 1000)
                .formatted(date: .abbreviated, time: .omitted))
        }
        return labels.filter { !$0.isEmpty }.joined(separator: "  ·  ")
    }

    @ViewBuilder private var actions: some View {
        if entry.canPlay { playButton }
        secondaryActions
    }

    private var playButton: some View {
        let point = shelf.checkpoint(entry)
        return Button { playback = .resume } label: {
            Label(point.map { "继续播放  \(clockText($0.seconds))" } ?? "播放", systemImage: "play.fill")
        }
        .accessibilityIdentifier("detail.play")
        #if !os(tvOS)
        .buttonStyle(.borderedProminent)
        .keyboardShortcut(.space, modifiers: [])
        #endif
    }

    @ViewBuilder private var secondaryActions: some View {
        if entry.canPlay && shelf.checkpoint(entry) != nil {
            Button("从头播放") { playback = .beginning }
        }
        Button {
            shelf.toggle(entry)
        } label: {
            let saved = shelf.saved(entry)
            Label(saved ? "取消收藏" : "收藏", systemImage: saved ? "bookmark.fill" : "bookmark")
        }
        .accessibilityIdentifier("detail.favorite")
    }
}
