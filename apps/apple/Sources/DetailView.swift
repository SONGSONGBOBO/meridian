import SwiftUI

struct DetailView: View {
    let connection: Connection
    let entry: Entry
    @Environment(Shelf.self) private var shelf
    @State private var preview: CGImage?
    @State private var text: String?
    @State private var failure: String?
    @State private var presenting = false
    @State private var resume = true

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: television ? 30 : 18) {
                if entry.canPlay {
                    Cover(connection: connection, entry: entry, size: 1600, scenic: true)
                        .aspectRatio(16 / 9, contentMode: .fit)
                        .frame(maxHeight: television ? 430 : 380)
                        .clipShape(RoundedRectangle(cornerRadius: 18))
                } else if let preview {
                    Image(decorative: preview, scale: 1).resizable().scaledToFit()
                        .accessibilityLabel(entry.name)
                }
                Text(entry.name).font(.title.bold()).fixedSize(horizontal: false, vertical: true)
                Text(details).font(.subheadline).foregroundStyle(.secondary)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: television ? 30 : 14) { actions }
                    VStack(alignment: .leading, spacing: 16) { actions }
                }
                #if !os(tvOS)
                .controlSize(.large).buttonStyle(.bordered)
                #endif
                if let failure {
                    Label(failure, systemImage: "exclamationmark.circle")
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
                } else if !entry.canPlay && entry.kind != "image" {
                    Text("此格式暂不支持预览。").foregroundStyle(.secondary)
                }
            }
            .padding(television ? 40 : 22)
            .frame(maxWidth: television ? 1320 : 880, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .task(id: entry) {
            if entry.kind == "image" {
                preview = await connection.images.image(client: connection.client, entry: entry, size: 1600)
                if preview == nil { failure = "无法加载预览，请检查电脑端缩略图支持和文件大小。" }
            } else if entry.kind == "text" {
                do { text = try await connection.client.text(entry.path) }
                catch { if !Task.isCancelled { failure = message(for: error) } }
            }
        }
        #if os(macOS)
        .sheet(isPresented: $presenting) {
            PlayerScreen(connection: connection, entry: entry, resume: resume)
        }
        #else
        .fullScreenCover(isPresented: $presenting) {
            PlayerScreen(connection: connection, entry: entry, resume: resume)
        }
        #endif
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
        if entry.canPlay {
            let point = shelf.checkpoint(entry)
            Button {
                resume = true
                presenting = true
            } label: {
                Label(point.map { "继续播放  \(clockText($0.seconds))" } ?? "播放", systemImage: "play.fill")
            }
            #if !os(tvOS)
            .buttonStyle(.borderedProminent)
            .keyboardShortcut(.space, modifiers: [])
            #endif
            if point != nil {
                Button("从头播放") {
                    resume = false
                    presenting = true
                }
            }
        }
        Button {
            shelf.toggle(entry)
        } label: {
            let saved = shelf.saved(entry)
            Label(saved ? "取消收藏" : "收藏", systemImage: saved ? "bookmark.fill" : "bookmark")
        }
    }
}
