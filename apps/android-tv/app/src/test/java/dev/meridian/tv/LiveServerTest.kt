package dev.meridian.tv

import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.okhttp.OkHttpDataSource
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Request
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Opt in from the Rust tv_roundtrip harness. The address is an ephemeral loopback listener and no
 * real pairing, video or pre-existing token is used.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class LiveServerTest {
    private suspend fun pair(origin: String, name: String): Server {
        val request = Transport.pair(origin, "request", "name", name)
        assertTrue(request.getString("code").matches(Regex("[0-9]{6}")))
        val token =
            withTimeout(12_000) {
                var token = ""
                while (token.isEmpty()) {
                    delay(550)
                    token =
                        Transport.pair(origin, "poll", "secret", request.getString("secret"))
                            .optString("token")
                }
                token
            }
        return Server.direct(origin, token)
    }

    @Test
    fun pairBrowseAndSeek() {
        val origin = System.getenv("MERIDIAN_TV_FIXTURE").orEmpty()
        assumeTrue(Regex("http://127[.]0[.]0[.]1:[0-9]+").matches(origin))
        runBlocking {
            val hub = pair(origin, "TV roundtrip")
            val hubInfo = hub.info()
            assertTrue(hubInfo.groups)
            val host = hub.connect(hub.peers().single())
            val info = host.info()
            assertTrue(info.library)
            if (hubInfo.liveTv) {
                checkLive(Session(hub, hubInfo, hub))
                checkLive(Session(host, info, hub))
            }
            assertNotEquals(hubInfo.namespace, info.namespace)
            val file = host.files("", 0).entries.single { it.kind == "video" }
            val movie = host.library(0).entries.single()
            assertEquals(file.path, movie.path)
            checkPlayback(host, movie, file)

            val tv = pair(origin, "TV directories")
            val restricted = tv.info()
            assertFalse(restricted.library)
            assertFalse(restricted.groups)
            assertFalse(restricted.liveTv)
            val folder = tv.files("", 0).entries.single()
            assertEquals("folder", folder.kind)
            assertTrue(folder.path.startsWith("@root/"))
            val scoped = tv.files(folder.path, 0).entries.single { it.kind == "video" }
            val hit = tv.files("", 0, "星空").entries.single { it.kind == "video" }
            assertEquals(scoped.path, hit.path)
            checkPlayback(tv, hit, scoped)
        }
    }

    private suspend fun checkLive(session: Session) {
        val provider = session.liveCatalog()
        assertFalse(provider.admin)
        val channel = provider.channels.single()
        assertEquals("合成直播", channel.name)
        assertNull(channel.lines.single().url)
        val stream = provider.play(LiveRequest(channel), LiveRoute(0, "auto"))
        assertEquals("proxy", stream.mode)
        val gateway = requireNotNull(stream.gateway)
        val client = liveHttpClient(gateway)
        val request = Request.Builder().url(gateway).build()
        try {
            val text = client.newCall(request).execute().use {
                assertEquals(200, it.code)
                requireNotNull(it.body).string()
            }
            assertTrue(text.startsWith("#EXTM3U"))
            assertFalse(text.contains("private="))
            val segment = text.lineSequence().first { it.endsWith(".ts") }
            val target = requireNotNull(gateway.resolve(segment))
            client.newCall(request.newBuilder().url(target).build()).execute().use {
                assertEquals(200, it.code)
                val bytes = requireNotNull(it.body).bytes()
                assertTrue(bytes.size > 188)
                assertEquals(0x47, bytes[0].toInt())
                assertEquals(0x47, bytes[188].toInt())
            }
        } finally {
            provider.stopLive(requireNotNull(stream.sessionId))
        }
        withTimeout(10_000) {
            while (client.newCall(request).execute().use { it.code } != 404) delay(100)
        }
    }

    private suspend fun checkPlayback(host: Server, movie: Media, file: Media) {
        val (checked, subs) = host.inspect(movie)
        assertEquals(file.version, checked.version)
        assertEquals(1, subs.size)
        val parent = playbackParent(file.path)
        val videoQueue =
            host.mediaFolder(parent, PlaybackQueueKind.VIDEO, around = file.path)
        assertEquals(1, videoQueue.total)
        assertEquals(0, videoQueue.offset)
        assertEquals(0, videoQueue.previewIndex)
        assertEquals(listOf(file.path), videoQueue.items.map { it.path })
        val audioQueue = host.mediaFolder(parent, PlaybackQueueKind.AUDIO)
        assertTrue(audioQueue.items.isEmpty())
        assertEquals(0, audioQueue.total)
        val item = playlistItem(Playback(checked, subs, 0, false), host)
        val source = OkHttpDataSource.Factory(host.client).createDataSource()
        for (offset in listOf(4L, checked.bytes - 32, 128L)) {
            val spec =
                DataSpec.Builder()
                    .setUri(item.localConfiguration!!.uri)
                    .setPosition(offset)
                    .setLength(16)
                    .build()
            val data = ByteArray(16)
            try {
                assertEquals(16L, source.open(spec))
                assertEquals(206, source.responseCode)
                assertEquals(16, source.read(data, 0, 16))
                if (offset == 4L) assertEquals("ftyp", String(data, 0, 4))
            } finally {
                source.close()
            }
        }
    }
}
