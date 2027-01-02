package dev.meridian.tv

// Match only against content the current business endpoint has already authorized. A sync
// key cannot be converted into a file path, a VOD URL, or a channel tuning instruction.
internal fun PersonalLedger.recordFor(media: Media, key: String): Record? {
    val item = get("playback", key)
    val progress = item?.value as? PersonalValue.Position
    val history = get("history", key)?.takeIf { it.value == PersonalValue.Mark("video") }
    val favorite = get("favorite", key)?.value == PersonalValue.Mark("video")
    if (!favorite && history == null && progress == null) return null
    val duration =
        progress?.duration?.takeIf { it > 0 }?.let { (it * 1000).toLong() } ?: media.duration
    val position = progress?.let { (it.seconds * 1000).toLong() } ?: 0
    return Record(
        media.copy(duration = duration),
        savedPosition(position, duration),
        favorite,
        maxOf(history?.updatedAt ?: 0, if (progress != null) item.updatedAt else 0),
    )
}

internal fun PersonalLedger.mark(media: String, key: String, kind: String, enabled: Boolean) {
    edit(key, kind to if (enabled) PersonalValue.Mark(media) else null)
}

internal fun PersonalLedger.videoProgress(key: String, position: Long, duration: Long) {
    if (!acceptsProgress(key) || position < 0) return
    val history = "history" to PersonalValue.Mark("video")
    if (duration !in 1L..604800000L) edit(key, history)
    else
        edit(
            key,
            "playback" to
                PersonalValue.Position(
                    savedPosition(position, duration) / 1000.0,
                    duration / 1000.0,
                ),
            history,
        )
}

internal fun PersonalLedger.clearVideoHistory(media: Collection<Record>) {
    val keys = media.filter { it.seen > 0 }.mapNotNull { it.item.videoKey() }.distinct()
    editAll(keys, "playback" to null, "history" to null)
}

internal fun PersonalLedger.episode(
    uid: String,
    index: Int,
    pos: Long,
    duration: Long,
    finished: Boolean,
) {
    val key = vodKeyFor(uid) ?: return
    if (!acceptsProgress(key) || index !in 0..1999 || duration !in 1L..604800000L || pos < 0L)
        return
    edit(
        key,
        "episode" to
            PersonalValue.Episode(
                index,
                if (finished) 0.0 else pos.coerceAtMost(duration) / 1000.0,
                duration / 1000.0,
                finished,
            ),
        "history" to PersonalValue.Mark("vod"),
    )
    if (finished) edit(watchedKey(key, index), "watched" to PersonalValue.Watched(key, index))
}

internal fun PersonalLedger.watched(uid: String, index: Int, seen: Boolean) {
    val key = vodKeyFor(uid) ?: return
    if (index !in 0..1999) return
    edit(watchedKey(key, index), "watched" to if (seen) PersonalValue.Watched(key, index) else null)
    val position = get("episode", key)?.value as? PersonalValue.Episode
    if (position?.index == index && position.finished != seen) edit(key, "episode" to null)
    if (seen) mark("vod", key, "history", true)
}

internal fun PersonalLedger.clearVod(uid: String) {
    val key = vodKeyFor(uid) ?: return
    val watched = watchedBySeries[key].orEmpty()
    editAll(watched.map { watchedKey(key, it - 1) }, "watched" to null)
    edit(key, "episode" to null, "history" to null, "favorite" to null, "follow" to null)
}

internal fun PersonalLedger.vodRecord(
    uid: String,
    title: String,
    year: String = "",
    edition: String = "",
    fresh: List<Int> = emptyList(),
): VodSaved? {
    val key = vodKeyFor(uid) ?: return null
    val episode = get("episode", key)?.value as? PersonalValue.Episode
    val favorite = get("favorite", key)?.value == PersonalValue.Mark("vod")
    val follow = get("follow", key)?.value == PersonalValue.Mark("vod")
    val watched = watchedBySeries[key].orEmpty()
    val history = get("history", key)?.value == PersonalValue.Mark("vod")
    if (!favorite && !follow && episode == null && !history && watched.isEmpty()) return null
    val index = episode?.index ?: -1
    val finished = episode?.finished == true
    return VodSaved(
        uid,
        title,
        year,
        edition,
        favorite,
        follow,
        if (follow) fresh.filterNot { it in watched } else emptyList(),
        watched,
        index,
        ((episode?.seconds ?: 0.0) * 1000).toLong(),
        ((episode?.duration ?: 0.0) * 1000).toLong(),
        finished,
        history,
        listOf("episode", "history", "favorite", "follow").maxOf { get(it, key)?.updatedAt ?: 0L },
    )
}

internal fun PersonalLedger.liveMarks(channels: List<LiveChannel>, kind: String): List<String> =
    channels
        .mapNotNull { channel ->
            val key = channel.remoteId?.let { syncHash("live\n$it") } ?: return@mapNotNull null
            val item = get(kind, key)
            if (item?.value == PersonalValue.Mark("live")) channel.key to item.updatedAt else null
        }
        .sortedByDescending { it.second }
        .map { it.first }

internal fun PersonalLedger.preferences(): PersonalValue.Preference =
    get("preference", videoPreferenceKey)?.value as? PersonalValue.Preference
        ?: PersonalValue.Preference(1.0, true)

internal fun PersonalLedger.preference(rate: Double? = null, autoNext: Boolean? = null) {
    if (rate != null && rate !in 0.5..2.0) return
    val previous = preferences()
    edit(
        videoPreferenceKey,
        "preference" to
            PersonalValue.Preference(rate ?: previous.rate, autoNext ?: previous.autoNext),
    )
}

internal fun PersonalLedger.musicPrefs() =
    get("preference", musicPreferenceKey)?.value as? PersonalValue.MusicPref
        ?: PersonalValue.MusicPref(1.0, "off", false)

internal fun PersonalLedger.musicResume(track: MusicTrack): Long {
    val key = track.musicKey() ?: return 0
    val position = get("playback", key)?.value as? PersonalValue.Position ?: return 0
    if (track.duration > 0 && kotlin.math.abs(track.duration - position.duration * 1000) > 2000)
        return 0
    if (position.seconds < 3 || position.seconds >= position.duration - 2) return 0
    return (position.seconds * 1000).toLong()
}

internal fun PersonalLedger.musicProgress(track: MusicTrack, pos: Long, duration: Long) {
    val key = track.musicKey() ?: return
    if (!acceptsProgress(key) || duration !in 1..604800000L || pos < 0) return
    val saved = if (pos >= duration - 2000) 0.0 else pos / 1000.0
    edit(
        key,
        "playback" to PersonalValue.Position(saved, duration / 1000.0),
        "history" to PersonalValue.Mark("music"),
    )
}

internal fun PersonalLedger.musicItems(
    known: Map<String, MusicTrack>,
    kind: String,
): List<MusicTrack> =
    known
        .mapNotNull { (key, item) ->
            get(kind, key)
                ?.takeIf { it.value == PersonalValue.Mark("music") }
                ?.let { item to it.updatedAt }
        }
        .sortedByDescending { it.second }
        .map { it.first }
