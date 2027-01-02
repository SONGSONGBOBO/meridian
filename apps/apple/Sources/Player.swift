import SwiftUI
import AVKit
#if os(tvOS)
import UIKit
#endif

// A screen can retry the same file. "From beginning" ignores the old bookmark
// until this session has recorded a position of its own.
@MainActor
struct PlaybackProgress {
    private var recorded: Entry?
    private var file: Entry?
    private var canSave = false

    mutating func begin(_ file: Entry, resume: Bool, shelf: Shelf) -> Double? {
        self.file = file
        let restore = resume || recorded?.sameVersion(as: file) == true
        let target = restore ? shelf.checkpoint(file)?.seconds : nil
        canSave = target == nil
        return target
    }

    mutating func finishResume(_ finished: Bool) {
        canSave = finished
    }

    mutating func save(seconds: Double, duration: Double, shelf: Shelf) {
        guard canSave, let file, seconds.isFinite, seconds >= 0, duration.isFinite, duration > 0 else { return }
        shelf.record(file, seconds: seconds, duration: duration)
        recorded = file
    }
}

@MainActor @Observable
final class Playback {
    private(set) var player: AVPlayer?
    private(set) var failure: String?
    private(set) var diagnostic = VideoDiagnostics.general
    private(set) var currentEntry: Entry?
    private(set) var queue: PlaybackQueue?

    @ObservationIgnored private var stream: Stream?
    @ObservationIgnored private var progress = PlaybackProgress()
    @ObservationIgnored private var resumePreference = true
    @ObservationIgnored private var timer: Any?
    @ObservationIgnored private var status: NSKeyValueObservation?
    @ObservationIgnored private var rate: NSKeyValueObservation?
    @ObservationIgnored private var observers: [NSObjectProtocol] = []
    @ObservationIgnored private var background = false
    @ObservationIgnored private var connection: Connection?
    @ObservationIgnored private var shelf: Shelf?
    @ObservationIgnored private var session = PlaybackGeneration()
    @ObservationIgnored private var navigation = PlaybackGeneration()
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var navigationTask: Task<Void, Never>?
    @ObservationIgnored private var queueTask: Task<Void, Never>?
    @ObservationIgnored private var queueKey: String?

    // AVPlayer treats this as a hint. Preserve 12 s for ordinary bitrates and
    // aim for 24 MiB of forward data on larger streams, with a 6 s floor.
    private static let bufferTarget: Int64 = 24 * 1024 * 1024
    static func forwardBuffer(bytes: Int64, seconds: Double?) -> TimeInterval {
        guard bytes > 0, let seconds, seconds > 0, seconds.isFinite else { return 12 }
        return min(12, max(6, Double(bufferTarget) * seconds / Double(bytes)))
    }

    func setBackground(_ value: Bool, shelf: Shelf) {
        background = value
        if value {
            navigationTask?.cancel()
            navigationTask = nil
            player?.pause()
            save(to: shelf)
        }
    }

    func start(connection: Connection, entry: Entry, resume: Bool, shelf: Shelf) async {
        self.connection = connection
        self.shelf = shelf
        work?.cancel()
        work = nil
        queueTask?.cancel()
        queueTask = nil
        queue = nil
        queueKey = nil
        navigationTask?.cancel()
        navigationTask = nil
        navigation.invalidate()
        let token = session.next()
        await load(entry: entry, resume: resume, token: token, connection: connection,
                   shelf: shelf, resetProgress: false)
    }

    func retryCurrent() {
        guard let currentEntry else { return }
        navigation.invalidate()
        navigationTask?.cancel()
        navigationTask = nil
        schedule(entry: currentEntry, resume: resumePreference, resetProgress: false)
    }

    func restartCurrent() {
        guard let currentEntry else { return }
        navigation.invalidate()
        navigationTask?.cancel()
        navigationTask = nil
        progress = PlaybackProgress()
        schedule(entry: currentEntry, resume: false, resetProgress: true)
    }

    func selectQueueItem(at index: Int) {
        guard let queue else { return }
        let choice = navigation.next()
        navigationTask?.cancel()
        if let target = queue.cachedTarget(at: index) {
            playQueueTarget(target, navigation: choice, automatic: false)
            return
        }
        navigationTask = Task { [weak self, weak queue] in
            guard let self, let queue else { return }
            let target = await queue.target(at: index)
            guard !Task.isCancelled, self.navigation.accepts(choice), let target else { return }
            self.playQueueTarget(target, navigation: choice, automatic: false)
        }
    }

    func queueStep(_ delta: Int) {
        guard delta != 0, let queue else { return }
        let choice = navigation.next()
        navigationTask?.cancel()
        let playedPath = currentEntry?.path
        if let target = queue.cachedNeighbor(step: delta),
           delta <= 0 || target.entry.path != playedPath {
            playQueueTarget(target, navigation: choice, automatic: false)
            return
        }
        navigationTask = Task { [weak self, weak queue] in
            guard let self, let queue else { return }
            let target: PlaybackQueueTarget?
            if delta > 0, let playedPath, let current = queue.currentIndex {
                let (start, overflow) = current.addingReportingOverflow(delta)
                if overflow {
                    target = nil
                } else {
                    target = await queue.nextDistinctTarget(from: start, excluding: playedPath)
                }
            } else {
                target = await queue.neighbor(step: delta)
            }
            guard !Task.isCancelled, self.navigation.accepts(choice), let target else { return }
            self.playQueueTarget(target, navigation: choice, automatic: false)
        }
    }

    func skip(by delta: Double) {
        guard let player, let item = player.currentItem, item.status == .readyToPlay else { return }
        guard let target = PlayerSeek.destination(current: player.currentTime().seconds,
                                                   delta: delta, duration: item.duration.seconds) else { return }
        player.seek(to: CMTime(seconds: target, preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: .zero)
    }

    private func schedule(entry: Entry, resume: Bool, resetProgress: Bool) {
        guard let connection, let shelf else { return }
        work?.cancel()
        let token = session.next()
        work = Task { [weak self] in
            guard let self else { return }
            await self.load(entry: entry, resume: resume, token: token, connection: connection,
                            shelf: shelf, resetProgress: resetProgress)
        }
    }

    private func load(entry: Entry, resume: Bool, token: UInt64, connection: Connection,
                      shelf: Shelf, resetProgress: Bool) async {
        guard session.accepts(token) else { return }
        let previousPath = currentEntry?.path
        clearCurrent(shelf: shelf)
        if resetProgress || previousPath != entry.path {
            progress = PlaybackProgress()
        }
        currentEntry = entry
        resumePreference = resume
        failure = nil
        diagnostic = VideoDiagnostics.general

        do {
            #if !os(macOS)
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
            #endif
            let client = connection.client
            guard try await client.capabilities().scope == connection.caps.scope else { throw ClientError.changed }
            guard session.accepts(token), !Task.isCancelled else { return }
            let file = try await client.inspect(entry)
            guard session.accepts(token), !Task.isCancelled else { return }
            currentEntry = file
            shelf.begin(file)
            let created = try Stream(client: client, entry: file)
            stream = created
            try await created.prepare()
            guard session.accepts(token), !Task.isCancelled else {
                created.stop()
                return
            }
            let item = AVPlayerItem(asset: created.asset)
            #if os(tvOS)
            let title = AVMutableMetadataItem()
            title.identifier = .commonIdentifierTitle
            title.value = file.mediaTitle as NSString
            title.extendedLanguageTag = "und"
            item.externalMetadata = [title]
            #endif
            var duration = file.duration
            if file.kind == "video", file.size > Self.bufferTarget, duration == nil {
                duration = try? await created.asset.load(.duration).seconds
                guard session.accepts(token), !Task.isCancelled else {
                    created.stop()
                    return
                }
            }
            item.preferredForwardBufferDuration = Self.forwardBuffer(bytes: file.size, seconds: duration)
            let player = AVPlayer(playerItem: item)
            let target = progress.begin(file, resume: resume, shelf: shelf)
            self.player = player
            installObservers(player: player, item: item, file: file, token: token,
                             connection: connection, shelf: shelf)
            status = observeStatus(player: player, item: item, file: file, token: token,
                                   connection: connection, shelf: shelf)
            var finished = true
            if let target {
                finished = await player.seek(to: CMTime(seconds: target, preferredTimescale: 600))
            }
            if Task.isCancelled && session.accepts(token) {
                clearCurrent(shelf: shelf)
                return
            }
            guard session.accepts(token) else { return }
            guard self.player === player else { return }
            progress.finishResume(finished)
            guard finished else {
                failure = (stream?.failure ?? item.error).map(Self.failureMessage) ?? "未能恢复播放位置，请重试。"
                clearCurrent(shelf: shelf)
                ensureQueue(connection: connection, anchor: entry)
                return
            }
            timer = player.addPeriodicTimeObserver(
                forInterval: CMTime(seconds: 10, preferredTimescale: 1), queue: .main
            ) { [weak self, weak player, weak item] _ in
                Task { @MainActor in
                    guard let self, let player, let item,
                          self.session.accepts(token),
                          self.player === player, player.currentItem === item else { return }
                    self.save(to: shelf)
                }
            }
            #if os(iOS)
            PhoneRemote.shared.attach(player, name: file.mediaTitle)
            #endif
            rate = player.observe(\.rate, options: .new) { [weak self, weak item] observed, _ in
                let paused = observed.rate == 0
                Task { @MainActor in
                    guard let self, let item,
                          self.session.accepts(token),
                          self.player === observed, observed.currentItem === item else { return }
                    if paused {
                        self.save(to: shelf)
                    }
                    #if os(iOS)
                    PhoneRemote.shared.changed()
                    #endif
                }
            }
            if !background { player.play() }
            ensureQueue(connection: connection, anchor: entry)
        } catch {
            guard session.accepts(token) else { return }
            if Task.isCancelled {
                clearCurrent(shelf: shelf)
                return
            }
            failure = Self.failureMessage(stream?.failure ?? error)
            clearCurrent(shelf: shelf)
            ensureQueue(connection: connection, anchor: entry)
        }
    }

    private func installObservers(player: AVPlayer, item: AVPlayerItem, file: Entry, token: UInt64,
                                  connection: Connection, shelf: Shelf) {
        let center = NotificationCenter.default
        let failed = center.addObserver(
            forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main
        ) { [weak self, weak player] notification in
            let error = notification.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            Task { @MainActor in
                guard let self, let player,
                      self.session.accepts(token),
                      self.player === player, player.currentItem === item else { return }
                self.failure = Self.failureMessage(self.stream?.failure ?? error ?? item.error)
                self.clearCurrent(shelf: shelf)
                self.ensureQueue(connection: connection, anchor: file)
            }
        }
        let ended = center.addObserver(
            forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main
        ) { [weak self, weak player] _ in
            Task { @MainActor in
                guard let self, let player,
                      self.session.accepts(token),
                      self.player === player, player.currentItem === item else { return }
                self.itemDidFinish(player: player, token: token, shelf: shelf)
            }
        }
        observers = [failed, ended]
    }

    private func observeStatus(player: AVPlayer, item: AVPlayerItem, file: Entry, token: UInt64,
                               connection: Connection, shelf: Shelf) -> NSKeyValueObservation {
        item.observe(\.status, options: [.initial, .new]) { [weak self, weak player] item, _ in
            Task { @MainActor in
                guard let self, let player,
                      self.session.accepts(token),
                      self.player === player, player.currentItem === item else { return }
                if item.status == .failed {
                    self.failure = Self.failureMessage(self.stream?.failure ?? item.error)
                    self.clearCurrent(shelf: shelf)
                    self.ensureQueue(connection: connection, anchor: file)
                    return
                }
                if item.status == .readyToPlay, file.kind == "video" {
                    let result = await VideoDiagnostics.inspect(item)
                    guard self.session.accepts(token),
                          self.player === player, player.currentItem === item else { return }
                    self.diagnostic = result
                }
                #if os(iOS)
                if item.status == .readyToPlay { PhoneRemote.shared.changed() }
                #endif
            }
        }
    }

    private func itemDidFinish(player: AVPlayer, token: UInt64, shelf: Shelf) {
        guard session.accepts(token), self.player === player else { return }
        save(to: shelf)
        shelf.endPlayback()
        guard !background, let queue, queue.autoContinue else { return }
        let choice = navigation.next()
        navigationTask?.cancel()
        let playedPath = currentEntry?.path ?? ""
        let waitForQueue = queueTask
        navigationTask = Task { [weak self, weak queue] in
            guard let self, let queue else { return }
            if !queue.loadedInitial, let waitForQueue {
                await waitForQueue.value
            }
            guard !Task.isCancelled,
                  self.session.accepts(token),
                  self.navigation.accepts(choice),
                  !self.background,
                  queue.autoContinue else { return }
            guard let start = PlaybackAdvance.nextIndex(current: queue.currentIndex,
                                                        total: queue.total, enabled: true) else { return }
            let target = await queue.nextDistinctTarget(from: start, excluding: playedPath)
            guard !Task.isCancelled,
                  self.session.accepts(token),
                  self.navigation.accepts(choice),
                  !self.background,
                  queue.autoContinue,
                  let target else { return }
            #if os(iOS)
            PhoneRemote.shared.detach(player)
            #endif
            self.playQueueTarget(target, navigation: choice, automatic: true)
        }
    }

    private func playQueueTarget(_ target: PlaybackQueueTarget, navigation choice: UInt64,
                                 automatic: Bool) {
        guard navigation.accepts(choice) else { return }
        if automatic {
            guard !background, queue?.autoContinue == true,
                  target.entry.path != currentEntry?.path else { return }
        }
        queue?.adopt(target)
        schedule(entry: target.entry, resume: true, resetProgress: false)
    }

    private func ensureQueue(connection: Connection, anchor: Entry) {
        let key = anchor.folderPath + "\u{0}" + anchor.kind
        if queue != nil, queueKey == key { return }
        queueTask?.cancel()
        let created = PlaybackQueue(folderPath: anchor.folderPath, kind: anchor.kind, anchor: anchor) {
            [client = connection.client] path, kind, around, offset in
            try await client.folderMedia(path: path, kind: kind, around: around, offset: offset)
        }
        queue = created
        queueKey = key
        queueTask = Task { await created.loadAroundCurrent() }
    }

    static func failureMessage(_ error: Error?) -> String {
        if let client = error as? ClientError {
            switch client {
            case .tooLarge, .http(416): return ClientError.mediaChanged.localizedDescription
            default: return client.localizedDescription
            }
        }
        if let network = error as? URLError {
            return network.code == .timedOut
                ? "读取影片超时。请检查网络速度和电脑端共享状态。"
                : "无法读取影片。请确认电脑已开启共享，且两台设备连接到同一网络。"
        }
        return ClientError.unsupported.localizedDescription
    }

    func save(to shelf: Shelf) {
        guard let player, let item = player.currentItem, item.status == .readyToPlay else { return }
        progress.save(seconds: player.currentTime().seconds, duration: item.duration.seconds, shelf: shelf)
    }

    func stop(shelf: Shelf) {
        session.invalidate()
        navigation.invalidate()
        work?.cancel()
        work = nil
        navigationTask?.cancel()
        navigationTask = nil
        queueTask?.cancel()
        queueTask = nil
        clearCurrent(shelf: shelf)
        queue = nil
        queueKey = nil
        connection = nil
        self.shelf = nil
        background = false
    }

    private func clearCurrent(shelf: Shelf) {
        #if os(iOS)
        if let player { PhoneRemote.shared.detach(player) }
        #endif
        status = nil
        rate = nil
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
        observers.removeAll()
        if let timer { player?.removeTimeObserver(timer) }
        timer = nil
        save(to: shelf)
        shelf.endPlayback()
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        stream?.stop()
        stream = nil
        diagnostic = VideoDiagnostics.general
    }
}

struct PlayerScreen: View {
    let connection: Connection
    let entry: Entry
    let resume: Bool
    @Environment(Shelf.self) private var shelf
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var playback = Playback()
    @State private var showDiagnostic = false
    @State private var showQueue = false
    #if os(tvOS)
    @State private var introStarted = false
    @State private var showIntroHint = false
    #endif

    private var currentEntry: Entry { playback.currentEntry ?? entry }
    private var currentTitle: String { currentEntry.mediaTitle }

    var body: some View {
        ZStack {
            VStack(spacing: 0) {
                #if !os(tvOS)
                header
                if showDiagnostic {
                    Text(playback.diagnostic)
                        .font(.caption).padding(.horizontal).padding(.bottom, 8)
                }
                #endif
                Group {
                    if let failure = playback.failure {
                        failureView(failure)
                    } else if let player = playback.player {
                        #if os(tvOS)
                        SystemPlayer(player: player, menu: tvMenu)
                        #else
                        SystemPlayer(player: player)
                        #endif
                    } else {
                        ProgressView("正在打开 \(currentTitle)…")
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                #if !os(tvOS)
                .overlay { queueOverlay }
                #endif
            }
            .background(Color.black.ignoresSafeArea())
            #if os(tvOS)
            if showQueue {
                Color.black.opacity(0.78).ignoresSafeArea()
                PlaybackQueuePanel(playback: playback, shelf: shelf, isPresented: $showQueue)
                    .frame(maxWidth: 1260, maxHeight: 800)
                    .padding(56)
            }
            #endif
        }
        .preferredColorScheme(.dark)
        #if os(tvOS)
        .ignoresSafeArea()
        .overlay(alignment: .top) { tvOverlay }
        .onChange(of: playback.player != nil, initial: true) { _, ready in
            if ready { introStarted = true }
        }
        .task(id: introStarted) {
            guard introStarted else { return }
            showIntroHint = true
            do { try await Task.sleep(for: .seconds(7)) } catch { return }
            showIntroHint = false
        }
        .task(id: playback.diagnostic) {
            showDiagnostic = true
            do { try await Task.sleep(for: .seconds(6)) } catch { return }
            showDiagnostic = false
        }
        .onExitCommand {
            if showQueue {
                closeQueue()
            } else {
                dismiss()
            }
        }
        #elseif os(macOS)
        .frame(minWidth: 600, idealWidth: 960, minHeight: 400, idealHeight: 600)
        #endif
        .task { await playback.start(connection: connection, entry: entry, resume: resume, shelf: shelf) }
        .onChange(of: phase, initial: true) { _, next in
            if next != .inactive { playback.setBackground(next == .background, shelf: shelf) }
        }
        .onDisappear { playback.stop(shelf: shelf) }
    }

    #if !os(tvOS)
    private var header: some View {
        HStack(spacing: 10) {
            Group {
                if showQueue {
                    Button("完成") { dismiss() }
                } else {
                    Button("完成") { dismiss() }.keyboardShortcut(.cancelAction)
                }
            }
            Spacer(minLength: 4)
            Text(currentTitle).font(.headline).lineLimit(1)
            Spacer(minLength: 4)
            Button { toggleQueue() } label: {
                ViewThatFits(in: .horizontal) {
                    Label(queueButtonTitle, systemImage: "list.bullet")
                    Image(systemName: "list.bullet").accessibilityLabel("播放队列")
                }
            }
            .accessibilityLabel("播放队列")
            .accessibilityValue(queueAccessibilityValue)
            .accessibilityIdentifier("player.queue")
            .keyboardShortcut("l", modifiers: [.command, .shift])
            Menu {
                Button { playback.skip(by: -10) } label: {
                    Label("后退 10 秒", systemImage: "gobackward.10")
                }
                .keyboardShortcut(.leftArrow, modifiers: [.option])
                .accessibilityIdentifier("player.skip.back10")
                Button { playback.skip(by: 10) } label: {
                    Label("前进 10 秒", systemImage: "goforward.10")
                }
                .keyboardShortcut(.rightArrow, modifiers: [.option])
                .accessibilityIdentifier("player.skip.forward10")
                Button { playback.skip(by: -60) } label: {
                    Label("后退 60 秒", systemImage: "gobackward")
                }
                .keyboardShortcut(.leftArrow, modifiers: [.option, .shift])
                .accessibilityIdentifier("player.skip.back60")
                Button { playback.skip(by: 60) } label: {
                    Label("前进 60 秒", systemImage: "goforward")
                }
                .keyboardShortcut(.rightArrow, modifiers: [.option, .shift])
                .accessibilityIdentifier("player.skip.forward60")
                Divider()
                Button { playback.restartCurrent() } label: {
                    Label("从头播放当前项", systemImage: "arrow.counterclockwise")
                }
                .accessibilityIdentifier("player.restartCurrent")
            } label: {
                Image(systemName: "ellipsis.circle")
            }
            .accessibilityLabel("播放操作")
            .accessibilityIdentifier("player.actions")
            if currentEntry.kind == "video" {
                Button { showDiagnostic.toggle() } label: {
                    Image(systemName: "info.circle")
                }.accessibilityLabel("解码信息")
            }
        }
        .padding(.horizontal)
        .frame(minHeight: 48)
    }

    private var queueButtonTitle: String {
        guard let queue = playback.queue else { return "队列…" }
        if queue.initialLoading && !queue.loadedInitial { return "队列…" }
        if let number = queue.currentNumber, queue.total > 0 { return "队列 \(number)/\(queue.total)" }
        if queue.loadedInitial, queue.total > 0 { return "队列 \(queue.total)" }
        return "队列"
    }

    private var queueAccessibilityValue: String {
        guard let queue = playback.queue else { return "正在准备" }
        if let failure = queue.initialFailure, !queue.loadedInitial { return "加载失败：\(failure)" }
        if queue.initialLoading && !queue.loadedInitial { return "正在加载" }
        if let number = queue.currentNumber, queue.total > 0 { return "第 \(number) 项，共 \(queue.total) 项" }
        if queue.total > 0 { return "共 \(queue.total) 项" }
        return "无队列项目"
    }

    @ViewBuilder private var queueOverlay: some View {
        if showQueue {
            GeometryReader { proxy in
                let compact = proxy.size.width < 680
                PlaybackQueuePanel(playback: playback, shelf: shelf, isPresented: $showQueue)
                    .frame(
                        width: compact ? max(0, proxy.size.width - 20) : min(380, proxy.size.width - 24),
                        height: compact
                            ? min(max(proxy.size.height - 56, 280), 520)
                            : max(280, proxy.size.height - 24)
                    )
                    .padding(compact ? 8 : 12)
                    .frame(maxWidth: .infinity, maxHeight: .infinity,
                           alignment: compact ? .bottom : .trailing)
            }
        }
    }

    private func toggleQueue() {
        if showQueue {
            closeQueue()
        } else {
            showQueue = true
        }
    }
    #endif

    private func closeQueue() {
        playback.queue?.focusCurrentPage()
        showQueue = false
    }

    private func failureView(_ failure: String) -> some View {
        VStack(spacing: television ? 36 : 20) {
            Text(currentTitle)
                .font(television ? .title2.bold() : .headline)
                .lineLimit(2)
            Text(failure)
                .multilineTextAlignment(.center)
                .frame(maxWidth: television ? 960 : 440)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: television ? 40 : 16) { failureActions }
                VStack(spacing: 12) { failureActions }
            }
            Button("返回详情") { dismiss() }
                .accessibilityIdentifier("player.back")
        }
        .padding()
    }

    @ViewBuilder private var failureActions: some View {
        Button("重试") { playback.retryCurrent() }
            .accessibilityIdentifier("player.retry")
        Button("从头播放") { playback.restartCurrent() }
            .accessibilityIdentifier("player.restart")
        Button("队列") { showQueue = true }
            .accessibilityIdentifier("player.failure.queue")
    }

    #if os(tvOS)
    private var tvMenu: TVPlayerMenu {
        let queue = playback.queue
        return TVPlayerMenu(
            canPrevious: queue?.canPrevious ?? false,
            canNext: queue?.canNext ?? false,
            autoContinue: queue?.autoContinue ?? true,
            onPrevious: { playback.queueStep(-1) },
            onNext: { playback.queueStep(1) },
            onOpenQueue: { showQueue = true },
            onToggleAutoContinue: { playback.queue?.autoContinue.toggle() },
            onRestart: { playback.restartCurrent() },
            onSkip: { playback.skip(by: $0) }
        )
    }

    private var tvOverlay: some View {
        VStack(spacing: 10) {
            if playback.player != nil, !showQueue {
                if showIntroHint {
                    Label(introHintText, systemImage: currentEntry.kind == "audio" ? "music.note" : "play.rectangle")
                        .font(.headline)
                        .padding(.horizontal, 22)
                        .padding(.vertical, 14)
                        .background(.black.opacity(0.72), in: Capsule())
                } else if currentEntry.kind == "audio" {
                    Label("\(currentTitle) · 按播放/暂停键显示控制与播放列表", systemImage: "music.note")
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, 18)
                        .padding(.vertical, 10)
                        .background(.black.opacity(0.60), in: Capsule())
                }
            }
            if currentEntry.kind == "video", playback.player != nil, showDiagnostic, !showQueue {
                Text(playback.diagnostic)
                    .font(.caption)
                    .padding()
                    .background(.black.opacity(0.75), in: Capsule())
            }
        }
        .padding(.top, 60)
        .padding(.horizontal, 48)
        .allowsHitTesting(false)
    }

    private var introHintText: String {
        "\(currentTitle) · 按播放/暂停键打开控制栏，选择「播放列表」查看队列"
    }
    #endif
}

#if os(tvOS)
struct TVPlayerMenu {
    let canPrevious: Bool
    let canNext: Bool
    let autoContinue: Bool
    let onPrevious: @MainActor () -> Void
    let onNext: @MainActor () -> Void
    let onOpenQueue: @MainActor () -> Void
    let onToggleAutoContinue: @MainActor () -> Void
    let onRestart: @MainActor () -> Void
    let onSkip: @MainActor (Double) -> Void

    var signature: String {
        "\(canPrevious)|\(canNext)|\(autoContinue)"
    }
}
#endif

#if os(macOS)
struct SystemPlayer: NSViewRepresentable {
    let player: AVPlayer
    func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.player = player
        view.controlsStyle = .floating
        view.showsFullScreenToggleButton = true
        return view
    }
    func updateNSView(_ view: AVPlayerView, context: Context) {
        if view.player !== player { view.player = player }
    }
}
#else
private struct SystemPlayer: UIViewControllerRepresentable {
    let player: AVPlayer
    #if os(tvOS)
    let menu: TVPlayerMenu?
    final class Coordinator {
        var signature: String?
    }
    func makeCoordinator() -> Coordinator { Coordinator() }

    init(player: AVPlayer, menu: TVPlayerMenu? = nil) {
        self.player = player
        self.menu = menu
    }
    #else
    init(player: AVPlayer) {
        self.player = player
    }
    #endif

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        controller.player = player
        controller.view.accessibilityIdentifier = "player.video"
        controller.allowsPictureInPicturePlayback = false
        #if os(tvOS)
        context.coordinator.signature = menu?.signature ?? ""
        apply(menu, to: controller)
        #endif
        return controller
    }

    func updateUIViewController(_ view: AVPlayerViewController, context: Context) {
        if view.player !== player { view.player = player }
        #if os(tvOS)
        let signature = menu?.signature ?? ""
        if context.coordinator.signature != signature {
            context.coordinator.signature = signature
            apply(menu, to: view)
        }
        #endif
    }

    #if os(tvOS)
    private func apply(_ menu: TVPlayerMenu?, to controller: AVPlayerViewController) {
        guard let menu else {
            controller.transportBarCustomMenuItems = []
            return
        }
        func action(_ title: String, _ symbol: String, _ id: String,
                    attributes: UIMenuElement.Attributes = [],
                    state: UIMenuElement.State = .off,
                    perform: @escaping @MainActor () -> Void) -> UIAction {
            UIAction(title: title, image: UIImage(systemName: symbol),
                     identifier: UIAction.Identifier(id), discoverabilityTitle: nil,
                     attributes: attributes, state: state) { _ in
                Task { @MainActor in perform() }
            }
        }
        let openList = action("播放列表", "list.bullet", "player.transport.openQueue",
                              perform: menu.onOpenQueue)
        let options: [UIMenuElement] = [
            action("上一项", "backward.end.fill", "player.transport.previous",
                   attributes: menu.canPrevious ? [] : [.disabled], perform: menu.onPrevious),
            action("下一项", "forward.end.fill", "player.transport.next",
                   attributes: menu.canNext ? [] : [.disabled], perform: menu.onNext),
            action("自动连播", "repeat", "player.transport.autoContinue",
                   state: menu.autoContinue ? .on : .off, perform: menu.onToggleAutoContinue),
            action("后退 10 秒", "gobackward.10", "player.transport.back10") { menu.onSkip(-10) },
            action("前进 10 秒", "goforward.10", "player.transport.forward10") { menu.onSkip(10) },
            action("后退 60 秒", "gobackward", "player.transport.back60") { menu.onSkip(-60) },
            action("前进 60 秒", "goforward", "player.transport.forward60") { menu.onSkip(60) },
            action("从头播放当前项", "arrow.counterclockwise", "player.transport.restart",
                   perform: menu.onRestart)
        ]
        let optionsMenu = UIMenu(title: "播放选项", image: UIImage(systemName: "ellipsis.circle"),
                                 identifier: UIMenu.Identifier("player.transport.options"),
                                 options: [], children: options)
        controller.transportBarCustomMenuItems = [openList, optionsMenu]
    }
    #endif
}
#endif
