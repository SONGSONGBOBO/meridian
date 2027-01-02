package dev.meridian.tv

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject

internal data class LiveProgram(
    val title: String,
    val start: Long,
    val end: Long,
    val description: String,
    val catchup: Boolean,
)

internal data class LiveRecording(
    val id: String,
    val channelId: String,
    val title: String,
    val start: Long,
    val end: Long,
    val status: String,
) {
    val label
        get() =
            when (status) {
                "ready" -> "可播放"
                "scheduled" -> "已预约"
                "recording" -> "录制中"
                "failed" -> "录制失败"
                "cancelled" -> "已取消"
                else -> "状态未知"
            }
}

internal data class LiveHost(
    val server: Server,
    val workspace: String,
    val channels: List<LiveChannel>,
    val recordings: List<LiveRecording>,
    val admin: Boolean,
    val timeshiftMinutes: Int,
    val software: Boolean,
    val ffmpeg: Boolean,
) {
    // No administrative url, logo, ticket, server item ID or indirect fallback survives in
    // the offline copy. A later sync replaces it, including when direct access is removed.
    fun directSource(session: Session): LiveSource? {
        val channels =
            channels.mapNotNull { channel ->
                val lines = channel.lines.filter { it.url != null }
                if (lines.isEmpty()) null
                else channel.copy(lines = lines, remoteId = null, logo = null)
            }
        if (channels.isEmpty()) return null
        return LiveSource(
            session.liveSourceId(),
            session.info.label.liveLabel(40),
            channels,
            owner = session.home.origin,
            origin = session.server.origin,
        )
    }
}

internal fun Session.liveSourceId(): String =
    stableLiveKey("host", home.origin, server.origin, info.namespace)

internal data class LiveRequest(
    val channel: LiveChannel,
    val selectedLine: Int = 0,
    val program: LiveProgram? = null,
    val recording: LiveRecording? = null,
    val timeshift: Boolean = false,
) {
    val archive
        get() = program != null || recording != null

    val title
        get() = recording?.title ?: program?.title ?: channel.name
}

internal data class LiveRoute(val line: Int, val mode: String)

internal fun liveRouteName(mode: String) =
    when (mode) {
        "direct" -> "电视直连"
        "auto" -> "主机自动"
        "proxy" -> "主机代理"
        "remux" -> "主机转封装"
        "audio" -> "主机转换音轨"
        "hardware" -> "主机硬件转码"
        "software" -> "主机软件转码"
        "timeshift" -> "主机时移"
        "recording" -> "主机录像"
        else -> "主机播放"
    }

internal fun LiveRequest.routes(host: LiveHost?): List<LiveRoute> = buildList {
    if (recording != null) {
        if (host != null && recording.status == "ready") add(LiveRoute(0, "recording"))
        return@buildList
    }
    val count = channel.lines.size
    if (count == 0) return@buildList
    val lines = List(count) { (selectedLine + it).mod(count) }
    val available = channel.remoteId != null && host != null
    if (timeshift) {
        if (available) lines.forEach { add(LiveRoute(it, "timeshift")) }
        return@buildList
    }
    // Honor a manual choice even when the first line requires the host. On ordinary tune-in,
    // the caller starts on a direct line whenever one exists. Never turn catchup into live.
    if (program == null && available && channel.lines[lines.first()].url == null)
        add(LiveRoute(lines.first(), "auto"))
    if (program == null) {
        lines.filter { channel.lines[it].url != null }.forEach { add(LiveRoute(it, "direct")) }
    }
    if (available) {
        lines.forEach {
            val route = LiveRoute(it, "auto")
            if (route !in this) add(route)
        }
        if (host!!.ffmpeg) {
            for (mode in listOf("remux", "audio", "hardware", "software")) {
                if (mode != "software" || host.software) add(LiveRoute(lines.first(), mode))
            }
        }
    }
}

internal data class LiveStream(
    val url: String,
    val protocol: String,
    val mode: String,
    val sessionId: String? = null,
    val encoder: String = "",
) {
    val gateway: HttpUrl?
        get() = if (sessionId == null) null else url.toHttpUrl()

    override fun toString() = "LiveStream($protocol, $mode)"
}

private val liveIdPattern = Regex("[A-Za-z0-9_-]{1,160}")

private fun JSONObject.liveId(name: String) =
    liveString(name).takeIf(liveIdPattern::matches) ?: throw IOException("invalid live identifier")

internal fun JSONArray?.liveObjects(max: Int): List<JSONObject> =
    if (this == null) emptyList()
    else (0 until minOf(length(), max)).mapNotNull { optJSONObject(it) }

internal suspend fun Session.liveCatalog(onlySource: String? = null): LiveHost =
    withContext(Dispatchers.Default) {
        if (!info.liveTv) throw LiveFailure("电脑未开启直播，仍可添加本机频道")
        val document =
            Transport.json(
                server.client,
                Transport.request(Transport.url(server.origin, "/api/live/catalog")),
            )
        val workspace = document.liveId("workspaceId")
        val sourceId = liveSourceId()
        val channels =
            document
                .getJSONArray("channels")
                .liveObjects(MAX_LIVE_CHANNELS)
                .mapNotNull { item ->
                    val id = item.liveId("id")
                    val lines =
                        item
                            .optJSONArray("lines")
                            .liveObjects(128)
                            .filter {
                                it.optBoolean("enabled", true) &&
                                    (onlySource == null || it.syncId("sourceId") == onlySource)
                            }
                            .take(MAX_LIVE_LINES)
                            .mapIndexed { index, line ->
                                // The admin-only "url" field is deliberately ignored even for a
                                // host-level account.
                                val direct = directLiveUrl(line.liveString("directUrl"))
                                val protocol = line.liveString("protocol").liveLabel(16)
                                LiveLine(
                                    line.liveId("id"),
                                    line.liveString("name").liveLabel(32).ifBlank {
                                        "线路 ${index+1}"
                                    },
                                    if (direct != null) liveProtocol(direct, protocol)
                                    else protocol,
                                    direct,
                                )
                            }
                    if (lines.isEmpty()) return@mapNotNull null
                    val logo =
                        item.liveString("logo").takeIf {
                            it.startsWith("/api/live/logo/") &&
                                liveIdPattern.matches(it.removePrefix("/api/live/logo/"))
                        }
                    LiveChannel(
                        stableLiveKey(sourceId, id),
                        item.liveString("name").liveLabel().ifBlank { "未命名频道" },
                        item.optInt("number"),
                        item.liveString("group").liveLabel(50).ifBlank { "未分组" },
                        lines.distinctBy { it.id },
                        item.liveString("tvgId").liveLabel(120),
                        id,
                        logo,
                    )
                }
                .distinctBy { it.key }
        val recordings =
            document
                .optJSONArray("recordings")
                .liveObjects(1000)
                .map {
                    LiveRecording(
                        it.liveId("id"),
                        it.liveString("channelId"),
                        it.liveString("title").liveLabel().ifBlank { "频道录像" },
                        it.optLong("start"),
                        it.optLong("end"),
                        it.liveString("status"),
                    )
                }
                .distinctBy { it.id }
                .sortedByDescending { it.start }
        val settings = document.optJSONObject("settings")
        LiveHost(
            server,
            workspace,
            channels,
            recordings,
            document.optBoolean("admin"),
            settings?.optInt("timeshiftMinutes", 30)?.coerceIn(1, 180) ?: 30,
            settings?.optBoolean("software", true) ?: true,
            document.optBoolean("ffmpeg", true),
        )
    }

internal suspend fun LiveHost.guide(channelId: String): List<LiveProgram> {
    val request =
        Transport.request(Transport.url(server.origin, "/api/live/guide", "channelId" to channelId))
    val result = Transport.json(server.client, request)
    return result
        .optJSONArray("programs")
        .liveObjects(2048)
        .mapNotNull {
            val start = it.optLong("start")
            val end = it.optLong("end")
            if (start !in 1 until end || end > 253402300799L) return@mapNotNull null
            LiveProgram(
                it.liveString("title").liveLabel(110).ifBlank { "未命名节目" },
                start,
                end,
                it.liveString("description").liveLabel(500),
                it.optBoolean("catchup"),
            )
        }
        .sortedBy { it.start }
}

private fun LiveHost.post(action: String, body: JSONObject): Request =
    Transport.request(Transport.url(server.origin, "/api/live/$action"), body)
        .newBuilder()
        .header("X-Meridian-Workspace", workspace)
        .build()

internal fun liveMediaUrl(
    origin: String,
    sessionId: String,
    path: String,
    recording: Boolean,
): HttpUrl {
    val raw = path.substringBefore('?')
    if (
        path.length > 8192 ||
            path.any { it <= ' ' || it == '\\' || it == '#' } ||
            !liveIdPattern.matches(sessionId) ||
            !safeLivePath(raw)
    )
        throw IOException("invalid live path")
    val filename = if (recording) "recording.mp4" else "index.m3u8"
    if (raw != "/api/live/stream/$sessionId/$filename") throw IOException("unexpected live path")
    val base = origin.toHttpUrl()
    val url = base.resolve(path) ?: throw IOException("invalid live response")
    if (!base.sameLiveOrigin(url) || url.encodedPath != raw)
        throw IOException("unexpected live origin")
    return url
}

internal suspend fun LiveHost.play(request: LiveRequest, route: LiveRoute): LiveStream {
    val body = JSONObject()
    if (request.recording != null) body.put("recordingId", request.recording.id)
    else {
        body
            .put("channelId", requireNotNull(request.channel.remoteId))
            .put("lineId", request.channel.lines[route.line].id)
            .put("mode", route.mode)
        request.program?.let { body.put("start", it.start).put("end", it.end) }
    }
    // FFmpeg startup on the gateway is bounded separately and can exceed the short
    // read timeout for the ordinary library API. This client remains API-only.
    val client =
        server.client
            .newBuilder()
            .readTimeout(40, TimeUnit.SECONDS)
            .callTimeout(45, TimeUnit.SECONDS)
            .build()
    val response = Transport.json(client, post("play", body))
    val session = response.liveId("sessionId")
    try {
        val url =
            liveMediaUrl(
                server.origin,
                session,
                response.liveString("path"),
                request.recording != null,
            )
        val format = response.liveString("format")
        if (format != "hls" && format != "mp4") throw IOException("unsupported live format")
        return LiveStream(
            url.toString(),
            format,
            response.liveString("mode").ifBlank { route.mode },
            session,
            response.liveString("encoder").liveLabel(40),
        )
    } catch (e: Exception) {
        stopLive(session)
        throw e
    }
}

// This is also called during composition disposal. Do not tie the final stop to a cancelled UI job.
internal fun LiveHost.stopLive(id: String) {
    if (!liveIdPattern.matches(id)) return
    server.client
        .newCall(post("stop", JSONObject().put("sessionId", id)))
        .enqueue(
            object : Callback {
                override fun onFailure(call: Call, e: IOException) = Unit

                override fun onResponse(call: Call, response: Response) = response.close()
            }
        )
}

internal suspend fun LiveHost.schedule(
    channel: LiveChannel,
    line: Int,
    title: String,
    start: Long,
    end: Long,
) {
    if (!admin || !ffmpeg || channel.remoteId == null) throw LiveFailure("此设备没有录制权限")
    val body =
        JSONObject()
            .put("channelId", channel.remoteId)
            .put("lineId", channel.lines[line].id)
            .put("title", title.liveLabel())
            .put("start", start)
            .put("end", end)
    Transport.json(server.client, post("recordings", body))
}

internal suspend fun LiveHost.stopRecording(recording: LiveRecording) {
    if (!admin || !liveIdPattern.matches(recording.id)) throw LiveFailure("此设备没有录制权限")
    Transport.json(server.client, post("recordings/${recording.id}/stop", JSONObject()))
}
