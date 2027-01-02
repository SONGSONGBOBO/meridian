package dev.meridian.tv

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.runBlocking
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
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@OptIn(ExperimentalTestApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "zh-rCN-w960dp-h540dp-land-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class FileKindsScreenTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private val api = MockWebServer()
    private val seen = CopyOnWriteArrayList<RecordedRequest>()

    @After
    fun finish() {
        api.shutdown()
    }

    private fun entry(path: String, kind: String, isDir: Boolean = false) =
        """{"path":"$path","name":"${path.substringAfterLast('/')}","isDir":$isDir,"kind":"$kind","size":${if (isDir) 0 else 10},"modifiedAt":7}"""

    private fun response(body: String) =
        MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun waitModel(timeoutMs: Long = 6_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            if (runCatching(condition).getOrDefault(false)) return
            Thread.sleep(10)
        }
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue("condition not reached", condition())
    }

    @Test
    fun filesPageFiltersKindsResetsOffsetKeepsDetailsAndReturnsToAllFolders() {
        val root =
            """{"entries":[
            ${entry("Series", "folder", isDir = true)},
            ${entry("Film.mp4", "video")},
            ${entry("Song.mp3", "audio")}
            ],"matched":61}"""
        val series =
            """{"entries":[${entry("Series/Episode.mp4", "video")}],"matched":1}"""
        val rootVideo =
            """{"path":"","matched":1,"entries":[${entry("Film.mp4", "video")}]}"""
        val rootAudio =
            """{"path":"","matched":1,"entries":[${entry("Song.mp3", "audio")}]}"""
        val seriesVideo =
            """{"path":"Series","matched":1,"entries":[${entry("Series/Episode.mp4", "video")}]}"""
        api.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    seen += request
                    val url = request.requestUrl!!
                    return when (url.encodedPath) {
                        "/api/files" -> {
                            val path = url.queryParameter("path").orEmpty()
                            response(
                                when (path) {
                                    "" -> root
                                    "Series" -> series
                                    "@locations" -> """{"entries":[],"matched":0}"""
                                    else -> """{"entries":[],"matched":0}"""
                                }
                            )
                        }
                        "/api/media/folder" -> {
                            val path = url.queryParameter("path").orEmpty()
                            val kind = url.queryParameter("kind")
                            response(
                                when {
                                    path == "" && kind == "video" -> rootVideo
                                    path == "" && kind == "audio" -> rootAudio
                                    path == "Series" && kind == "video" -> seriesVideo
                                    else ->
                                        """{"path":"$path","matched":0,"entries":[]}"""
                                }
                            )
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
        api.start()
        val server = Server.direct("127.0.0.1:${api.port}", "tv-token")
        val session = Session(server, ServerInfo("书房", "files-view", false, false, false), server)
        val model = TvModel(rule.activity.application)
        runBlocking { model.enter(session) }
        model.choose(Tab.FILES)
        waitModel { !model.busy && model.location.tab == Tab.FILES && model.page.entries.size == 3 }
        model.more()
        waitModel { !model.busy && model.location.offset == 3 }

        rule.setContent { TvTheme { Meridian(model) } }
        rule.waitForIdle()
        rule.onNodeWithText("从第 4 项开始").assertIsDisplayed()
        rule.onNodeWithText("全部").assertIsDisplayed()
        rule.onNodeWithText("视频").assertIsDisplayed()
        rule.onNodeWithText("音乐").assertIsDisplayed()
        rule.onNodeWithText("Series").assertIsDisplayed()

        rule.onNodeWithText("音乐").performClick()
        rule.waitUntil(5_000) {
            shadowOf(Looper.getMainLooper()).idle()
            !model.busy &&
                model.location.mediaKind == PlaybackQueueKind.AUDIO &&
                model.page.entries.map { it.path } == listOf("Song.mp3")
        }
        val audioRequest =
            seen.last {
                it.requestUrl!!.encodedPath == "/api/media/folder" &&
                    it.requestUrl!!.queryParameter("kind") == "audio"
            }
        assertEquals("", audioRequest.requestUrl!!.queryParameter("path"))
        assertEquals("0", audioRequest.requestUrl!!.queryParameter("offset"))
        assertEquals("60", audioRequest.requestUrl!!.queryParameter("limit"))
        rule.onNodeWithText("音乐 · 按文件名").assertIsDisplayed()
        rule.onNodeWithText("Song").assertIsDisplayed()
        rule.onNodeWithText("Series").assertDoesNotExist()
        rule.onNodeWithText("Film").assertDoesNotExist()

        rule.onNodeWithText("Song").performClick()
        rule.onNodeWithText("播放").assertIsDisplayed()
        rule.onNodeWithText("加入收藏").assertIsDisplayed()
        rule.runOnIdle { rule.activity.onBackPressedDispatcher.onBackPressed() }
        rule.onNode(hasText("Song") and isFocused()).assertExists()

        rule.onNodeWithText("视频").performClick()
        rule.waitUntil(5_000) {
            shadowOf(Looper.getMainLooper()).idle()
            !model.busy &&
                model.location.mediaKind == PlaybackQueueKind.VIDEO &&
                model.page.entries.map { it.path } == listOf("Film.mp4")
        }
        rule.onNodeWithText("Film").assertIsDisplayed()
        rule.onNodeWithText("Song").assertDoesNotExist()

        rule.onNodeWithText("全部").performClick()
        rule.waitUntil(5_000) {
            shadowOf(Looper.getMainLooper()).idle()
            !model.busy &&
                model.location.mediaKind == null &&
                model.page.entries.size == 3
        }
        rule.onNodeWithText("Series").performClick()
        rule.waitUntil(5_000) {
            shadowOf(Looper.getMainLooper()).idle()
            !model.busy &&
                model.location.path == "Series" &&
                model.page.entries.map { it.path } == listOf("Series/Episode.mp4")
        }
        rule.onNodeWithText("Episode").assertIsDisplayed()
        rule.onNodeWithText("全部").assertIsDisplayed()
        rule.onNodeWithText("视频").assertIsDisplayed()
        rule.onNodeWithText("音乐").assertIsDisplayed()

        rule.onNodeWithText("共享位置").performClick()
        rule.waitUntil(5_000) {
            shadowOf(Looper.getMainLooper()).idle()
            !model.busy && model.location.path == "@locations"
        }
        rule.onNodeWithText("全部").assertDoesNotExist()
        rule.onNodeWithText("视频").assertDoesNotExist()
        rule.onNodeWithText("音乐").assertDoesNotExist()
    }
}
