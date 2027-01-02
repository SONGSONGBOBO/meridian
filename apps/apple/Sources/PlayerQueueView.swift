import Foundation
import SwiftUI

struct PlaybackQueuePanel: View {
    let playback: Playback
    let shelf: Shelf
    @Binding var isPresented: Bool
    #if os(tvOS)
    @FocusState private var focusedIndex: Int?
    #endif

    private var currentTitle: String {
        (playback.currentEntry ?? playback.queue?.anchor)?.mediaTitle ?? "当前项目"
    }

    private var pageBusy: Bool {
        (playback.queue?.initialLoading ?? false) || (playback.queue?.pageLoading ?? false)
    }

    private var browsingAway: Bool {
        guard let queue = playback.queue, let current = queue.currentIndex else { return false }
        return queue.visibleOffset != PlaybackQueue.pageOffset(for: current)
    }

    private var showsPagination: Bool {
        guard let queue = playback.queue else { return false }
        return queue.pageCount > 1 || browsingAway
    }

    var body: some View {
        VStack(alignment: .leading, spacing: television ? 18 : 6) {
            header
            controlsRow
            if showsPagination {
                paginationRow
            }
            queueBody
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .padding(television ? 36 : 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background {
            RoundedRectangle(cornerRadius: television ? 30 : 22, style: .continuous)
                .fill(Color.black.opacity(0.90))
                .overlay {
                    RoundedRectangle(cornerRadius: television ? 30 : 22, style: .continuous)
                        .strokeBorder(Color.white.opacity(0.16), lineWidth: 1)
                }
        }
        .shadow(color: .black.opacity(0.55), radius: 26, y: 8)
        .onAppear { prepareCurrentPage() }
        #if os(tvOS)
        .onChange(of: playback.queue?.visibleOffset) { _, _ in scheduleFocus() }
        .onChange(of: playback.queue?.visibleEntries.count) { _, _ in scheduleFocus() }
        #endif
    }

    private var header: some View {
        HStack(spacing: 10) {
            Text("播放列表")
                .font(television ? .title3.bold() : .headline)
                .accessibilityIdentifier("player.queue.panel")
            Text(queueSummary)
                .font(television ? .headline : .caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Spacer(minLength: 8)
            Button { close() } label: {
                Image(systemName: "xmark").frame(minWidth: 40, minHeight: 36)
            }
            .accessibilityLabel("关闭播放列表")
            .accessibilityIdentifier("player.queue.close")
            #if !os(tvOS)
            .buttonStyle(.plain)
            #endif
        }
    }

    private var queueSummary: String {
        guard let queue = playback.queue else { return "正在准备" }
        if queue.initialLoading && !queue.loadedInitial { return "正在读取…" }
        if queue.initialFailure != nil && !queue.loadedInitial { return "加载失败 · 不影响当前播放" }
        if let number = queue.currentNumber, queue.total > 0 {
            return "\(number)/\(queue.total) · \(currentTitle)"
        }
        if queue.total > 0 { return "共 \(queue.total) 项 · \(currentTitle)" }
        return "没有同类型项目"
    }

    private var autoBinding: Binding<Bool> {
        Binding(
            get: { playback.queue?.autoContinue ?? true },
            set: { playback.queue?.autoContinue = $0 }
        )
    }

    private var controlsRow: some View {
        HStack(spacing: television ? 18 : 8) {
            Button { playback.queueStep(-1) } label: {
                Label("上一项", systemImage: "backward.end.fill")
                    .frame(maxWidth: .infinity, minHeight: television ? 54 : 36)
            }
            .disabled(!(playback.queue?.canPrevious ?? false) || pageBusy)
            .accessibilityIdentifier("player.queue.previous")
            #if !os(tvOS)
            .keyboardShortcut(.leftArrow, modifiers: .command)
            #endif
            Button { playback.queueStep(1) } label: {
                Label("下一项", systemImage: "forward.end.fill")
                    .frame(maxWidth: .infinity, minHeight: television ? 54 : 36)
            }
            .disabled(!(playback.queue?.canNext ?? false) || pageBusy)
            .accessibilityIdentifier("player.queue.next")
            #if !os(tvOS)
            .keyboardShortcut(.rightArrow, modifiers: .command)
            #endif
            autoContinueControl
        }
        #if os(tvOS)
        .buttonStyle(.card)
        #else
        .buttonStyle(.bordered)
        #endif
    }

    @ViewBuilder private var autoContinueControl: some View {
        #if os(tvOS)
        Button {
            playback.queue?.autoContinue.toggle()
        } label: {
            Label(playback.queue?.autoContinue == false ? "连播关" : "连播开",
                  systemImage: playback.queue?.autoContinue == false ? "circle" : "checkmark.circle.fill")
                .frame(minHeight: 54)
        }
        .accessibilityLabel("顺序自动连播")
        .accessibilityIdentifier("player.queue.auto")
        #else
        Toggle(isOn: autoBinding) {
            Text("连播").font(.subheadline)
        }
        .toggleStyle(.switch)
        .controlSize(.small)
        .fixedSize()
        .accessibilityLabel("顺序自动连播")
        .accessibilityIdentifier("player.queue.auto")
        #endif
    }

    private var paginationRow: some View {
        HStack(spacing: 8) {
            Text(pageRangeText)
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Spacer(minLength: 4)
            if browsingAway {
                Button { playback.queue?.focusCurrentPage() } label: {
                    #if os(tvOS)
                    Label("回到当前", systemImage: "scope")
                    #else
                    Image(systemName: "scope")
                    #endif
                }
                .accessibilityLabel("回到当前")
                .accessibilityIdentifier("player.queue.returnToCurrent")
            }
            Button { browse(-1) } label: {
                Label("上一页", systemImage: "chevron.left")
            }
            .disabled(!(playback.queue?.hasPreviousPage ?? false) || pageBusy)
            .accessibilityIdentifier("player.queue.previousPage")
            Button { browse(1) } label: {
                Label("下一页", systemImage: "chevron.right")
            }
            .disabled(!(playback.queue?.hasNextPage ?? false) || pageBusy)
            .accessibilityIdentifier("player.queue.nextPage")
        }
        #if os(tvOS)
        .buttonStyle(.card)
        #else
        .buttonStyle(.bordered)
        .controlSize(.small)
        #endif
    }

    private var pageRangeText: String {
        guard let queue = playback.queue else { return "" }
        if let range = queue.visibleRange {
            return "\(range.lowerBound)–\(range.upperBound) · \(queue.visiblePageNumber)/\(max(1, queue.pageCount)) 页"
        }
        if queue.total > 0 {
            return "\(queue.visiblePageNumber)/\(queue.pageCount) 页"
        }
        return ""
    }

    @ViewBuilder private var queueBody: some View {
        if let queue = playback.queue {
            if queue.initialLoading && !queue.loadedInitial {
                ProgressView("正在读取当前目录…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let failure = queue.initialFailure, !queue.loadedInitial {
                VStack(spacing: 8) {
                    Label(failure, systemImage: "exclamationmark.triangle")
                        .multilineTextAlignment(.center)
                    Text("当前影片仍可继续播放。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button("重试读取列表") {
                        Task { @MainActor in await queue.retryInitial() }
                    }
                    .accessibilityIdentifier("player.queue.retryInitial")
                    #if os(tvOS)
                    .buttonStyle(.card)
                    #else
                    .buttonStyle(.bordered)
                    #endif
                }
                .padding()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if queue.pageLoading && queue.pages[queue.visibleOffset] == nil {
                ProgressView("正在读取这一页…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let failure = queue.pageFailure {
                VStack(spacing: 8) {
                    Label(failure, systemImage: "exclamationmark.triangle")
                        .multilineTextAlignment(.center)
                    Text("上一页与正在播放的项目仍可使用。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button("重试本页") {
                        Task { @MainActor in await queue.retryVisiblePage() }
                    }
                    .accessibilityIdentifier("player.queue.retryPage")
                    #if os(tvOS)
                    .buttonStyle(.card)
                    #else
                    .buttonStyle(.bordered)
                    #endif
                }
                .padding()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if queue.visibleEntries.isEmpty {
                Text(queue.total == 0 ? "当前目录没有同类型可播放项目" : "这一页没有可播放项目")
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: television ? 12 : 4) {
                            ForEach(Array(queue.visibleEntries.enumerated()), id: \.offset) { item in
                                queueRow(item.element, index: queue.visibleOffset + item.offset, queue: queue)
                                    .id(queue.visibleOffset + item.offset)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    .task(id: "\(queue.visibleOffset)-\(queue.visibleEntries.count)-\(queue.currentIndex ?? -1)") {
                        guard let current = queue.currentIndex,
                              PlaybackQueue.pageOffset(for: current) == queue.visibleOffset else { return }
                        do { try await Task.sleep(for: .milliseconds(20)) } catch { return }
                        proxy.scrollTo(current, anchor: .center)
                    }
                }
            }
        } else {
            ProgressView("正在准备播放列表…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func queueRow(_ entry: Entry, index: Int, queue: PlaybackQueue) -> some View {
        let current = index == queue.currentIndex
        let checkpoint = shelf.checkpoint(entry)
        return Button {
            if current && playback.player != nil && playback.failure == nil {
                close()
            } else {
                playback.selectQueueItem(at: index)
                close()
            }
        } label: {
            HStack(spacing: television ? 18 : 8) {
                Text("\(index + 1)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(current ? Color.tide : .secondary)
                    .frame(minWidth: television ? 56 : 28, alignment: .trailing)
                Text(entry.mediaTitle)
                    .font(television ? .headline : .subheadline)
                    .lineLimit(1)
                Spacer(minLength: 6)
                if current {
                    Image(systemName: "speaker.wave.2.fill")
                        .foregroundStyle(Color.tide)
                        .accessibilityLabel("正在播放")
                } else if let checkpoint {
                    Text("续播 \(clockText(checkpoint.seconds))")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, television ? 18 : 8)
            .padding(.vertical, television ? 14 : 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            #if !os(tvOS)
            .frame(minHeight: 44)
            #endif
            .background {
                if !television {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(current ? Color.tide.opacity(0.18) : Color.clear)
                }
            }
            .contentShape(Rectangle())
        }
        #if os(tvOS)
        .buttonStyle(.card)
        .focused($focusedIndex, equals: index)
        #else
        .buttonStyle(.plain)
        #endif
        .accessibilityLabel("\(index + 1) / \(queue.total) \(entry.mediaTitle)\(current ? "，正在播放" : "")")
        .accessibilityIdentifier("player.queue.row.\(index)")
    }

    private func close() {
        playback.queue?.focusCurrentPage()
        isPresented = false
    }

    private func prepareCurrentPage() {
        if let queue = playback.queue, let current = queue.currentIndex {
            let target = PlaybackQueue.pageOffset(for: current)
            if queue.visibleOffset != target {
                Task { @MainActor in await queue.showPage(at: target) }
            }
        }
        #if os(tvOS)
        scheduleFocus()
        #endif
    }

    private func browse(_ delta: Int) {
        guard let queue = playback.queue else { return }
        Task { @MainActor in
            if delta < 0 {
                await queue.previousPage()
            } else {
                await queue.nextPage()
            }
        }
    }

    #if os(tvOS)
    private func scheduleFocus() {
        DispatchQueue.main.async {
            focusCurrentOrFirstRow()
        }
    }

    private func focusCurrentOrFirstRow() {
        guard let queue = playback.queue else {
            focusedIndex = nil
            return
        }
        if let current = queue.currentIndex, PlaybackQueue.pageOffset(for: current) == queue.visibleOffset {
            focusedIndex = current
        } else if !queue.visibleEntries.isEmpty {
            focusedIndex = queue.visibleOffset
        } else {
            focusedIndex = nil
        }
    }
    #endif
}
