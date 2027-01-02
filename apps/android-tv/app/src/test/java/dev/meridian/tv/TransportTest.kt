package dev.meridian.tv

import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.okhttp.OkHttpDataSource
import java.io.IOException
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class TransportTest {
    private val hub = MockWebServer()
    private val media = MockWebServer()

    private fun address(server: MockWebServer) = "http://127.0.0.1:" + server.port

    private fun body(content: String) =
        MockResponse().setHeader("Content-Type", "application/json").setBody(content)

    @After
    fun close() {
        hub.shutdown()
        media.shutdown()
    }

    @Test
    fun serverInvitationNeverBecomesATvCredential() {
        val host = "http://192.168.1.25:9100"
        val fragment = "a".repeat(32) + "." + "b".repeat(64)
        val invite = "$host/#meridian-join=$fragment"
        assertEquals(host to "", pairingTarget("", invite))
        assertEquals(host to "", pairingTarget(invite, "previous-token"))
        assertEquals(host to "", pairingTarget("192.168.1.26:9001", invite))
        assertEquals(host to "device", pairingTarget(host, " device "))
        assertTrue(runCatching { pairingTarget(host, fragment) }.isFailure)
        assertTrue(runCatching { pairingTarget(host, invite.replace("192.168.1.25", "8.8.8.8")) }.isFailure)
        assertTrue(runCatching { pairingTarget(host, invite + "oops") }.isFailure)
        assertTrue(runCatching { pairingTarget(host, "$host/#meridian-pair=" + "c".repeat(64)) }.isFailure)
    }

    @Test
    fun televisionPairAndPlayablePagination() = runBlocking {
        val origin = address(hub)
        hub.enqueue(body("""{"code":"035003","secret":"opaque","expiresIn":300}"""))
        hub.enqueue(body("""{"status":"pending"}""").setResponseCode(202))
        hub.enqueue(body("""{"token":"device"}"""))
        val start = Transport.pair(origin, "request", "name", "电视")
        assertEquals("035003", start.getString("code"))
        val poll = suspend { Transport.pair(origin, "poll", "secret", start.getString("secret")) }
        assertEquals("pending", poll().getString("status"))
        val server = Server.direct(origin, poll().getString("token"))
        hub.enqueue(
            body(
                """{"items":[{"id":3,"title":"山海","durationSecs":120,"localFiles":[
            {"fileRel":"山海/一.mkv","exists":true,"size":301,"modifiedAt":90},
            {"fileRel":"山海/二.mp4","exists":true,"size":201,"modifiedAt":99}]}],
            "total":2,"totalIsExact":false,"scan":{"running":true}}"""
            )
        )
        val page = server.library(0)
        assertEquals(2, page.entries.size)
        assertEquals(1, page.next)
        assertTrue(page.scanning)
        assertEquals("301:90", page.entries[0].version)
        repeat(3) { assertNull(hub.takeRequest().getHeader("Authorization")) }
        val read = hub.takeRequest()
        assertEquals("Bearer device", read.getHeader("Authorization"))
        assertEquals("true", read.requestUrl!!.queryParameter("playableOnly"))
    }

    @Test
    fun rangeSubtitleAndHandoffRenewal() = runBlocking {
        val home = Server.direct(address(hub), "device")
        val other = address(media)
        val peer = Peer("书房", "家庭", "987", other)
        fun grant(value: String) = body("""{"origin":"$other","token":"mg1.987.$value"}""")
        hub.enqueue(grant("old"))
        hub.enqueue(grant("renewed"))
        val target = home.connect(peer)
        media.enqueue(MockResponse().setResponseCode(401))
        media.enqueue(body("""{"size":10,"modifiedAt":50,"subtitles":["电影/一.srt"]}"""))
        val (film, subs) = target.inspect(Media("电影/一 + #.mp4", "一", "video"))
        assertEquals("10:50", film.version)
        val item = playlistItem(Playback(film, subs, 0, false), target)
        assertEquals(1, item.localConfiguration!!.subtitleConfigurations.size)
        assertFalse(item.localConfiguration!!.uri.toString().contains("device"))
        media.enqueue(
            MockResponse()
                .setResponseCode(206)
                .setHeader("Content-Range", "bytes 4-6/10")
                .setBody("abc")
        )
        val source = OkHttpDataSource.Factory(target.client).createDataSource()
        val spec =
            DataSpec.Builder()
                .setUri(item.localConfiguration!!.uri)
                .setPosition(4)
                .setLength(3)
                .build()
        try {
            assertEquals(3L, source.open(spec))
            val data = ByteArray(3)
            assertEquals(3, source.read(data, 0, 3))
            assertEquals("abc", String(data))
        } finally {
            source.close()
        }
        repeat(2) { assertEquals("Bearer device", hub.takeRequest().getHeader("Authorization")) }
        assertEquals("Bearer mg1.987.old", media.takeRequest().getHeader("Authorization"))
        assertEquals("Bearer mg1.987.renewed", media.takeRequest().getHeader("Authorization"))
        val raw = media.takeRequest()
        assertEquals("Bearer mg1.987.renewed", raw.getHeader("Authorization"))
        assertEquals("bytes=4-6", raw.getHeader("Range"))
        assertEquals(film.path, raw.requestUrl!!.queryParameter("path"))
    }

    @Test
    fun credentialsStayOnOneOrigin() {
        val server = Server.direct(address(hub), "device")
        val request = Transport.request(Transport.url(address(media), "/api/system"))
        assertThrows(IOException::class.java) { server.client.newCall(request).execute().close() }
        assertEquals(0, media.requestCount)
    }

    @Test
    fun privateLocalHistoryHasIndependentFavorites() {
        val db = WatchStore(RuntimeEnvironment.getApplication())
        val file = Media("a", "片名", "video", 300, 40, 260_000)
        db.put("a", file, 32_000)
        db.put("a", file, favorite = true)
        assertEquals(32_000L, db.records("a")["a"]!!.position)
        assertTrue(db.records("b").isEmpty())
        db.clear("a")
        assertTrue(db.records("a")["a"]!!.favorite)
        assertEquals(0L, db.records("a")["a"]!!.seen)
        db.close()
    }
}
