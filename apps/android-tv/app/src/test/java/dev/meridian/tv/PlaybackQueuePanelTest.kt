package dev.meridian.tv

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@OptIn(ExperimentalTestApi::class, androidx.compose.ui.ExperimentalComposeUiApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "zh-rCN-w960dp-h540dp-land-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PlaybackQueuePanelTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private val apis = mutableListOf<MockWebServer>()

    @After
    fun finish() {
        apis.forEach { it.shutdown() }
    }

    private fun items(offset: Int, count: Int = 60) =
        List(count) { index -> Media("dir/v${offset + index}.mp4", "v${offset + index}", "video", 10, 20) }

    private fun page(offset: Int) =
        List(60) { index ->
                val global = offset + index
                """{"path":"dir/v$global.mp4","name":"v$global.mp4","isDir":false,"kind":"video","size":10,"modifiedAt":20}"""
            }
            .joinToString(prefix = """{"path":"dir","matched":180,"entries":[""", postfix = "]}", separator = ",")

    private fun response(body: String) =
        MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    @Test
    fun pausedPageBrowsingRestoresFocusWithoutTouchingPlaybackNavigation() {
        val api = MockWebServer()
        api.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val offset = request.requestUrl!!.queryParameter("offset")!!.toInt()
                    return response(page(offset))
                }
            }
        api.start()
        apis += api
        val server = Server.direct("127.0.0.1:${api.port}", "tv-token")
        val active = items(60)
        val current = active[1]
        val state =
            PlaybackQueueState(
                kind = PlaybackQueueKind.VIDEO,
                parent = "dir",
                items = active,
                offset = 60,
                total = 180,
            )
        var selected: String? = null
        val playbackSteps = AtomicInteger()
        rule.setContent {
            val input = androidx.compose.ui.platform.LocalInputModeManager.current
            LaunchedEffect(input) {
                input.requestInputMode(androidx.compose.ui.input.InputMode.Keyboard)
            }
            TvTheme {
                Box(Modifier.fillMaxSize()) {
                    PlaybackQueuePanel(
                        server = server,
                        state = state,
                        current = current,
                        onSelect = { selected = it.path },
                        onPreviousItem = { playbackSteps.incrementAndGet() },
                        onNextItem = { playbackSteps.incrementAndGet() },
                        onToggleAuto = { playbackSteps.incrementAndGet() },
                        onRetry = { playbackSteps.incrementAndGet() },
                        onInfo = {},
                        onClose = {},
                    )
                }
            }
        }
        rule.waitForIdle()
        rule.onNodeWithText("第 62 / 180 项").assertIsDisplayed()
        rule.onNode(hasText("v61") and hasClickAction()).assertIsFocused()
        rule.onNodeWithText("自动连播：开").assertIsDisplayed()
        rule.onNodeWithText("下一页").assertIsDisplayed()
        val pageButton = rule.onNodeWithText("下一页").fetchSemanticsNode().boundsInRoot
        val currentRow =
            rule.onNode(hasText("v61") and hasClickAction()).fetchSemanticsNode().boundsInRoot
        assertTrue(pageButton.bottom <= currentRow.top)

        rule.onNodeWithText("下一页").performClick()
        waitForRow("v120")
        val nextRequest = api.takeRequest()
        assertEquals("120", nextRequest.requestUrl!!.queryParameter("offset"))
        assertEquals("video", nextRequest.requestUrl!!.queryParameter("kind"))
        assertEquals("dir", nextRequest.requestUrl!!.queryParameter("path"))
        assertNull(nextRequest.requestUrl!!.queryParameter("around"))
        rule.onNode(hasText("v120") and hasClickAction()).assertIsFocused()

        rule.onRoot().performKeyInput { pressKey(Key.DirectionDown) }
        rule.onNode(hasText("v121") and hasClickAction()).assertIsFocused()

        rule.onNodeWithText("上一页").performClick()
        waitForRow("v60")
        rule.onNode(hasText("v61") and hasClickAction()).assertIsFocused()
        assertEquals("60", api.takeRequest().requestUrl!!.queryParameter("offset"))

        rule.onNodeWithText("下一页").performClick()
        waitForRow("v120")
        rule.onNode(hasText("v121") and hasClickAction()).assertIsFocused()
        assertEquals("120", api.takeRequest().requestUrl!!.queryParameter("offset"))

        rule.onNodeWithText("回到当前").performClick()
        rule.onNode(hasText("v61") and hasClickAction()).assertIsFocused()
        rule.onNodeWithText("第 62 / 180 项").assertIsDisplayed()
        assertNull(selected)
        assertEquals(0, playbackSteps.get())
    }

    @Test
    fun firstPageFailureShowsAboveListAndCanRetry() {
        val api = MockWebServer()
        val attempts = AtomicInteger()
        api.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val offset = request.requestUrl!!.queryParameter("offset")!!.toInt()
                    return if (offset == 60 && attempts.getAndIncrement() == 0)
                        MockResponse().setResponseCode(404)
                    else response(page(offset))
                }
            }
        api.start()
        apis += api
        val server = Server.direct("127.0.0.1:${api.port}", "tv-token")
        val active = items(0)
        val state =
            PlaybackQueueState(
                kind = PlaybackQueueKind.VIDEO,
                parent = "dir",
                items = active,
                offset = 0,
                total = 180,
            )
        rule.setContent {
            val input = androidx.compose.ui.platform.LocalInputModeManager.current
            LaunchedEffect(input) {
                input.requestInputMode(androidx.compose.ui.input.InputMode.Keyboard)
            }
            TvTheme {
                Box(Modifier.fillMaxSize()) {
                    PlaybackQueuePanel(
                        server = server,
                        state = state,
                        current = active.first(),
                        onSelect = {},
                        onPreviousItem = {},
                        onNextItem = {},
                        onToggleAuto = {},
                        onRetry = {},
                        onInfo = {},
                        onClose = {},
                    )
                }
            }
        }
        rule.waitForIdle()
        rule.onNodeWithText("下一页").performClick()
        rule.waitUntil(5_000) {
            rule.onAllNodesWithText("当前服务不支持同类列表 · 当前文件仍可单独播放")
                .fetchSemanticsNodes()
                .isNotEmpty()
        }
        rule.onNodeWithText("重试翻页").assertIsDisplayed()
        rule.onNodeWithText("重试翻页").performClick()
        waitForRow("v60")
        rule.onNode(hasText("v60") and hasClickAction()).assertIsFocused()
        assertEquals(2, attempts.get())
    }

    private fun waitForRow(title: String) {
        rule.waitUntil(5_000) {
            org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
            rule.onAllNodes(hasText(title) and hasClickAction())
                .fetchSemanticsNodes()
                .isNotEmpty()
        }
        rule.waitForIdle()
    }
}
