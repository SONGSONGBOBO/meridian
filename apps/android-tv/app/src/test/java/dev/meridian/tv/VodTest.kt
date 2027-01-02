@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.okhttp.OkHttpDataSource
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class VodTest {
    private val id = "a".repeat(32)
    private val key = "1".repeat(32)

    private fun session(origin: String): Session {
        val api = Server.direct(origin, "paired-secret")
        return Session(api, ServerInfo("test", "space", true, false, true, vod = true), api)
    }

    private val directory =
        """{"workspaceId":"qa-1","sources":[{"name":"电影","id":"$id","version":"$key","kind":"inline","enabled":true}]}"""
    private val b =
        VodBook(
            id,
            "山河",
            "",
            listOf(
                VodEpisode("1", listOf("A"), 0),
                VodEpisode("2", emptyList(), 0),
                VodEpisode("3", listOf("B", "C"), 1),
                VodEpisode("4", listOf("D"), 0),
            ),
            null,
            null,
        )

    @Test
    fun noCrossGapOrClipAutoNext() {
        val first = VodRequest(b, 0, 0, 0L)
        assertNull(first.adjacent(1, true, false))
        assertNull(first.copy(index = 2).adjacent(-1, false, false))
        assertNull(first.copy(index = 2).adjacent(1, true, true))
        assertNull(first.copy(index = 2, autoNext = false).adjacent(1, true, false))
        assertEquals(3, first.copy(index = 2).adjacent(1, true, false)?.index)
        assertEquals(1, first.copy(index = 3).adjacent(-1, false, false)?.line)
        val saved =
            VodSaved(
                "test",
                "山河",
                "",
                "",
                true,
                true,
                emptyList(),
                emptySet(),
                2,
                6500,
                10000,
                false,
            )
        assertEquals(6500L, b.copy(saved = saved).position(2))
        assertEquals(3, b.copy(saved = saved.copy(finished = true)).start())
        assertEquals(0, b.copy(saved = saved.copy(index = 0, finished = true)).start())
    }

    @Test
    fun mediaPathsNeverCarryDeviceHeaders() {
        MockWebServer().use { host ->
            host.start()
            val base = "http://127.0.0.1:${host.port}"
            host.enqueue(MockResponse().setBody(directory))
            val client = runBlocking { VodGateway.connect(session(base)) }
            val g =
                VodGrant(
                    "$base/api/vod/stream/$key/0.m3u8".toHttpUrl(),
                    key,
                    0,
                    false,
                    emptyList(),
                    0,
                    "HLS",
                )
            val player = client.streamClient(g)
            val auth = host.takeRequest(2, TimeUnit.SECONDS)!!
            assertEquals("Bearer paired-secret", auth.getHeader("Authorization"))
            val valid = "$base/api/vod/stream/$key/4.ts"
            host.enqueue(MockResponse().setBody("ts"))
            fun read(url: String) =
                player
                    .newCall(
                        Request.Builder()
                            .url(url)
                            .header("Authorization", "Bearer test")
                            .header("Cookie", "unexpected")
                            .header("X-Meridian-Token", "test")
                            .header("X-Meridian-Workspace", "qa-1")
                            .build()
                    )
                    .execute()
                    .use { it.code }
            assertEquals(200, read(valid))
            val sent = host.takeRequest(2, TimeUnit.SECONDS)!!
            for (h in
                listOf(
                    "Authorization",
                    "Cookie",
                    "X-Meridian-Token",
                    "X-Meridian-Workspace",
                )) assertNull(sent.getHeader(h))
            for (url in
                listOf(
                    "$valid?token=bad",
                    valid.replace(key, id),
                    "$base/api/system",
                    valid.replace("127.0.0.1", "localhost"),
                    "$valid/extra",
                    "$valid#fragment",
                )) {
                assertThrows(IOException::class.java) { read(url) }
            }
            assertEquals(2, host.requestCount)
            host.enqueue(
                MockResponse()
                    .setBody(
                        """{"ticket":"$key","line":0,"format":"mp4","url":"https://invalid.example.org/app.mp4"}"""
                    )
            )
            assertTrue(runCatching { runBlocking { client.play(b, 0, 0, 0) } }.isFailure)
            assertEquals(
                "qa-1",
                host.takeRequest(2, TimeUnit.SECONDS)!!.getHeader("X-Meridian-Workspace"),
            )
        }
    }

    @Test
    fun editionsAreNeverJoinedImplicitly() {
        val source = VodSource(id, key, "影库", "cms")
        val a =
            VodHit(
                "山河",
                "2026",
                "国语",
                "",
                "",
                "剧",
                source,
                id,
                0,
                "a".repeat(64),
                10,
                true,
                false,
                false,
                3,
            )
        val c = a.copy(source = source.copy(id = "2".repeat(32)))
        assertTrue(a.compatible(c))
        assertFalse(a.compatible(a))
        assertFalse(a.compatible(c.copy(year = "2025")))
        assertFalse(a.compatible(c.copy(numbered = false)))
        assertFalse(a.compatible(c.copy(total = 3)))
        assertTrue(a.compatible(c.copy(pending = true, total = 0, numbered = false)))
    }

    // Real Rust instance, only when launched by scripts/vod/devices.mjs.
    @Test
    fun pairedServerRoundtrip() {
        val origin = System.getenv("MERIDIAN_VOD_FIXTURE").orEmpty()
        Assume.assumeTrue(Regex("http://127[.]0[.]0[.]1:[0-9]+").matches(origin))
        runBlocking {
            val server = Server.direct(origin, requireNotNull(System.getenv("MERIDIAN_VOD_TV_KEY")))
            val info = server.info()
            assertTrue(info.vod)
            val host = VodGateway.connect(Session(server, info, server))
            val source = host.sources.single()
            assertEquals("两个终端", source.name)
            assertTrue(host.shelf().isEmpty())
            val results = host.search(source, "海风", 1)
            val book = host.open(results.hits)
            assertEquals(4, book.episodes.size)
            assertFalse(book.episodes[1].playable)
            assertEquals(2, book.episodes[2].labels.size)
            val film = host.play(book, 2, 0, 0)
            assertEquals(1, film.line)
            assertEquals("MP4", film.engine)
            val data = OkHttpDataSource.Factory(host.streamClient(film)).createDataSource()
            try {
                for (pos in listOf(4L, 900L, 1800L)) {
                    val spec =
                        DataSpec.Builder()
                            .setUri(film.url.toString())
                            .setPosition(pos)
                            .setLength(16)
                            .build()
                    assertEquals(16L, data.open(spec))
                    assertEquals(206, data.responseCode)
                    val bytes = ByteArray(16)
                    assertEquals(16, data.read(bytes, 0, bytes.size))
                    if (pos == 4L) assertEquals("ftyp", String(bytes, 0, 4))
                    data.close()
                }
            } finally {
                data.close()
                host.stop(film)
            }
            val hls = host.play(book, 3, 0, 0)
            try {
                val client = host.streamClient(hls)
                val playlist =
                    client.newCall(Request.Builder().url(hls.url).build()).execute().use {
                        requireNotNull(it.body).string()
                    }
                assertTrue(playlist.startsWith("#EXTM3U"))
                assertFalse(playlist.contains("://"))
                val path = playlist.lineSequence().first { it.endsWith(".ts") }
                client
                    .newCall(Request.Builder().url(requireNotNull(hls.url.resolve(path))).build())
                    .execute()
                    .use {
                        assertEquals(200, it.code)
                        assertEquals(0x47, requireNotNull(it.body).byteStream().read())
                    }
            } finally {
                host.stop(hls)
            }
            host.mark(book, "follow", true, 2)
            host.mark(book, "watched", true, 2)
            host.progress(book, 3, 5200, 10000, false)
            val record =
                withTimeout(4000) {
                    var entry = host.shelf().single()
                    while (entry.index != 3) {
                        delay(60)
                        entry = host.shelf().single()
                    }
                    entry
                }
            assertTrue(record.following)
            assertFalse(record.favorite)
            assertEquals(setOf(3), record.watched)
            assertEquals(5200L, host.revisit(record.uid).position(3))
            assertEquals(1, host.check(record.uid).watched.size)
        }
    }
}
