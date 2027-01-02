package dev.meridian.tv

import android.os.Looper
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

private fun queueMedia(
    path: String,
    title: String = path.substringAfterLast('/'),
    kind: String = "video",
) = Media(path, title, kind, 10, 20)

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PlaybackQueueTest {
    private val servers = mutableListOf<MockWebServer>()

    private fun server(dispatcher: Dispatcher? = null): Pair<Server, MockWebServer> {
        val api = MockWebServer()
        if (dispatcher != null) api.dispatcher = dispatcher
        api.start()
        servers += api
        return Server.direct("127.0.0.1:${api.port}", "tv-token") to api
    }

    private fun json(value: String) =
        MockResponse().setHeader("Content-Type", "application/json").setBody(value)

    private fun entry(path: String, kind: String, size: Long = 10) =
        """{"path":"$path","name":"${path.substringAfterLast('/')}","isDir":false,"kind":"$kind","size":$size,"modifiedAt":7}"""

    @After
    fun finish() {
        servers.forEach { it.shutdown() }
    }

    @Test
    fun parentPathsAndQueueBoundariesCoverRootsAndPages() {
        assertEquals("", playbackParent("clip.mp4"))
        assertEquals("dir/sub", playbackParent("dir/sub/clip.mp4"))
        assertEquals("@root/r1", playbackParent("@root/r1/clip.mp4"))
        assertEquals("@root/r1/sub", playbackParent("@root/r1/sub/clip.mp4"))
        assertEquals("/", playbackParent("/clip.mp4"))
        assertEquals("C:/", playbackParent("C:/clip.mp4"))

        val page = List(60) { queueMedia("dir/v$it.mp4") }
        val middle =
            PlaybackQueueState(
                kind = PlaybackQueueKind.VIDEO,
                parent = "dir",
                items = page,
                offset = 120,
                total = 300,
            )
        assertEquals(PlaybackQueueMove.Select(page[29], 29), middle.move(page[28].path, 1))
        assertEquals(PlaybackQueueMove.Load(1, 180, 60), middle.move(page.last().path, 1))
        assertEquals(PlaybackQueueMove.Load(-1, 60, 60), middle.move(page.first().path, -1))
        assertEquals(PlaybackQueueMove.None, middle.move("dir/missing.mp4", 1))

        val tail =
            PlaybackQueueState(
                kind = PlaybackQueueKind.VIDEO,
                parent = "dir",
                items = listOf(queueMedia("dir/last.mp4")),
                offset = 60,
                total = 61,
            )
        assertEquals(PlaybackQueueMove.None, tail.move("dir/last.mp4", 1))
        assertEquals(PlaybackQueueMove.Load(-1, 0, 60), tail.move("dir/last.mp4", -1))

        val previous =
            PlaybackQueuePage("dir", List(60) { queueMedia("dir/p$it.mp4") }, 60, 300)
        assertEquals(59, previous.resolveAgainst(-1, middle) ?: -1)
        assertNull(previous.resolveAgainst(1, middle))
        val overlapping =
            PlaybackQueuePage("dir", List(60) { queueMedia("dir/v$it.mp4") }, 180, 300)
        assertNull(overlapping.resolveAgainst(1, middle))
    }

    @Test
    fun folderPageUsesPreviewIndexAndRejectsMixedOrIncompletePages() {
        val around = "lib/ep61.mp4"
        val parsed =
            parsePlaybackQueuePage(
                JSONObject(
                    """{"path":"lib","matched":61,"previewIndex":60,"entries":[
                {"path":"$around","name":"ep61.mp4","isDir":false,"kind":"video","size":12,"modifiedAt":8}
                ]}"""
                ),
                "lib",
                PlaybackQueueKind.VIDEO,
                around = around,
                offset = 0,
                limit = 60,
            )
        assertEquals(60, parsed.offset)
        assertEquals(61, parsed.total)
        assertEquals(60, parsed.previewIndex)
        assertEquals(around, parsed.items.single().path)
        assertEquals("video", parsed.items.single().kind)

        val empty =
            parsePlaybackQueuePage(
                JSONObject("""{"path":"empty","matched":0,"entries":[]}"""),
                "empty",
                PlaybackQueueKind.AUDIO,
            )
        assertTrue(empty.items.isEmpty())

        val fullEntries =
            List(60) { entry("lib/p$it.mp4", "video") }.joinToString(",")
        val full =
            parsePlaybackQueuePage(
                JSONObject("""{"path":"lib","matched":121,"entries":[$fullEntries]}"""),
                "lib",
                PlaybackQueueKind.VIDEO,
                offset = 60,
                limit = 60,
            )
        assertEquals(60, full.offset)
        assertEquals(121, full.total)
        assertEquals(60, full.items.size)
        assertEquals(120, full.nextOffset ?: -1)

        fun rejected(
            path: String,
            kind: PlaybackQueueKind,
            around: String?,
            body: String,
            offset: Int = 0,
            limit: Int = 60,
        ) =
            assertThrows(QueueResponseException::class.java) {
                parsePlaybackQueuePage(JSONObject(body), path, kind, around, offset, limit)
            }

        rejected(
            "lib",
            PlaybackQueueKind.AUDIO,
            null,
            """{"path":"lib","matched":2,"entries":[
            ${entry("lib/a.mp3", "audio")},${entry("lib/b.mp4", "video")}]}""",
        )
        rejected(
            "lib",
            PlaybackQueueKind.VIDEO,
            around,
            """{"path":"lib","matched":2,"previewIndex":0,"entries":[
            ${entry("lib/other.mp4", "video")},${entry(around, "video")}]}""",
        )
        rejected(
            "lib",
            PlaybackQueueKind.VIDEO,
            around,
            """{"path":"lib","matched":1,"entries":[${entry(around, "video")}]}""",
        )
        rejected(
            "lib",
            PlaybackQueueKind.VIDEO,
            around,
            """{"path":"lib","matched":1,"previewIndex":1,"entries":[${entry(around, "video")}]}""",
        )
        rejected(
            "lib",
            PlaybackQueueKind.VIDEO,
            null,
            """{"path":"lib","matched":1,"entries":[${entry("lib/empty.mp4", "video", 0)}]}""",
        )
        rejected(
            "other",
            PlaybackQueueKind.VIDEO,
            null,
            """{"path":"lib","matched":0,"entries":[]}""",
        )
        rejected(
            "lib",
            PlaybackQueueKind.VIDEO,
            null,
            """{"path":"lib","matched":121,"entries":[${entry("lib/only.mp4", "video")}]}""",
            offset = 60,
        )
        rejected(
            "lib",
            PlaybackQueueKind.VIDEO,
            null,
            """{"path":"lib","matched":1,"previewIndex":0,"entries":[${entry("lib/a.mp4", "video")}]}""",
        )
        rejected(
            "lib",
            PlaybackQueueKind.VIDEO,
            null,
            """{"path":"lib","matched":1,"entries":[]}""",
            offset = 2,
        )
        rejected(
            "lib",
            PlaybackQueueKind.VIDEO,
            null,
            """{"path":"lib","matched":0,"entries":[]}""",
            offset = -1,
        )

        val boundary = Int.MAX_VALUE - 8
        val eight = List(8) { entry("many/a$it.mp4", "video") }.joinToString(",")
        val boundaryPage =
            parsePlaybackQueuePage(
                JSONObject("""{"path":"many","matched":2147483647,"entries":[$eight]}"""),
                "many",
                PlaybackQueueKind.VIDEO,
                offset = boundary,
                limit = 60,
            )
        assertEquals(boundary, boundaryPage.offset)
        assertEquals(8, boundaryPage.items.size)
        assertNull(boundaryPage.nextOffset)
        val nine =
            (List(8) { entry("many/a$it.mp4", "video") } + entry("many/a8.mp4", "video"))
                .joinToString(",")
        rejected(
            "many",
            PlaybackQueueKind.VIDEO,
            null,
            """{"path":"many","matched":2147483647,"entries":[$nine]}""",
            offset = boundary,
        )
    }

    @Test
    fun networkFolderRequestsKindAroundOffsetAndLimit() = runBlocking {
        val (server, api) = server()
        val parent = "@root/r1/sub"
        val first = "$parent/a.mp3"
        api.enqueue(
            json(
                """{"path":"$parent","matched":61,"previewIndex":60,"entries":[
                ${entry(first, "audio")}]}"""
            )
        )
        api.enqueue(
            json(
                """{"path":"$parent","matched":61,"entries":[
                ${entry("$parent/b.mp3", "audio")}]}"""
            )
        )
        api.enqueue(json("""{"path":"","matched":0,"entries":[]}"""))
        api.enqueue(MockResponse().setResponseCode(404))

        val anchored = server.mediaFolder(parent, PlaybackQueueKind.AUDIO, first, 0, 60)
        assertEquals(60, anchored.offset)
        assertEquals(61, anchored.total)
        val anchoredRequest = api.takeRequest()
        assertEquals("/api/media/folder", anchoredRequest.requestUrl!!.encodedPath)
        assertEquals("Bearer tv-token", anchoredRequest.getHeader("Authorization"))
        assertEquals(parent, anchoredRequest.requestUrl!!.queryParameter("path"))
        assertEquals("audio", anchoredRequest.requestUrl!!.queryParameter("kind"))
        assertEquals(first, anchoredRequest.requestUrl!!.queryParameter("around"))
        assertEquals("0", anchoredRequest.requestUrl!!.queryParameter("offset"))
        assertEquals("60", anchoredRequest.requestUrl!!.queryParameter("limit"))

        val next = server.mediaFolder(parent, PlaybackQueueKind.AUDIO, offset = 60, limit = 60)
        assertEquals(60, next.offset)
        val nextRequest = api.takeRequest()
        assertNull(nextRequest.requestUrl!!.queryParameter("around"))
        assertEquals("60", nextRequest.requestUrl!!.queryParameter("offset"))
        assertEquals("audio", nextRequest.requestUrl!!.queryParameter("kind"))

        val root = server.mediaFolder("", PlaybackQueueKind.VIDEO)
        assertTrue(root.items.isEmpty())
        val rootRequest = api.takeRequest()
        assertEquals("", rootRequest.requestUrl!!.queryParameter("path"))
        assertEquals("video", rootRequest.requestUrl!!.queryParameter("kind"))
        assertEquals("0", rootRequest.requestUrl!!.queryParameter("offset"))
        assertEquals("60", rootRequest.requestUrl!!.queryParameter("limit"))

        val missing =
            runCatching { server.mediaFolder("", PlaybackQueueKind.AUDIO) }.exceptionOrNull()
        assertTrue(missing is HttpFailure)
        assertEquals(404, (missing as HttpFailure).status)
    }

    @Test
    fun seekTapsAreTenSecondsAndHeldKeysAccelerateWithClamp() {
        val seek = SeekHoldController()
        val start = seek.onKey(1, 1_000L, 0, 20_000L, 90_000L)!!
        assertEquals(10_000L, start.deltaMs)
        assertEquals(30_000L, start.targetMs)
        assertEquals(0, start.level)

        assertNull(seek.onKey(1, 1_300L, 1, 20_000L, 90_000L))
        val steady = seek.onKey(1, 1_400L, 2, 20_000L, 90_000L)!!
        assertEquals(10_000L, steady.deltaMs)
        assertEquals(40_000L, steady.targetMs)
        val faster = seek.onKey(1, 3_000L, 4, 20_000L, 90_000L)!!
        assertEquals(40_000L, faster.deltaMs)
        assertEquals(80_000L, faster.targetMs)
        val clamped = seek.onKey(1, 5_500L, 7, 20_000L, 90_000L)!!
        assertEquals(80_000L, clamped.deltaMs)
        assertEquals(90_000L, clamped.targetMs)
        assertEquals(3, clamped.level)
        assertTrue(seekFeedback(clamped).contains("1:30"))

        seek.reset()
        val back = seek.onKey(-1, 7_000L, 0, 5_000L, 90_000L)!!
        assertEquals(-10_000L, back.deltaMs)
        assertEquals(0L, back.targetMs)
        assertTrue(seekFeedback(back).startsWith("快退 10 秒"))
        assertEquals(11_000L, seekTarget(1_000L, 10_000L, 0L))
    }

    @Test
    fun modelFallsBackWithoutMixingTypesAndKeepsSinglePlayback() {
        val api = MockWebServer()
        api.start()
        servers += api
        val files =
            """{"entries":[
            {"name":"a.mp4","path":"dir/a.mp4","isDir":false,"kind":"video","size":10,"modifiedAt":1},
            {"name":"b.mp4","path":"dir/b.mp4","isDir":false,"kind":"video","size":10,"modifiedAt":1},
            {"name":"empty.mp4","path":"dir/empty.mp4","isDir":false,"kind":"video","size":0,"modifiedAt":1},
            {"name":"c.mp3","path":"dir/c.mp3","isDir":false,"kind":"audio","size":10,"modifiedAt":1}
            ],"matched":4}"""
        api.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.requestUrl!!.encodedPath
                    return when {
                        path == "/api/files" &&
                            request.requestUrl!!.queryParameter("path") == "dir" ->
                            json(files)
                        path == "/api/files" -> json("""{"entries":[],"matched":0}""")
                        path == "/api/media/folder" -> MockResponse().setResponseCode(404)
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
        val model = TvModel(RuntimeEnvironment.getApplication())
        val server = Server.direct("127.0.0.1:${api.port}", "tv-token")
        val session = Session(server, ServerInfo("书房", "queue-fallback", false, false, false), server)
        runBlocking { model.enter(session) }
        model.folder("dir")
        waitFor { !model.busy && model.location.path == "dir" && model.page.entries.size == 4 }
        val first = model.page.entries.first()
        model.anchor(first.path)
        model.open(first)
        waitFor {
            !model.busy &&
                model.playing?.media?.path == first.path &&
                !model.playbackQueue.loading
        }
        assertEquals(listOf("dir/a.mp4", "dir/b.mp4"), model.playbackQueue.items.map { it.path })
        assertTrue(model.playbackQueue.fallback)
        assertTrue(model.playbackQueue.error.contains("不支持"))
        assertEquals("", model.error)
        assertEquals(first.path, model.playing?.media?.path)
        assertTrue(model.playbackQueue.autoAdvance)
        model.toggleAutoAdvance()
        assertFalse(model.playbackQueue.autoAdvance)
        model.toggleAutoAdvance()
        assertTrue(model.requestQueueStep(first.path, 1))
        assertNotNull(model.queueTarget)
        model.cancelQueueAdvance()
        assertNull(model.queueTarget)
        assertTrue(model.requestQueueStep(first.path, 1))
        assertEquals("dir/b.mp4", model.takeQueueTarget()?.path)

        model.open(model.page.entries[1])
        waitFor {
            !model.busy &&
                model.playing?.media?.path == "dir/b.mp4" &&
                !model.playbackQueue.loading
        }
        assertTrue(model.back())
        assertNull(model.playing)
        assertEquals(first.path, model.focusPath)
    }

    @Test
    fun fallbackDoesNotBorrowLibraryOrdering() {
        val api = MockWebServer()
        api.start()
        servers += api
        val library =
            """{"items":[
            {"id":1,"title":"乙","localFiles":[{"fileName":"b.mp4","fileRel":"dir/b.mp4","exists":true,"size":10,"modifiedAt":1}]},
            {"id":2,"title":"甲","localFiles":[{"fileName":"a.mp4","fileRel":"dir/a.mp4","exists":true,"size":10,"modifiedAt":1}]}
            ],"total":2}"""
        api.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse =
                    when (request.requestUrl!!.encodedPath) {
                        "/api/library" -> json(library)
                        "/api/media/folder" -> MockResponse().setResponseCode(404)
                        else -> MockResponse().setResponseCode(404)
                    }
            }
        val model = TvModel(RuntimeEnvironment.getApplication())
        val server = Server.direct("127.0.0.1:${api.port}", "tv-token")
        val session = Session(server, ServerInfo("书房", "queue-library", true, false, false), server)
        runBlocking { model.enter(session) }
        waitFor { !model.busy && model.page.entries.size == 2 }
        assertEquals(listOf("dir/b.mp4", "dir/a.mp4"), model.page.entries.map { it.path })
        val current = model.page.entries.last()
        model.open(current)
        waitFor {
            !model.busy &&
                model.playing?.media?.path == current.path &&
                !model.playbackQueue.loading
        }
        assertEquals(listOf(current.path), model.playbackQueue.items.map { it.path })
        assertTrue(model.playbackQueue.fallback)
        assertTrue(model.playbackQueue.error.isNotEmpty())
    }

    @Test
    fun activeQueueKeepsCurrentPageUntilTargetOpens() {
        val api = MockWebServer()
        api.start()
        servers += api
        val currentPath = "dir/v59.mp4"
        val targetPath = "dir/v60.mp4"
        val firstPage = List(60) { entry("dir/v$it.mp4", "video") }.joinToString(",")
        val targetFailures = AtomicInteger()
        api.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val url = request.requestUrl!!
                    return when (url.encodedPath) {
                        "/api/files" ->
                            json(
                                if (url.queryParameter("path") == "dir")
                                    """{"entries":[${entry(currentPath, "video")}],"matched":1}"""
                                else """{"entries":[],"matched":0}"""
                            )
                        "/api/capabilities" ->
                            json("""{"serverId":"server","rootId":"root"}""")
                        "/api/media/info" ->
                            if (
                                url.queryParameter("path") == targetPath &&
                                    targetFailures.getAndIncrement() == 0
                            )
                                MockResponse().setResponseCode(500)
                            else
                                json(
                                    """{"size":10,"modifiedAt":20,"subtitles":[]}"""
                                )
                        "/api/media/folder" -> {
                            val around = url.queryParameter("around")
                            when {
                                around == currentPath ->
                                    json(
                                        """{"path":"dir","matched":61,"previewIndex":59,"entries":[$firstPage]}"""
                                    )
                                around == targetPath ->
                                    json(
                                        """{"path":"dir","matched":61,"previewIndex":60,"entries":[${entry(targetPath, "video")}]}"""
                                    )
                                url.queryParameter("offset") == "60" ->
                                    json(
                                        """{"path":"dir","matched":61,"entries":[${entry(targetPath, "video")}]}"""
                                    )
                                else -> MockResponse().setResponseCode(404)
                            }
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
        val model = TvModel(RuntimeEnvironment.getApplication())
        val server = Server.direct("127.0.0.1:${api.port}", "tv-token")
        val session =
            Session(server, ServerInfo("书房", "server/root", false, false, true), server)
        runBlocking { model.enter(session) }
        model.folder("dir")
        waitFor { !model.busy && model.page.entries.map { it.path } == listOf(currentPath) }
        model.open(model.page.entries.single())
        waitFor {
            !model.busy &&
                model.playing?.media?.path == currentPath &&
                !model.playbackQueue.loading
        }
        assertEquals(60, model.playbackQueue.items.size)
        assertEquals(59, model.playbackQueue.globalIndex(currentPath) ?: -1)

        assertTrue(model.requestQueueStep(currentPath, 1))
        waitFor {
            !model.playbackQueue.loading &&
                model.queueTarget?.path == targetPath
        }
        assertEquals(currentPath, model.playing?.media?.path)
        assertEquals(0, model.playbackQueue.offset)
        assertEquals(60, model.playbackQueue.items.size)
        model.cancelQueueAdvance()
        assertNull(model.queueTarget)
        assertEquals(currentPath, model.playing?.media?.path)
        assertEquals(0, model.playbackQueue.offset)
        assertEquals(60, model.playbackQueue.items.size)

        assertTrue(model.requestQueueStep(currentPath, 1))
        waitFor { model.queueTarget?.path == targetPath && !model.playbackQueue.loading }
        val target = model.takeQueueTarget()!!
        model.open(target)
        waitFor { !model.busy && model.error.isNotEmpty() }
        assertEquals(currentPath, model.playing?.media?.path)
        assertEquals(0, model.playbackQueue.offset)
        assertEquals(60, model.playbackQueue.items.size)
        assertTrue(model.canQueueStep(currentPath, 1))

        model.open(target)
        waitFor {
            !model.busy &&
                model.playing?.media?.path == targetPath &&
                !model.playbackQueue.loading
        }
        assertEquals(60, model.playbackQueue.offset)
        assertEquals(listOf(targetPath), model.playbackQueue.items.map { it.path })
        assertEquals(60, model.playbackQueue.globalIndex(targetPath) ?: -1)
    }

    @Test
    fun rapidSwitchDropsLateQueueResponse() {
        val api = MockWebServer()
        api.start()
        servers += api
        val seenFirst = CountDownLatch(1)
        val releaseFirst = CountDownLatch(1)
        val page =
            """{"entries":[
            {"name":"a.mp4","path":"dir/a.mp4","isDir":false,"kind":"video","size":10,"modifiedAt":1},
            {"name":"b.mp4","path":"dir/b.mp4","isDir":false,"kind":"video","size":10,"modifiedAt":1}
            ],"matched":2}"""
        api.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val url = request.requestUrl!!
                    return when (url.encodedPath) {
                        "/api/files" ->
                            if (url.queryParameter("path") == "dir") json(page)
                            else json("""{"entries":[],"matched":0}""")
                        "/api/media/folder" -> {
                            val around = url.queryParameter("around").orEmpty()
                            if (around.endsWith("/a.mp4")) {
                                seenFirst.countDown()
                                releaseFirst.await(5, TimeUnit.SECONDS)
                                json(
                                    """{"path":"dir","matched":2,"previewIndex":0,"entries":[
                                    ${entry("dir/a.mp4", "video")},${entry("dir/b.mp4", "video")}]}"""
                                )
                            } else {
                                json(
                                    """{"path":"dir","matched":2,"previewIndex":1,"entries":[
                                    ${entry("dir/a.mp4", "video")},${entry("dir/b.mp4", "video")}]}"""
                                )
                            }
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
        val model = TvModel(RuntimeEnvironment.getApplication())
        val server = Server.direct("127.0.0.1:${api.port}", "tv-token")
        val session = Session(server, ServerInfo("书房", "queue-race", false, false, false), server)
        runBlocking { model.enter(session) }
        model.folder("dir")
        waitFor { !model.busy && model.page.entries.size == 2 }
        val first = model.page.entries[0]
        val second = model.page.entries[1]
        model.open(first)
        waitFor { seenFirst.count == 0L }

        model.open(second)
        waitFor {
            !model.busy &&
                model.playing?.media?.path == second.path &&
                !model.playbackQueue.loading
        }
        releaseFirst.countDown()
        repeat(6) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(20)
        }
        assertEquals(second.path, model.playing?.media?.path)
        assertEquals(1, model.playbackQueue.globalIndex(second.path) ?: -1)
        assertEquals(listOf("dir/a.mp4", "dir/b.mp4"), model.playbackQueue.items.map { it.path })
        assertNull(model.queueTarget)
    }

    private fun waitFor(timeoutMs: Long = 6_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            if (runCatching(condition).getOrDefault(false)) return
            Thread.sleep(10)
        }
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue("condition not reached in ${timeoutMs}ms", condition())
    }
}
