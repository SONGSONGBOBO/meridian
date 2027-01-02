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
        if !play.hasFocus {
            for _ in 0..<2 where !play.hasFocus { remote.press(.left) }
        }
        XCTAssertTrue(play.hasFocus)
        remote.press(.select)
        let playerVideo = app.descendants(matching: .any)["player.video"]
        XCTAssertTrue(playerVideo.waitForExistence(timeout: 5))
        remote.press(.playPause)
        capture("tvControls")
        func focusWithRemote(_ element: XCUIElement) {
            if !element.hasFocus { remote.press(.up) }
            for _ in 0..<6 where !element.hasFocus {
                let focused = app.cells.matching(
                    NSPredicate(format: "hasFocus == true")).firstMatch
                remote.press(focused.exists &&
                    focused.frame.midX > element.frame.midX ? .left : .right)
            }
        }
        let playlistButton = app.cells.matching(
            NSPredicate(format: "label == %@", "播放列表")).firstMatch
        XCTAssertTrue(playlistButton.waitForExistence(timeout: 5))
        focusWithRemote(playlistButton)
        XCTAssertTrue(playlistButton.hasFocus, "Playlist control did not receive focus")
        remote.press(.select)
        let queuePanel = app.descendants(matching: .any)["player.queue.panel"]
        XCTAssertTrue(queuePanel.waitForExistence(timeout: 5))
        let currentRow = app.buttons.matching(
            NSPredicate(format: "hasFocus == true AND label CONTAINS %@", "正在播放")).firstMatch
        XCTAssertTrue(currentRow.waitForExistence(timeout: 5))
        let currentLabel = currentRow.label
        let rowNumbers = currentLabel.split(separator: " ").compactMap { Int($0) }
        let currentNumber = try XCTUnwrap(rowNumbers.first,
                                          "Cannot read current playlist position: \(currentLabel)")
        let total = try XCTUnwrap(rowNumbers.dropFirst().first,
                                  "Cannot read playlist total: \(currentLabel)")
        XCTAssertEqual(total, 32, "Playlist row did not report all 32 videos")
        let targetNumber = currentNumber < total ? currentNumber + 1 : currentNumber - 1
        let targetRow = app.buttons.matching(
            NSPredicate(format: "label BEGINSWITH %@", "\(targetNumber) / \(total) ")).firstMatch
        if currentNumber < total {
            remote.press(.down)
        } else {
            remote.press(.up)
        }
        let targetFocused = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "hasFocus == true"), object: targetRow)
        XCTAssertEqual(XCTWaiter().wait(for: [targetFocused], timeout: 4), .completed,
                       "Next playlist row did not receive focus")
        remote.press(.select)
        let selectionClosed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: queuePanel)
        XCTAssertEqual(XCTWaiter().wait(for: [selectionClosed], timeout: 5), .completed,
                       "Playlist panel did not close after selection")
        XCTAssertTrue(playerVideo.waitForExistence(timeout: 8))
        focusWithRemote(playlistButton)
        XCTAssertTrue(playlistButton.hasFocus, "Playlist control did not regain focus")
        remote.press(.select)
        XCTAssertTrue(queuePanel.waitForExistence(timeout: 5))
        let targetPlaying = XCTNSPredicateExpectation(
            predicate: NSPredicate(format:
                "label BEGINSWITH %@ AND label CONTAINS %@ AND hasFocus == true",
                "\(targetNumber) / \(total) ", "正在播放"),
            object: targetRow)
        XCTAssertEqual(XCTWaiter().wait(for: [targetPlaying], timeout: 5), .completed,
                       "Selected playlist row was not highlighted as playing")
        capture("tvQueueNext")
        remote.press(.menu)
        let panelClosed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: queuePanel)
        XCTAssertEqual(XCTWaiter().wait(for: [panelClosed], timeout: 5), .completed,
                       "Playlist panel did not close")
        remote.press(.menu)
        if !play.waitForExistence(timeout: 2) { remote.press(.menu) }
        XCTAssertTrue(play.waitForExistence(timeout: 5))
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
        let selectionMovie = movies.element(boundBy: 1)
        XCTAssertTrue(selectionMovie.waitForExistence(timeout: 5))
        let selectionTitle = selectionMovie.label
        XCTAssertFalse(selectionTitle.isEmpty)
        selectionMovie.tap()
        XCTAssertTrue(play.waitForExistence(timeout: 5))
        if app.buttons["从头播放"].exists {
            app.buttons["从头播放"].tap()
        } else {
            play.tap()
        }
        XCTAssertTrue(done.waitForExistence(timeout: 5))
        let playerVideo = app.descendants(matching: .any)["player.video"]
        XCTAssertTrue(playerVideo.waitForExistence(timeout: 8))
        let queueButton = app.buttons["player.queue"]
        let queueReady = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value CONTAINS %@", "共 32 项"), object: queueButton)
        XCTAssertEqual(XCTWaiter().wait(for: [queueReady], timeout: 8), .completed,
                       "Directory queue did not load all 32 videos")
        queueButton.tap()
        let queuePanel = app.descendants(matching: .any)["player.queue.panel"]
        XCTAssertTrue(queuePanel.waitForExistence(timeout: 5))
        capture("queue")
        let queueValue = queueButton.value as? String ?? ""
        let currentNumber = try XCTUnwrap(
            queueValue.split(separator: " ").compactMap { Int($0) }.first,
            "Cannot read current queue position: \(queueValue)")
        let currentRow = app.buttons["player.queue.row.\(currentNumber - 1)"]
        XCTAssertTrue(currentRow.waitForExistence(timeout: 4))
        XCTAssertTrue(currentRow.label.contains(selectionTitle) &&
                      currentRow.label.contains("正在播放"),
                      "Unexpected current queue row: \(currentRow.label)")
        let targetIndex = currentNumber < 32 ? currentNumber : currentNumber - 2
        let targetRow = app.buttons["player.queue.row.\(targetIndex)"]
        XCTAssertTrue(targetRow.waitForExistence(timeout: 4))
        let targetPrefix = "\(targetIndex + 1) / 32 "
        XCTAssertTrue(targetRow.label.hasPrefix(targetPrefix),
                      "Unexpected target queue row: \(targetRow.label)")
        let targetTitle = String(targetRow.label.dropFirst(targetPrefix.count))
        XCTAssertFalse(targetTitle.isEmpty)
        targetRow.tap()
        let switched = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value CONTAINS %@",
                                   "第 \(targetIndex + 1) 项，共 32 项"),
            object: queueButton)
        XCTAssertEqual(XCTWaiter().wait(for: [switched], timeout: 8), .completed,
                       "Queue selection did not change the current item")
        let selectionClosed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: queuePanel)
        XCTAssertEqual(XCTWaiter().wait(for: [selectionClosed], timeout: 5), .completed,
                       "Playback queue stayed open after selection")
        XCTAssertTrue(app.staticTexts[targetTitle].waitForExistence(timeout: 8),
                      "Player did not switch to \(targetTitle)")
        XCTAssertTrue(playerVideo.waitForExistence(timeout: 8))
        capture("switched")
        queueButton.tap()
        let switchedRow = app.buttons["player.queue.row.\(targetIndex)"]
        XCTAssertTrue(switchedRow.waitForExistence(timeout: 4))
        XCTAssertTrue(switchedRow.label.contains(targetTitle) &&
                      switchedRow.label.contains("正在播放"),
                      "Selected queue row is not marked as playing: \(switchedRow.label)")
        app.buttons["player.queue.close"].tap()
        let queueClosed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: queuePanel)
        XCTAssertEqual(XCTWaiter().wait(for: [queueClosed], timeout: 5), .completed,
                       "Playback queue did not close")
        done.tap()
        XCTAssertTrue(play.waitForExistence(timeout: 5))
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
