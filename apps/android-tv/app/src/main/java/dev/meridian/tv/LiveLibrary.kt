package dev.meridian.tv

import android.content.Context
import android.net.Uri
import androidx.compose.runtime.*
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okio.buffer
import okio.source

internal enum class LiveImport(val title: String) {
    SUBSCRIPTION("订阅网址"),
    SINGLE("单条地址"),
    FILE("本地文件"),
    TEXT("粘贴列表"),
}

internal fun liveFeedback(e: Exception): String =
    when (e) {
        is LiveFailure -> e.feedback
        is HttpFailure -> e.forViewer()
        is IOException -> "读取失败，请检查网络、来源和访问权限"
        else -> "无法读取频道，请检查文件格式和内容"
    }

internal fun preferredLiveLine(channel: LiveChannel): Int =
    channel.lines.indexOfFirst { it.url != null }.coerceAtLeast(0)

internal enum class LiveFilter(val title: String) {
    ALL("全部频道"),
    FAVORITE("我的收藏"),
    RECENT("最近收看"),
    GROUP("分组"),
}

internal fun filterLiveChannels(
    all: List<LiveChannel>,
    filter: LiveFilter,
    group: String,
    query: String,
    favorites: Set<String>,
    recent: List<String>,
): List<LiveChannel> {
    val entries =
        when (filter) {
            LiveFilter.ALL -> all
            LiveFilter.GROUP -> all.filter { it.group == group }
            LiveFilter.FAVORITE -> all.filter { it.key in favorites }
            LiveFilter.RECENT ->
                all.associateBy { it.key }.let { map -> recent.mapNotNull(map::get) }
        }
    val term = query.trim()
    if (term.isEmpty()) return entries
    return entries.filter {
        it.name.contains(term, true) ||
            it.group.contains(term, true) ||
            it.tvgId.contains(term, true) ||
            it.number.toString().startsWith(term)
    }
}

// Owned by TvModel, allowing memory-only imports even on boxes without Android Keystore.
// UI state changes on the main thread. A single mutex serializes vault reads and writes.
internal class LiveLibrary(
    private val context: Context,
    private val scope: CoroutineScope,
    private val accounts: Accounts,
    private val store: LiveStore = LiveStore(context),
    private val personal: PersonalSync? = null,
) {
    private val prefs = context.getSharedPreferences("tv.live.history", Context.MODE_PRIVATE)
    private val lock = Mutex()
    private var loaded = false
    private var readable = true
    private var session: Session? = null
    private var visit: SharedVisit.Live? = null
    private var allowCache = false
    private var syncJob: Job? = null
    private var editJob: Job? = null
    private var stored: List<LiveSource> = emptyList()
    var sources by mutableStateOf<List<LiveSource>>(emptyList())
        private set

    var host by mutableStateOf<LiveHost?>(null)
        private set

    var channels by mutableStateOf<List<LiveChannel>>(emptyList())
        private set

    private var localFavorites by mutableStateOf(prefs.getStringSet("favorites", emptySet()).orEmpty().toSet())

    private var localRecent by
        mutableStateOf(
            prefs.getString("recent", "").orEmpty().split(',').filter { it.isNotBlank() }
        )

    val favorites by derivedStateOf {
        val ledger = personal?.forServer(host?.server) ?: return@derivedStateOf localFavorites
        val remote = channels.filter { it.remoteId != null }.mapTo(hashSetOf()) { it.key }
        (localFavorites - remote) + ledger.liveMarks(channels, "favorite")
    }

    val recent by derivedStateOf {
        val ledger = personal?.forServer(host?.server) ?: return@derivedStateOf localRecent
        val remote = channels.filter { it.remoteId != null }.mapTo(hashSetOf()) { it.key }
        (ledger.liveMarks(channels, "history") + (localRecent - remote)).take(60)
    }

    var busy by mutableStateOf(false)
        private set

    var editing by mutableStateOf(false)
        private set

    var note by mutableStateOf("")
        private set

    var warning by mutableStateOf("")
        private set

    var lastKey by mutableStateOf("")
    val canSync
        get() = session?.info?.liveTv == true

    private suspend fun load() {
        if (loaded) return
        try {
            stored = withContext(Dispatchers.IO) { store.read() }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            readable = false
            warning = "无法打开加密缓存，新增频道仅本次可用"
        }
        loaded = true
        publish()
    }

    private fun publish() {
        if (visit != null) {
            sources = emptyList()
            channels = numberLiveChannels(host?.channels.orEmpty())
            return
        }
        val current = session
        val owner = current?.home?.origin ?: accounts.last()
        sources =
            stored.filter { source ->
                source.owner == null ||
                    (source.owner == owner &&
                        owner in accounts.names() &&
                        (current == null ||
                            (allowCache &&
                                current.info.liveTv &&
                                source.id == current.liveSourceId())))
            }
        val connected = host
        val local = sources.filter { it.owner == null }.flatMap { it.channels }
        val shared =
            connected?.channels ?: sources.filter { it.owner != null }.flatMap { it.channels }
        channels = numberLiveChannels(shared + local)
    }

    private suspend fun update(next: List<LiveSource>) {
        if (next == stored) return
        stored = next
        publish()
        if (!readable) return
        // Finish an already accepted edit even if the user immediately leaves the guide.
        withContext(NonCancellable) {
            try {
                withContext(Dispatchers.IO) { store.save(next) }
                warning = ""
            } catch (e: Exception) {
                warning = (e as? LiveFailure)?.feedback ?: "加密存储不可用，频道更改仅本次有效"
            }
        }
    }

    fun attach(current: Session?, temporary: Boolean, shared: SharedVisit.Live? = null) {
        session = current
        visit = shared
        allowCache = !temporary && shared == null
        host = shared?.catalog
        publish()
        if (shared == null) sync()
        else note = "共享组 · ${shared.catalog.channels.size} 个频道"
    }

    fun detach() {
        syncJob?.cancel()
        editJob?.cancel()
        editing = false
        busy = false
        host = null
        session = null
        if (visit != null) channels = emptyList()
        visit = null
    }

    fun clearHost(address: String) {
        if (session?.home?.origin == address) {
            syncJob?.cancel()
            host = null
        }
        scope.launch {
            lock.withLock {
                load()
                update(stored.filterNot { it.owner == address })
                publish()
            }
        }
    }

    fun sync() {
        syncJob?.cancel()
        busy = true
        note = ""
        val current = session
        syncJob =
            scope.launch {
                try {
                    lock.withLock {
                        load()
                        if (current == null) {
                            note =
                                if (sources.any { it.owner != null }) "使用已同步的直连频道"
                                else "可独立收看，无需连接电脑"
                            return@launch
                        }
                        if (!current.info.liveTv) {
                            update(
                                stored.filterNot {
                                    it.owner == current.home.origin &&
                                        it.origin == current.server.origin
                                }
                            )
                            note = "电脑未提供直播，可添加本机频道"
                            return@launch
                        }
                    }
                    val catalog = current!!.liveCatalog(visit?.source)
                    lock.withLock {
                        host = if (visit == null) catalog else catalog.copy(recordings = emptyList(), admin = false)
                        // Keep one approved host snapshot. Do not mix different hosts, root scopes
                        // or temporary connections with the last selected account.
                        if (allowCache)
                            update(
                                stored.filter { it.owner == null } +
                                    listOfNotNull(catalog.directSource(current))
                            )
                        publish()
                        note = "已同步 ${catalog.channels.size} 个主机频道"
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (e is HttpFailure && e.status in listOf(401, 403, 404)) {
                        host = null
                        lock.withLock {
                            if (visit == null)
                                update(
                                    stored.filterNot {
                                        it.owner == current?.home?.origin && it.owner != null
                                    }
                                )
                            publish()
                        }
                    }
                    note = liveFeedback(e)
                } finally {
                    if (isActive) busy = false
                }
            }
    }

    private fun edit(work: suspend () -> Unit) {
        if (editing) return
        editing = true
        note = ""
        editJob =
            scope.launch {
                try {
                    lock.withLock { load() }
                    work()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    note = liveFeedback(e)
                } finally {
                    if (isActive) editing = false
                }
            }
    }

    fun cancelEdit() {
        editJob?.cancel()
        editing = false
    }

    fun import(
        mode: LiveImport,
        name: String,
        value: String,
        file: Uri? = null,
        refresh: LiveSource? = null,
        done: () -> Unit = {},
    ) = edit {
        val source =
            withContext(Dispatchers.IO) {
                val id = refresh?.id ?: UUID.randomUUID().toString()
                val title = name.liveLabel(44).ifBlank { mode.title }
                val address =
                    if (mode == LiveImport.SUBSCRIPTION) directLiveUrl(value, true) else null
                val channels =
                    when (mode) {
                        LiveImport.SUBSCRIPTION -> {
                            val (text, base) = downloadLiveSource(value)
                            parseLiveList(text, id, base, title)
                        }
                        LiveImport.FILE -> {
                            if (file == null || file.scheme != "content")
                                throw LiveFailure("请选择系统文件管理器中的频道文件")
                            val stream =
                                context.contentResolver.openInputStream(file) ?: throw IOException()
                            val text = stream.source().buffer().use { liveText(it) }
                            parseLiveList(text, id)
                        }
                        LiveImport.SINGLE -> {
                            val url =
                                directLiveUrl(value)
                                    ?: throw LiveFailure("请输入 HTTP、HTTPS 或 RTSP 播放地址")
                            parseLiveList(url, id, defaultName = title)
                        }
                        LiveImport.TEXT -> parseLiveList(value, id)
                    }
                LiveSource(id, title, channels, address)
            }
        lock.withLock {
            val next =
                if (refresh == null) stored + source
                else stored.map { if (it.id == source.id) source else it }
            val local = next.filter { it.owner == null }
            if (
                local.size > MAX_LIVE_SOURCES ||
                    local.sumOf { it.channels.size } > MAX_LIVE_CHANNELS
            )
                throw LiveFailure("本机最多 32 个来源、3000 个频道，请先移除不用的列表")
            update(next)
            note =
                if (refresh != null) "已更新 ${source.channels.size} 个频道"
                else "已添加 ${source.channels.size} 个频道"
        }
        done()
    }

    fun refresh(source: LiveSource) {
        val address = source.subscription ?: return
        import(LiveImport.SUBSCRIPTION, source.name, address, refresh = source)
    }

    fun remove(source: LiveSource) = edit {
        lock.withLock {
            update(stored.filterNot { it.id == source.id })
            note = if (source.owner != null) "已清除直连缓存，再次同步后可重新保存" else "已移除频道来源"
        }
    }

    fun bookmark(key: String) {
        val channel = host?.channels?.find { it.key == key }
        val ledger = personal?.forServer(host?.server)
        if (channel?.remoteId != null && ledger != null) {
            ledger.mark("live", syncHash("live\n${channel.remoteId}"), "favorite", key !in favorites)
            return
        }
        localFavorites = if (key in localFavorites) localFavorites - key else localFavorites + key
        prefs.edit().putStringSet("favorites", localFavorites).apply()
    }

    fun watched(channel: LiveChannel) {
        val ledger = personal?.forServer(host?.server)
        if (channel.remoteId != null && ledger != null) {
            if (host?.channels?.any { it.key == channel.key && it.remoteId == channel.remoteId } == true)
                ledger.mark("live", syncHash("live\n${channel.remoteId}"), "history", true)
            return
        }
        if (localRecent.firstOrNull() == channel.key) return
        localRecent = (listOf(channel.key) + (localRecent - channel.key)).take(60)
        prefs.edit().putString("recent", localRecent.joinToString(",")).apply()
    }

    fun record(channel: LiveChannel, program: LiveProgram? = null) = edit {
        val now = System.currentTimeMillis() / 1000
        val start = maxOf(now, program?.start ?: now)
        val end = program?.end ?: (now + 3600)
        if (end <= start || end - start > 43200) throw LiveFailure("请选未结束、时长不超过 12 小时的节目")
        val server = host ?: throw LiveFailure("请先同步电脑频道")
        server.schedule(
            channel,
            preferredLiveLine(channel),
            program?.title ?: channel.name,
            start,
            end,
        )
        sync()
    }

    fun stop(recording: LiveRecording) = edit {
        val server = host ?: throw LiveFailure("请先同步电脑频道")
        server.stopRecording(recording)
        sync()
    }
}
