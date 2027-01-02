@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.content.Context
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.*
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import kotlinx.coroutines.*
import org.json.JSONObject

internal data class MusicOrigin(
    val id: String, val name: String, val aggregate: Boolean, val revision: String = "",
)

internal data class MusicIndex(
    val workspace: String, val sources: List<MusicOrigin>, val device: String = "guest",
)

internal data class MusicTrack(
    val source: String,
    val id: String,
    val version: String,
    val title: String,
    val artist: String,
    val album: String,
    val quality: String,
    val duration: Long,
    val cover: Boolean,
) {
    fun url(server: Server, workspace: String, kind: String, size: Int = 144): String =
        Transport.url(
                server.origin,
                if (kind == "lyrics") "/api/music/lyrics" else "/api/music/media",
                "w" to workspace,
                "source" to source,
                "id" to id,
                "v" to version,
                "kind" to kind,
                "size" to size.toString(),
            )
            .toString()

    fun item(server: Server, workspace: String): MediaItem =
        MediaItem.Builder()
            .setMediaId("$source/$id")
            .setUri(url(server, workspace, "audio"))
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle(title)
                    .setArtist(artist)
                    .setAlbumTitle(album)
                    .build()
            )
            .build()
}

internal data class MusicPage(val items: List<MusicTrack>, val more: Boolean)

internal val musicSourceId = Regex("[a-f0-9-]{36}")

internal fun parseMusicTrack(t: JSONObject): MusicTrack? {
    val source = t.optString("source")
    if (!t.optBoolean("playable") || source != "host" && !musicSourceId.matches(source)) return null
    val id = t.optString("id")
    val version = t.optString("version")
    if (id.isBlank() || id.length > 256 || version.isBlank() || version.length > 128) return null
    val title = t.optString("title").take(256)
    if (title.isBlank()) return null
    return MusicTrack(
        source, id, version, title, t.optString("artist").take(256), t.optString("album").take(256),
        t.optString("quality").take(100),
        (t.optDouble("duration", 0.0) * 1000).toLong().coerceIn(0L, 604800000L),
        t.optBoolean("cover"),
    )
}

private suspend fun Server.musicGet(path: String, vararg pairs: Pair<String, String>) =
    Transport.json(client, Transport.request(Transport.url(origin, path, *pairs)))

internal suspend fun Server.musicIndex(): MusicIndex {
    val doc = musicGet("/api/music/library")
    val all = doc.getJSONArray("sources")
    val visible = buildList {
        for (i in 0 until minOf(32, all.length())) {
            val s = all.getJSONObject(i)
            if (s.optBoolean("enabled") && !s.optBoolean("needsKey") && s.optBoolean("shared")) {
                val id = s.getString("id")
                if (musicSourceId.matches(id))
                    add(MusicOrigin(id, s.getString("name"), s.optBoolean("aggregate"), s.optString("revision")))
            }
        }
    }
    return MusicIndex(doc.getString("workspaceId"), visible,
        if (doc.isNull("device")) "guest" else doc.getString("device"))
}

internal suspend fun Server.musicTracks(source: String, term: String, page: Int): MusicPage {
    require(page in 0..250)
    val data =
        if (source == "host")
            musicGet(
                "/api/music/tracks",
                "q" to term,
                "limit" to "40",
                "offset" to (40 * page).toString(),
            )
        else {
            require(musicSourceId.matches(source))
            musicGet("/api/music/sources/$source/tracks", "q" to term, "page" to page.toString())
        }
    val all = data.getJSONArray("items")
    val entries = buildList {
        for (i in 0 until minOf(40, all.length())) {
            val t = all.getJSONObject(i)
            val track = parseMusicTrack(t) ?: continue
            if (track.source == source) add(track)
        }
    }
    return MusicPage(entries, data.optBoolean("more"))
}

internal data class MusicLine(val ms: Long, val value: String)

internal fun lyricLines(text: String): List<MusicLine> {
    val time = Regex("""\[(\d{1,4}):([0-5]\d)(?:[.:](\d{1,3}))?\]""")
    val offset =
        Regex("""(?i)\[offset:([+-]?\d+)\]""").find(text)?.groupValues?.get(1)?.toLongOrNull() ?: 0L
    val plain = mutableListOf<MusicLine>()
    val timed = mutableListOf<MusicLine>()
    for (raw in text.lineSequence().take(5000)) {
        val line = raw.replace(time, "").trim()
        if (line.isBlank() || line.startsWith("[")) continue
        val tags = time.findAll(raw).take(20).toList()
        if (tags.isEmpty()) plain += MusicLine(-1, line)
        for (tag in tags) {
            val (_, m, s, frac) = tag.groupValues
            timed +=
                MusicLine(
                    (m.toLong() * 60000 + s.toLong() * 1000 + frac.padEnd(3, '0').toLong() + offset)
                        .coerceAtLeast(0),
                    line,
                )
        }
        if (timed.size >= 5000) break
    }
    return if (timed.isEmpty()) plain else timed.sortedBy { it.ms }
}

internal suspend fun Server.musicLyrics(track: MusicTrack, workspace: String): List<MusicLine> {
    val result =
        musicGet(
            "/api/music/lyrics",
            "w" to workspace,
            "source" to track.source,
            "v" to track.version,
            "id" to track.id,
        )
    return if (result.isNull("text")) emptyList() else lyricLines(result.getString("text"))
}

// Session-specific and lazy. A search or navigation never changes the player's current items.
internal class MusicDeck(
    private val context: Context,
    val session: Session,
    val personal: PersonalLedger? = null,
) {
    val shelf = MusicShelf(context, session.info.namespace)
    private var known by mutableStateOf<Map<String, MusicTrack>>(emptyMap())
    private var heard: MusicTrack? = null
    val profile by derivedStateOf {
        val data = personal ?: return@derivedStateOf shelf.profile
        MusicProfile(
            data.musicItems(known, "favorite").take(MusicProfile.MAX_LIKED),
            data.musicItems(known, "history").take(MusicProfile.MAX_RECENT),
            shelf.profile.lists,
        )
    }

    fun catalog(index: MusicIndex, rows: List<MusicTrack>) {
        if (personal == null) return
        val allowed = index.sources.associateBy { it.id }
        fun visible(track: MusicTrack) = track.source == "host" ||
            allowed[track.source]?.let { it.revision.isEmpty() || it.revision == track.version } == true
        known = buildMap {
            for (track in rows) {
                if (size >= 1500) break
                if (visible(track)) track.musicKey()?.let { put(it, track) }
            }
            for ((key, track) in known) {
                if (size >= 1500) break
                if (key !in this && visible(track)) put(key, track)
            }
        }
    }

    fun toggleLike(track: MusicTrack): String {
        val data = personal ?: return shelf.toggle(track)
        val key = track.musicKey() ?: return "电视无法同步此曲目"
        val liked = data.get("favorite", key)?.value == PersonalValue.Mark("music")
        data.mark("music", key, "favorite", !liked)
        return if (liked) "已取消收藏" else "已加入收藏"
    }

    fun clearRecent() {
        val data = personal ?: return shelf.clearRecent()
        data.editAll(profile.recent.mapNotNull { it.musicKey() }, "history" to null, "playback" to null)
    }

    fun savePosition(complete: Boolean = false) {
        val track = heard ?: return
        if (player?.currentMediaItem?.mediaId == "${track.source}/${track.id}")
            personal?.musicProgress(track, if (complete) 0L else progress, duration)
    }
    private val tasks = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var receipt: MusicDelivery? = null
    var visible by mutableStateOf(false)
    var listing by mutableStateOf<MusicIndex?>(null)
    var filter by mutableStateOf("host")
    var query by mutableStateOf("")
    var page by mutableIntStateOf(0)
    var queue by mutableStateOf<List<MusicTrack>>(emptyList())
    var current by mutableIntStateOf(-1)
    var playing by mutableStateOf(false)
    var failure by mutableStateOf("")
    var shuffled by mutableStateOf(false)
    var repeat by mutableIntStateOf(Player.REPEAT_MODE_OFF)
    var rate by mutableDoubleStateOf(1.0)
        private set
    private var player: ExoPlayer? = null
    private var controls: MediaSession? = null
    val song
        get() = queue.getOrNull(current)

    val progress
        get() = player?.currentPosition?.coerceAtLeast(0L) ?: 0L

    val duration
        get() = player?.duration?.takeIf { it > 0 } ?: song?.duration ?: 0L

    private fun engine(): ExoPlayer {
        player?.let {
            return it
        }
        val p =
            ExoPlayer.Builder(context)
                .setMediaSourceFactory(
                    DefaultMediaSourceFactory(OkHttpDataSource.Factory(session.server.client))
                )
                .setAudioAttributes(AudioAttributes.DEFAULT, true)
                .setHandleAudioBecomingNoisy(true)
                .build()
        p.addListener(
            object : Player.Listener {
                override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                    if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO ||
                        reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT) {
                        heard?.let { personal?.musicProgress(it, 0L, it.duration) }
                    }
                    heard = null
                    current = p.currentMediaItemIndex
                }

                override fun onIsPlayingChanged(isPlaying: Boolean) {
                    playing = isPlaying
                    if (!isPlaying) savePosition(p.playbackState == Player.STATE_ENDED)
                }

                override fun onEvents(player: Player, events: Player.Events) {
                    val track = song ?: return
                    if (!player.isPlaying || current != player.currentMediaItemIndex) return
                    if (!events.contains(Player.EVENT_IS_PLAYING_CHANGED) &&
                        !events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION)) return
                    if (personal == null) shelf.heard(track)
                    else if (heard != track) {
                        track.musicKey()?.let { key ->
                            heard = track
                            personal.beginPlayback(key)
                            personal.mark("music", key, "history", true)
                            listing?.let { catalog(it, listOf(track)) }
                        }
                    }
                    val pending = receipt ?: return
                    receipt = null
                    if (pending.track != track) return
                    tasks.launch {
                        try {
                            session.server.confirmMusic(pending)
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            if (song == track) failure = "接力未确认，请检查原设备是否仍在播放"
                        }
                    }
                }

                override fun onPlayerError(error: PlaybackException) {
                    failure = "播放失败，请检查来源、授权或切换音频格式"
                }
            }
        )
        p.repeatMode = repeat
        p.shuffleModeEnabled = shuffled
        if (personal != null) p.setPlaybackSpeed(rate.toFloat())
        player = p
        return p
    }

    fun select(items: List<MusicTrack>, at: Int, delivery: MusicDelivery? = null) {
        val info = listing ?: return
        if (at !in items.indices) return
        if (delivery != null && (delivery.workspace != info.workspace || delivery.track != items[at])) return
        savePosition()
        heard = null
        receipt = delivery
        val p = engine()
        queue = items.toList()
        current = at
        val start = delivery?.position ?: personal?.musicResume(items[at]) ?: 0L
        p.setMediaItems(queue.map { it.item(session.server, info.workspace) }, at, start)
        start(p)
    }

    fun enqueue(t: MusicTrack): String {
        val info = listing ?: return "请先连接主机"
        if (queue.size >= 500) return "待播队列已满"
        queue = queue + t
        if (current < 0) current = 0
        player?.addMediaItem(t.item(session.server, info.workspace))
        return "已添加到队列 · ${queue.size} 首"
    }

    fun jump(at: Int) {
        if (at !in queue.indices) return
        receipt = null
        val p = player ?: return select(queue, at)
        savePosition()
        p.seekToDefaultPosition(at)
        start(p)
    }

    fun remove(at: Int) {
        if (at !in queue.indices || at == current) return
        val next = if (at < current) current - 1 else current
        queue = queue.filterIndexed { i, _ -> i != at }
        current = next
        player?.removeMediaItem(at)
    }

    fun clear() {
        suspendAudio()
        queue = emptyList()
        current = -1
        player?.clearMediaItems()
        failure = ""
    }

    private fun start(p: ExoPlayer) {
        failure = ""
        if (controls == null)
            controls = MediaSession.Builder(context, p).setId("meridian.music").build()
        if (p.playbackState == Player.STATE_ENDED) p.seekToDefaultPosition()
        if (p.playbackState == Player.STATE_IDLE) p.prepare()
        p.play()
    }

    fun toggle() {
        val p = player ?: return select(queue, current)
        if (p.mediaItemCount == 0) return
        if (p.playWhenReady && p.playbackState != Player.STATE_ENDED && failure.isEmpty()) p.pause()
        else start(p)
    }

    fun move(step: Int) {
        if (queue.isEmpty()) return
        receipt = null
        val p = player ?: return select(queue, (current + step + queue.size) % queue.size)
        savePosition()
        if (step > 0) {
            if (p.hasNextMediaItem()) p.seekToNextMediaItem() else p.seekToDefaultPosition(0)
        } else {
            if (p.hasPreviousMediaItem()) p.seekToPreviousMediaItem()
            else p.seekToDefaultPosition(queue.lastIndex)
        }
        start(p)
    }

    fun seek(ms: Long) {
        player?.seekTo(ms.coerceIn(0L, duration))
    }

    fun cycle() {
        repeat = (repeat + 1) % 3
        player?.repeatMode = repeat
        savePreferences()
    }

    fun shuffle() {
        shuffled = !shuffled
        player?.shuffleModeEnabled = shuffled
        savePreferences()
    }

    fun cycleRate() {
        val values = listOf(0.5, 0.75, 1.0, 1.25, 1.5, 2.0)
        rate = values.firstOrNull { it > rate } ?: values.first()
        player?.setPlaybackSpeed(rate.toFloat())
        savePreferences()
    }

    private fun savePreferences() {
        val value = PersonalValue.MusicPref(rate, listOf("off", "one", "all")[repeat], shuffled)
        personal?.edit(musicPreferenceKey, "preference" to value)
    }

    fun applyPreferences(value: PersonalValue.MusicPref) {
        shuffled = value.shuffle
        repeat = listOf("off", "one", "all").indexOf(value.repeat).coerceAtLeast(0)
        rate = value.rate
        player?.repeatMode = repeat
        player?.shuffleModeEnabled = shuffled
        player?.setPlaybackSpeed(rate.toFloat())
    }

    fun suspendAudio() {
        receipt = null
        savePosition()
        controls?.release()
        controls = null
        player?.pause()
        player?.stop()
        playing = false
    }

    fun release() {
        tasks.cancel()
        shelf.close()
        suspendAudio()
        player?.release()
        player = null
    }
}

@Composable
internal fun rememberMusicDeck(
    session: Session,
    video: Boolean,
    personal: PersonalLedger? = null,
): MusicDeck? {
    if (!session.info.music) return null
    val context = LocalContext.current.applicationContext
    val deck = remember(session, personal) { MusicDeck(context, session, personal) }
    if (personal != null) {
        val settings = personal.musicPrefs()
        LaunchedEffect(deck, settings) { deck.applyPreferences(settings) }
        LaunchedEffect(deck, deck.playing) {
            while (deck.playing) {
                delay(10000)
                deck.savePosition()
            }
        }
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(deck, lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) deck.suspendAudio()
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            deck.release()
        }
    }
    LaunchedEffect(video, deck) { if (video) deck.suspendAudio() }
    return deck
}
