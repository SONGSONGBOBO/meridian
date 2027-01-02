package dev.meridian.tv

import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.ViewModelProvider
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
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
class SyncScreenTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val host = MockWebServer()
    private val paths = CopyOnWriteArrayList<String>()
    private val pushed = CopyOnWriteArrayList<JSONObject>()
    private val indexRequests = CopyOnWriteArrayList<JSONObject>()
    private val indexedPaths = CopyOnWriteArrayList<String>()
    private val source = "f".repeat(32)
    private val uid = "b".repeat(64)
    private val vodMeta =
        """{"uid":"$uid","title":"海上奇遇","favorite":true,"following":false,
        "watched":[1],"newEpisodes":[2],"position":{"index":0,"seconds":50,"duration":100,"finished":false}}"""
    private val song = "6a3e9e77-2f23-4d7d-b008-637ad34d217e"
    private val film = Media("电视/山海.mp4", "山海", "video", 11, 120, 90000)
    private val second = Media("电视/落日.mp4", "落日", "video", 12, 121, 90000)
    private val initial =
        listOf(
            """{"kind":"playback","key":"${film.videoKey()}","value":{"seconds":18.5,"duration":90},"revision":1,"updatedAt":4101}""",
            """{"kind":"favorite","key":"${second.videoKey()}","value":{"media":"video"},"revision":2,"updatedAt":4102}""",
            """{"kind":"episode","key":"${vodKeyFor(uid)}","value":{"index":0,"seconds":4,"duration":100,"finished":false},"revision":3,"updatedAt":4103}""",
            """{"kind":"favorite","key":"${syncHash("live\nchannel")}","value":{"media":"live"},"revision":4,"updatedAt":4104}""",
        )
    private val directory =
        """{"groups":[{"id":"family","name":"家人","host":"客厅电脑","entries":[
        {"id":"one","kind":"live","name":"动画频道","peer":"missing","owner":"外出电脑","available":true,
         "localId":"live-remote","alternates":[{"peer":null,"owner":"客厅电脑","localId":"allowed"}]},
        {"id":"two","kind":"vod","name":"电影之夜","peer":null,"owner":"客厅电脑","available":true,"localId":"$source"},
        {"id":"three","kind":"music","name":"精选歌曲","peer":null,"owner":"客厅电脑","available":true,"localId":"$song"},
        {"id":"four","kind":"book","name":"家庭书架","peer":null,"owner":"客厅电脑","available":true},
        {"id":"five","kind":"playlist","name":"旅行歌单","peer":null,"owner":"客厅电脑","available":true}
    ]}]}"""
    private val api by lazy { Server.direct("127.0.0.1:${host.port}", "tv") }
    private val connection by lazy {
        Session(
            api,
            ServerInfo("客厅电脑", "s/root", true, true, true, true, true, true, "active"),
            api,
        )
    }

    private fun reply(text: String) =
        MockResponse().setHeader("Content-Type", "application/json").setBody(text)

    private fun setup(): TvModel {
        host.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.requestUrl!!.encodedPath
                    paths.add(path)
                    if (request.getHeader("X-Meridian-Personal") != null) indexedPaths.add(path)
                    if (request.getHeader("Authorization") != "Bearer tv")
                        return MockResponse().setResponseCode(401)
                    return when (path) {
                        "/api/library" ->
                            if (request.requestUrl?.queryParameter("offset") == "1")
                                reply(
                                    """{"total":2,"items":[{"title":"落日","durationSecs":90,"localFiles":[
                        {"fileRel":"电视/落日.mp4","fileName":"落日.mp4","size":12,"modifiedAt":121,"exists":true}]}]}"""
                                )
                            else
                                reply(
                                    """{"total":2,"items":[{"title":"山海","durationSecs":90,"localFiles":[
                        {"fileRel":"电视/山海.mp4","fileName":"山海.mp4","size":11,"modifiedAt":120,"exists":true}]}]}"""
                                )
                        "/api/system" ->
                            reply("""{"workspaceId":"active","shareRootName":"客厅电脑"}""")
                        "/api/capabilities" ->
                            reply(
                                """{"rootId":"root","serverId":"s","liveTv":true,"vod":true,"music":true}"""
                            )
                        "/api/share-groups" -> reply("""{"groups":[]}""")
                        "/api/sync/directory" -> reply(directory)
                        "/api/sync/directory/family/five" ->
                            reply(
                                """{"id":"five","name":"旅行歌单",
                        "kind":"playlist","revision":2,"lines":["山间小路","海阔天空","https://invalid/secret"]}"""
                            )
                        "/api/live/catalog" ->
                            reply(
                                """{"workspaceId":"active","channels":[
                        {"id":"channel","name":"海洋台","number":3,"lines":[{"id":"a","sourceId":"allowed"}]},
                        {"id":"foreign","name":"其他频道","lines":[{"id":"b","sourceId":"unrelated"}]}]}"""
                            )
                        "/api/live/guide" -> reply("""{"programs":[]}""")
                        "/api/music/library" ->
                            reply(
                                """{"workspaceId":"active","sources":[
                        {"id":"$song","name":"家中音乐","enabled":true,"shared":true}]}"""
                            )
                        "/api/music/sources/$song/tracks" ->
                            reply(
                                """{"items":[
                        {"source":"$song","id":"one","title":"海岸","playable":true,"version":"v1"}]}"""
                            )
                        "/api/vod/sources" ->
                            reply(
                                """{"workspaceId":"active","sources":[
                        {"id":"$source","version":"$source","name":"精选片源","enabled":true},
                        {"id":"${"a".repeat(32)}","version":"$source","name":"其他片源","enabled":true}]}"""
                            )
                        "/api/vod/shelf" -> reply("""{"items":[$vodMeta]}""")
                        "/api/vod/search" ->
                            reply(
                                """{"batch":"$source","version":"$source","page":1,"sourceId":"$source",
                        "hits":[{"title":"海上奇遇","index":0,"uid":"$uid","total":1,"available":1}]}"""
                            )
                        "/api/vod/open",
                        "/api/vod/revisit" ->
                            reply(
                                """{"id":"$source","title":"海上奇遇","uid":"$uid","saved":$vodMeta,
                        "episodes":[{"title":"第一集","number":1,"lines":1,"labels":["高清"]}]}"""
                            )
                        "/api/vod/mark" -> {
                            if (
                                request.getHeader("X-Meridian-Personal") != "bound" ||
                                    request.getHeader("X-Meridian-Workspace") != "active"
                            )
                                return MockResponse().setResponseCode(403)
                            val command = JSONObject(request.body.readUtf8())
                            indexRequests.add(command)
                            val meta = JSONObject(vodMeta)
                            if (command.getBoolean("value")) meta.put("newEpisodes", JSONArray())
                            reply(JSONObject().put("item", meta).toString())
                        }
                        "/api/sync/me" ->
                            reply(
                                """{"name":"小梅","bindingId":"bound","spaceId":"space","profileId":"p","revision":4}"""
                            )
                        "/api/sync/me/pull" -> {
                            val after = JSONObject(request.body.readUtf8()).getLong("after")
                            val entries = if (after == 0L) initial.joinToString(",") else ""
                            reply(
                                """{"items":[$entries],"cursor":${4 + pushed.size},"more":false}"""
                            )
                        }
                        "/api/sync/me/push" -> {
                            val edits = JSONObject(request.body.readUtf8()).getJSONArray("changes")
                            val applied = JSONArray()
                            for (i in 0 until edits.length()) {
                                val item = edits.getJSONObject(i)
                                pushed.add(item)
                                applied.put(
                                    item
                                        .put("revision", 4 + pushed.size)
                                        .put("updatedAt", 5000 + pushed.size)
                                )
                            }
                            reply("""{"applied":$applied,"conflicts":[]}""")
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
        host.start()
        val vm = ViewModelProvider(rule.activity)[TvModel::class.java]
        runBlocking { vm.enter(connection) }
        rule.setContent {
            TvTheme {
                BackHandler { vm.back() }
                Meridian(vm)
            }
        }
        rule.waitForIdle()
        return vm
    }

    @After fun cleanup() = host.shutdown()

    private fun capture(name: String) {
        rule.mainClock.advanceTimeBy(300)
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

    private fun waitFor(condition: () -> Boolean) {
        rule.waitUntil(12000) {
            // ViewModel timers (including coalesced writes) run on Android's main looper.
            shadowOf(Looper.getMainLooper()).idleFor(20, java.util.concurrent.TimeUnit.MILLISECONDS)
            condition()
        }
        rule.waitForIdle()
    }

    private fun shown(label: String) {
        waitFor { rule.onAllNodesWithText(label).fetchSemanticsNodes().isNotEmpty() }
        rule.onAllNodesWithText(label)[0].assertIsDisplayed()
    }

    private fun key(key: Key) {
        rule.onRoot().performKeyInput { pressKey(key) }
        rule.waitForIdle()
    }

    private fun back() {
        rule.runOnIdle { rule.activity.onBackPressedDispatcher.onBackPressed() }
        rule.waitForIdle()
    }

    @Test
    fun remoteCanChooseBackupAndReturnToTheSameSourceAndGroup() {
        val vm = setup()
        key(Key.DirectionUp)
        repeat(10) {
            if (rule.onAllNodes(isFocused() and hasText("共享组")).fetchSemanticsNodes().isEmpty())
                key(Key.DirectionRight)
        }
        rule.onNodeWithText("共享组").assertIsFocused().assertIsDisplayed()
        key(Key.DirectionCenter)
        shown("家人")
        rule.onNodeWithText("家人").assertIsFocused()
        key(Key.DirectionCenter)
        rule.onNodeWithText("动画频道").assertIsFocused()
        capture("shared-sources")
        key(Key.DirectionCenter)
        rule.onNodeWithText("外出电脑").assertIsFocused()
        key(Key.DirectionCenter)
        waitFor { !vm.busy && vm.error.isNotBlank() }
        assertFalse(paths.contains("/api/share-groups/launch"))
        back()
        rule.onNodeWithText("外出电脑").assertIsFocused()
        key(Key.DirectionDown)
        rule.onNodeWithText("客厅电脑").assertIsFocused()
        key(Key.DirectionCenter)
        shown("海洋台")
        rule.onNodeWithText("其他频道").assertDoesNotExist()
        rule.onNodeWithText("频道来源").assertDoesNotExist()
        assertSame(connection, vm.session)
        assertEquals("allowed", (vm.visit as SharedVisit.Live).source)
        back()
        rule.onNodeWithText("客厅电脑").assertIsFocused()
        back()
        rule.onNodeWithText("动画频道").assertIsFocused()
        back()
        rule.onNodeWithText("家人").assertIsFocused()
        back()
        shown("播放")
        assertNull(vm.visit)
        assertFalse(paths.any { it.startsWith("/api/sync/me") })
    }

    @Test
    fun sourceScopedVodAndMusicOpenTheRealLists() {
        val vm = setup()
        rule.onNodeWithText("共享组").performClick()
        shown("家人")
        key(Key.DirectionCenter)
        key(Key.DirectionDown)
        rule.onNodeWithText("电影之夜").assertIsFocused()
        key(Key.DirectionCenter)
        shown("海上奇遇")
        rule.onNodeWithText("其他片源").assertDoesNotExist()
        waitFor { !vm.busy }
        back()
        rule.onNodeWithText("电影之夜").assertIsFocused()
        key(Key.DirectionDown)
        rule.onNodeWithText("精选歌曲").assertIsFocused()
        key(Key.DirectionCenter)
        shown("海岸")
        assertTrue(paths.contains("/api/music/sources/$song/tracks"))
        assertFalse(paths.contains("/api/music/tracks"))
        back()
        rule.onNodeWithText("精选歌曲").assertIsFocused()
        key(Key.DirectionDown)
        rule.onNodeWithText("家庭书架").assertIsFocused()
        key(Key.DirectionCenter)
        assertNull(vm.visit)
        assertSame(connection, vm.session)
        rule.onNodeWithText("电视暂不支持", substring = true).assertExists()
        key(Key.DirectionDown)
        rule.onNodeWithText("旅行歌单").assertIsFocused()
        key(Key.DirectionCenter)
        shown("山间小路")
        rule.onNodeWithText("此项无法显示").assertIsDisplayed()
        rule.onNodeWithText("secret", substring = true).assertDoesNotExist()
        key(Key.DirectionDown)
        rule.onNodeWithText("山间小路").assertIsFocused()
        back()
        rule.onNodeWithText("旅行歌单").assertIsFocused()
        assertTrue(indexedPaths.isEmpty())
    }

    @Test
    fun nameConfirmationThenMatchingShowsOnlyAuthorizedMediaWithoutMigratingLocalHistory() {
        val vm = setup()
        rule.runOnIdle { vm.bookmark(film) }
        assertTrue(vm.records.getValue(film.path).favorite)
        rule.onNodeWithContentDescription("服务器").performClick()
        shown("个人同步")
        rule.onNodeWithText("个人同步").performClick()
        rule.onNodeWithText("核对绑定姓名").assertIsFocused()
        assertFalse(paths.any { it.startsWith("/api/sync/me") })
        key(Key.DirectionCenter)
        shown("小梅")
        rule.onNodeWithText("取消").assertIsFocused()
        capture("personal-confirm")
        assertFalse(paths.contains("/api/sync/me/pull"))
        key(Key.DirectionRight)
        rule.onNodeWithText("确认姓名并启用").assertIsFocused()
        key(Key.DirectionCenter)
        waitFor { vm.personal.active && !vm.personal.busy }
        assertEquals(1, vm.records.size)
        assertFalse(vm.records.getValue(film.path).favorite)
        assertEquals(18500L, vm.records.getValue(film.path).position)
        assertTrue(pushed.isEmpty())
        back()
        rule.onNodeWithText("收藏").performClick()
        shown("继续匹配")
        rule.onNodeWithText("落日").assertDoesNotExist()
        rule.onNodeWithText("继续匹配").performClick()
        shown("落日")
        assertTrue(vm.records.getValue(second.path).favorite)
        assertTrue(pushed.isEmpty())
        rule.onNodeWithText("首页").performClick()
        shown("继续播放")
        rule.onNodeWithContentDescription("加入收藏").performClick()
        waitFor { pushed.any { it.getString("kind") == "favorite" } }
        assertEquals(film.videoKey(), pushed.single().getString("key"))
        rule.onNodeWithText("在线影视").performClick()
        shown("海上奇遇")
        rule.onNodeWithText("海上奇遇").performClick()
        shown("继续 · 0:04")
        rule.onNodeWithText("已收藏").assertDoesNotExist()
        rule.onNodeWithText("标为已看").assertExists()
        rule.onNodeWithText("追剧").performClick()
        shown("追剧中")
        waitFor { indexRequests.isNotEmpty() && pushed.any { it.getString("kind") == "follow" } }
        val index = indexRequests.single()
        assertEquals(setOf("id", "action", "value"), index.keys().asSequence().toSet())
        assertEquals("index", index.getString("action"))
        assertTrue(index.getBoolean("value"))
        rule.onNodeWithText("标为已看").performClick()
        shown("标为未看")
        waitFor { pushed.any { it.getString("kind") == "watched" } }
        assertEquals(1, indexRequests.size)
        assertEquals(listOf("/api/vod/shelf", "/api/vod/mark"), indexedPaths.toList())
        back()
        rule.onNodeWithText("追剧", substring = true).performClick()
        waitFor { indexedPaths.count { it == "/api/vod/shelf" } == 2 }
        shown("新增 1 集")
        shown("海上奇遇")
        rule.onNodeWithText("海上奇遇").performClick()
        shown("标为未看")
        rule.onNodeWithText("已收藏").assertDoesNotExist()
        rule.onNodeWithText("继续 · 0:50").assertDoesNotExist()
        assertEquals("/api/vod/revisit", indexedPaths.last())
        back()
        waitFor { indexedPaths.count { it == "/api/vod/shelf" } == 3 }
        shown("海上奇遇")
        back()
        back()
        rule.onNodeWithText("直播").performClick()
        shown("海洋台")
        assertTrue(vm.live.channels.first().key in vm.live.favorites)
        rule.onNodeWithText("取消收藏").performClick()
        waitFor { pushed.any { it.getString("key") == syncHash("live\nchannel") } }
        val removed = pushed.first { it.getString("key") == syncHash("live\nchannel") }
        assertTrue(removed.isNull("value"))
        assertEquals(4L, removed.getLong("base"))
        back()
        rule.runOnIdle { vm.personal.stop() }
        assertTrue(vm.records.getValue(film.path).favorite)
        assertEquals(0L, vm.records.getValue(film.path).position)
    }
}
