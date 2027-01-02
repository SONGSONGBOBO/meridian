@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.ViewModelProvider
import androidx.media3.ui.PlayerView
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.*
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@OptIn(ExperimentalTestApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "zh-rCN-w960dp-h540dp-land-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class LiveScreenTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private fun key(key: Key) {
        rule.onRoot().performKeyInput { pressKey(key) }
        rule.waitForIdle()
    }

    private fun back() {
        rule.runOnIdle { rule.activity.onBackPressedDispatcher.onBackPressed() }
        rule.waitForIdle()
    }

    private fun waitFor(condition: () -> Boolean) {
        rule.waitUntil(10000) {
            shadowOf(Looper.getMainLooper()).idle()
            condition()
        }
        rule.waitForIdle()
    }

    private fun capture(name: String) {
        rule.mainClock.advanceTimeBy(350)
        rule.runOnIdle {
            val view = rule.activity.window.decorView
            val image = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            view.draw(Canvas(image))
            val folder = File("build/tv-screens").apply { mkdirs() }
            File(folder, "$name.png").outputStream().use {
                image.compress(Bitmap.CompressFormat.PNG, 100, it)
            }
            image.recycle()
        }
    }

    private fun playerView(): PlayerView? {
        val view =
            rule.activity.findViewById<View>(androidx.media3.ui.R.id.exo_content_frame)
                ?: return null
        return generateSequence(view.parent) { it.parent }
            .filterIsInstance<PlayerView>()
            .firstOrNull()
    }

    @Test
    @Config(qualifiers = "zh-rCN-w1280dp-h720dp-land-hdpi")
    fun unpairedQ9kCanImportNavigateSearchAndBookmarkWithoutAPc() {
        val vm = ViewModelProvider(rule.activity)[TvModel::class.java]
        rule.setContent { TvTheme { Meridian(vm) } }
        rule.onNodeWithText("申请配对").assertIsFocused()
        key(Key.DirectionLeft)
        rule.onNodeWithText("哔哩哔哩").assertIsFocused()
        key(Key.DirectionDown)
        rule.onNodeWithText("电视直播").assertIsFocused()
        key(Key.DirectionCenter)
        rule.onNodeWithText("添加来源").assertIsFocused()
        capture("live-empty-q9k")
        key(Key.DirectionCenter)
        rule.onNodeWithText("订阅网址").assertIsFocused()
        rule.onNodeWithText("粘贴列表").performClick()
        rule.onAllNodes(hasSetTextAction())[0].performTextInput("演示列表")
        rule
            .onAllNodes(hasSetTextAction())[1]
            .performTextInput(
                "旅行,#genre#\n山川,https://example.invalid/one.m3u8#https://example.invalid/a.ts\n海湾,https://example.invalid/two.mpd\n新闻,#genre#\n早间,rtsp://example.invalid/info"
            )
        capture("live-import-q9k")
        rule.onNodeWithText("导入列表").performClick()
        waitFor { !vm.live.editing }
        assertEquals(vm.live.note, 3, vm.live.channels.size)
        rule.onNode(isFocused() and hasText("山川")).assertIsDisplayed()
        key(Key.DirectionDown)
        rule.onNode(isFocused() and hasText("海湾")).assertIsDisplayed()
        key(Key.DirectionRight)
        rule.onNodeWithText("看直播").assertIsFocused()
        key(Key.DirectionRight)
        rule.onNodeWithText("加入收藏").assertIsFocused()
        key(Key.DirectionCenter)
        assertTrue(vm.live.channels[1].key in vm.live.favorites)
        rule.onNodeWithText("我的收藏").performClick()
        rule.onNode(isFocused() and hasText("海湾")).assertIsDisplayed()
        rule.onNodeWithText("早间").assertDoesNotExist()
        rule.onNodeWithText("全部频道").performClick()
        rule.onNodeWithText("搜索频道").performClick()
        rule.onNode(hasSetTextAction()).performTextInput("早")
        rule.onNode(hasSetTextAction()).assertIsFocused()
        rule.onAllNodesWithText("早间").assertCountEquals(2)
        rule.onNodeWithText("海湾").assertDoesNotExist()
        back()
        rule.onNodeWithText("频道来源").performClick()
        rule.onNodeWithText("演示列表").assertIsDisplayed()
        rule.onNodeWithText("移除").performClick()
        rule.onNodeWithText("确认移除").performClick()
        waitFor { !vm.live.editing && vm.live.channels.isEmpty() }
        back()
        back()
        rule.onNodeWithText("申请配对").assertIsDisplayed()
        assertNull(vm.session)
    }

    private fun hostFixture(
        api: MockWebServer,
        requests: MutableList<RecordedRequest>,
        slow: Boolean = false,
        failFirst: Boolean = false,
    ): TvModel {
        val vm = ViewModelProvider(rule.activity)[TvModel::class.java]
        val now = epochSeconds()
        val programs =
            """{"programs":[
            {"title":"海岸晨光","start":${now-3600},"end":${now-1200},"catchup":true},
            {"title":"穿越群山","description":"行走山间的纪录片","start":${now-1200},"end":${now+1800},"catchup":false},
            {"title":"林间一日","start":${now+1800},"end":${now+5400},"catchup":false}]}"""
        val catalog =
            """{"admin":false,"workspaceId":"workspace","ffmpeg":true,
            "settings":{"software":false,"timeshiftMinutes":30},"channels":[
            {"id":"one","name":"山河纪实","number":21,"group":"纪录片","lines":[
            {"id":"first","name":"高清","protocol":"hls"},{"id":"second","name":"备用","protocol":"ts"}]},
            {"id":"two","name":"自然探索","number":22,"group":"纪录片","lines":[{"id":"third","name":"主线","protocol":"hls"}]},
            {"id":"three","name":"城市之声","number":23,"group":"本地","lines":[{"id":"another","name":"主线","protocol":"hls"}]}],
            "recordings":[{"id":"rec","title":"昨夜星空","channelId":"one","start":${now-7200},"end":${now-6000},"status":"ready"}]}"""
        api.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    requests.add(request)
                    return when (request.requestUrl!!.encodedPath) {
                        "/api/library" -> MockResponse().setBody("""{"items":[],"total":0}""")
                        "/api/live/catalog" -> MockResponse().setBody(catalog)
                        "/api/live/guide" -> MockResponse().setBody(programs)
                        "/api/live/play" -> {
                            if (
                                failFirst &&
                                    JSONObject(request.body.clone().readUtf8())
                                        .optString("lineId") == "first"
                            )
                                return MockResponse().setResponseCode(502)
                            val result =
                                MockResponse()
                                    .setBody(
                                        """{"sessionId":"watch","format":"hls","mode":"proxy","path":"/api/live/stream/watch/index.m3u8"}"""
                                    )
                            if (slow) result.setBodyDelay(900, TimeUnit.MILLISECONDS) else result
                        }
                        "/api/live/stop" -> MockResponse().setBody("{}")
                        "/api/live/stream/watch/index.m3u8" ->
                            MockResponse()
                                .setBody("#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\nvideo.ts\n")
                                .setBodyDelay(2, TimeUnit.SECONDS)
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
        val server = Server.direct("127.0.0.1:" + api.port, "tv-credential")
        runBlocking {
            vm.enter(
                Session(
                    server,
                    ServerInfo("书房电脑", "workspace", true, false, true, liveTv = true),
                    server,
                )
            )
        }
        rule.setContent { TvTheme { Meridian(vm) } }
        rule.onNodeWithText("直播").performClick()
        waitFor { vm.live.channels.size == 3 && !vm.live.busy }
        rule.mainClock.advanceTimeBy(300)
        waitFor { requests.any { it.path?.startsWith("/api/live/guide") == true } }
        return vm
    }

    @Test
    @Config(qualifiers = "zh-rCN-w1280dp-h720dp-land-hdpi")
    fun pairedGuideCatchupAndDisposal() {
        val api = MockWebServer()
        val requests = CopyOnWriteArrayList<RecordedRequest>()
        try {
            val vm = hostFixture(api, requests)
            waitFor { rule.onAllNodesWithText("往期回看").fetchSemanticsNodes().isNotEmpty() }
            rule.onNodeWithText("时移").assertIsDisplayed()
            rule.onNodeWithText("录制一小时").assertDoesNotExist()
            rule.onNode(isFocused() and hasText("山河纪实")).assertIsDisplayed()
            capture("live-guide-q9k")
            rule.onNodeWithText("往期回看").performClick()
            rule.onNodeWithText("海岸晨光", substring = true).performClick()
            waitFor { requests.any { it.path == "/api/live/play" } && playerView()?.player != null }
            val request = requests.first { it.path == "/api/live/play" }
            assertEquals("workspace", request.getHeader("X-Meridian-Workspace"))
            assertTrue(JSONObject(request.body.clone().readUtf8()).has("start"))
            val surface = rule.runOnIdle { requireNotNull(playerView()) }
            key(Key.DirectionCenter)
            rule.onNodeWithText("快进 10 秒").assertIsDisplayed()
            back()
            back()
            waitFor { requests.any { it.path == "/api/live/stop" } }
            rule.runOnIdle { assertNull(surface.player) }
            assertTrue(vm.live.recent.isEmpty())
            rule.onNodeWithText("录像").performClick()
            rule.onNodeWithText("昨夜星空").assertIsDisplayed()
            rule.onNodeWithText("播放录像").assertIsFocused()
            capture("live-recordings-q9k")
            back()
            back()
        } finally {
            api.shutdown()
        }
    }

    @Test
    fun numberTuningAndLatePlayResponseCannotLeakATicket() {
        val api = MockWebServer()
        val requests = CopyOnWriteArrayList<RecordedRequest>()
        try {
            hostFixture(api, requests, slow = true)
            key(Key.Two)
            rule.onNodeWithText("2").assertIsDisplayed()
            key(Key.Two)
            rule.onAllNodesWithText("22").assertCountEquals(2)
            key(Key.DirectionCenter)
            waitFor { requests.any { it.path == "/api/live/play" } }
            val tune =
                JSONObject(requests.first { it.path == "/api/live/play" }.body.clone().readUtf8())
            assertEquals("two", tune.getString("channelId"))
            back()
            waitFor { requests.any { it.path == "/api/live/stop" } }
            assertNull(playerView())
            assertEquals(1, requests.count { it.path == "/api/live/stop" })
            assertFalse(requests.any { it.path?.contains("/stream/") == true })
            rule.onNode(isFocused() and hasText("自然探索")).assertIsDisplayed()
            back()
        } finally {
            api.shutdown()
        }
    }

    @Test
    fun routeFailureUsesAnotherLineAndChannelKeysReleaseTheOldPlayer() {
        val api = MockWebServer()
        val requests = CopyOnWriteArrayList<RecordedRequest>()
        fun opened() =
            requests
                .filter { it.path == "/api/live/play" }
                .map { JSONObject(it.body.clone().readUtf8()) }
        try {
            hostFixture(api, requests, failFirst = true)
            key(Key.DirectionCenter)
            waitFor { opened().size >= 2 && playerView()?.player != null }
            assertEquals("first", opened()[0].getString("lineId"))
            assertEquals("second", opened()[1].getString("lineId"))
            val original = rule.runOnIdle { requireNotNull(playerView()) }
            key(Key.DirectionUp)
            waitFor { opened().size >= 3 && requests.any { it.path == "/api/live/stop" } }
            assertEquals("two", opened()[2].getString("channelId"))
            rule.runOnIdle { assertNull(original.player) }
            back()
            rule.onNode(isFocused() and hasText("自然探索")).assertIsDisplayed()
            rule.onNodeWithText("时移").performClick()
            waitFor { opened().any { it.optString("mode") == "timeshift" } }
            back()
            back()
        } finally {
            api.shutdown()
        }
    }
}
