package dev.meridian.tv

import java.io.IOException
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

private val digestFormat = Regex("[a-f0-9]{64}")
private const val HEX = "0123456789abcdef"

internal fun syncHash(value: String): String {
    val bytes = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
    return buildString(64) {
        for (byte in bytes) {
            append(HEX[(byte.toInt() ushr 4) and 15])
            append(HEX[byte.toInt() and 15])
        }
    }
}

internal fun Media.videoKey(): String? {
    if (kind != "video" || bytes <= 0 || modified <= 0) return null
    val name = path.substringAfterLast('/').substringAfterLast('\\')
    return if (name.isEmpty()) null else syncHash("video\n$name\n$bytes\n$modified")
}

internal fun vodKeyFor(uid: String): String? =
    if (digestFormat.matches(uid)) syncHash("vod\n$uid") else null

internal val videoPreferenceKey = syncHash("preference\nvideo")
internal val musicPreferenceKey = syncHash("preference\nmusic")

internal fun watchedKey(series: String, index: Int) = syncHash("watched\n$series\n$index")

internal fun MusicTrack.musicKey(): String? {
    if (source != "host" && !musicSourceId.matches(source)) return null
    if (id.isBlank() || id.length > 256 || id.any { it == '/' || it == '\\' || it.isISOControl() })
        return null
    return syncHash("music\n$source\n$id")
}

internal data class PersonalIdentity(
    val name: String,
    val space: String,
    val profile: String,
    val binding: String,
) {
    fun scope(connection: String) = syncHash("$connection\n$space\n$profile\n$binding")

    override fun toString() = "PersonalIdentity"
}

// The wire format is closed. Neither arbitrary host JSON nor Media objects can become edits.
internal sealed interface PersonalValue {
    data class Mark(val media: String) : PersonalValue

    data class Position(val seconds: Double, val duration: Double) : PersonalValue

    data class Episode(
        val index: Int,
        val seconds: Double,
        val duration: Double,
        val finished: Boolean,
    ) : PersonalValue

    data class Watched(val series: String, val index: Int) : PersonalValue

    data class Preference(val rate: Double, val autoNext: Boolean) : PersonalValue

    data class MusicPref(val rate: Double, val repeat: String, val shuffle: Boolean) :
        PersonalValue
}

internal data class PersonalKey(val kind: String, val key: String)

internal data class PersonalItem(
    val id: PersonalKey,
    val revision: Long,
    val value: PersonalValue?,
    val updatedAt: Long,
)

internal data class PersonalEdit(val id: PersonalKey, val base: Long, val value: PersonalValue?)

internal data class PersonalPage(
    val items: List<PersonalItem>,
    val cursor: Long,
    val more: Boolean,
)

internal data class PersonalAck(val applied: List<PersonalItem>, val conflicts: List<PersonalItem>)

private val supported =
    setOf("playback", "episode", "favorite", "history", "follow", "preference", "watched")

private fun PersonalKey.known() =
    kind in supported &&
        (kind != "preference" || key == videoPreferenceKey || key == musicPreferenceKey)

private fun invalid(): Nothing = throw IOException("invalid personal sync response")

private fun JSONObject.number(key: String): Long =
    (opt(key) as? Number)?.let { n ->
        n.toLong().takeIf { it >= 0 && it.toDouble() == n.toDouble() }
    } ?: invalid()

private fun JSONObject.decimal(key: String): Double =
    (opt(key) as? Number)?.toDouble()?.takeIf { it.isFinite() && it >= 0 } ?: invalid()

private fun JSONObject.personalKey(): PersonalKey {
    val kind = syncId("kind") ?: invalid()
    val key = (opt("key") as? String)?.takeIf(digestFormat::matches) ?: invalid()
    return PersonalKey(kind, key)
}

private fun JSONObject.personalValue(id: PersonalKey): PersonalValue? {
    if (!has("value")) invalid()
    if (isNull("value")) return null
    val body = optJSONObject("value") ?: invalid()
    return when (id.kind) {
        "playback",
        "episode" -> {
            val duration = body.decimal("duration")
            val seconds = body.decimal("seconds")
            if (duration !in 0.001..604800.0 || seconds > duration + 1) invalid()
            if (id.kind == "playback") PersonalValue.Position(seconds, duration)
            else
                PersonalValue.Episode(
                    body.number("index").takeIf { it <= 1999 }?.toInt() ?: invalid(),
                    seconds,
                    duration,
                    body.opt("finished") as? Boolean ?: invalid(),
                )
        }
        "favorite",
        "history",
        "follow" -> {
            val media = body.syncId("media") ?: invalid()
            if (media !in setOf("video", "book", "vod", "live", "music")) invalid()
            PersonalValue.Mark(media)
        }
        "watched" -> {
            val series = body.syncId("series")?.takeIf(digestFormat::matches) ?: invalid()
            val index = body.number("index").takeIf { it <= 1999 }?.toInt() ?: invalid()
            if (watchedKey(series, index) != id.key) invalid()
            PersonalValue.Watched(series, index)
        }
        "preference" -> {
            val rate = body.decimal("rate").takeIf { it in 0.5..2.0 } ?: invalid()
            if (id.key == musicPreferenceKey)
                PersonalValue.MusicPref(
                    rate,
                    body.syncId("repeat")?.takeIf { it in setOf("one", "all", "off") } ?: invalid(),
                    body.opt("shuffle") as? Boolean ?: invalid(),
                )
            else PersonalValue.Preference(rate, body.opt("autoNext") as? Boolean ?: invalid())
        }
        else -> invalid()
    }
}

internal fun PersonalEdit.json(): JSONObject {
    require(base >= 0 && id.known() && digestFormat.matches(id.key))
    val body =
        when (val data = value) {
            null -> JSONObject.NULL
            is PersonalValue.Mark -> {
                require(
                    id.kind in setOf("favorite", "history", "follow") &&
                        data.media in setOf("video", "vod", "live", "music") &&
                        (id.kind != "follow" || data.media == "vod")
                )
                JSONObject().put("media", data.media)
            }
            is PersonalValue.Position -> {
                require(
                    id.kind == "playback" &&
                        data.duration in 0.001..604800.0 &&
                        data.seconds in 0.0..data.duration + 1
                )
                JSONObject().put("seconds", data.seconds).put("duration", data.duration)
            }
            is PersonalValue.Episode -> {
                require(
                    id.kind == "episode" &&
                        data.index in 0..1999 &&
                        data.duration in 0.001..604800.0 &&
                        data.seconds in 0.0..data.duration + 1
                )
                JSONObject()
                    .put("index", data.index)
                    .put("seconds", data.seconds)
                    .put("duration", data.duration)
                    .put("finished", data.finished)
            }
            is PersonalValue.Watched -> {
                require(
                    id.kind == "watched" &&
                        data.index in 0..1999 &&
                        digestFormat.matches(data.series) &&
                        watchedKey(data.series, data.index) == id.key
                )
                JSONObject().put("series", data.series).put("index", data.index)
            }
            is PersonalValue.Preference -> {
                require(
                    id.kind == "preference" && id.key == videoPreferenceKey && data.rate in 0.5..2.0
                )
                JSONObject().put("autoNext", data.autoNext).put("rate", data.rate)
            }
            is PersonalValue.MusicPref -> {
                require(
                    id.kind == "preference" &&
                        id.key == musicPreferenceKey &&
                        data.rate in 0.5..2.0 &&
                        data.repeat in setOf("off", "one", "all")
                )
                JSONObject()
                    .put("shuffle", data.shuffle)
                    .put("repeat", data.repeat)
                    .put("rate", data.rate)
            }
        }
    return JSONObject().put("kind", id.kind).put("key", id.key).put("base", base).put("value", body)
}

internal fun personalEdits(encoded: String): List<PersonalEdit> {
    val array = JSONArray(encoded)
    return List(array.length()) { i ->
        val obj = array.getJSONObject(i)
        val id = obj.personalKey()
        if (!id.known()) invalid()
        PersonalEdit(id, obj.number("base"), obj.personalValue(id)).also { it.json() }
    }
}

private fun JSONObject.items(field: String, limit: Int, after: Long? = null): List<PersonalItem> {
    val items = getJSONArray(field)
    if (items.length() > limit) invalid()
    var previous = after ?: -1
    return buildList {
        for (i in 0 until items.length()) {
            val obj = items.getJSONObject(i)
            val id = obj.personalKey()
            val revision = obj.number("revision")
            if (after != null && revision <= previous) invalid()
            previous = revision
            // Unsupported records (for example book annotations) share the same cursor.
            if (id.known()) {
                add(PersonalItem(id, revision, obj.personalValue(id), obj.number("updatedAt")))
            }
        }
        if (after != null && number("cursor") < previous) invalid()
    }
}

internal class PersonalApi(private val server: Server, private val workspace: String) {
    private suspend fun call(action: String, body: JSONObject? = null): JSONObject {
        val url = Transport.url(server.origin, "/api/sync/me$action")
        val request = Transport.request(url, body).newBuilder().header("Cache-Control", "no-store")
        if (body != null) {
            if (!Regex("[A-Za-z0-9_-]{1,160}").matches(workspace)) invalid()
            request.header("X-Meridian-Workspace", workspace)
        }
        return Transport.json(server.client, request.build())
    }

    suspend fun identity(): PersonalIdentity {
        val doc = call("")
        return PersonalIdentity(
            doc.syncLabel("name", "", 64).ifBlank { invalid() },
            doc.syncId("spaceId") ?: invalid(),
            doc.syncId("profileId") ?: invalid(),
            doc.syncId("bindingId") ?: invalid(),
        )
    }

    suspend fun pull(identity: PersonalIdentity, after: Long): PersonalPage =
        withContext(Dispatchers.Default) {
            val doc =
                call("/pull", JSONObject().put("bindingId", identity.binding).put("after", after))
            val items = doc.items("items", 200, after)
            val next = doc.number("cursor")
            val more = doc.opt("more") as? Boolean ?: invalid()
            if (more && next <= after) invalid()
            PersonalPage(items, next, more)
        }

    suspend fun push(identity: PersonalIdentity, edits: List<PersonalEdit>): PersonalAck =
        withContext(Dispatchers.Default) {
            require(edits.size in 1..100 && edits.distinctBy { it.id }.size == edits.size)
            val payload = JSONArray()
            edits.forEach { payload.put(it.json()) }
            val doc =
                call(
                    "/push",
                    JSONObject().put("bindingId", identity.binding).put("changes", payload),
                )
            val result = PersonalAck(doc.items("applied", 100), doc.items("conflicts", 100))
            val received = result.applied + result.conflicts
            if (
                received.size != edits.size ||
                    received.map { it.id }.toSet() != edits.map { it.id }.toSet()
            )
                invalid()
            result
        }
}
