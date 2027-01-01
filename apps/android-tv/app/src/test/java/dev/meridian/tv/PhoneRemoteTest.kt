package dev.meridian.tv

import android.os.Looper
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.security.MessageDigest
import java.util.Base64
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@LooperMode(LooperMode.Mode.PAUSED)
class PhoneRemoteTest {
    private val loopback = InetAddress.getByName("127.0.0.1") as Inet4Address
    private val commands = mutableListOf<Pair<String, String>>()
    private val session = RemoteSession { action, value ->
        assertSame(Looper.getMainLooper(), Looper.myLooper())
        commands.add(action to value)
    }
    private lateinit var url: URI

    @Before
    fun start() {
        val page =
            RuntimeEnvironment.getApplication().assets.open("remote.html").bufferedReader().use {
                it.readText()
            }
        url = URI(session.start(loopback, page) { it == loopback })
    }

    @After fun stop() = session.close()

    private fun socket() =
        Socket().apply {
            connect(InetSocketAddress(loopback, url.port), 1500)
            soTimeout = 2500
        }

    private fun exchange(request: String) =
        socket().use {
            it.getOutputStream().write(request.toByteArray())
            it.getInputStream().bufferedReader().readText()
        }

    private fun post(
        action: String,
        value: String = "",
        host: String = url.authority,
        origin: String? = "http://${url.authority}",
        token: String? = url.fragment,
        extra: String = "",
        count: String = value.toByteArray().size.toString(),
    ): Int {
        val request = buildString {
            append("POST /$action HTTP/1.1\r\nHost: $host\r\n")
            if (origin != null) append("Origin: $origin\r\n")
            if (token != null) append("Authorization: Bearer $token\r\n")
            append("Content-Type: text/plain;charset=UTF-8\r\n")
            append("Content-Length: $count\r\n$extra\r\n$value")
        }
        return exchange(request).substringAfter(' ').substringBefore(' ').toInt()
    }

    @Test
    fun qrContainsOnlyEphemeralFragmentAndPageContainsNoSecrets() {
        assertEquals("http", url.scheme)
        assertEquals("127.0.0.1", url.host)
        assertTrue(url.port > 0)
        assertEquals("/", url.path)
        assertNull(url.query)
        assertTrue(url.fragment.matches(Regex("[A-Za-z0-9_-]{43}")))
        val reply = exchange("GET / HTTP/1.1\r\nHost: ${url.authority}\r\n\r\n")
        assertTrue(reply.startsWith("HTTP/1.1 200 OK"))
        assertFalse(reply.contains(url.fragment))
        assertFalse(reply.contains("Access-Control-Allow-Origin"))
        assertTrue(reply.contains("Cache-Control: no-store"))
        assertTrue(reply.contains("frame-ancestors 'none'"))
        assertTrue(reply.contains("history.replaceState"))
        val script =
            reply.substringAfter("<script>").substringBefore("</script>").replace("\r\n", "\n")
        val hash =
            Base64.getEncoder()
                .encodeToString(MessageDigest.getInstance("SHA-256").digest(script.toByteArray()))
        assertTrue(reply.contains("script-src 'sha256-$hash'"))
        assertEquals(204, post("ping"))
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(commands.isEmpty())
    }

    @Test
    fun rejectsCrossSiteRequestsRebindingAndUnauthenticatedAccess() {
        assertEquals(403, post("play", token = null))
        assertEquals(403, post("play", token = "wrong"))
        assertEquals(403, post("play", origin = null))
        assertEquals(403, post("play", origin = "null"))
        assertEquals(403, post("play", origin = "https://example.org"))
        assertEquals(403, post("play", host = "example.org:${url.port}"))
        assertEquals(403, post("play", extra = "Sec-Fetch-Site: cross-site\r\n"))
        assertEquals(400, post("play", extra = "ORIGIN: http://${url.authority}\r\n"))
        assertEquals(400, post("play", extra = "Authorization: Bearer second\r\n"))
        val options = exchange("OPTIONS /play HTTP/1.1\r\nHost: ${url.authority}\r\n\r\n")
        assertFalse(options.contains("Access-Control-Allow-"))
        assertTrue(options.startsWith("HTTP/1.1 403"))
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(commands.isEmpty())
    }

    @Test
    fun acceptsOnlyBoundedCommandsAndRunsThemOnMain() {
        val inputs =
            listOf(
                "open" to "山海之间",
                "open" to "BV1xx411c7mD",
                "move" to "-240,240",
                "scroll" to "720",
                "click" to "",
                "back" to "",
                "play" to "",
                "reload" to "",
            )
        for ((action, value) in inputs) assertEquals(204, post(action, value))
        assertTrue(commands.isEmpty())
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(inputs, commands)
    }

    @Test
    fun rejectsMalformedFramingOutOfBoundsActionsAndUnsafeLinks() {
        assertEquals(400, post("play", count = "4097"))
        assertEquals(400, post("play", count = "-1"))
        assertEquals(400, post("play", extra = "cOntent-length: 0\r\n"))
        assertEquals(400, post("play", extra = "Transfer-Encoding: chunked\r\n"))
        assertEquals(400, post("play", extra = " Bad: folded\r\n"))
        assertEquals(400, post("move", "241,0"))
        assertEquals(400, post("move", "1,2,3"))
        assertEquals(400, post("move", "1,NaN"))
        assertEquals(400, post("scroll", "-721"))
        assertEquals(400, post("click", "1"))
        assertEquals(400, post("open", "https://example.org/"))
        assertEquals(400, post("open", "javascript:alert(1)"))
        assertEquals(400, post("open", "x\nfoo"))
        assertEquals(400, post("open", "x".repeat(1025)))
        assertEquals(400, post("open?token=bad", "山海"))
        assertEquals(400, post("screen"))
        assertEquals(400, post("js", "1+2"))
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(commands.isEmpty())
    }

    @Test
    fun closeCancelsPendingCallbacksAndInterruptsPartialReads() {
        assertEquals(204, post("click"))
        socket().use {
            it.getOutputStream().write("POST /move HTTP/1.1\r\n".toByteArray())
            session.close()
            session.close()
            try {
                assertEquals(-1, it.getInputStream().read())
            } catch (e: java.net.SocketException) {
                // TCP may reset a socket with unread bytes.
            }
        }
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(commands.isEmpty())
        assertThrows(IOException::class.java) { socket().close() }
        assertThrows(IllegalStateException::class.java) { session.start(loopback, "") { true } }
    }

    @Test
    fun pendingQueueIsBoundedAndOnlySamePrivateSubnetIsEligible() {
        repeat(12) { assertEquals(204, post("move", "1,1")) }
        assertEquals(429, post("click"))
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(12, commands.size)
        val tv = InetAddress.getByName("192.168.2.40") as Inet4Address
        fun accepts(ip: String, prefix: Int = 24) =
            sameRemoteLan(tv, prefix, InetAddress.getByName(ip))
        assertTrue(accepts("192.168.2.41"))
        assertTrue(accepts("192.168.3.41", 23))
        assertFalse(accepts("192.168.3.41"))
        assertFalse(accepts("192.168.2.40"))
        assertFalse(accepts("192.168.2.0"))
        assertFalse(accepts("192.168.2.255"))
        assertFalse(accepts("192.168.2.41", 0))
        assertFalse(accepts("10.0.0.1"))
        assertFalse(accepts("127.0.0.1"))
        assertFalse(accepts("203.0.113.1"))
        assertFalse(accepts("::1"))
    }
}
