import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

#if SYNC_PORTABLE_TESTS
@main
struct PortableSyncChecks {
    static func main() async throws { try await SyncChecks.run() }
}

#if !canImport(CryptoKit)
// The Viewer uses CryptoKit. These test-only providers let the same protocol
// checks run on Windows and Linux without adding dependencies to the app.
#if os(Windows)
import WinSDK
func portableSHA256(_ input: Data) -> [UInt8] {
    var provider: BCRYPT_ALG_HANDLE?
    let status = "SHA256".withCString(encodedAs: UTF16.self) {
        BCryptOpenAlgorithmProvider(&provider, $0, nil, 0)
    }
    precondition(status == 0)
    defer { BCryptCloseAlgorithmProvider(provider, 0) }
    var data = [UInt8](input)
    var result = [UInt8](repeating: 0, count: 32)
    precondition(BCryptHash(provider, nil, 0, &data, ULONG(input.count), &result, 32) == 0)
    return result
}
#else
func portableSHA256(_ input: Data) -> [UInt8] {
    let command = Process()
    let output = Pipe(), source = Pipe()
    command.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
    command.arguments = ["dgst", "-sha256", "-binary"]
    command.standardInput = source
    command.standardOutput = output
    try! command.run()
    source.fileHandleForWriting.write(input)
    source.fileHandleForWriting.closeFile()
    let bytes = output.fileHandleForReading.readDataToEndOfFile()
    command.waitUntilExit()
    precondition(command.terminationStatus == 0 && bytes.count == 32)
    return [UInt8](bytes)
}
#endif
#endif
#endif

private func requireSync(_ ok: Bool, _ reason: String) throws {
    if !ok { throw NSError(domain: "SyncChecks", code: 1, userInfo: [NSLocalizedDescriptionKey: reason]) }
}

private actor SyncFixture {
    enum Reply: Sendable { case json(String), status(Int), disconnected }
    private var responses: [Reply] = []
    private(set) var calls: [URLRequest] = []

    func queue(_ replies: Reply...) { responses.append(contentsOf: replies) }

    nonisolated var api: SyncGateway {
        SyncGateway(request: { route in
            var request = URLRequest(url: URL(string: "http://192.168.1.2:9001/api/" + route)!)
            request.setValue("Bearer paired-fixture", forHTTPHeaderField: "Authorization")
            return request
        }, fetch: { request, limit in try await self.respond(request, limit: limit) })
    }

    private func respond(_ request: URLRequest, limit: Int) throws -> Data {
        calls.append(request)
        try requireSync(request.url?.query == nil && request.url?.host == "192.168.1.2" &&
                        request.value(forHTTPHeaderField: "Authorization") == "Bearer paired-fixture" &&
                        request.value(forHTTPHeaderField: "Cache-Control") == "no-store" &&
                        request.cachePolicy == .reloadIgnoringLocalCacheData, "Wrong origin, bearer, query or cache")
        if request.httpMethod == "POST" {
            try requireSync(request.value(forHTTPHeaderField: "Content-Type") == "application/json", "Body type")
            if request.url?.path.contains("sync/me") == true {
                try requireSync(request.value(forHTTPHeaderField: "X-Meridian-Workspace") == "api-workspace",
                                "Must pin API workspace, not personal space")
            }
        }
        guard !responses.isEmpty else { throw SyncIssue.invalid }
        switch responses.removeFirst() {
        case .status(let status): throw SyncIssue.http(status)
        case .disconnected: throw URLError(.notConnectedToInternet)
        case .json(let text):
            let data = Data(text.utf8)
            try requireSync(data.count <= limit, "Response size bound")
            return data
        }
    }

    #if CHECKS || SYNC_VIEWER_TESTS
    private(set) var mediaCalls: [URLRequest] = []

    func live(_ request: URLRequest, catalog: String, token: String) throws -> Data {
        mediaCalls.append(request)
        try requireSync(request.url?.host == "10.0.0.9" && request.url?.query == nil &&
                        request.value(forHTTPHeaderField: "Authorization") == "Bearer " + token, "Wrong live client")
        if request.url?.path == "/api/live/catalog" { return Data(catalog.utf8) }
        try requireSync(request.value(forHTTPHeaderField: "X-Meridian-Workspace") == "target", "Target workspace")
        if request.url?.path == "/api/live/play" {
            return Data(#"{"sessionId":"t","path":"/api/live/stream/t/index.m3u8","mode":"proxy","format":"hls"}"#.utf8)
        }
        try requireSync(request.url?.path == "/api/live/stop", "Unknown live route")
        return Data("{}".utf8)
    }
    #endif
}

@MainActor
enum SyncChecks {
    private static let peer = String(repeating: "a", count: 32)
    private static let secret = String(repeating: "b", count: 64)
    private static let key = "048ca8fcd16b959a438551249505198e1af8b90ba74106e51e2ef7a4d534ed83"
    private static let binding = String(repeating: "1", count: 32)
    private static let profile = #"{"profileId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","name":"小梅","bindingId":"\#(binding)","spaceId":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","revision":2}"#
    private static let system = #"{"workspaceId":"api-workspace"}"#
    private static let empty = #"{"items":[],"cursor":0,"more":false}"#

    static func run() async throws {
        try hashes()
        try journal()
        try await directory()
        try await publicLists()
        try await personal()
        try await mediaIsolation()
        try await rebinding()
        #if CHECKS || SYNC_VIEWER_TESTS
        try await viewer()
        #endif
        print("Passed Apple shared-source handoff, live isolation, personal consent, offline and conflict checks")
    }

    private static func hashes() throws {
        try requireSync(SyncKey.live("CH-42") == key, "Known channel key")
        let expected = "0774d303dd6457fbeae6da1fe7029df14d3849a41a60b88ebcd522a384db99a7"
        for path in ["Shared/片 名.MP4", #"C:\private\片 名.MP4"#] {
            try requireSync(SyncKey.video(path: path, size: 200, modifiedAt: 1_800_012_345_678) == expected,
                            "Video key must use the original basename and integer timestamp")
        }
        try requireSync(SyncKey.video(path: "片 名.mp4", size: 200, modifiedAt: 1_800_012_345_678) != expected,
                        "Video keys are case-sensitive")
        try requireSync(SyncKey.video(path: "a/", size: 10, modifiedAt: 20) == nil &&
                        SyncKey.video(path: "a", size: 10, modifiedAt: 0) == nil &&
                        SyncKey.video(path: "a", size: 0, modifiedAt: 20) == nil, "Invalid video metadata")
        for unsafe in ["https://invalid.test/watch", "Bearer X", "Cookie: abc", #"C:\private"#, "/folder/name",
                       "mg1.peer.secret", "token=test"] {
            try requireSync(syncLabel(unsafe, fallback: "隐藏") == "隐藏", "Unsafe display label")
        }
    }

    private static func journal() throws {
        var journal = SyncJournal()
        let malformed = #"{"kind":"playback","key":"\#(key)","revision":1,"updatedAt":2}"#
        try requireSync((try? JSONDecoder().decode(SyncItem.self, from: Data(malformed.utf8))) == nil,
                        "A missing value cannot delete a record")
        let progress = SyncValue(seconds: 10, duration: 100)
        let row = SyncItem(kind: "playback", key: key, value: progress, revision: 2, updatedAt: 1)
        try journal.pull(SyncPage(items: [row], cursor: 2, more: false))
        do {
            try journal.pull(SyncPage(items: [], cursor: 2, more: true))
            throw SyncIssue.expired
        } catch SyncIssue.invalid {}
        journal.edit("playback", key, SyncValue(seconds: 20, duration: 100))
        journal.edit("playback", key, SyncValue(seconds: 30, duration: 100))
        let sent = journal.batch
        try requireSync(sent.count == 1 && sent[0].base == 2 && sent[0].value?.seconds == 30, "Offline coalescing")
        journal.edit("playback", key, SyncValue(seconds: 40, duration: 100))
        let applied = SyncItem(kind: row.kind, key: key, value: sent[0].value, revision: 5, updatedAt: 5)
        try journal.acknowledge(SyncReceipt(applied: [applied], conflicts: []), sent: sent)
        try requireSync(journal.cursor == 2 && journal.batch.first?.base == 5 &&
                        journal.batch.first?.value?.seconds == 40, "Edit while own push in flight")
        let deletion = SyncItem(kind: row.kind, key: key, value: nil, revision: 6, updatedAt: 6)
        try journal.acknowledge(SyncReceipt(applied: [], conflicts: [deletion]), sent: journal.batch)
        try requireSync(journal.batch.isEmpty && journal.cursor == 2 && journal.value("playback", key) == nil,
                        "Remote deletion wins over a stale edit")
        try journal.pull(SyncPage(items: [applied, deletion], cursor: 6, more: false))
        journal.edit("playback", key, progress)
        try requireSync(journal.batch.first?.base == 6, "Explicit new edit uses retained tombstone revision")
        journal.edit("playback", key, nil)
        let json = String(decoding: try JSONEncoder().encode(journal.batch), as: UTF8.self)
        try requireSync(json.contains(#""value":null"#), "Deletion must contain explicit JSON null")
        for i in 0...101 {
            journal.edit("favorite", String(format: "%064x", i), SyncValue(media: "live"))
        }
        try requireSync(journal.batch.count == 100 && Set(journal.batch.map(\.id)).count == 100, "Push batch size")
        try requireSync(!journal.edit("favorite", "secret", SyncValue(media: "video")) &&
                        !journal.edit("playback", key, SyncValue(seconds: 120, duration: 60)), "Invalid change")
        var visits = SyncJournal()
        let visit = SyncItem(kind: "history", key: key, value: SyncValue(media: "live"), revision: 9, updatedAt: 7)
        try visits.pull(SyncPage(items: [visit], cursor: 9, more: false))
        try requireSync(!visits.edit("history", key, visit.value) &&
                        visits.edit("history", key, visit.value, revisit: true) && visits.batch.first?.base == 9,
                        "A new visit updates history order once")
    }

    private static func publicLists() async throws {
        let fixture = SyncFixture()
        for kind in ["list", "tag", "collection", "playlist"] {
            let row = #"{"id":"p","name":"推荐","kind":"\#(kind)","count":2,"owner":"成员","peer":"p","revision":3,"available":true}"#
            let entry = try JSONDecoder().decode(SharedDirectory.Publication.self, from: Data(row.utf8))
            let lines = #"{"id":"p","name":"推荐","kind":"\#(kind)","revision":3,"lines":["第一项","第二项"]}"#
            await fixture.queue(.json(lines))
            let reply = try await fixture.api.lines(group: "g", entry: entry)
            let request = await fixture.calls.last!
            try requireSync(reply.lines == ["第一项", "第二项"] && request.url?.path == "/api/sync/directory/g/p" &&
                            request.httpMethod == "GET" && request.httpBody == nil, "Read authorized list directly")
            for bad in [lines.replacingOccurrences(of: "第一项", with: "https://invalid.test"),
                        lines.replacingOccurrences(of: #""id":"p""#, with: #""id":"q""#),
                        lines.replacingOccurrences(of: #""revision":3"#, with: #""revision":2"#)] {
                await fixture.queue(.json(bad))
                do {
                    _ = try await fixture.api.lines(group: "g", entry: entry)
                    throw SyncIssue.expired
                } catch SyncIssue.invalid {}
            }
            do {
                _ = try await fixture.api.lines(group: "../other", entry: entry)
                throw SyncIssue.expired
            } catch SyncIssue.invalid {}
        }
        try requireSync(await fixture.calls.count == 16, "No path injection or peer launch for lists")
    }

    private static func directory() async throws {
        let fixture = SyncFixture()
        let api = fixture.api
        await fixture.queue(.status(404))
        try requireSync(try await api.directory().groups.isEmpty, "Old server should stay usable")
        let listing = #"{"groups":[{"id":"g","servers":[{"id":"\#(peer)","origin":"http://10.0.0.9:9001"}]}]}"#
        let groups = #"""
        {"groups":[{"id":"g","name":"客厅","host":"家","entries":[
          {"id":"p","name":"一组","kind":"live","owner":"主机","count":1,"peer":null,"localId":"s","available":true,
           "alternates":[{"peer":"\#(peer)","owner":"备用","localId":"backup"}]},
          {"id":"q","name":"书架","kind":"book","owner":"电脑","count":1,"peer":null,"localId":null,"available":true}
        ]}]}
        """#
        let token = "mg1." + peer + "." + secret
        await fixture.queue(.json(groups), .json(listing),
                            .json(#"{"origin":"http://10.0.0.9:9001","token":"\#(token)"}"#))
        let result = try await api.directory()
        let entries = result.groups[0].entries
        try requireSync(entries[0].nodes.first?.peer == nil && entries[0].nodes.last?.localId == "backup" &&
                        entries[0].supported && !entries[1].supported, "Home, alternate and unsupported modules")
        let grant = try await api.grant(group: "g", peer: peer)
        try requireSync(grant.token == token && grant.origin == "http://10.0.0.9:9001", "Delegated launch")
        let launch = await fixture.calls.last!
        try requireSync(launch.url?.path == "/api/share-groups/launch" &&
                        (try JSONDecoder().decode([String: String].self, from: launch.httpBody!)) == ["peer": peer],
                        "Only the granted peer is sent")
        for origin in ["http://public.invalid", "http://8.8.8.8", "https://10.0.0.1", "http://10.0.0.1:0",
                       "http://user@10.0.0.1", "http://10.0.0.1/other", "http://10.0.0.1?token=x"] {
            try requireSync((try? SharedGrant(origin: origin, token: token).validate(peer: peer, expectedOrigin: origin)) == nil,
                            "Unsafe launch target")
        }
        try requireSync((try? grant.validate(peer: secret, expectedOrigin: grant.origin)) == nil &&
                        (try? grant.validate(peer: peer, expectedOrigin: "http://10.0.0.2")) == nil,
                        "Peer/target substitution")
        await fixture.queue(.json(listing))
        do {
            _ = try await api.grant(group: "other", peer: peer)
            throw SyncIssue.invalid
        } catch SyncIssue.expired {}
        try requireSync(await fixture.calls.last?.url?.path == "/api/share-groups", "Never launch outside the group")

        let catalog = try JSONDecoder().decode(LiveCatalog.self, from: Data(catalogJSON.utf8))
        let source = SharedLiveSource(title: "来源", owner: "备用", sourceID: "backup", guide: false,
                                      workspace: "target", historyScope: "scope")
        let filtered = try source.filter(catalog)
        try requireSync(filtered.channels.map(\.id) == ["c"] && filtered.channels[0].lines.map(\.id) == ["a"]
                        && filtered.channels[0].lines[0].directUrl == nil && filtered.recordings.isEmpty,
                        "Filter lines, direct links and recordings by selected source")
        let attempts = LiveAttempt.plan(for: .channel(filtered.channels[0]), catalog: filtered, direct: true)
        try requireSync(!attempts.isEmpty && attempts.allSatisfy { option in
            if case .host(let body) = option.source { return body.channelId == "c" && body.lineId == "a" }
            return false
        }, "All playback attempts stay on the target")
        let stale = SharedLiveSource(title: "来源", owner: "备用", sourceID: nil, guide: true,
                                     workspace: "old", historyScope: "scope")
        try requireSync((try? stale.filter(catalog)) == nil, "Workspace replacement")
    }

    private static let catalogJSON = #"""
        {"workspaceId":"target","channels":[
          {"id":"c","name":"一台","group":"g","tvgId":"1","number":1,"lines":[
            {"id":"a","name":"1","protocol":"hls","sourceId":"backup","directUrl":"https://invalid.test/a"},
            {"id":"b","name":"2","protocol":"hls","sourceId":"other"},
            {"id":"c","name":"3","protocol":"hls","sourceId":"backup","enabled":false}]},
          {"id":"other","name":"二台","group":"g","tvgId":"2","number":2,"lines":[
            {"id":"d","name":"4","protocol":"hls","sourceId":"other"}]}],
         "recordings":[{"id":"r","channelId":"other","title":"其他","status":"ready","start":1,"end":2}]}
        """#

    #if CHECKS || SYNC_VIEWER_TESTS
    private static func viewer() async throws {
        let suite = UUID().uuidString
        let store = UserDefaults(suiteName: suite)!
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(suite)
        defer {
            store.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: folder)
        }
        let fixture = SyncFixture()
        let sync = PersonalSync(api: fixture.api, scope: "paired", store: store, storage: folder)
        let shelf = Shelf(scope: suite, store: store)
        shelf.attach(sync)
        let file = Entry(path: "private/A.mp4", name: "Private movie", kind: "video", size: 1, modifiedAt: 2)
        let videoKey = file.personalKey!
        let old = Entry(path: "old.mp4", name: "Local", kind: "video", size: 1, modifiedAt: 3)
        shelf.toggle(old)
        shelf.record(old, seconds: 25, duration: 80)
        let first = #"""
        {"items":[
          {"kind":"favorite","key":"\#(videoKey)","value":{"media":"video"},"revision":1,"updatedAt":1},
          {"kind":"playback","key":"\#(videoKey)","value":{"seconds":35,"duration":100},"revision":2,"updatedAt":2},
          {"kind":"history","key":"\#(videoKey)","value":{"media":"video"},"revision":3,"updatedAt":3}
        ],"cursor":3,"more":false}
        """#
        await fixture.queue(.json(profile), .json(profile), .json(system), .json(first), .disconnected)
        sync.refresh()
        await sync.waitForIdle()
        sync.confirm(sync.candidate!)
        await sync.waitForIdle()
        try requireSync(sync.enabled && sync.pending == 0 && shelf.favorites.isEmpty && shelf.recent.isEmpty,
                        "No automatic upload, stale path or unauthorized title")
        shelf.observe([file])
        try requireSync(shelf.favorites == [file] && shelf.recent.first?.seconds == 35 &&
                        shelf.checkpoint(file)?.seconds == 35 && !shelf.saved(old), "Authorized media matching")
        shelf.begin(file)
        shelf.record(file, seconds: 47, duration: 100)
        shelf.clearVisibleHistory()
        try requireSync(sync.pending == 2 && sync.journal.batch.allSatisfy { $0.value == nil } &&
                        shelf.recent.isEmpty, "Clear both progress and history")
        shelf.toggle(file)
        let serialized = String(decoding: try JSONEncoder().encode(sync.journal), as: UTF8.self)
        try requireSync(!serialized.contains("Private") && !serialized.contains("mp4") &&
                        !serialized.contains("mg1."), "No file metadata or credential in journal")

        let token = "mg1." + peer + "." + secret
        let target = try Client(Login(address: "10.0.0.9:9001", token: token))
        let source = SharedLiveSource(title: "来源", owner: "成员", sourceID: "backup", guide: false,
                                      workspace: "target", historyScope: "scope")
        let caps = Capabilities(serverId: "member", rootId: "root", library: true, liveTv: true)
        let connection = Connection(client: target, caps: caps, remembered: false, shared: source, personal: sync)
        let catalog = catalogJSON
        let gateway = LiveGateway(request: { try target.request($0, $1) }, fetch: { request, _ in
            try await fixture.live(request, catalog: catalog, token: token)
        })
        let directory = LiveDirectory(connection: connection, store: store, hostGateway: gateway)
        await directory.start()
        while directory.loading { try await Task.sleep(for: .milliseconds(5)) }
        try requireSync(directory.channels.map(\.id) == ["c"] && directory.bookmarks.isEmpty,
                        "Group route must never load saved subscriptions")
        let channel = directory.channels[0]
        directory.toggle(channel)
        directory.watched(channel)
        directory.section = .favorites
        try requireSync(directory.displayedFavorite(channel) && directory.visible == [channel] &&
                        directory.history.favorites.isEmpty, "Synced favorites stay out of the local history")
        directory.section = .recent
        try requireSync(directory.visible == [channel] && sync.pending == 5, "Synced history")
        let lease = try await directory.gateway!.open(LivePlayRequest(channelId: channel.id, lineId: "a"),
                                                      workspace: directory.catalog!.workspaceId)
        try requireSync(lease.url.host == "10.0.0.9" && lease.url.query == nil, "Ticket only on selected host")
        await lease.close()
        let liveCalls = await fixture.mediaCalls
        try requireSync(liveCalls.map { $0.url!.lastPathComponent } == ["catalog", "play", "stop"],
                        "Actual catalog, play and stop on delegated host")
        await sync.waitForIdle()
        sync.suspend()
        try requireSync(shelf.checkpoint(old) == nil && !shelf.saved(old) && shelf.favorites.isEmpty &&
                        shelf.recent.isEmpty && directory.visible.isEmpty, "Keep local and personal data apart while restoring")
        sync.disable()
        try requireSync(shelf.favorites == [old] && shelf.checkpoint(old)?.seconds == 25 &&
                        !directory.displayedFavorite(channel), "Restore local-only records after opt-out")
    }
    #endif

    private static func personal() async throws {
        let suite = UUID().uuidString
        let store = UserDefaults(suiteName: suite)!
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(suite)
        defer { try? FileManager.default.removeItem(at: folder) }
        defer { store.removePersistentDomain(forName: suite) }
        let fixture = SyncFixture()
        let api = fixture.api
        let initial = PersonalSync(api: api, scope: "connection", store: store, storage: folder)
        initial.resume()
        initial.toggle(key, media: "live")
        initial.watched("CH-42")
        try requireSync(await fixture.calls.isEmpty, "No profile access or upload before opt-in")
        let first = #"{"items":[{"kind":"favorite","key":"\#(key)","value":{"media":"live"},"revision":1,"updatedAt":1}],"cursor":1,"more":true}"#
        let second = #"{"items":[{"kind":"reading","key":"\#(key)","value":{"section":0},"revision":2,"updatedAt":2}],"cursor":2,"more":false}"#
        await fixture.queue(.json(profile), .json(profile), .json(system), .json(first), .json(second))
        initial.refresh()
        await initial.waitForIdle()
        try requireSync(!initial.enabled && initial.candidate?.name == "小梅", "Explicit user-name confirmation")
        initial.confirm(initial.candidate!)
        await initial.waitForIdle()
        try requireSync(initial.enabled && initial.journal.cursor == 2 && initial.favorite(key, media: "live")
                        && initial.journal.items.count == 1, "Pull all pages and ignore other modules")
        let pulled = await fixture.calls
        let page = try JSONSerialization.jsonObject(with: pulled.last!.httpBody!) as! [String: Any]
        try requireSync(page["after"] as? Int == 1 && page["bindingId"] as? String == binding &&
                        page.count == 2, "Page cursor and binding")
        await fixture.queue(.disconnected)
        initial.toggle(key, media: "live")
        await initial.waitForIdle()
        try requireSync(initial.pending == 1 && !initial.favorite(key, media: "live"), "Offline local edit")
        initial.suspend()
        let restored = PersonalSync(api: api, scope: "connection", store: store, storage: folder)
        let other = PersonalSync(api: api, scope: "other", store: store, storage: folder)
        try requireSync(restored.restoring && !restored.enabled && restored.pending == 0 && !other.restoring,
                        "No cache read before profile validation, pairing isolation")
        let newer = #"{"items":[{"kind":"favorite","key":"\#(key)","value":{"media":"live"},"revision":3,"updatedAt":3}],"cursor":3,"more":false}"#
        let conflict = #"{"applied":[],"conflicts":[{"kind":"favorite","key":"\#(key)","value":{"media":"live"},"revision":3,"updatedAt":3}]}"#
        await fixture.queue(.json(profile), .json(system), .json(newer), .json(conflict))
        restored.resume()
        await restored.waitForIdle()
        try requireSync(restored.enabled && restored.conflict && restored.pending == 0 && restored.favorite(key, media: "live"),
                        "Server wins a stale delete")
        let request = await fixture.calls.last!
        let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
        let changes = body["changes"] as! [[String: Any]]
        try requireSync(request.url?.path == "/api/sync/me/push" && body.count == 2 &&
                        Set(changes[0].keys) == ["kind", "key", "base", "value"] && changes[0]["base"] as? Int == 1 &&
                        changes[0]["value"] is NSNull, "Original base and explicit deletion only")
        await fixture.queue(.status(409))
        restored.refresh()
        await restored.waitForIdle()
        try requireSync(!restored.enabled && restored.journal.items.isEmpty && !restored.restoring, "409 stops sync")
    }

    private static func rebinding() async throws {
        let suite = UUID().uuidString
        let store = UserDefaults(suiteName: suite)!
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(suite)
        defer { try? FileManager.default.removeItem(at: folder) }
        defer { store.removePersistentDomain(forName: suite) }
        let preview = SyncFixture()
        let confirmation = PersonalSync(api: preview.api, scope: "preview", store: store, storage: folder)
        await preview.queue(.json(profile), .json(profile.replacingOccurrences(of: "小梅", with: "小明")))
        confirmation.refresh()
        await confirmation.waitForIdle()
        confirmation.confirm(confirmation.candidate!)
        await confirmation.waitForIdle()
        try requireSync(!confirmation.enabled && confirmation.candidate == nil, "Name changed during consent")
        try requireSync(await preview.calls.count == 2, "No pull or push after a stale confirmation")
        for status in [401, 403, 404, 0] {
            let fixture = SyncFixture()
            let sync = PersonalSync(api: fixture.api, scope: "one", store: store, storage: folder)
            await fixture.queue(.json(profile), .json(profile), .json(system), .json(empty), .disconnected)
            sync.refresh()
            await sync.waitForIdle()
            sync.confirm(sync.candidate!)
            await sync.waitForIdle()
            sync.beginVideo(key)
            sync.record(key, seconds: 98, duration: 100)
            await sync.waitForIdle()
            try requireSync(sync.pending == 2 && sync.journal.value("playback", key)?.seconds == 0,
                            "Completion and video history")
            sync.suspend()
            let changed = profile.replacingOccurrences(of: binding, with: String(repeating: "2", count: 32))
            await fixture.queue(status == 0 ? .json(changed) : .status(status))
            sync.resume()
            await sync.waitForIdle()
            let calls = await fixture.calls
            try requireSync(!sync.enabled && !sync.restoring && sync.pending == 0 && sync.candidate == nil &&
                            !calls.contains { $0.url?.path.hasSuffix("/push") == true },
                            "Never replay edits to a new binding or after authorization loss")
        }
    }

    private static func mediaIsolation() async throws {
        let suite = UUID().uuidString
        let store = UserDefaults(suiteName: suite)!
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(suite)
        defer {
            store.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: folder)
        }
        let fixture = SyncFixture()
        let sync = PersonalSync(api: fixture.api, scope: "video", store: store, storage: folder)
        let other = SyncKey.digest("music\nhost\n1")
        let page = #"""
        {"items":[
          {"kind":"history","key":"\#(other)","value":{"media":"music"},"revision":1,"updatedAt":1},
          {"kind":"playback","key":"\#(other)","value":{"seconds":10,"duration":120},"revision":2,"updatedAt":2},
          {"kind":"history","key":"\#(key)","value":{"media":"video"},"revision":3,"updatedAt":3},
          {"kind":"playback","key":"\#(key)","value":{"seconds":20,"duration":60},"revision":4,"updatedAt":4}
        ],"cursor":4,"more":false}
        """#
        await fixture.queue(.json(profile), .json(profile), .json(system), .json(page), .disconnected)
        sync.refresh()
        await sync.waitForIdle()
        sync.confirm(sync.candidate!)
        await sync.waitForIdle()
        sync.clearVideos(matching: [])
        try requireSync(sync.pending == 2 && sync.journal.batch.allSatisfy { $0.key == key && $0.value == nil }
                        && sync.journal.value("playback", other)?.seconds == 10,
                        "Clearing video history must not delete music progress")
        await sync.waitForIdle()
        sync.disable()
    }
}
