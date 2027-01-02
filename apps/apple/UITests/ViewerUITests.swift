import XCTest

@MainActor
final class ViewerUITests: XCTestCase {
    private let app = XCUIApplication()

    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testViewer() throws {
        continueAfterFailure = false
        guard let port = ProcessInfo.processInfo.environment["MERIDIAN_UI_PORT"] else {
            throw XCTSkip("Start the temporary share with apps/apple/check.sh ui <simulator UUID>")
        }
        app.launchEnvironment["MERIDIAN_UI_PORT"] = port
        app.launchArguments = ["-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()
        let connect = app.buttons["session.connect"]
        XCTAssertTrue(connect.waitForExistence(timeout: 10))
        let nearby = app.buttons["nearby.pair"]
        let refresh = app.buttons["nearby.refresh"]
        XCTAssertTrue(nearby.waitForExistence(timeout: 5))
        capture("pair")
        #if os(tvOS)
        let remote = XCUIRemote.shared
        if !refresh.hasFocus && !nearby.hasFocus { remote.press(.left) }
        if nearby.hasFocus { remote.press(.up) }
        XCTAssertTrue(refresh.hasFocus)
        remote.press(.select)
        XCTAssertTrue(nearby.waitForExistence(timeout: 3))
        remote.press(.down)
        XCTAssertTrue(nearby.hasFocus)
        XCTAssertEqual(app.keyboards.count, 0)
        capture("discovery")
        remote.press(.select)
        #else
        nearby.tap()
        #endif
        let movies = app.buttons.matching(identifier: "browser.movie")
        XCTAssertTrue(movies.firstMatch.waitForExistence(timeout: 12))
        capture("library")
        let play = app.buttons["detail.play"]
        let save = app.buttons["detail.favorite"]
        #if os(tvOS)
        let movie = movies.matching(NSPredicate(format: "hasFocus == true")).firstMatch
        XCTAssertEqual(app.keyboards.count, 0)
        for _ in 0..<5 where !movie.exists {
            remote.press(.down)
        }
        XCTAssertTrue(movie.exists)
        let previous = movie.label
        remote.press(movie.frame.midX > app.frame.midX ? .left : .right)
        let chosen = movie.label
        XCTAssertNotEqual(chosen, previous)
        let hero = app.buttons.matching(identifier: "browser.spotlight")
            .matching(NSPredicate(format: "label CONTAINS %@", chosen)).firstMatch
        XCTAssertTrue(hero.waitForExistence(timeout: 4))
        capture("grid")
        remote.press(.select)
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        capture("detail")
        if !save.hasFocus { remote.press(.right) }
        XCTAssertTrue(save.hasFocus)
        remote.press(.select)
        XCTAssertEqual(save.label, "取消收藏")
        remote.press(.left)
        XCTAssertTrue(play.hasFocus)
        remote.press(.select)
        XCTAssertTrue(app.descendants(matching: .any)["player.video"].waitForExistence(timeout: 5))
        capture("player")
        // Presenting AVPlayerViewController alone doesn't prove the movie advanced.
        // A resume checkpoint requires five seconds of actual playback.
        sleep(6)
        remote.press(.menu)
        if !play.waitForExistence(timeout: 2) { remote.press(.menu) }
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["从头播放"].waitForExistence(timeout: 4))
        XCTAssertTrue(play.label.contains("继续播放"))
        capture("resume")
        let checkpoint = play.label
        XCTAssertTrue(play.hasFocus)
        remote.press(.select)
        XCTAssertTrue(app.descendants(matching: .any)["player.video"].waitForExistence(timeout: 5))
        sleep(3)
        remote.press(.menu)
        if !play.waitForExistence(timeout: 2) { remote.press(.menu) }
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        XCTAssertTrue(play.label.contains("继续播放") && play.label != checkpoint,
                      "Reopening a movie must advance the checkpoint")
        remote.press(.menu)
        XCTAssertTrue(movies.firstMatch.waitForExistence(timeout: 5))
        capture("back")
        XCTAssertEqual(movie.label, chosen)
        remote.press(.menu)
        for _ in 0..<4 { remote.press(.right) }
        XCTAssertTrue(refresh.waitForExistence(timeout: 6))
        XCTAssertTrue(app.descendants(matching: .any)["nearby.current"].waitForExistence(timeout: 4))
        XCTAssertFalse(nearby.exists)
        capture("connections")
        #else
        let pad = UIDevice.current.userInterfaceIdiom == .pad
        let device = XCUIDevice.shared
        defer { device.orientation = .portrait }
        movies.firstMatch.tap()
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        capture("detail")
        save.tap()
        XCTAssertEqual(save.label, "取消收藏")
        device.orientation = .landscapeLeft
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        capture("detailLandscape")
        XCTAssertTrue(play.isHittable, "Play should be visible in landscape")
        play.tap()
        let done = app.buttons["完成"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any)["player.video"].waitForExistence(timeout: 5))
        capture("player")
        // The Viewer intentionally discards checkpoints earlier than 5 s.
        sleep(6)
        done.tap()
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["从头播放"].waitForExistence(timeout: 4))
        XCTAssertTrue(save.isHittable && app.buttons["从头播放"].isHittable)
        capture("resume")
        device.orientation = .portrait
        let back = app.navigationBars.buttons["BackButton"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 4))
        back.tap()
        XCTAssertTrue(movies.firstMatch.waitForExistence(timeout: 5))
        func section(_ name: String) {
            let tab = app.tabBars.buttons[name].firstMatch
            if tab.exists { tab.tap() } else { app.staticTexts[name].firstMatch.tap() }
        }
        section("我的")
        XCTAssertTrue(app.staticTexts["我的收藏"].waitForExistence(timeout: 4))
        capture("saved")
        section("文件")
        let files = app.buttons.matching(identifier: "browser.file")
        XCTAssertTrue(files.firstMatch.waitForExistence(timeout: 5))
        files.firstMatch.tap()
        let notes = files.matching(NSPredicate(format: "label CONTAINS %@", "随笔")).firstMatch
        XCTAssertTrue(notes.waitForExistence(timeout: 4))
        notes.tap()
        let find = app.searchFields.firstMatch
        capture("files")
        XCTAssertTrue(find.waitForExistence(timeout: 5))
        find.tap()
        find.typeText("127")
        let result = files.matching(NSPredicate(format: "label CONTAINS %@", "127.txt")).firstMatch
        XCTAssertTrue(result.waitForExistence(timeout: 6))
        result.tap()
        XCTAssertTrue(app.staticTexts["随笔正文 127"].waitForExistence(timeout: 4))
        capture("text")
        section("我的")
        XCTAssertTrue(app.staticTexts["我的收藏"].waitForExistence(timeout: 4))
        section("文件")
        XCTAssertTrue(app.staticTexts["随笔正文 127"].waitForExistence(timeout: 4))
        capture("restored")
        if pad && ProcessInfo.processInfo.environment["MERIDIAN_RESIZE"] == "1" {
            checkWindowResize()
        }
        back.tap()
        XCTAssertTrue(result.waitForExistence(timeout: 4))
        XCTAssertEqual(find.value as? String, "127")
        capture("results")
        section("直播")
        let add = app.buttons["live.add"]
        XCTAssertTrue(add.waitForExistence(timeout: 5))
        add.tap()
        let paste = app.buttons["粘贴列表"]
        XCTAssertTrue(paste.waitForExistence(timeout: 5))
        paste.tap()
        let playlist = app.textViews["live.playlist"]
        XCTAssertTrue(playlist.waitForExistence(timeout: 4))
        playlist.tap()
        // Only parse the list. No stream request is made.
        playlist.typeText("Coast,https://example.invalid/coast.m3u8")
        app.buttons["live.submit"].tap()
        let channel = app.buttons["live.channel"].firstMatch
        XCTAssertTrue(channel.waitForExistence(timeout: 5))
        XCTAssertTrue(channel.label.contains("Coast"))
        let favorite = app.buttons["live.favorite"].firstMatch
        favorite.tap()
        XCTAssertEqual(favorite.label, "取消收藏")
        section("文件")
        XCTAssertTrue(result.waitForExistence(timeout: 5))
        section("直播")
        XCTAssertTrue(channel.waitForExistence(timeout: 5))
        XCTAssertTrue(channel.label.contains("Coast"))
        XCTAssertEqual(favorite.label, "取消收藏")
        capture("liveRestored")
        #endif
    }

    #if os(iOS)
    // Opt in on a full-screen iPad simulator with window controls enabled.
    private func checkWindowResize() {
        let window = app.windows.firstMatch
        XCTAssertGreaterThan(window.frame.width, 600)
        let corner = window.coordinate(withNormalizedOffset: CGVector(dx: 0.991, dy: 0.993))
        corner.press(forDuration: 0.25, thenDragTo:
            window.coordinate(withNormalizedOffset: CGVector(dx: 0.49, dy: 0.78)))
        XCTAssertTrue(app.tabBars.buttons["文件"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertLessThan(window.frame.width, 600)
        XCTAssertTrue(app.staticTexts["随笔正文 127"].exists)
        capture("narrow")
        window.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.014)).doubleTap()
        XCTAssertTrue(app.staticTexts["连接"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(window.frame.width, 600)
        XCTAssertTrue(app.staticTexts["随笔正文 127"].exists)
        capture("expanded")
    }
    #endif
}
