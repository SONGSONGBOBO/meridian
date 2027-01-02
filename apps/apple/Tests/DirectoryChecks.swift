import Foundation

extension Checks {
    static func checkDirectoryLifecycle() async throws {
        let directory = LiveDirectory(connection: nil)
        let input = "旅行,#genre#\n海岸,https://example.invalid/coast.m3u8\n山谷,https://example.invalid/valley.m3u8"
        func waitForList() async throws {
            let limit = ContinuousClock.now + .seconds(10)
            while directory.loading, ContinuousClock.now < limit {
                try await Task.sleep(for: .milliseconds(10))
            }
            try check(!directory.loading && directory.issue == nil, "Channel loading did not finish")
        }

        directory.paste(input)
        directory.suspend()
        try check(!directory.loading && directory.channels.isEmpty, "Suspended import was not cancelled")
        directory.resume()
        try await waitForList()
        try check(directory.channels.count == 2 && directory.groups == ["旅行"], "Failed to resume a temporary playlist")
        let valley = directory.channels[1]
        directory.toggle(valley)
        directory.section = .favorites
        directory.group = "旅行"
        directory.query = "山"
        directory.suspend(background: true)
        directory.resume()
        try check(!directory.loading && directory.visible == [valley], "Lost live tab filters or favorites")
        directory.paste(input)
        directory.cancel()
        directory.suspend(background: true)
        directory.resume()
        try await Task.sleep(for: .milliseconds(40))
        try check(!directory.loading && directory.channels.isEmpty, "Explicit cancellation restarted an import")

        let bookmark = try LiveBookmark(name: "测试", kind: .direct, address: "https://example.invalid/preview.m3u8")
        directory.load(bookmark)
        directory.suspend(background: true)
        directory.resume()
        try await waitForList()
        try check(directory.channels.first?.title == "测试", "Direct source not restored")
        let start = ContinuousClock.now
        let playlist = (1...LivePlaylist.maxChannels).map {
            "Station \($0),https://example.invalid/ch/\($0).m3u8"
        }.joined(separator: "\n")
        directory.paste(playlist)
        try await waitForList()
        try check(directory.channels.count == LivePlaylist.maxChannels, "Large playlist truncated")
        let last = directory.channels.last!
        let first = directory.channels.first!
        directory.watched(last)
        directory.watched(first)
        directory.section = .recent
        try check(directory.visible == [first, last], "Recent channel order")
        directory.toggle(last)
        directory.section = .favorites
        for _ in 0..<100 {
            try check(directory.visible == [last], "Favorite lookup lost a channel")
        }
        directory.paste(input)
        try await waitForList()
        try check(directory.history.recent.isEmpty && directory.history.favorites.isEmpty, "Leaked playlist history")
        print("Passed live interruption, tab restoration and \(LivePlaylist.maxChannels)-channel index", start.duration(to: .now))
    }

    static func checkLogoCache(_ client: Client, images: Artwork) async throws {
        let before = await images.loads
        let channel = LiveChannel(id: "coast", name: "海岸", number: 1, group: "", tvgId: "",
                                  logo: "/api/live/logo/coast", lines: [])
        let gateway = LiveGateway(request: { route, _ in
            guard route == "live/logo/coast" else { throw ClientError.invalid }
            return try client.request("files/thumb", ["path": "cover.png", "size": "192"])
        }, fetch: { _, _ in throw ClientError.invalid })
        async let a = images.liveLogo(channel, workspace: "one", gateway: gateway)
        async let b = images.liveLogo(channel, workspace: "one", gateway: gateway)
        let (first, second) = await (a, b)
        let cached = await images.liveLogo(channel, workspace: "one", gateway: gateway)
        try check(first != nil && first === second && first === cached && (first?.width ?? 0) <= 160,
                  "Channel logo reuse or downsampling")
        try check(await images.loads == before + 1, "Repeated channel logo request")
        _ = await images.liveLogo(channel, workspace: "two", gateway: gateway)
        try check(await images.loads == before + 2, "Reused a logo across workspaces")
    }
}
