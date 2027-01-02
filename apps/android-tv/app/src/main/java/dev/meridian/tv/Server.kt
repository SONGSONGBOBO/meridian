package dev.meridian.tv

import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject

// Meridian publishes literal LAN IPv4 addresses. Do not send a bearer to a
// guessed host, a proxy, a redirect or an arbitrary URL from a media record.
fun lanOrigin(input: String): String {
    val invalid = "请输入局域网 IPv4 地址和端口，例如 192.168.1.20:9001"
    val raw = input.trim()
    val name = raw.removePrefix("http://").removeSuffix("/")
    require(Regex("""[0-9]{1,3}(\.[0-9]{1,3}){3}(:[0-9]{1,5})?""").matches(name)) { invalid }
    val ip =
        name.substringBefore(':').split('.').map {
            it.toInt().also { v -> require(v <= 255 && v.toString() == it) { invalid } }
        }
    require(
        ip[0] == 10 ||
            ip[0] == 127 ||
            (ip[0] == 192 && ip[1] == 168) ||
            (ip[0] == 172 && ip[1] in 16..31) ||
            (ip[0] == 100 && ip[1] in 64..127)
    ) {
        invalid
    }
    val port = if (':' !in name && !raw.startsWith("http://")) ":9001" else ""
    val url = ("http://" + name + port).toHttpUrlOrNull() ?: throw IllegalArgumentException(invalid)
    return url.toString().removeSuffix("/")
}

class HttpFailure(val status: Int) : IOException("HTTP $status")

// A server enrollment secret cannot authorize a TV. Keep only the validated LAN
// origin, even if a full invitation was pasted into the manual credential field.
private val invitation = Regex("""(http://[^/#?]+)/#meridian-join=[a-f0-9]{32}\.[a-f0-9]{64}""")
private val bareInvitation = Regex("""[a-f0-9]{32}\.[a-f0-9]{64}""")

internal fun invitationHost(text: String): String? {
    val host = invitation.matchEntire(text.trim())?.groupValues?.get(1) ?: return null
    return lanOrigin(host)
}

internal fun pairingTarget(address: String, token: String): Pair<String, String> {
    val host = invitationHost(address) ?: invitationHost(token)
    if (host != null) return host to ""
    require(listOf(address, token).none { "#meridian-" in it || bareInvitation.matches(it.trim()) }) {
        "邀请码不能登录电视。请填电脑的局域网地址，选择「申请配对」"
    }
    return lanOrigin(address) to token.trim()
}

fun Throwable.forViewer() =
    when (this) {
        is HttpFailure ->
            when (status) {
                401 -> "设备未获授权。请选择「重新配对」，不要把共享组邀请码填入访问令牌"
                403 -> "没有访问权限，请检查主机授权"
                404 -> "内容不存在或服务器版本不支持此功能"
                410 -> "配对已过期或被拒绝，请重新申请"
                429 -> "申请过于频繁，请稍后重试"
                else -> "服务器暂时不可用（$status）"
            }
        is IllegalArgumentException -> message ?: "请检查服务器信息"
        is QueueResponseException -> "服务器返回的文件类型不匹配，请选择「全部」或更新服务"
        is IOException -> "连接失败，请检查地址、Wi-Fi 和电脑的网络共享开关"
        else -> "无法读取数据，请检查服务器版本后重试"
    }

data class ServerInfo(
    val label: String,
    val namespace: String,
    val library: Boolean,
    val groups: Boolean,
    val metadata: Boolean,
    val music: Boolean = false,
    val liveTv: Boolean = false,
    val vod: Boolean = false,
    val workspace: String = "",
)

data class Peer(
    val name: String,
    val group: String,
    val id: String,
    val origin: String,
    val groupId: String = "",
)

data class Media(
    val path: String,
    val title: String,
    val kind: String,
    val bytes: Long = 0,
    val modified: Long = 0,
    val duration: Long = 0,
    val poster: Long? = null,
    val author: String = "",
) {
    val version
        get() = "$bytes:$modified"

    val playable
        get() = kind == "video" || kind == "audio"

    val folder
        get() = kind == "folder"

    val format
        get() = path.substringAfterLast('.', "").take(8).uppercase()
}

data class Page(val entries: List<Media>, val next: Int?, val scanning: Boolean = false)

private fun JSONArray?.objects() =
    (0 until (this?.length() ?: 0)).mapNotNull { this?.optJSONObject(it) }

private fun JSONObject.text(key: String) = if (isNull(key)) "" else optString(key)

private val mime = "application/json".toMediaType()

object Transport {
    val pool =
        OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(4, TimeUnit.SECONDS)
            .readTimeout(18, TimeUnit.SECONDS)
            .build()

    fun url(origin: String, path: String, vararg params: Pair<String, String>): HttpUrl {
        val builder = origin.toHttpUrlOrNull()!!.newBuilder().encodedPath(path)
        params.forEach { (k, v) -> builder.addQueryParameter(k, v) }
        return builder.build()
    }

    fun request(url: HttpUrl, body: JSONObject? = null): Request {
        val builder = Request.Builder().url(url).header("Accept", "application/json")
        if (body != null) builder.post(body.toString().toRequestBody(mime))
        return builder.build()
    }

    fun decode(response: Response): JSONObject =
        response.use {
            if (!it.isSuccessful) throw HttpFailure(it.code)
            val source = it.body!!.source()
            if (source.request(8L * 1024 * 1024 + 1)) throw IOException("oversized response")
            JSONObject(source.readUtf8())
        }

    suspend fun json(client: OkHttpClient, request: Request): JSONObject =
        suspendCancellableCoroutine { continuation ->
            val call = client.newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: IOException) {
                        continuation.resumeWithException(e)
                    }

                    override fun onResponse(call: Call, response: Response) {
                        val value =
                            try {
                                decode(response)
                            } catch (e: Exception) {
                                continuation.resumeWithException(e)
                                return
                            }
                        continuation.resume(value)
                    }
                }
            )
        }

    suspend fun pair(address: String, action: String, key: String, value: String): JSONObject =
        json(
            pool,
            request(url(lanOrigin(address), "/api/pair/$action"), JSONObject().put(key, value)),
        )
}

/** A transport is bound to exactly one destination, including image and Range requests. */
class Server
private constructor(
    val origin: String,
    token: String,
    val peer: Peer? = null,
    private val home: Server? = null,
) {
    companion object {
        fun direct(address: String, token: String): Server {
            require(token.isNotBlank() && token.all { it.code in 33..126 }) { "访问令牌格式有误" }
            require(!token.startsWith("mg1.")) { "请使用设备配对，组内临时授权不能保存为设备令牌" }
            return Server(lanOrigin(address), token)
        }
    }

    @Volatile private var credential = token
    private val grantLock = Any()
    val client: OkHttpClient =
        Transport.pool
            .newBuilder()
            .addInterceptor { chain ->
                val original = chain.request()
                if (
                    original.url
                        .newBuilder()
                        .encodedPath("/")
                        .query(null)
                        .fragment(null)
                        .build()
                        .toString() != "$origin/"
                ) {
                    throw IOException("unexpected origin")
                }
                val sent = credential
                fun authenticated(t: String) =
                    original.newBuilder().header("Authorization", "Bearer $t").build()
                val response = chain.proceed(authenticated(sent))
                if (
                    response.code != 401 || home == null || peer == null || original.method != "GET" ||
                        original.url.encodedPath.startsWith("/api/sync/me")
                ) {
                    response
                } else {
                    response.close()
                    // A blocking refresh is intentional on OkHttp's worker. Never enqueue
                    // another asynchronous call behind the same saturated dispatcher.
                    synchronized(grantLock) {
                        if (credential == sent) credential = home.issue(peer)
                    }
                    chain.proceed(authenticated(credential))
                }
            }
            .build()

    private fun issue(target: Peer): String {
        val req =
            Transport.request(
                Transport.url(origin, "/api/share-groups/launch"),
                JSONObject().put("peer", target.id),
            )
        try {
            val grant = Transport.decode(client.newCall(req).execute())
            if (lanOrigin(grant.getString("origin")) != target.origin)
                throw IOException("server changed")
            return grant.getString("token").also {
                val prefix = "mg1." + target.id + "."
                if (!it.startsWith(prefix) || !Regex("[A-Za-z0-9_-]{1,160}").matches(it.removePrefix(prefix)))
                    throw IOException("invalid grant")
            }
        } catch (e: IOException) {
            throw e
        } catch (e: Exception) {
            throw IOException("invalid handoff", e)
        }
    }

    suspend fun connect(target: Peer) =
        withContext(Dispatchers.IO) {
            check(home == null)
            Server(target.origin, issue(target), target, this@Server)
        }

    private suspend fun get(path: String, vararg params: Pair<String, String>) =
        Transport.json(client, Transport.request(Transport.url(origin, path, *params)))

    suspend fun activeNamespace(): String {
        val caps = get("/api/capabilities")
        return caps.getString("serverId") + "/" + caps.getString("rootId")
    }

    suspend fun info(): ServerInfo {
        val sys = get("/api/system")
        val caps =
            try {
                get("/api/capabilities")
            } catch (e: HttpFailure) {
                if (e.status != 404) throw e
                null
            }
        val label =
            peer?.name ?: sys.text("shareRootName").ifBlank { origin.removePrefix("http://") }
        val namespace =
            if (caps == null) "$origin/$label"
            else caps.getString("serverId") + "/" + caps.getString("rootId")
        return ServerInfo(
            label,
            namespace,
            caps?.optBoolean("library", true) ?: true,
            caps?.optBoolean("groups", true) ?: true,
            caps != null,
            caps?.optBoolean("music", false) ?: false,
            caps?.optBoolean("liveTv", false) ?: false,
            caps?.optBoolean("vod", false) ?: false,
            sys.text("workspaceId"),
        )
    }

    suspend fun peers(): List<Peer> {
        val groups = get("/api/share-groups").optJSONArray("groups")
        return groups.objects().flatMap { g ->
            g.optJSONArray("servers").objects().mapNotNull { s ->
                val lan =
                    runCatching { lanOrigin(s.getString("origin")) }.getOrNull()
                        ?: return@mapNotNull null
                val id = s.syncId("id") ?: return@mapNotNull null
                Peer(
                    s.syncLabel("name", "组内电脑"),
                    g.syncLabel("name", "共享组"),
                    id,
                    lan,
                    g.text("id"),
                )
            }
        }.groupBy { it.id }.values.mapNotNull { it.singleOrNull() }
    }

    suspend fun library(offset: Int, query: String = ""): Page {
        val result =
            get(
                "/api/library",
                "category" to "video",
                "playableOnly" to "true",
                "limit" to "24",
                "offset" to "$offset",
                "background" to "true",
                "q" to query,
            )
        val items = result.optJSONArray("items").objects()
        val rows =
            items
                .flatMap { item ->
                    val links =
                        item.optJSONArray("localFiles").objects().filter { it.optBoolean("exists") }
                    links.map { file ->
                        val name = file.text("fileName")
                        Media(
                            file.getString("fileRel"),
                            if (links.size > 1) name else item.text("title").ifBlank { name },
                            "video",
                            file.optLong("size"),
                            file.optLong("modifiedAt", item.optLong("fileModifiedAt")),
                            (item.optDouble("durationSecs", 0.0) * 1000).toLong(),
                            item.optLong("id").takeIf {
                                it > 0 && item.text("thumbnailUrl").isNotBlank()
                            },
                            item.text("uploader"),
                        )
                    }
                }
                .distinctBy { it.path }
        val scan = result.optJSONObject("scan")
        return Page(
            rows,
            (offset + items.size).takeIf { items.isNotEmpty() && it < result.optInt("total") },
            scan?.optBoolean("running") == true || scan?.text("state") == "running",
        )
    }

    suspend fun files(path: String, offset: Int, query: String = ""): Page {
        val result =
            if (query.isNotEmpty())
                get("/api/files/search", "path" to path, "q" to query, "limit" to "120")
            else
                get(
                    "/api/files",
                    "path" to path,
                    "limit" to "60",
                    "offset" to "$offset",
                    "sort" to "name-asc",
                )
        val items = result.optJSONArray(if (query.isEmpty()) "entries" else "items").objects()
        val entries =
            items.map { item ->
                Media(
                    item.getString("path"),
                    item.text("name"),
                    if (item.optBoolean("isDir")) "folder" else item.text("kind"),
                    item.optLong("size"),
                    item.optLong("modifiedAt"),
                )
            }
        return Page(
            entries,
            (offset + entries.size).takeIf {
                query.isEmpty() &&
                    entries.isNotEmpty() &&
                    it < result.optInt("matched", result.optInt("total"))
            },
        )
    }

    suspend fun inspect(item: Media): Pair<Media, List<String>> {
        val data = get("/api/media/info", "path" to item.path)
        val subs = data.optJSONArray("subtitles")
        val urls =
            (0 until (subs?.length() ?: 0)).map { idx ->
                Transport.url(origin, "/api/files/raw", "path" to subs!!.getString(idx)).toString()
            }
        return item.copy(bytes = data.getLong("size"), modified = data.optLong("modifiedAt")) to
            urls
    }

    fun raw(item: Media) = Transport.url(origin, "/api/files/raw", "path" to item.path).toString()

    fun art(item: Media, large: Boolean = false): String {
        val url =
            when {
                item.poster != null ->
                    Transport.url(origin, "/api/videos/" + item.poster + "/thumb")
                item.kind == "image" && large -> return raw(item)
                else ->
                    Transport.url(
                        origin,
                        "/api/files/thumb",
                        "path" to item.path,
                        "size" to if (large) "1600" else "480",
                    )
            }
        return url.newBuilder().addQueryParameter("v", item.version).build().toString()
    }
}
