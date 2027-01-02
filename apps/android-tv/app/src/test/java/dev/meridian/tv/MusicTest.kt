package dev.meridian.tv

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import coil.ImageLoader
import java.io.File
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "zh-rCN-w960dp-h540dp-land-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class MusicTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val uuid = "12341234-abcd-4567-8abc-000000000000"
    private val catalog =
        """{"workspaceId":"scope-a","sources":[{"id":"$uuid","name":"家庭音乐站","enabled":true,"shared":true,"aggregate":true},{"id":"12341234-abcd-4567-8abc-999999999999","shared":false,"enabled":true,"name":"私有站点"}]}"""

    private fun server(api: MockWebServer) = Server.direct("127.0.0.1:" + api.port, "tv-credential")

    private fun page(source: String) =
        """{"more":true,"items":[{"id":"42&key=value","title":"山谷来信","artist":"池野","album":"雾林","duration":123.5,"version":"3","source":"$source","playable":true,"cover":false},{"id":"43","title":"仅原站","version":"1","source":"$source","playable":false}]}"""

    @Test
    fun requestsAreOriginBoundAndSkipPrivateSources() {
        val api = MockWebServer()
        api.start()
        try {
            val s = server(api)
            api.enqueue(MockResponse().setBody(catalog))
            api.enqueue(MockResponse().setBody(page(uuid)))
            api.enqueue(MockResponse().setBody("""{"text":"[00:00.50]同步"}"""))
            runBlocking {
                val index = s.musicIndex()
                assertEquals(listOf(uuid), index.sources.map { it.id })
                val result = s.musicTracks(uuid, "谷", 2)
                assertEquals(1, result.items.size)
                assertTrue(result.more)
                val track = result.items.single()
                assertEquals(123500, track.duration)
                val url = track.url(s, index.workspace, "audio")
                assertTrue(url.startsWith(s.origin + "/api/music/media?"))
                assertTrue(!url.contains("credential") && url.contains("42%26key%3Dvalue"))
                assertEquals(listOf(MusicLine(500, "同步")), s.musicLyrics(track, index.workspace))
                assertTrue(runCatching { s.musicTracks("../foo", "", 0) }.isFailure)
            }
            val requests = List(3) { api.takeRequest() }
            assertTrue(requests.all { it.getHeader("Authorization") == "Bearer tv-credential" })
            assertEquals("2", requests[1].requestUrl?.queryParameter("page"))
        } finally {
            api.shutdown()
        }
    }

    @Test
    fun shelfSeparatesAccountsAndKeepsNoPlaybackUrls() {
        val raw = JSONObject(page(uuid)).getJSONArray("items").getJSONObject(0)
            .put("stream", "https://example.invalid/song?secret=private")
        val song = requireNotNull(parseMusicTrack(raw))
        val origin = MusicOrigin(uuid, "站点", true, "3")
        val index = MusicIndex("board", listOf(origin), "television")
        val sample = MusicProfile(listOf(song), listOf(song), mapOf("晚上听" to listOf(song, song)))
        val encoded = sample.encode()
        assertFalse(encoded.contains("private"))
        assertFalse(encoded.contains("stream"))
        assertEquals(sample, MusicProfile.decode(encoded, index))
        assertEquals(MusicProfile(), MusicProfile.decode(encoded, index.copy(sources = emptyList())))
        assertEquals(MusicProfile(), MusicProfile.decode(encoded, index.copy(sources = listOf(origin.copy(revision = "4")))))
        assertEquals(MusicProfile(), MusicProfile.decode("{", index))
        assertNull(parseMusicTrack(raw.put("source", "../not-a-station")))
    }

    @Test
    fun receiveNeedsConfirmationAndSendingTheReceiptUsesTheCurrentWorkspace() {
        val api = MockWebServer()
        api.start()
        try {
            val s = server(api)
            val index = MusicIndex("scope-a", listOf(MusicOrigin(uuid, "站点", true)))
            val track = JSONObject(page(uuid)).getJSONArray("items").getJSONObject(0)
            val doc = JSONObject().put("track", track).put("receipt", "r1").put("position", 12.5)
            api.enqueue(MockResponse().setBody(doc.toString()))
            api.enqueue(MockResponse().setBody("""{"confirmed":true}"""))
            runBlocking {
                assertTrue(runCatching { s.receiveMusic("invalid", index) }.isFailure)
                assertEquals(0, api.requestCount)
                val transfer = s.receiveMusic("01abc 234df", index)
                assertEquals(12500L, transfer.position)
                assertEquals("01ABC234DF", transfer.code)
                assertEquals("山谷来信", transfer.track.title)
                assertEquals(1, api.requestCount)
                s.confirmMusic(transfer)
            }
            val requests = List(2) { api.takeRequest() }
            assertTrue(requests.all { it.method == "POST" && it.path == "/api/music/handoff" })
            assertTrue(requests.all { it.getHeader("Authorization") == "Bearer tv-credential" })
            assertTrue(requests.all { it.getHeader("X-Meridian-Workspace") == "scope-a" })
            assertEquals("receive", JSONObject(requests[0].body.readUtf8()).getString("action"))
            assertEquals("r1", JSONObject(requests[1].body.readUtf8()).getString("receipt"))
        } finally {
            api.shutdown()
        }
    }

    @Test
    fun lyricTimestampsAreSorted() {
        val text = "[offset:-250]\n[00:02][00:03.5]一\n[00:01.075]二"
        assertEquals(listOf(825L, 1750L, 3250L), lyricLines(text).map { it.ms })
        assertEquals(listOf(MusicLine(-1, "普通歌词")), lyricLines("普通歌词"))
    }

    @Test
    fun browseAndChangeStationWithoutStartingPlayback() {
        val api = MockWebServer()
        api.start()
        val s = server(api)
        val session = Session(s, ServerInfo("书房电脑", "scope-a", true, true, true, music = true), s)
        val deck = MusicDeck(rule.activity.application, session)
        val loader = ImageLoader.Builder(rule.activity).okHttpClient(s.client).build()
        api.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val value =
                        when (request.requestUrl!!.encodedPath) {
                            "/api/music/library" -> catalog
                            "/api/music/tracks" -> page("host")
                            "/api/music/sources/$uuid/tracks" -> page(uuid)
                            else -> return MockResponse().setResponseCode(404)
                        }
                    return MockResponse().setBody(value)
                }
            }
        try {
            rule.setContent { TvTheme { MusicScreen(deck, loader) {} } }
            rule.waitUntil(10000) {
                rule.onAllNodesWithText("山谷来信").fetchSemanticsNodes().isNotEmpty()
            }
            rule.onNodeWithText("山谷来信").assertIsDisplayed()
            rule.onNodeWithText("仅原站").assertDoesNotExist()
            rule.onNodeWithText("私有站点").assertDoesNotExist()
            rule.onNodeWithText("家庭音乐站").performClick()
            rule.waitUntil(10000) {
                api.requestCount >= 3 &&
                    rule.onAllNodesWithText("池野 · 家庭音乐站").fetchSemanticsNodes().isNotEmpty()
            }
            rule.onNodeWithText("选一首歌开始聆听").assertIsDisplayed()
            rule.runOnIdle {
                assertNull(deck.song)
                assertEquals(0, deck.queue.size)
                val view = rule.activity.window.decorView
                val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
                view.draw(Canvas(bitmap))
                val dir = File("build/tv-screens").apply { mkdirs() }
                File(dir, "music.png").outputStream().use {
                    bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
                }
            }
            rule.onNodeWithText("排队").performClick()
            rule.onNodeWithText("山谷来信").performClick()
            rule.onNodeWithText("收藏歌曲").assertIsDisplayed().performClick()
            rule.onNodeWithText("已收藏").assertIsDisplayed()
            rule.runOnIdle {
                assertFalse(deck.playing)
                assertTrue(deck.shelf.profile.recent.isEmpty())
                assertEquals(1, deck.queue.size)
                assertEquals(deck.queue, deck.shelf.profile.liked)
            }
            rule.onNodeWithText("队列").performClick()
            rule.onNodeWithText("存歌单").assertIsDisplayed().performClick()
            rule.onAllNodes(hasSetTextAction())[1].performTextInput("晚上听")
            rule.onNodeWithText("保存").performClick()
            rule.onNodeWithText("晚上听").assertIsDisplayed()
            rule.onNodeWithText("队列").performClick()
            rule.onNodeWithText("结束排队").performClick()
            rule.runOnIdle {
                assertEquals(deck.queue, deck.shelf.profile.lists["晚上听"])
                assertFalse(deck.playing)
                val view = rule.activity.window.decorView
                val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
                view.draw(Canvas(bitmap))
                val dir = File("build/tv-screens").apply { mkdirs() }
                File(dir, "music-player.png").outputStream().use {
                    bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
                }
            }
            rule.onNodeWithText("接力").performClick()
            rule.onNodeWithText("读取歌曲").assertIsDisplayed()
            rule.onNodeWithText("取消接收").performClick()
            rule.onNodeWithText("暗屏").performClick()
            rule.onNodeWithText("按任意键返回").assertIsDisplayed()
        } finally {
            deck.release()
            loader.shutdown()
            api.shutdown()
        }
    }
}
