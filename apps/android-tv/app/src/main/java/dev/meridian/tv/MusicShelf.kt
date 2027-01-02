package dev.meridian.tv

import android.content.Context
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import org.json.JSONArray
import org.json.JSONObject

// TV-only references. Music never writes to the video database or the paired device store.
internal data class MusicProfile(
    val liked: List<MusicTrack> = emptyList(),
    val recent: List<MusicTrack> = emptyList(),
    val lists: Map<String, List<MusicTrack>> = emptyMap(),
) {
    fun visible(index: MusicIndex): MusicProfile {
        val allowed = index.sources.associateBy { it.id }
        fun available(t: MusicTrack): Boolean =
            t.source == "host" ||
                allowed[t.source]?.let { it.revision.isEmpty() || t.version == it.revision } == true
        return MusicProfile(
            liked.filter(::available),
            recent.filter(::available),
            lists.mapValues { it.value.filter(::available) }.filterValues { it.isNotEmpty() },
        )
    }

    fun encode(): String {
        val refs = JSONArray()
        val ids = mutableMapOf<MusicTrack, Int>()
        fun keys(items: List<MusicTrack>): JSONArray {
            val array = JSONArray()
            for (song in items) {
                val ref = ids.getOrPut(song) {
                    refs.put(song.reference())
                    refs.length() - 1
                }
                array.put(ref)
            }
            return array
        }
        val doc = JSONObject().put("liked", keys(liked)).put("recent", keys(recent))
        val saved = JSONArray()
        for ((name, items) in lists) {
            saved.put(JSONObject().put("name", name).put("tracks", keys(items)))
        }
        return doc.put("lists", saved).put("tracks", refs).toString()
    }

    companion object {
        const val MAX_LIKED = 300
        const val MAX_RECENT = 80
        const val MAX_LISTS = 12
        const val MAX_TRACKS = 300

        fun decode(raw: String, index: MusicIndex): MusicProfile {
            if (raw.isBlank() || raw.length > 8 * 1024 * 1024) return MusicProfile()
            return runCatching {
                val doc = JSONObject(raw)
                val tracks = doc.getJSONArray("tracks")
                val refs = List(minOf(tracks.length(), MAX_LIKED + MAX_RECENT + MAX_LISTS * MAX_TRACKS)) { n ->
                    tracks.optJSONObject(n)?.let { parseMusicTrack(it) }
                }
                fun resolve(a: JSONArray, max: Int) =
                    List(minOf(max, a.length())) { n -> refs.getOrNull(a.optInt(n, -1)) }
                        .filterNotNull()
                val saved = doc.getJSONArray("lists")
                val lists = linkedMapOf<String, List<MusicTrack>>()
                for (i in 0 until minOf(MAX_LISTS, saved.length())) {
                    val row = saved.getJSONObject(i)
                    val name = row.getString("name").trim().take(50)
                    if (name.isNotEmpty()) lists[name] = resolve(row.getJSONArray("tracks"), MAX_TRACKS)
                }
                MusicProfile(
                    resolve(doc.getJSONArray("liked"), MAX_LIKED),
                    resolve(doc.getJSONArray("recent"), MAX_RECENT),
                    lists,
                ).visible(index)
            }.getOrDefault(MusicProfile())
        }
    }
}

private fun MusicTrack.reference(): JSONObject =
    JSONObject()
        .put("source", source)
        .put("id", id)
        .put("version", version)
        .put("title", title)
        .put("artist", artist)
        .put("album", album)
        .put("quality", quality)
        .put("duration", duration / 1000.0)
        .put("cover", cover)
        .put("playable", true)

internal fun MusicTrack.sameItem(other: MusicTrack): Boolean =
    source == other.source && id == other.id

internal class MusicShelf(private val context: Context, private val namespace: String) {
    var profile by mutableStateOf(MusicProfile())
        private set

    private var owner: String? = null
    private var writer: Channel<Pair<String, MusicProfile>>? = null
    private val prefs by lazy { context.getSharedPreferences("music-on-tv", Context.MODE_PRIVATE) }

    suspend fun attach(index: MusicIndex) {
        val key = "$namespace/${index.device}"
        if (key == owner) {
            profile = profile.visible(index)
            return
        }
        owner = null
        profile = MusicProfile()
        val restored = withContext(Dispatchers.IO) {
            MusicProfile.decode(prefs.getString(key, "").orEmpty(), index)
        }
        profile = restored
        owner = key
    }

    private fun update(next: MusicProfile) {
        val key = owner ?: return
        if (profile == next) return
        profile = next
        val updates = writer ?: Channel<Pair<String, MusicProfile>>(Channel.CONFLATED).also { messages ->
            writer = messages
            // One off-main writer, coalescing bursts while keeping the last user change.
            CoroutineScope(Dispatchers.IO).launch {
                for ((owner, snapshot) in messages) {
                    val encoded = snapshot.encode()
                    prefs.edit().putString(owner, encoded).apply()
                }
            }
        }
        updates.trySend(key to next)
    }

    fun heard(t: MusicTrack) {
        if (profile.recent.firstOrNull() == t) return
        update(profile.copy(recent = (listOf(t) + profile.recent.filterNot(t::sameItem)).take(MusicProfile.MAX_RECENT)))
    }

    fun clearRecent() = update(profile.copy(recent = emptyList()))

    fun toggle(t: MusicTrack): String {
        if (profile.liked.any(t::sameItem)) {
            update(profile.copy(liked = profile.liked.filterNot(t::sameItem)))
            return "已取消收藏"
        }
        if (profile.liked.size >= MusicProfile.MAX_LIKED) return "电视最多可收藏 300 首"
        update(profile.copy(liked = listOf(t) + profile.liked))
        return "已加入收藏"
    }

    fun save(name: String, queue: List<MusicTrack>): String? {
        val label = name.trim().take(50)
        if (label.isEmpty() || queue.isEmpty()) return "请输入歌单名称并选择曲目"
        if (label in profile.lists) return "该歌单名称已存在"
        if (queue.size > MusicProfile.MAX_TRACKS) return "电视歌单最多可保存 300 首"
        if (profile.lists.size >= MusicProfile.MAX_LISTS) return "电视最多可保存 12 份歌单"
        update(profile.copy(lists = profile.lists + (label to queue.toList())))
        return null
    }

    fun remove(name: String) = update(profile.copy(lists = profile.lists - name))

    fun close() {
        owner = null
        writer?.close()
        writer = null
    }
}
