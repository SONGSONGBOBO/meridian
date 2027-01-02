package dev.meridian.tv

import java.io.IOException
import java.net.URI
import java.nio.charset.Charset
import java.util.Locale
import java.util.UUID
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okio.BufferedSource
import org.json.JSONArray
import org.json.JSONObject

internal const val MAX_LIST_BYTES = 2L * 1024 * 1024
internal const val MAX_LIVE_CHANNELS = 3000
internal const val MAX_LIVE_LINES = 16
internal const val MAX_LIVE_URL = 4096
internal const val MAX_LIVE_NUMBER = 99999

internal class LiveFailure(val feedback: String) : IOException(feedback)

// A direct address may contain a provider key. Never include it in exceptions, UI or logs.
internal data class LiveLine(
    val id: String,
    val name: String,
    val protocol: String,
    val url: String? = null,
) {
    override fun toString() = "LiveLine($protocol)"
}

internal data class LiveChannel(
    val key: String,
    val name: String,
    val number: Int,
    val group: String,
    val lines: List<LiveLine>,
    val tvgId: String = "",
    val remoteId: String? = null,
    val logo: String? = null,
)

internal data class LiveSource(
    val id: String,
    val name: String,
    val channels: List<LiveChannel>,
    val subscription: String? = null,
    val owner: String? = null,
    val origin: String? = null,
) {
    override fun toString() = "LiveSource(${channels.size})"
}

internal fun stableLiveKey(vararg parts: String): String =
    UUID.nameUUIDFromBytes(parts.joinToString("\u0000").toByteArray()).toString()

private val addressScheme = Regex("""(?i)^(?:https?|rtsp)://[^/?#]+""")

// Reject userinfo, control characters, Meridian invitations and short-lived gateway URLs.
// Plain LAN streams are supported on purpose. Only the caller's chosen URL is fetched.
internal fun directLiveUrl(value: String, subscription: Boolean = false): String? {
    val raw = value.trim()
    if (
        raw.length !in 1..MAX_LIVE_URL ||
            raw.any { it <= ' ' || it == '\\' || it == '|' || it == '\u007f' }
    )
        return null
    val prefix = addressScheme.find(raw)?.value ?: return null
    if ('@' in prefix || raw.contains("#meridian-", ignoreCase = true)) return null
    if (raw.startsWith("rtsp:", true)) {
        if (subscription) return null
        val uri = runCatching { URI(raw) }.getOrNull() ?: return null
        if (
            uri.host.isNullOrBlank() || uri.rawUserInfo != null || uri.port == 0 || uri.port > 65535
        )
            return null
        return "rtsp:" + raw.substringAfter(':')
    }
    val url = raw.toHttpUrlOrNull() ?: return null
    if (url.username.isNotEmpty() || url.password.isNotEmpty()) return null
    if (url.isLiveTicket()) return null
    return url.newBuilder().fragment(null).build().toString().takeIf { it.length <= MAX_LIVE_URL }
}

internal fun HttpUrl.isLiveTicket(): Boolean {
    val path = pathSegments.joinToString("/").lowercase(Locale.ROOT)
    return path.startsWith("api/live/") ||
        queryParameterNames.any { it.equals("ticket", true) || it.equals("meridian-ticket", true) }
}

internal fun liveProtocol(url: String, hint: String = ""): String {
    val path = url.substringBefore('?').lowercase(Locale.ROOT)
    val type =
        url.substringAfter('?', "")
            .split('&')
            .firstOrNull {
                it.substringBefore('=').lowercase(Locale.ROOT) in listOf("format", "type", "output")
            }
            ?.substringAfter('=')
            ?.lowercase(Locale.ROOT)
    return when {
        path.startsWith("rtsp:") -> "rtsp"
        hint.equals("hls", true) ||
            path.endsWith(".m3u8") ||
            path.endsWith(".m3u") ||
            type == "hls" ||
            type == "m3u8" -> "hls"
        hint.equals("dash", true) || path.endsWith(".mpd") || type == "mpd" || type == "dash" ->
            "dash"
        hint.equals("http-ts", true) || hint.equals("ts", true) || path.endsWith(".ts") -> "http-ts"
        hint.equals("mp4", true) || path.endsWith(".mp4") -> "mp4"
        else -> "http"
    }
}

internal fun liveText(input: BufferedSource): String {
    if (input.request(MAX_LIST_BYTES + 1)) throw LiveFailure("频道文件超过 2 MiB，请拆分后导入")
    val bytes = input.readByteArray()
    val text = bytes.toString(Charsets.UTF_8)
    return if ('\uFFFD' in text) bytes.toString(Charset.forName("GB18030")) else text
}

internal fun String.liveLabel(max: Int = 80): String =
    trim()
        .filterNot { it.isISOControl() || it in '\u202a'..'\u202e' || it in '\u2066'..'\u2069' }
        .take(max)

internal fun JSONObject.liveString(key: String): String = (opt(key) as? String).orEmpty().trim()

private data class LiveTag(
    val name: String = "",
    val group: String = "",
    val tvgId: String = "",
    val number: Int = 0,
)

private val attribute = Regex("""(?i)([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))""")
private val txtAddress =
    Regex("""(?i)#\s*(?=(?:[a-z]+://|\.{0,2}/|[^#$?/\s]{1,256}\.(?:m3u8|mpd|ts)(?:[?#$]|$)))""")
private val hlsDirective =
    Regex("""(?i)^#EXT-X-(?:STREAM-INF|TARGETDURATION|PART-INF|MEDIA-SEQUENCE|MAP|KEY|VERSION):""")

private fun txtFields(line: String): Pair<String, String>? {
    if (line.startsWith('"')) {
        var offset = 1
        val name = StringBuilder()
        while (offset < line.length && name.length <= 256) {
            val ch = line[offset++]
            if (ch != '"') name.append(ch)
            else if (line.getOrNull(offset) == '"') {
                name.append('"')
                offset++
            } else {
                while (line.getOrNull(offset)?.isWhitespace() == true) offset++
                if (line.getOrNull(offset) !in listOf(',', '，')) return null
                return name.toString() to line.drop(offset + 1).trim()
            }
        }
        return null
    }
    val comma = line.indexOfAny(charArrayOf(',', '，'))
    return if (comma < 0) null else line.take(comma).trim() to line.drop(comma + 1).trim()
}

private fun extInf(line: String, defaultGroup: String): LiveTag {
    // Commas inside quoted attributes belong to the value, not the channel title.
    var quote: Char? = null
    val comma =
        line.indexOfFirst {
            if (quote == it) quote = null
            else if (quote == null && (it == '"' || it == '\'')) quote = it
            it == ',' && quote == null
        }
    val attrs =
        attribute.findAll(if (comma < 0) line else line.take(comma)).associate {
            it.groupValues[1].lowercase(Locale.ROOT) to it.groupValues.drop(2).joinToString("")
        }
    return LiveTag(
        (if (comma < 0) "" else line.drop(comma + 1)).ifBlank { attrs["tvg-name"].orEmpty() },
        attrs["group-title"] ?: defaultGroup,
        attrs["tvg-id"].orEmpty(),
        attrs["tvg-chno"]?.toIntOrNull() ?: 0,
    )
}

// Bound nesting before passing untrusted subscription data to Android's recursive JSONTokener.
internal fun checkLiveJsonDepth(text: String) {
    var depth = 0
    var tokens = 0
    var quote: Char? = null
    var escaped = false
    for (c in text) {
        when {
            escaped -> escaped = false
            quote != null && c == '\\' -> escaped = true
            c == quote -> quote = null
            quote != null -> Unit
            c == '"' || c == '\'' -> quote = c
            c == '[' || c == '{' -> {
                tokens++
                if (++depth > 24) throw LiveFailure("频道列表嵌套过深")
            }
            c == ',' -> tokens++
            c == ']' || c == '}' -> if (--depth < 0) throw LiveFailure("频道列表格式有误")
        }
        if (tokens > 100_000) throw LiveFailure("频道列表过于复杂，请拆分后导入")
    }
    if (depth != 0 || quote != null) throw LiveFailure("频道列表不完整")
}

internal fun parseLiveList(
    text: String,
    sourceId: String,
    base: HttpUrl? = null,
    defaultName: String = "单独频道",
): List<LiveChannel> {
    if (text.length > MAX_LIST_BYTES || text.toByteArray().size > MAX_LIST_BYTES)
        throw LiveFailure("频道文件超过 2 MiB，请拆分后导入")
    val raw = text.removePrefix("\ufeff").trim()
    val channels = linkedMapOf<String, LiveChannel>()
    var lineCount = 0
    fun add(tag: LiveTag, address: String, lineName: String = "", protocol: String = "") {
        val value = address.trim()
        if (value.isBlank() || value.length > MAX_LIVE_URL || value.startsWith('#') || '|' in value)
            return
        val url =
            directLiveUrl(value)
                ?: run {
                    if (
                        base == null ||
                            value.startsWith("//") ||
                            ':' in value.substringBefore('/') ||
                            value.any { it.isISOControl() || it == '\\' }
                    )
                        return
                    val resolved = base.resolve(value) ?: return
                    if (!base.sameLiveOrigin(resolved)) return
                    directLiveUrl(resolved.toString()) ?: return
                }
        val name =
            tag.name.liveLabel().ifBlank {
                if (channels.isEmpty()) defaultName else "频道 ${channels.size+1}"
            }
        val group = tag.group.liveLabel(50).ifBlank { "未分组" }
        val tvg = tag.tvgId.liveLabel(120)
        val key = stableLiveKey(sourceId, group, tvg.ifBlank { name })
        val old = channels[key]
        val lines = old?.lines.orEmpty()
        if (lines.size >= MAX_LIVE_LINES || lines.any { it.url == url }) return
        if ((old == null && channels.size >= MAX_LIVE_CHANNELS) || ++lineCount > 6000)
            throw LiveFailure("频道过多，请拆分列表后导入")
        val line =
            LiveLine(
                stableLiveKey(key, url),
                lineName.liveLabel(32).ifBlank { "线路 ${lines.size+1}" },
                liveProtocol(url, protocol),
                url,
            )
        channels[key] =
            old?.copy(lines = lines + line)
                ?: LiveChannel(
                    key,
                    name,
                    tag.number.takeIf { it in 1..MAX_LIVE_NUMBER } ?: 0,
                    group,
                    listOf(line),
                    tvg,
                )
    }

    if (raw.startsWith('[') || raw.startsWith('{')) {
        checkLiveJsonDepth(raw)
        val items =
            if (raw.startsWith('[')) JSONArray(raw)
            else {
                val root = JSONObject(raw)
                root.optJSONArray("channels")
                    ?: root.optJSONArray("list")
                    ?: root.optJSONArray("items")
                    ?: root.optJSONArray("groups")
                    ?: JSONArray().put(root)
            }
        fun collection(entries: JSONArray, defaultGroup: String) {
            for (i in 0 until entries.length()) {
                val item = entries.optJSONObject(i)
                if (item == null) {
                    (entries.opt(i) as? String)?.let { add(LiveTag(group = defaultGroup), it) }
                    continue
                }
                val nested =
                    item.optJSONArray("channels")
                        ?: item.optJSONArray("items")
                        ?: item.optJSONArray("list")
                if (nested != null) {
                    collection(nested, item.liveString("name").ifBlank { defaultGroup })
                    continue
                }
                val tag =
                    LiveTag(
                        item.liveString("name").ifBlank { item.liveString("title") },
                        item
                            .liveString("group")
                            .ifBlank { item.liveString("groupTitle") }
                            .ifBlank { item.liveString("group-title") }
                            .ifBlank { defaultGroup },
                        item.liveString("tvgId").ifBlank { item.liveString("tvg-id") },
                        item.optInt("number"),
                    )
                fun readLine(obj: JSONObject, name: String = "") {
                    val url =
                        obj.liveString("url")
                            .ifBlank { obj.liveString("directUrl") }
                            .ifBlank { obj.liveString("playUrl") }
                            .ifBlank { obj.liveString("streamUrl") }
                    add(tag, url, name, obj.liveString("protocol"))
                }
                readLine(item)
                val lines =
                    item.optJSONArray("lines")
                        ?: item.optJSONArray("urls")
                        ?: item.optJSONArray("streams")
                        ?: continue
                for (j in 0 until lines.length()) {
                    when (val entry = lines.opt(j)) {
                        is String -> add(tag, entry)
                        is JSONObject -> readLine(entry, entry.liveString("name"))
                    }
                }
            }
        }
        collection(items, "")
    } else {
        if (raw.lineSequence().any { hlsDirective.containsMatchIn(it.trimStart()) }) {
            if (base == null) throw LiveFailure("这是播放清单，请用「单条地址」添加它的网址")
            add(LiveTag(name = defaultName), base.toString(), protocol = "hls")
            if (channels.isEmpty()) throw LiveFailure("无法使用此播放清单")
            return channels.values.toList()
        }
        var group = ""
        var tag: LiveTag? = null
        for (original in raw.lineSequence()) {
            val line = original.trim()
            if (line.length > MAX_LIVE_LINES * (MAX_LIVE_URL + 64)) {
                tag = null
                continue
            }
            when {
                line.isEmpty() -> continue
                line.startsWith("#EXTINF:", true) -> tag = extInf(line.take(4096), group)
                line.startsWith("#EXTGRP:", true) ->
                    tag = (tag ?: LiveTag()).copy(group = line.substringAfter(':'))
                line.startsWith('#') -> continue
                tag != null ||
                    addressScheme.containsMatchIn(line) ||
                    (',' !in line && '，' !in line) -> {
                    add(tag ?: LiveTag(group = group), line)
                    tag = null
                }
                else -> {
                    val (name, address) = txtFields(line) ?: continue
                    if (address.equals("#genre#", true)) group = name
                    else if (name.isNotEmpty()) {
                        for (route in address.splitToSequence(txtAddress)) {
                            val label =
                                route.substringAfterLast('$', "").takeIf {
                                    it.isNotEmpty() &&
                                        it.length <= 32 &&
                                        it.none { c -> c in "/?&=#," }
                                }
                            val link = if (label != null) route.substringBeforeLast('$') else route
                            add(LiveTag(name, group), link, label.orEmpty())
                        }
                    }
                }
            }
        }
    }
    if (channels.isEmpty()) throw LiveFailure("没有可用频道，请检查列表或使用 HTTP、HTTPS、RTSP 地址")
    return channels.values.toList()
}

// Keep manually assigned numbers where possible and make every remaining number unique.
internal fun numberLiveChannels(input: List<LiveChannel>): List<LiveChannel> {
    val reserved = input.mapTo(mutableSetOf()) { it.number }
    val used = mutableSetOf<Int>()
    var next = 1
    return input.map { channel ->
        if (channel.number in 1..MAX_LIVE_NUMBER && used.add(channel.number)) channel
        else {
            while (next in reserved) next++
            channel.copy(number = next++)
        }
    }
}

internal fun HttpUrl.sameLiveOrigin(other: HttpUrl) =
    scheme == other.scheme && host == other.host && port == other.port
