@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.content.Context
import androidx.media3.datasource.DataSpec
import java.io.IOException
import java.util.concurrent.TimeUnit
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class LiveHostTest {
    private val host = MockWebServer()
    private val stream = MockWebServer()
    private val origin
        get() = "http://127.0.0.1:${host.port}"

    private val provider
        get() = "http://127.0.0.1:${stream.port}"

    private fun session(): Session {
        val api = Server.direct(origin, "device-credential")
        return Session(api, ServerInfo("书房", "server/root", true, false, true, liveTv = true), api)
    }

    private val catalog
        get() =
            """
        {"admin":true,"workspaceId":"test-space","ffmpeg":true,"settings":{"software":true,"timeshiftMinutes":30},
         "sources":[{"id":"source","url":"$provider/hidden-subscription"}],
         "channels":[{"id":"c1","name":"山海","group":"风光","number":21,"logo":"/api/live/logo/c1","tvgId":"abc",
         "lines":[{"id":"l1","name":"主机","url":"$provider/admin-secret","protocol":"udp"},
                  {"id":"l2","name":"高清","directUrl":"$provider/high.m3u8","protocol":"hls"},
                  {"id":"l3","name":"备用","directUrl":"$provider/backup.ts","protocol":"ts"}]},
         {"id":"c2","name":"窗口","number":22,"logo":"$provider/evil.png",
         "lines":[{"id":"l4","url":"$provider/private.ts","directUrl":"$origin/api/live/stream/x/index.m3u8?ticket=secret"}]}],
         "recordings":[{"id":"r1","channelId":"c1","title":"昨夜","start":100,"end":200,"status":"ready","error":""}]}
    """
                .trimIndent()

    @After
    fun close() {
        host.shutdown()
        stream.shutdown()
    }

    private fun MockWebServer.take(): RecordedRequest =
        requireNotNull(takeRequest(4, TimeUnit.SECONDS))

    private fun RecordedRequest.authorized(path: String) {
        assertEquals(path, this.path)
        assertEquals("Bearer device-credential", getHeader("Authorization"))
        if (method == "POST") assertEquals("test-space", getHeader("X-Meridian-Workspace"))
    }

    private fun RecordedRequest.anonymous() {
        assertNull(getHeader("Authorization"))
        assertNull(getHeader("X-Meridian-Workspace"))
        assertNull(getHeader("Cookie"))
        assertNull(getHeader("Referer"))
    }

    @Test
    fun capabilitiesAndCatalogExcludeAdminFieldsAndOnlyCacheExplicitDirectUrls() = runBlocking {
        val session = session()
        val api = session.server
        host.enqueue(MockResponse().setBody("{}"))
        host.enqueue(MockResponse().setBody("""{"serverId":"a","rootId":"b","liveTv":true}"""))
        assertTrue(api.info().liveTv)
        host.take().authorized("/api/system")
        host.take().authorized("/api/capabilities")
        host.enqueue(MockResponse().setBody(catalog))
        val index = session.liveCatalog()
        host.take().authorized("/api/live/catalog")
        assertEquals("/api/live/logo/c1", index.channels.first().logo)
        assertNull(index.channels.last().logo)
        assertNull(index.channels.first().lines[0].url)
        assertNull(index.channels.last().lines.single().url)
        val cache = requireNotNull(index.directSource(session))
        assertEquals(1, cache.channels.size)
        assertEquals(2, cache.channels.single().lines.size)
        assertNull(cache.channels.single().remoteId)
        assertNull(cache.channels.single().logo)
        assertEquals(
            listOf("$provider/high.m3u8", "$provider/backup.ts"),
            cache.channels.single().lines.map { it.url },
        )
        assertEquals(0, stream.requestCount)
        assertTrue(
            runCatching { session.copy(info = session.info.copy(liveTv = false)).liveCatalog() }
                .isFailure
        )
        assertEquals(3, host.requestCount)
    }

    @Test
    fun directFirstFallbackOrderAndCatchupNeverFallsBackToLive() = runBlocking {
        host.enqueue(MockResponse().setBody(catalog))
        val index = session().liveCatalog()
        val channel = index.channels.first()
        val request = LiveRequest(channel, preferredLiveLine(channel))
        val routes = request.routes(index)
        assertEquals(
            listOf(
                "direct",
                "direct",
                "auto",
                "auto",
                "auto",
                "remux",
                "audio",
                "hardware",
                "software",
            ),
            routes.map { it.mode },
        )
        assertEquals(listOf(1, 2, 1, 2, 0), routes.take(5).map { it.line })
        assertEquals(LiveRoute(0, "auto"), request.copy(selectedLine = 0).routes(index).first())
        assertEquals(listOf("direct", "direct"), request.routes(null).map { it.mode })
        assertTrue(
            request.copy(program = LiveProgram("过去", 100, 200, "", true)).routes(index).none {
                it.mode == "direct"
            }
        )
        assertTrue(request.copy(timeshift = true).routes(index).all { it.mode == "timeshift" })
        assertFalse(request.routes(index.copy(software = false)).any { it.mode == "software" })
        assertEquals(5, request.routes(index.copy(ffmpeg = false)).size)
        assertEquals(
            listOf(LiveRoute(0, "recording")),
            request.copy(recording = index.recordings.first()).routes(index),
        )
    }

    @Test
    fun authenticatedGuidePlayStopAndAnonymousScopedMedia() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        host.enqueue(MockResponse().setBody(catalog))
        val index = session().liveCatalog()
        host.take()
        host.enqueue(
            MockResponse()
                .setBody(
                    """{"programs":[{"title":"山海","start":100,"end":200,"catchup":true},{"start":90,"end":80}]}"""
                )
        )
        val program = index.guide("c1").single()
        host.take().authorized("/api/live/guide?channelId=c1")
        host.enqueue(
            MockResponse()
                .setBody(
                    """{"sessionId":"s1","path":"/api/live/stream/s1/index.m3u8?ticket=opaque","mode":"remux","format":"hls"}"""
                )
        )
        val playing =
            index.play(LiveRequest(index.channels[0], program = program), LiveRoute(0, "auto"))
        val post = host.take()
        post.authorized("/api/live/play")
        val body = JSONObject(post.body.readUtf8())
        assertEquals("c1", body.getString("channelId"))
        assertEquals("l1", body.getString("lineId"))
        assertEquals(100L, body.getLong("start"))
        assertEquals(200L, body.getLong("end"))
        assertFalse(playing.toString().contains("opaque"))
        host.enqueue(MockResponse().setBody("abc"))
        val data = liveDataSource(playing.gateway, PlaybackProbe(context)).createDataSource()
        try {
            assertEquals(3L, data.open(DataSpec.Builder().setUri(playing.url).build()))
        } finally {
            data.close()
        }
        val read = host.take()
        read.anonymous()
        assertEquals("/api/live/stream/s1/index.m3u8?ticket=opaque", read.path)
        host.enqueue(MockResponse().setResponseCode(200))
        val gateway = requireNotNull(playing.gateway)
        keepLiveWindow(liveHttpClient(gateway), gateway)
        val keep = host.take()
        keep.anonymous()
        assertEquals("HEAD", keep.method)
        assertEquals(read.path, keep.path)
        for (bad in
            listOf(
                "$provider/unsafe.ts",
                "file:///sdcard/x",
                "$origin/api/live/stream/s2/out.ts",
                "$origin/api/files/raw",
            )) {
            val source = liveDataSource(playing.gateway, PlaybackProbe(context)).createDataSource()
            try {
                assertTrue(
                    runCatching { source.open(DataSpec.Builder().setUri(bad).build()) }
                        .exceptionOrNull() is IOException
                )
            } finally {
                source.close()
            }
        }
        assertEquals(0, stream.requestCount)
        host.enqueue(MockResponse().setBody("{}"))
        index.stopLive(requireNotNull(playing.sessionId))
        val stop = host.take()
        stop.authorized("/api/live/stop")
        assertEquals("s1", JSONObject(stop.body.readUtf8()).getString("sessionId"))
    }

    @Test
    fun recordingPlaybackAndAdminControlsAreScoped() = runBlocking {
        host.enqueue(MockResponse().setBody(catalog))
        val index = session().liveCatalog()
        host.take()
        val channel = index.channels.first()
        val recording = index.recordings.first()
        val viewer = index.copy(admin = false)
        assertTrue(runCatching { viewer.schedule(channel, 0, "demo", 100, 200) }.isFailure)
        assertTrue(runCatching { viewer.stopRecording(recording) }.isFailure)
        host.enqueue(MockResponse().setBody("""{"id":"recording"}"""))
        index.schedule(channel, 1, "demo", 100, 200)
        host.take().authorized("/api/live/recordings")
        host.enqueue(MockResponse().setBody("{}"))
        index.stopRecording(recording.copy(status = "recording"))
        host.take().authorized("/api/live/recordings/r1/stop")
        host.enqueue(
            MockResponse()
                .setBody(
                    """{"sessionId":"archive","path":"/api/live/stream/archive/recording.mp4?ticket=t","mode":"recording","format":"mp4"}"""
                )
        )
        val play =
            viewer.play(LiveRequest(channel, recording = recording), LiveRoute(0, "recording"))
        assertEquals("mp4", play.protocol)
        val request = host.take()
        request.authorized("/api/live/play")
        val body = JSONObject(request.body.readUtf8())
        assertEquals("r1", body.getString("recordingId"))
        assertEquals(1, body.length())
    }

    @Test
    fun isolateSubscriptionRedirectsAndMediaHeaders() = runBlocking {
        stream.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/same/list.m3u"))
        stream.enqueue(MockResponse().setBody("演示,channel.ts"))
        val (text, base) = downloadLiveSource("$provider/subscription?secret=x")
        assertEquals(
            "$provider/same/channel.ts",
            parseLiveList(text, "s", base).single().lines.single().url,
        )
        stream.take().anonymous()
        stream.take().anonymous()
        stream.enqueue(
            MockResponse().setResponseCode(307).setHeader("Location", "$origin/forbidden")
        )
        assertTrue(runCatching { downloadLiveSource("$provider/start") }.isFailure)
        stream.take().anonymous()
        assertEquals(0, host.requestCount)
        val hostile =
            Request.Builder()
                .url("$provider/test")
                .header("Authorization", "Bearer secret")
                .header("Cookie", "cookie=secret")
                .header("X-Meridian-Workspace", "workspace")
                .header("Referer", "$origin/cookie")
                .build()
        stream.enqueue(MockResponse().setBody("media"))
        liveHttpClient().newCall(hostile).execute().close()
        stream.take().anonymous()
        stream.enqueue(
            MockResponse()
                .setResponseCode(302)
                .setHeader("Location", "http://user:pass@127.0.0.1:${stream.port}/private")
        )
        assertTrue(runCatching { downloadLiveSource("$provider/bad") }.isFailure)
        assertEquals(5, stream.requestCount)
    }

    @Test
    fun anUntrustedGatewayResponseIsStoppedWithoutFetchingIt() = runBlocking {
        host.enqueue(MockResponse().setBody(catalog))
        val index = session().liveCatalog()
        host.take()
        host.enqueue(
            MockResponse()
                .setBody(
                    """{"sessionId":"invalid","path":"$provider/foreign.m3u8","mode":"auto","format":"hls"}"""
                )
        )
        host.enqueue(MockResponse().setBody("{}"))
        assertTrue(
            runCatching { index.play(LiveRequest(index.channels.first()), LiveRoute(0, "auto")) }
                .isFailure
        )
        host.take().authorized("/api/live/play")
        host.take().authorized("/api/live/stop")
        assertEquals(0, stream.requestCount)
    }

    @Test
    fun scopedPathsRejectTraversalCrossOriginAndWrongSession() {
        for (path in
            listOf(
                "$provider/any",
                "//127.0.0.1/any",
                "/api/files/raw",
                "/api/live/stream/b/index.m3u8",
                "/api/live/stream/a/../b.ts",
                "/api/live/stream/a/%2e%2e/x",
                "/api/live/stream/a/x#fragment",
                "/api/live/stream/a/\\evil",
                "/api/live/recordings/r1/file.mp4",
            )) assertTrue(path, runCatching { liveMediaUrl(origin, "a", path, false) }.isFailure)
        assertEquals(
            origin.toHttpUrl().host,
            liveMediaUrl(origin, "a", "/api/live/stream/a/index.m3u8?ticket=t", false).host,
        )
    }

    @Test
    fun subscriptionRefreshKeepsFavoritesAndLastValidSnapshot() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        val store = LiveStore(context) { SecretKeySpec(ByteArray(32) { 9 }, "AES") }
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        val library = LiveLibrary(context, scope, Accounts(context), store)
        suspend fun edited() = withTimeout(5000) { while (library.editing) delay(10) }
        try {
            stream.enqueue(MockResponse().setBody("晨光,one.ts"))
            library.import(LiveImport.SUBSCRIPTION, "城市", "$provider/list")
            edited()
            val channel = library.channels.single()
            library.bookmark(channel.key)
            library.watched(channel)
            assertEquals("$provider/one.ts", channel.lines.single().url)
            stream.enqueue(MockResponse().setBody("晨光,updated.ts\n风景,two.ts"))
            library.refresh(library.sources.single())
            edited()
            assertEquals(2, library.channels.size)
            assertEquals("$provider/updated.ts", library.channels.first().lines.single().url)
            assertTrue(library.channels.first().key in library.favorites)
            assertEquals(listOf(channel.key), library.recent)
            val before = store.read()
            stream.enqueue(MockResponse().setResponseCode(503))
            library.refresh(library.sources.single())
            edited()
            assertTrue(library.note.contains("503"))
            assertEquals(before, store.read())
            assertEquals(before, library.sources)
            repeat(3) { stream.take().anonymous() }
            library.remove(library.sources.single())
            edited()
            assertTrue(store.read().isEmpty())
        } finally {
            scope.cancel()
            store.save(emptyList())
        }
    }

    @Test
    fun offlineCacheSurvivesConnectionLossButNotDisabledHostOrPermissionLoss() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        val key = SecretKeySpec(ByteArray(32) { 8 }, "AES")
        val store = LiveStore(context) { key }
        val accounts = Accounts(context)
        val accountPrefs = context.getSharedPreferences("tv.accounts", Context.MODE_PRIVATE)
        accountPrefs.edit().putString(origin, "opaque").putString("last", origin).commit()
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        try {
            val session = session()
            host.enqueue(MockResponse().setBody(catalog))
            val full = session.liveCatalog()
            val direct = requireNotNull(full.directSource(session))
            val manual = LiveSource("manual", "测试", parseLiveList("$provider/v.ts", "manual"))
            store.save(listOf(manual, direct))
            val library = LiveLibrary(context, scope, accounts, store)
            library.attach(null, false)
            withTimeout(5000) { while (library.busy) delay(20) }
            assertEquals(2, library.channels.size)
            assertEquals(2, library.channels.first().lines.size)
            assertTrue(library.channels.all { it.remoteId == null })
            library.detach()
            host.enqueue(MockResponse().setResponseCode(403))
            library.attach(session, false)
            withTimeout(5000) { while (library.busy) delay(20) }
            assertEquals("没有访问权限，请检查主机授权", library.note)
            assertEquals(1, library.channels.size)
            assertEquals("", library.warning)
            assertEquals(listOf(manual), store.read())
            library.detach()
            store.save(listOf(manual, direct))
            val old = LiveLibrary(context, scope, accounts, store)
            old.attach(session.copy(info = session.info.copy(liveTv = false)), false)
            withTimeout(5000) { while (old.note.isEmpty() || old.busy) delay(20) }
            assertEquals(listOf(manual), store.read())
        } finally {
            scope.cancel()
            store.save(emptyList())
            accountPrefs.edit().clear().commit()
        }
        Unit
    }
}
