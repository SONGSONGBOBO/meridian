@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.net.Uri
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.okhttp.OkHttpDataSource
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

private fun HttpUrl.allowedLiveRequest(gateway: HttpUrl?): Boolean {
    if (username.isNotEmpty() || password.isNotEmpty()) return false
    if (gateway == null) return !isLiveTicket()
    return gateway.sameLiveOrigin(this) &&
        encodedPath.startsWith(gateway.encodedPath.substringBeforeLast('/') + "/") &&
        safeLivePath(encodedPath)
}

internal fun safeLivePath(path: String): Boolean =
    path.startsWith("/api/live/") &&
        path.removePrefix("/api/live/").split('/').all {
            it.isNotEmpty() &&
                it != "." &&
                it != ".." &&
                it.all { c -> c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9' || c in "-_.~" }
        }

// Reuse connections across rapid channel changes. This pool has no device interceptor,
// authenticator, cookie jar or cache and is independent of the paired API client.
private val mediaPool by lazy { OkHttpClient.Builder().proxy(Proxy.NO_PROXY).build() }

// Deliberately start from an empty client, never Server.client. Apply the checks to *each*
// manifest, key, segment and redirect. A gateway ticket can never follow an external reference.
internal fun liveHttpClient(gateway: HttpUrl? = null): OkHttpClient =
    mediaPool
        .newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(if (gateway == null) 14 else 26, TimeUnit.SECONDS)
        .addInterceptor { chain ->
            var request =
                chain
                    .request()
                    .newBuilder()
                    .removeHeader("Authorization")
                    .removeHeader("Proxy-Authorization")
                    .removeHeader("Cookie")
                    .removeHeader("X-Meridian-Workspace")
                    .removeHeader("X-Meridian-Token")
                    .removeHeader("Referer")
                    .build()
            var redirects = 0
            do {
                if (
                    (request.method != "GET" && request.method != "HEAD") ||
                        !request.url.allowedLiveRequest(gateway)
                )
                    throw IOException("invalid live media destination")
                val response = chain.proceed(request)
                if (!response.isRedirect) return@addInterceptor response
                val location = response.use { it.header("Location") }
                val target = location?.let { request.url.resolve(it) }
                if (
                    target == null ||
                        gateway != null ||
                        !request.url.sameLiveOrigin(target) ||
                        !target.allowedLiveRequest(null)
                )
                    throw IOException("invalid live redirect")
                request = request.newBuilder().url(target).build()
            } while (++redirects <= 3)
            throw IOException("too many live redirects")
        }
        .build()

private val directStreams by lazy { liveHttpClient() }
private val subscriptions by lazy {
    liveHttpClient().newBuilder().callTimeout(24, TimeUnit.SECONDS).build()
}

internal suspend fun keepLiveWindow(client: OkHttpClient, gateway: HttpUrl) {
    suspendCancellableCoroutine<Unit> { continuation ->
        val call = client.newCall(Request.Builder().url(gateway).head().build())
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(
            object : Callback {
                override fun onFailure(call: Call, e: IOException) = continuation.resume(Unit)

                override fun onResponse(call: Call, response: Response) {
                    response.close()
                    continuation.resume(Unit)
                }
            }
        )
    }
}

internal suspend fun downloadLiveSource(address: String): Pair<String, HttpUrl> {
    val url =
        directLiveUrl(address, subscription = true)?.toHttpUrl()
            ?: throw LiveFailure("请输入不含账号密码的 HTTP 或 HTTPS 订阅地址")
    return suspendCancellableCoroutine { continuation ->
        val call = subscriptions.newCall(Request.Builder().url(url).build())
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(
            object : Callback {
                override fun onFailure(call: Call, e: IOException) =
                    continuation.resumeWithException(e)

                override fun onResponse(call: Call, response: Response) {
                    val result =
                        try {
                            response.use {
                                if (!it.isSuccessful) throw LiveFailure("订阅读取失败（${it.code}），已保留原列表")
                                liveText(it.body!!.source()) to it.request.url
                            }
                        } catch (e: Exception) {
                            continuation.resumeWithException(e)
                            return
                        }
                    continuation.resume(result)
                }
            }
        )
    }
}

internal fun liveDataSource(gateway: HttpUrl?, probe: PlaybackProbe): DataSource.Factory {
    val client = if (gateway == null) directStreams else liveHttpClient(gateway)
    val base = OkHttpDataSource.Factory(client).setTransferListener(probe)
    return DataSource.Factory {
        val upstream = base.createDataSource()
        object : DataSource by upstream {
            override fun open(dataSpec: DataSpec): Long {
                val url = dataSpec.uri.toString().toHttpUrlOrNull()
                if (url == null || !url.allowedLiveRequest(gateway))
                    throw IOException("invalid media resource")
                return upstream.open(dataSpec)
            }
        }
    }
}

// Media3 RTSP uses a separate socket (no HTTP client). Pin all new RTSP connections,
// including redirected sessions, to the address the viewer selected.
internal class LiveRtspSockets(private val target: Uri) : SocketFactory() {
    override fun createSocket(host: String, port: Int): Socket {
        val expectedPort = if (target.port < 0) 554 else target.port
        if (!host.equals(target.host, true) || port != expectedPort)
            throw IOException("unexpected RTSP peer")
        val socket = Socket(Proxy.NO_PROXY)
        try {
            socket.connect(InetSocketAddress(host, port), 6000)
            return socket
        } catch (e: Exception) {
            socket.close()
            throw e
        }
    }

    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket =
        throw IOException("RTSP requires the original host")

    override fun createSocket(host: InetAddress, port: Int): Socket =
        throw IOException("RTSP requires the original host")

    override fun createSocket(
        host: InetAddress,
        port: Int,
        local: InetAddress,
        localPort: Int,
    ): Socket = throw IOException("RTSP requires the original host")
}
