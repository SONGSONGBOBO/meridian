package dev.meridian.tv

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject

internal data class VodSource(
    val id: String,
    val version: String,
    val name: String,
    val kind: String,
)

internal data class VodHit(
    val title: String,
    val year: String,
    val edition: String,
    val language: String,
    val area: String,
    val category: String,
    val source: VodSource,
    val batch: String,
    val index: Int,
    val uid: String,
    val total: Int,
    val numbered: Boolean,
    val pending: Boolean,
    val cover: Boolean,
    val count: Int,
) {
    fun compatible(other: VodHit): Boolean {
        if (source.id == other.source.id || vodNormalize(title) != vodNormalize(other.title))
            return false
        if (total > 0 && other.total > 0 && total != other.total) return false
        val lazy = pending || other.pending
        if (!lazy && (!numbered || !other.numbered || total <= 0 || other.total <= 0)) return false
        return listOf(
                year to other.year,
                edition to other.edition,
                language to other.language,
                area to other.area,
            )
            .all { (a, b) ->
                (lazy && (a.isBlank() || b.isBlank())) || vodNormalize(a) == vodNormalize(b)
            }
    }
}

internal fun vodNormalize(s: String) = s.lowercase().filterNot(Char::isWhitespace)

internal data class VodPage(val hits: List<VodHit>, val more: Boolean, val mismatch: Boolean)

internal data class VodEpisode(val title: String, val labels: List<String>, val preferred: Int) {
    val playable
        get() = labels.isNotEmpty()
}

internal data class VodSaved(
    val uid: String,
    val title: String,
    val year: String,
    val edition: String,
    val favorite: Boolean,
    val following: Boolean,
    val fresh: List<Int>,
    val watched: Set<Int>,
    val index: Int,
    val position: Long,
    val duration: Long,
    val finished: Boolean,
    val history: Boolean = index >= 0 || watched.isNotEmpty(),
    val changed: Long = 0,
)

internal data class VodBook(
    val id: String,
    val title: String,
    val summary: String,
    val episodes: List<VodEpisode>,
    val saved: VodSaved?,
    val poster: String?,
    val uid: String = saved?.uid.orEmpty(),
) {
    fun start(): Int {
        val n = saved?.index ?: -1
        if (episodes.getOrNull(n)?.playable != true)
            return episodes.indexOfFirst { it.playable }.coerceAtLeast(0)
        if (saved?.finished == true && episodes.getOrNull(n + 1)?.playable == true) return n + 1
        return n
    }

    fun position(n: Int): Long =
        saved
            ?.takeIf {
                it.index == n &&
                    !it.finished &&
                    it.position >= 2000L &&
                    it.position < it.duration - 1000
            }
            ?.position ?: 0
}

internal class VodGrant(
    val url: HttpUrl,
    val ticket: String,
    val line: Int,
    val preview: Boolean,
    val heights: List<Int>,
    val height: Int,
    val engine: String,
) {
    override fun toString() = "VodGrant($engine, line=$line)"
}

internal fun vodProblem(t: Throwable) =
    when (t) {
        is HttpFailure ->
            when (t.status) {
                401,
                403 -> "设备权限已变，请重新连接电脑"
                404,
                409 -> "片源或共享目录有变化，请返回片库并刷新"
                429 -> "请求太频繁，请稍后再试"
                else -> "电脑无法读取这项内容，请检查片源或切换线路"
            }
        else -> "无法连接影视服务，请检查电脑和局域网"
    }

private val vodKey = Regex("[a-f0-9]{32}")
private val vodUid = Regex("[a-f0-9]{64}")

private fun JSONObject.key(k: String, pattern: Regex = vodKey) =
    getString(k).also { require(pattern.matches(it)) }

private fun JSONObject.label(k: String, limit: Int = 200): String =
    if (isNull(k)) "" else optString(k).take(limit)

private fun JSONArray?.objects(limit: Int) =
    if (this == null) emptyList()
    else (0 until minOf(length(), limit)).mapNotNull { optJSONObject(it) }

private fun JSONArray?.integers(limit: Int = 2000) =
    if (this == null) emptyList()
    else (0 until minOf(length(), limit)).map { optInt(it) }.filter { it > 0 }

private fun JSONObject.saved(): VodSaved {
    val pos = optJSONObject("position")
    fun millis(k: String) =
        (((pos?.optDouble(k, 0.0) ?: 0.0).coerceIn(0.0, 86400.0)) * 1000).toLong()
    return VodSaved(
        key("uid", vodUid),
        label("title"),
        label("year"),
        label("edition"),
        optBoolean("favorite"),
        optBoolean("following"),
        optJSONArray("newEpisodes").integers(),
        optJSONArray("watched").integers().toSet(),
        pos?.optInt("index", -1) ?: -1,
        millis("seconds"),
        millis("duration"),
        pos?.optBoolean("finished") ?: false,
    )
}

private fun JSONObject.book(fallbackUid: String, includeSaved: Boolean = true): VodBook {
    val parts = getJSONArray("episodes")
    require(parts.length() in 1..2000)
    val rows =
        parts.objects(2000).mapIndexed { index, o ->
            require(o.getInt("number") == index + 1)
            val labels = o.getJSONArray("labels")
            require(labels.length() == o.getInt("lines") && labels.length() <= 16)
            VodEpisode(
                o.label("title"),
                (0 until labels.length()).map { labels.getString(it).take(150) },
                o.optInt("preferred").takeIf { it in 0 until labels.length() } ?: 0,
            )
        }
    require(rows.size == parts.length() && rows.any { it.playable })
    return VodBook(
        key("id"),
        label("title"),
        optJSONObject("info")?.label("summary", 480).orEmpty(),
        rows,
        if (includeSaved) optJSONObject("saved")?.saved() else null,
        label("poster").takeIf(vodKey::matches),
        if (isNull("uid")) fallbackUid else key("uid", vodUid),
    )
}

internal class VodGateway
private constructor(
    val server: Server,
    private val workspace: String,
    val sources: List<VodSource>,
) {
    private val client = server.client.newBuilder().readTimeout(46, TimeUnit.SECONDS).build()

    companion object {
        suspend fun connect(session: Session, onlySource: String? = null): VodGateway {
            require(session.info.vod)
            val server = session.server
            val menu =
                Transport.json(
                    server.client,
                    Transport.request(Transport.url(server.origin, "/api/vod/sources")),
                )
            val root = menu.key("workspaceId", Regex("[A-Za-z0-9_-]{1,160}"))
            val sources =
                menu
                    .getJSONArray("sources")
                    .objects(48)
                    .filter {
                        it.optBoolean("enabled") && (onlySource == null || it.syncId("id") == onlySource)
                    }
                    .map {
                        VodSource(
                            it.key("id"),
                            it.key("version"),
                            it.label("name", 64),
                            it.label("kind", 20),
                        )
                    }
            return VodGateway(server, root, sources)
        }
    }

    private fun request(path: String, body: JSONObject? = null): Request =
        Transport.request(Transport.url(server.origin, "/api/vod/" + path), body)
            .newBuilder()
            .header("X-Meridian-Workspace", workspace)
            .build()

    private suspend fun call(path: String, body: JSONObject? = null, binding: String? = null): JSONObject {
        val target = request(path, body)
        if (binding == null) return Transport.json(client, target)
        require(server.peer == null && path in setOf("shelf", "mark", "revisit"))
        require(Regex("[A-Za-z0-9_-]{1,160}").matches(binding))
        val personal = target.newBuilder()
            .header("X-Meridian-Personal", binding)
            .header("Cache-Control", "no-store")
            .build()
        return Transport.json(client, personal)
    }

    fun poster(batch: String, index: Int): String {
        require(vodKey.matches(batch) && index in 0..59)
        return Transport.url(server.origin, "/api/vod/poster/$batch/$index").toString()
    }

    suspend fun search(
        source: VodSource,
        query: String,
        page: Int,
        cached: Boolean = false,
    ): VodPage =
        withContext(Dispatchers.Default) {
            require(source in sources && page in 1..10000 && query.length <= 96)
            val r =
                call(
                    "search",
                    JSONObject()
                        .put("version", source.version)
                        .put("sourceId", source.id)
                        .put("page", page)
                        .apply {
                            if (cached && (source.kind == "cms" || source.kind == "xml"))
                                put("cached", true)
                        }
                        .put("keyword", query),
                )
            require(
                r.key("sourceId") == source.id &&
                    r.key("version") == source.version &&
                    r.getInt("page") == page
            )
            val rows =
                r.getJSONArray("hits").objects(60).map {
                    val n = it.getInt("index")
                    require(n in 0..59)
                    VodHit(
                        it.label("title"),
                        it.label("year"),
                        it.label("edition"),
                        it.label("language"),
                        it.label("area"),
                        it.label("category"),
                        source,
                        r.key("batch"),
                        n,
                        it.key("uid", vodUid),
                        it.optInt("total"),
                        it.optBoolean("numbered"),
                        it.optBoolean("pending"),
                        it.optBoolean("hasPoster"),
                        it.optInt("available"),
                    )
                }
            VodPage(rows, r.optBoolean("hasMore"), r.optBoolean("unmatched"))
        }

    suspend fun open(chosen: List<VodHit>, personal: Boolean = false): VodBook =
        withContext(Dispatchers.Default) {
            require(chosen.size in 1..8)
            val items = JSONArray()
            chosen.forEachIndexed { i, h ->
                require(h.source in sources && chosen.take(i).all { h.compatible(it) })
                items.put(JSONObject().put("batch", h.batch).put("index", h.index))
            }
            call(
                    "open",
                    JSONObject().put("items", items).put("confirmSameEdition", chosen.size > 1),
                )
                .book(chosen.first().uid, includeSaved = !personal)
        }

    suspend fun shelf(binding: String? = null) =
        withContext(Dispatchers.Default) {
            call("shelf", binding = binding).optJSONArray("items").objects(500).map { it.saved() }
        }

    suspend fun revisit(uid: String, binding: String? = null): VodBook =
        withContext(Dispatchers.Default) {
            require(vodUid.matches(uid))
            call("revisit", JSONObject().put("uid", uid), binding).book(uid).also { require(it.uid == uid) }
        }

    suspend fun check(uid: String, binding: String? = null): VodSaved {
        require(vodUid.matches(uid))
        return call("revisit", JSONObject().put("uid", uid).put("checkOnly", true), binding)
            .getJSONObject("item")
            .saved()
            .also { require(it.uid == uid) }
    }

    suspend fun index(book: VodBook, binding: String, clearNew: Boolean): VodSaved {
        val body = JSONObject().put("id", book.id).put("action", "index").put("value", clearNew)
        return call("mark", body, binding).getJSONObject("item").saved()
            .also { require(it.uid == book.uid) }
    }

    suspend fun mark(book: VodBook, action: String, value: Boolean, episode: Int): VodSaved? {
        require(action in setOf("favorite", "follow", "read", "watched"))
        return call(
                "mark",
                JSONObject()
                    .put("action", action)
                    .put("id", book.id)
                    .put("value", value)
                    .put("index", episode),
            )
            .optJSONObject("item")
            ?.saved()
    }

    suspend fun play(book: VodBook, index: Int, line: Int, height: Int): VodGrant {
        require(line in book.episodes[index].labels.indices)
        val v =
            call(
                "play",
                JSONObject()
                    .put("id", book.id)
                    .put("index", index)
                    .put("line", line)
                    .put("height", height),
            )
        val selected = v.getInt("line")
        require(selected in book.episodes[index].labels.indices)
        val ticket = v.key("ticket")
        val ext =
            when (v.getString("format")) {
                "hls" -> "m3u8"
                "mp4" -> "mp4"
                "webm" -> "webm"
                else -> throw IOException("unsupported format")
            }
        val path = "/api/vod/stream/$ticket/0.$ext"
        require(v.getString("url") == path)
        return VodGrant(
            Transport.url(server.origin, path),
            ticket,
            selected,
            v.optBoolean("preview"),
            v.optJSONArray("heights").integers(64),
            v.optInt("height"),
            v.label("engine"),
        )
    }

    // One anonymous, narrowly scoped client for all Media3 segment/Range loads.
    // The ordinary authenticated host client must never be used as a data source.
    fun streamClient(grant: VodGrant): OkHttpClient {
        val prefix = "/api/vod/stream/" + grant.ticket + "/"
        val files = Regex("[0-9]{1,6}\\.(?:m3u8|mp4|webm|m4s|ts)")
        return Transport.pool
            .newBuilder()
            .readTimeout(30, TimeUnit.SECONDS)
            .addInterceptor { chain ->
                val r = chain.request()
                val u = r.url
                if (
                    r.method != "GET" ||
                        u.scheme != grant.url.scheme ||
                        u.host != grant.url.host ||
                        u.port != grant.url.port ||
                        u.username.isNotEmpty() ||
                        u.password.isNotEmpty() ||
                        u.query != null ||
                        u.fragment != null ||
                        !u.encodedPath.startsWith(prefix) ||
                        !files.matches(u.encodedPath.removePrefix(prefix))
                )
                    throw IOException("unexpected media target")
                chain.proceed(
                    r.newBuilder()
                        .removeHeader("Authorization")
                        .removeHeader("Cookie")
                        .removeHeader("X-Meridian-Token")
                        .removeHeader("X-Meridian-Workspace")
                        .removeHeader("X-Meridian-Personal")
                        .build()
                )
            }
            .build()
    }

    fun stop(g: VodGrant) = notify("stop", JSONObject().put("ticket", g.ticket))

    fun feedback(g: VodGrant, success: Boolean, width: Int, height: Int, ms: Long) =
        notify(
            "feedback",
            JSONObject()
                .put("ticket", g.ticket)
                .put("success", success)
                .put("width", width)
                .put("height", height)
                .put("firstFrameMs", ms.coerceIn(1, 180000)),
        )

    fun progress(b: VodBook, index: Int, pos: Long, duration: Long, finished: Boolean) {
        if (duration !in 1L..86399999L || pos < 0L) return
        notify(
            "mark",
            JSONObject()
                .put("id", b.id)
                .put("action", "progress")
                .put("index", index)
                .put("seconds", pos.coerceAtMost(duration) / 1000.0)
                .put("duration", duration / 1000.0)
                .put("finished", finished),
        )
    }

    private fun notify(path: String, body: JSONObject) {
        client
            .newCall(request(path, body))
            .enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: IOException) {}

                    override fun onResponse(call: Call, response: Response) {
                        response.close()
                    }
                }
            )
    }
}
