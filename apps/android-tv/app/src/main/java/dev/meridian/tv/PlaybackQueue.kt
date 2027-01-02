package dev.meridian.tv

import java.io.IOException
import kotlin.math.floor
import org.json.JSONObject

internal const val PLAYBACK_QUEUE_PAGE_SIZE = 60
private const val MAX_FOLDER_LIMIT = 200
private const val MAX_LOGICAL_PATH = 4096

enum class PlaybackQueueKind(
    val wire: String,
    val label: String,
    val listTitle: String,
) {
    VIDEO("video", "视频", "视频列表"),
    AUDIO("audio", "音乐", "音乐列表");

    companion object {
        fun fromMediaKind(kind: String): PlaybackQueueKind? =
            entries.firstOrNull { it.wire == kind }
    }
}

internal class QueueResponseException(message: String) : IOException(message)

internal data class PlaybackQueuePage(
    val path: String,
    val items: List<Media>,
    val offset: Int,
    val total: Int,
    val previewIndex: Int? = null,
) {
    val nextOffset: Int?
        get() {
            if (items.isEmpty() || offset < 0 || total < offset) return null
            val remaining = total - offset
            if (items.size >= remaining) return null
            return saturatedOffset(offset, items.size)
        }
}

internal data class PlaybackQueueState(
    val kind: PlaybackQueueKind? = null,
    val parent: String = "",
    val items: List<Media> = emptyList(),
    val offset: Int = 0,
    val total: Int = 0,
    val loading: Boolean = false,
    val advancing: Boolean = false,
    val fallback: Boolean = false,
    val autoAdvance: Boolean = true,
    val error: String = "",
) {
    val active: Boolean
        get() = kind != null

    fun indexOf(path: String): Int = items.indexOfFirst { it.path == path }

    fun globalIndex(path: String): Int? =
        indexOf(path).takeIf { it >= 0 }?.let { saturatedOffset(offset, it) }

    fun totalCount(): Int =
        maxOf(total.coerceAtLeast(0), saturatedOffset(offset, items.size))
}

internal sealed interface PlaybackQueueMove {
    data class Select(val item: Media, val index: Int) : PlaybackQueueMove

    data class Load(val direction: Int, val offset: Int, val limit: Int) : PlaybackQueueMove

    data object None : PlaybackQueueMove
}

internal fun playbackParent(path: String): String {
    if (path.isEmpty()) return ""
    val slash = path.lastIndexOf('/')
    return when {
        slash < 0 -> ""
        slash == 0 -> "/"
        slash == 2 && path.length > 2 && path[1] == ':' && path[0].isLetter() ->
            path.substring(0, 3)
        else -> path.substring(0, slash)
    }
}

internal fun saturatedOffset(offset: Int, count: Int): Int =
    (offset.coerceAtLeast(0).toLong() + count.coerceAtLeast(0).toLong())
        .coerceAtMost(Int.MAX_VALUE.toLong())
        .toInt()

internal fun PlaybackQueueState.move(
    currentPath: String,
    direction: Int,
    pageSize: Int = PLAYBACK_QUEUE_PAGE_SIZE,
): PlaybackQueueMove {
    if (direction != -1 && direction != 1) return PlaybackQueueMove.None
    val index = indexOf(currentPath)
    if (index < 0) return PlaybackQueueMove.None

    val adjacent = index + direction
    if (adjacent in items.indices)
        return PlaybackQueueMove.Select(items[adjacent], adjacent)

    val size = pageSize.coerceAtLeast(1)
    val start = offset.coerceAtLeast(0)
    val end = saturatedOffset(start, items.size)
    val count = total.coerceAtLeast(end)
    if (direction < 0 && start > 0) {
        val previous = (start - size).coerceAtLeast(0)
        return PlaybackQueueMove.Load(-1, previous, start - previous)
    }
    if (direction > 0 && end < count) {
        return PlaybackQueueMove.Load(1, end, size)
    }
    return PlaybackQueueMove.None
}

internal fun PlaybackQueuePage.resolveAgainst(
    direction: Int,
    current: PlaybackQueueState,
    pageSize: Int = PLAYBACK_QUEUE_PAGE_SIZE,
): Int? {
    if (this.items.isEmpty() || current.items.isEmpty()) return null
    val paths = current.items.mapTo(hashSetOf()) { it.path }
    val start = current.offset.coerceAtLeast(0)
    val currentEnd = saturatedOffset(start, current.items.size)
    val size = pageSize.coerceAtLeast(1)
    return when (direction) {
        -1 -> {
            val expected = (start - size).coerceAtLeast(0)
            if (
                start > 0 &&
                    offset == expected &&
                    saturatedOffset(offset, items.size) == start &&
                    items.none { it.path in paths }
            )
                items.lastIndex
            else null
        }
        1 -> {
            val expected = currentEnd
            if (offset == expected && items.none { it.path in paths }) 0 else null
        }
        else -> null
    }
}

private fun JSONObject.requiredNonNegativeInt(name: String): Int {
    if (!has(name) || isNull(name)) throw QueueResponseException("missing $name")
    val number = opt(name) as? Number ?: throw QueueResponseException("invalid $name")
    val value = number.toDouble()
    if (!value.isFinite() || value < 0 || value != floor(value) || value > Int.MAX_VALUE)
        throw QueueResponseException("invalid $name")
    return value.toInt()
}

private fun validLogicalPath(path: String): Boolean =
    path.isNotEmpty() &&
        path.length <= MAX_LOGICAL_PATH &&
        '\u0000' !in path &&
        '\\' !in path &&
        !path.endsWith('/') &&
        path.split('/').none { it == ".." }

internal fun parsePlaybackQueuePage(
    response: JSONObject,
    requestedPath: String,
    kind: PlaybackQueueKind,
    around: String? = null,
    offset: Int = 0,
    limit: Int = PLAYBACK_QUEUE_PAGE_SIZE,
): PlaybackQueuePage {
    if (limit !in 1..MAX_FOLDER_LIMIT || offset < 0)
        throw QueueResponseException("invalid page request")
    val size = limit
    val resolvedPath =
        response.opt("path") as? String ?: throw QueueResponseException("missing path")
    if (resolvedPath != requestedPath) throw QueueResponseException("folder changed")
    val matched = response.requiredNonNegativeInt("matched")
    val raw = response.optJSONArray("entries") ?: throw QueueResponseException("missing entries")

    val preview =
        if (response.has("previewIndex") && !response.isNull("previewIndex"))
            response.requiredNonNegativeInt("previewIndex")
        else null
    val anchor = around
    if (anchor != null) {
        if (!validLogicalPath(anchor) || playbackParent(anchor) != requestedPath)
            throw QueueResponseException("invalid around")
        if (preview == null || preview >= matched) throw QueueResponseException("missing preview")
    } else if (preview != null) {
        throw QueueResponseException("unexpected preview")
    }
    val pageOffset =
        if (anchor != null) {
            val index = preview ?: throw QueueResponseException("missing preview")
            index - index % size
        } else {
            if (offset > matched) throw QueueResponseException("offset out of range")
            offset
        }
    val remaining = matched - pageOffset
    if (remaining < 0) throw QueueResponseException("page out of range")
    val expected = minOf(size, remaining)
    if (raw.length() != expected) throw QueueResponseException("incomplete page")

    val seen = hashSetOf<String>()
    val items =
        buildList {
            for (index in 0 until raw.length()) {
                val entry = raw.optJSONObject(index) ?: throw QueueResponseException("entry")
                val path = entry.opt("path") as? String ?: throw QueueResponseException("path")
                if (!validLogicalPath(path) || playbackParent(path) != requestedPath)
                    throw QueueResponseException("entry path")
                if (entry.optBoolean("isDir")) throw QueueResponseException("directory entry")
                val entryKind = entry.opt("kind") as? String
                if (entryKind != kind.wire) throw QueueResponseException("kind mismatch")
                if (!entry.has("size") || entry.isNull("size"))
                    throw QueueResponseException("size")
                val bytes = entry.optLong("size", -1)
                if (bytes <= 0) throw QueueResponseException("empty file")
                if (!seen.add(path)) throw QueueResponseException("duplicate entry")
                val name =
                    (entry.opt("name") as? String)
                        ?.trim()
                        ?.takeIf { it.isNotEmpty() }
                        ?: path.substringAfterLast('/')
                val duration =
                    (entry.optJSONObject("video")?.optDouble("durationSecs", 0.0) ?: 0.0)
                        .takeIf { it > 0 }
                        ?.times(1000)
                        ?.toLong()
                        ?: 0L
                add(
                    Media(
                        path,
                        name,
                        kind.wire,
                        bytes,
                        entry.optLong("modifiedAt", 0).coerceAtLeast(0),
                        duration,
                    )
                )
            }
        }
    if (anchor != null) {
        val index = preview ?: throw QueueResponseException("missing preview")
        val local = index - pageOffset
        if (local !in items.indices || items[local].path != anchor)
            throw QueueResponseException("preview page")
    }
    return PlaybackQueuePage(
        resolvedPath,
        items,
        pageOffset,
        matched,
        preview,
    )
}

internal suspend fun Server.mediaFolder(
    path: String,
    kind: PlaybackQueueKind,
    around: String? = null,
    offset: Int = 0,
    limit: Int = PLAYBACK_QUEUE_PAGE_SIZE,
): PlaybackQueuePage {
    require(limit in 1..MAX_FOLDER_LIMIT) { "无效的分页大小" }
    require(offset >= 0) { "无效的分页偏移" }
    val anchor = around?.takeIf { it.isNotEmpty() }
    require(anchor == null || (validLogicalPath(anchor) && playbackParent(anchor) == path)) {
        "无效的目录锚点"
    }
    val params =
        buildList {
            add("path" to path)
            add("kind" to kind.wire)
            if (anchor != null) add("around" to anchor)
            add("offset" to offset.toString())
            add("limit" to limit.toString())
        }
    val response =
        Transport.json(
            client,
            Transport.request(Transport.url(origin, "/api/media/folder", *params.toTypedArray()))
                .newBuilder()
                .header("Cache-Control", "no-store")
                .build(),
        )
    return parsePlaybackQueuePage(response, path, kind, anchor, offset, limit)
}

internal fun queueFailureText(error: Throwable): String =
    when {
        error is HttpFailure && error.status == 404 -> "当前服务不支持同类列表"
        error is QueueResponseException -> "当前服务未按类型返回列表"
        error is HttpFailure && error.status in listOf(401, 403) -> "没有读取此目录的权限"
        else -> "同类列表暂时无法读取"
    }
