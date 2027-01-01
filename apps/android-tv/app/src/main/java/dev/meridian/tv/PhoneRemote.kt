package dev.meridian.tv

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import java.io.Closeable
import java.io.DataInputStream
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** One instance per explicit TV opt-in. Never log or persist the returned QR address. */
internal class PhoneRemote(context: Context, onCommand: (String, String) -> Unit) : Closeable {
    private val app = context.applicationContext
    private val connectivity = app.getSystemService(ConnectivityManager::class.java)
    private val session = RemoteSession(onCommand)
    private var monitor: ConnectivityManager.NetworkCallback? = null
    val closed
        get() = session.closed

    suspend fun start(): String {
        try {
            return withContext(Dispatchers.IO) {
                val unavailable = "请将电视连接到局域网 Wi-Fi 或网线"
                val network = requireNotNull(connectivity.activeNetwork) { unavailable }
                require(connectivity.getNetworkCapabilities(network).isLan()) { unavailable }
                val link =
                    requireNotNull(
                        connectivity.getLinkProperties(network)?.linkAddresses?.firstOrNull {
                            it.address is Inet4Address &&
                                it.address.isSiteLocalAddress &&
                                it.prefixLength in 8..30
                        }
                    ) {
                        unavailable
                    }
                val address = link.address as Inet4Address
                val page = app.assets.open("remote.html").bufferedReader().use { it.readText() }
                val url =
                    session.start(address, page) { sameRemoteLan(address, link.prefixLength, it) }

                // Do not silently transfer an existing pairing to another Wi-Fi network.
                val callback =
                    object : ConnectivityManager.NetworkCallback() {
                        override fun onAvailable(current: Network) {
                            if (network != current) close()
                        }

                        override fun onLost(lost: Network) {
                            if (lost == network) close()
                        }

                        override fun onCapabilitiesChanged(
                            current: Network,
                            capabilities: NetworkCapabilities,
                        ) {
                            if (current == network && !capabilities.isLan()) close()
                        }

                        override fun onLinkPropertiesChanged(
                            current: Network,
                            properties: LinkProperties,
                        ) {
                            if (
                                current == network &&
                                    properties.linkAddresses.none {
                                        it.address == address &&
                                            it.prefixLength == link.prefixLength
                                    }
                            )
                                close()
                        }
                    }
                synchronized(this@PhoneRemote) {
                    check(!session.closed)
                    connectivity.registerDefaultNetworkCallback(callback)
                    monitor = callback
                }
                url
            }
        } catch (e: Exception) {
            // Includes cancellation on the return trip from Dispatchers.IO.
            close()
            throw e
        }
    }

    override fun close() {
        session.close()
        val callback = synchronized(this) { monitor.also { monitor = null } }
        if (callback != null) runCatching { connectivity.unregisterNetworkCallback(callback) }
    }

    private fun NetworkCapabilities?.isLan() =
        this != null &&
            !hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
            !hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) &&
            (hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))
}

internal fun sameRemoteLan(local: Inet4Address, prefix: Int, peer: InetAddress): Boolean {
    if (
        !local.isSiteLocalAddress ||
            peer !is Inet4Address ||
            !peer.isSiteLocalAddress ||
            prefix !in 8..30 ||
            peer == local
    )
        return false
    val mask = -1 shl (32 - prefix)
    val network = ByteBuffer.wrap(local.address).int and mask
    val ip = ByteBuffer.wrap(peer.address).int
    return ip and mask == network && ip != network && ip != (network or mask.inv())
}

/** A bounded burst plus a continuous refill, measured on a monotonic clock. */
private class RemoteRate(private val burst: Int, private val perSecond: Int) {
    private var tokens = burst.toDouble()
    private var last = System.nanoTime()

    @Synchronized
    fun take(): Boolean {
        val now = System.nanoTime()
        tokens = minOf(burst.toDouble(), tokens + (now - last) * 1e-9 * perSecond)
        last = now
        if (tokens < 1) return false
        tokens--
        return true
    }
}

/** Transport is separate so tests can bind an isolated loopback socket without a TV network. */
internal class RemoteSession(private val onCommand: (String, String) -> Unit) : Closeable {
    private val main = Handler(Looper.getMainLooper())
    private val workers = ThreadPoolExecutor(0, 4, 10, TimeUnit.SECONDS, SynchronousQueue())
    private val deadlines = ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
    private val clients = mutableSetOf<Socket>()
    private val connections = RemoteRate(32, 80)
    private val motion = RemoteRate(12, 40)
    private val buttons = RemoteRate(6, 6)
    private var pending = 0
    private var listener: ServerSocket? = null
    @Volatile
    var closed = false
        private set

    fun start(address: Inet4Address, page: String, allowed: (InetAddress) -> Boolean): String {
        require(address.isSiteLocalAddress || address.isLoopbackAddress)
        val secret =
            Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(ByteArray(32).also { SecureRandom().nextBytes(it) })
        val server =
            synchronized(this) {
                check(!closed && listener == null)
                ServerSocket(0, 8, address).also { listener = it }
            }
        val host = "${address.hostAddress}:${server.localPort}"
        val http = RemoteHttp(host, secret, page, ::dispatch)
        thread(name = "TV phone remote", isDaemon = true) {
            try {
                while (!closed) {
                    val socket = server.accept()
                    if (!allowed(socket.inetAddress) || !connections.take() || !admit(socket)) {
                        socket.close()
                        continue
                    }
                    try {
                        workers.execute { serve(socket, http) }
                    } catch (_: RejectedExecutionException) {
                        release(socket)
                    }
                }
            } catch (_: IOException) {
                // Closing the listener unblocks accept().
            } finally {
                close()
            }
        }
        return "http://$host/#$secret"
    }

    @Synchronized
    private fun admit(socket: Socket) = !closed && clients.size < 4 && clients.add(socket)

    private fun release(socket: Socket) {
        runCatching { socket.close() }
        synchronized(this) { clients.remove(socket) }
    }

    private fun serve(socket: Socket, http: RemoteHttp) {
        try {
            // An idle timeout alone would let a slow, continuous trickle hold every worker.
            val expiry =
                deadlines.schedule(
                    {
                        runCatching { socket.close() }
                        Unit
                    },
                    3500,
                    TimeUnit.MILLISECONDS,
                )
            try {
                socket.soTimeout = 1500
                http.exchange(socket)
            } finally {
                expiry.cancel(false)
            }
        } catch (_: IOException) {
            // Disconnected or incomplete request. No request data in logs or responses.
        } catch (_: RejectedExecutionException) {
            // close() raced with assignment to a worker.
        } finally {
            release(socket)
        }
    }

    @Synchronized
    private fun dispatch(action: String, value: String): Boolean {
        val rate = if (action == "move" || action == "scroll") motion else buttons
        if (closed || pending >= 12 || !rate.take()) return false
        pending++
        return main.post {
            synchronized(this) { pending-- }
            if (!closed) onCommand(action, value)
        }
    }

    override fun close() {
        val sockets =
            synchronized(this) {
                if (closed) return
                closed = true
                clients.toList()
            }
        runCatching { listener?.close() }
        sockets.forEach { runCatching { it.close() } }
        main.removeCallbacksAndMessages(null)
        workers.shutdownNow()
        deadlines.shutdownNow()
    }
}

/** One static page and a closed list of write-only commands. One request per connection. */
private class RemoteHttp(
    private val host: String,
    secret: String,
    page: String,
    private val dispatch: (String, String) -> Boolean,
) {
    private val html = page.toByteArray()
    private val bearer = "Bearer $secret".toByteArray()
    private val script =
        page.substringAfter("<script>").substringBefore("</script>").replace("\r\n", "\n")
    private val hash =
        Base64.getEncoder()
            .encodeToString(MessageDigest.getInstance("SHA-256").digest(script.toByteArray()))
    private val contentType = Regex("text/plain(?:; *charset=utf-8)?", RegexOption.IGNORE_CASE)
    private val headerName = Regex("[a-z0-9_-]+")
    private val post = Regex("""POST /([a-z]+) HTTP/1\.1""")
    private val length = Regex("0|[1-9][0-9]{0,3}")

    fun exchange(socket: Socket) {
        val status = request(DataInputStream(socket.getInputStream().buffered()))
        val headers = buildString {
            append("HTTP/1.1 $status\r\nConnection: close\r\nCache-Control: no-store\r\n")
            append("X-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\n")
            append("Referrer-Policy: same-origin\r\nCross-Origin-Resource-Policy: same-origin\r\n")
            if (status == "200 OK") {
                append("Content-Type: text/html; charset=utf-8\r\nContent-Length: ${html.size}\r\n")
                append("Content-Security-Policy: default-src 'none'; script-src 'sha256-$hash'; ")
                append("style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; ")
                append("base-uri 'none'; form-action 'none'\r\n")
            } else if (status != "204 No Content") append("Content-Length: 0\r\n")
            append("\r\n")
        }
        socket.getOutputStream().apply {
            write(headers.toByteArray())
            if (status == "200 OK") write(html)
        }
    }

    private fun request(input: DataInputStream): String {
        val invalid = "400 Bad Request"
        val denied = "403 Forbidden"
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) {
            if (head.length >= 8192) return invalid
            val b = input.readUnsignedByte()
            if (b != 13 && b != 10 && b !in 32..126) return invalid
            head.append(b.toChar())
        }
        val lines = head.dropLast(4).split("\r\n", limit = 49)
        if (lines.size > 48 || lines.any { '\n' in it || '\r' in it }) return invalid
        val headers = mutableMapOf<String, String>()
        for (line in lines.drop(1)) {
            val name = line.substringBefore(':').lowercase()
            if (
                ':' !in line ||
                    !headerName.matches(name) ||
                    headers.put(name, line.substringAfter(':').trim()) != null
            )
                return invalid
        }
        if ("transfer-encoding" in headers || "content-encoding" in headers || "expect" in headers)
            return invalid
        val origin = headers["origin"]
        val site = headers["sec-fetch-site"]
        if (headers["host"] != host || (origin != null && origin != "http://$host")) return denied
        if (lines.first() == "GET / HTTP/1.1") {
            if (site != null && site != "same-origin" && site != "none") return denied
            return if ("content-length" !in headers) "200 OK" else invalid
        }
        if (
            origin == null ||
                (site != null && site != "same-origin") ||
                !MessageDigest.isEqual(bearer, headers["authorization"].orEmpty().toByteArray())
        )
            return denied
        val action = post.matchEntire(lines.first())?.groupValues?.get(1) ?: return invalid
        if (!contentType.matches(headers["content-type"].orEmpty())) return invalid
        val count = headers["content-length"]?.takeIf(length::matches)?.toInt() ?: return invalid
        if (count > 4096) return invalid
        val body = ByteArray(count)
        input.readFully(body)
        val value = body.toString(Charsets.UTF_8)
        if (!body.contentEquals(value.toByteArray()) || !valid(action, value)) return invalid
        return if (action == "ping" || dispatch(action, value)) "204 No Content"
        else "429 Too Many Requests"
    }

    private fun valid(action: String, value: String): Boolean {
        fun delta(s: String, limit: Int): Boolean {
            val n = s.toIntOrNull() ?: return false
            return n in -limit..limit && n.toString() == s
        }
        return when (action) {
            "ping",
            "click",
            "back",
            "play",
            "reload" -> value.isEmpty()
            "move" ->
                ',' in value &&
                    delta(value.substringBefore(','), 240) &&
                    delta(value.substringAfter(','), 240)
            "scroll" -> delta(value, 720)
            "open" ->
                value.length <= 1024 &&
                    value.none { it.isISOControl() } &&
                    BiliLinks.resolve(value) != null
            else -> false
        }
    }
}
