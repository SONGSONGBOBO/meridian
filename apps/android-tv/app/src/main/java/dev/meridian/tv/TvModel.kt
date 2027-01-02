package dev.meridian.tv

import android.app.Application
import android.os.Build
import android.os.SystemClock
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

enum class Tab(val label: String) {
    HOME("首页"),
    LIBRARY("资料库"),
    FILES("文件"),
    SEARCH("搜索"),
    FAVORITES("收藏"),
    HISTORY("观看记录"),
    SHARED("共享组"),
    SERVERS("服务器"),
}

data class Session(val server: Server, val info: ServerInfo, val home: Server)

data class Ticket(val address: String, val code: String, val seconds: Int)

data class Browse(
    val tab: Tab = Tab.HOME,
    val path: String = "",
    val query: String = "",
    val offset: Int = 0,
    val mediaKind: PlaybackQueueKind? = null,
)

data class Playback(
    val media: Media,
    val subs: List<String>,
    val start: Long,
    val changed: Boolean,
)

class TvModel(application: Application) : AndroidViewModel(application) {
    private val accounts = Accounts(application)
    internal val personal = PersonalSync(application, viewModelScope)
    internal val live = LiveLibrary(application, viewModelScope, accounts, personal = personal)
    internal var liveOpen by mutableStateOf(false)
        private set

    internal fun openLive() {
        if (session == null || location.tab == Tab.SERVERS || ticket != null) cancel()
        liveOpen = true
    }

    internal fun closeLive() {
        liveOpen = false
        closeVisit()
    }

    var temporary by mutableStateOf(false)
        private set

    private val store = WatchStore(application)
    // Serialize progress snapshots, including the final callback after leaving
    // the Activity. A late periodic write must never overwrite the final one.
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private val writer = CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(1))
    var addresses by mutableStateOf(accounts.names())
        private set

    var session by mutableStateOf<Session?>(null)
        private set

    var ticket by mutableStateOf<Ticket?>(null)
        private set

    var page by mutableStateOf(Page(emptyList(), null))
        private set

    var location by mutableStateOf(Browse(Tab.SERVERS))
        private set

    var peers by mutableStateOf<List<Peer>>(emptyList())
        private set

    internal var sharedGroups by mutableStateOf<List<SharedGroup>>(emptyList())
        private set

    internal var sharedSelection by mutableStateOf(SharedSelection())
    internal var visit by mutableStateOf<SharedVisit?>(null)
        private set
    internal var sharedList by mutableStateOf<SharedList?>(null)
        private set

    internal fun openShared(group: SharedGroup, entry: SharedEntry, node: SharedNode) {
        val home = session?.home ?: return
        if (busy || location.tab != Tab.SHARED || group !in sharedGroups ||
            entry !in group.entries || !entry.canOpen || node !in entry.nodes) return
        task {
            try {
                if (entry.kind.isList) {
                    sharedList = home.sharedList(group, entry)
                    return@task
                }
                visit = home.openShared(group.id, entry, node)
                personal.switchTo(visit?.session, temporary)
                liveOpen = visit is SharedVisit.Live
            } catch (_: SourceUnavailable) {
                error = "来源已变更或未向电视开放，请刷新目录或选择其他节点"
            }
        }
    }

    internal fun closeVisit() {
        if (visit != null) personal.switchTo(session, temporary)
        visit = null
        sharedList = null
    }

    private var localRecords by mutableStateOf<Map<String, Record>>(emptyMap())
    private var browsed by mutableStateOf<Map<String, Media>>(emptyMap())
    private val authorized by derivedStateOf {
        if (!personal.active) emptyMap()
        else browsed.values.mapNotNull { item -> item.videoKey()?.let { item to it } }
            .associateBy { it.first.path }
    }
    private val loadedPages = linkedMapOf<Browse, Set<String>>()
    private var catalogNext by mutableStateOf<Int?>(null)
    internal val canMatchMore get() =
        personal.active && session?.info?.library == true && catalogNext != null
    val records: Map<String, Record> by derivedStateOf {
        val ledger = personal.forServer(session?.server) ?: return@derivedStateOf localRecords
        buildMap {
            localRecords.filterValues { it.item.videoKey() == null }.forEach { (path, record) -> put(path, record) }
            for ((path, pair) in authorized) {
                val (media, key) = pair
                ledger.recordFor(media, key)?.let { put(path, it) }
            }
        }
    }

    // A bounded in-memory index of media actually returned by this connection, never paths
    // recovered from WatchStore. The same key may legitimately match more than one path.
    private fun forgetMedia() {
        loadedPages.clear()
        browsed = emptyMap()
        catalogNext = null
    }

    private fun rememberMedia(items: List<Media>, route: Browse? = null) {
        // Without an active profile, retain only the ordinary last page for an eventual
        // opt-in. No personal hashes or record matching are needed in device-only mode.
        val videos = items.filter { it.kind == "video" && it.bytes > 0 && it.modified > 0 }
        if (!personal.active) {
            loadedPages.clear()
            browsed = videos.associateBy { it.path }
            if (route != null) loadedPages[route] = browsed.keys
            return
        }
        val obsolete = if (route == null) emptySet() else loadedPages.remove(route).orEmpty()
        if (route != null) {
            loadedPages[route] = videos.mapTo(hashSetOf()) { it.path }
            if (loadedPages.size > 60) loadedPages.remove(loadedPages.keys.first())
        }
        if (videos.isEmpty() && obsolete.isEmpty()) return
        browsed = (videos + (browsed - obsolete).values).distinctBy { it.path }
            .take(1200).associateBy { it.path }
    }

    internal fun matchMore() {
        val current = session ?: return
        val offset = catalogNext ?: return
        if (!canMatchMore || busy || location.tab !in setOf(Tab.FAVORITES, Tab.HISTORY)) return
        task {
            val catalog = current.server.library(offset)
            rememberMedia(catalog.entries, Browse(Tab.LIBRARY, offset = offset))
            catalogNext = catalog.next
        }
    }

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf("")
        private set

    var playing by mutableStateOf<Playback?>(null)
        private set

    internal var playbackQueue by mutableStateOf(PlaybackQueueState())
        private set

    internal var queueTarget by mutableStateOf<Media?>(null)
        private set

    private var queueJob: Job? = null
    private var queueSerial = 0L
    private var playbackFocus: String? = null

    var photo by mutableStateOf<Media?>(null)
        private set

    var focusPath by mutableStateOf<String?>(null)
        private set

    private val visible = MutableStateFlow(true)

    fun foreground(active: Boolean) {
        visible.value = active
        personal.foreground(active)
    }

    private var job: Job? = null
    private val trail = mutableListOf<Pair<Browse, String?>>()
    var returnTo: Browse? by mutableStateOf(null)
        private set

    init {
        accounts.last()?.let { remember(it) }
    }

    private fun task(block: suspend CoroutineScope.() -> Unit) {
        cancel()
        job =
            viewModelScope.launch {
                busy = true
                try {
                    block()
                } catch (c: CancellationException) {
                    throw c
                } catch (e: Exception) {
                    ensureActive()
                    error = e.forViewer()
                } finally {
                    if (coroutineContext[Job]?.isCancelled != true) {
                        busy = false
                        ticket = null
                    }
                }
            }
    }

    fun cancel() {
        job?.cancel()
        busy = false
        error = ""
        ticket = null
    }

    fun pair(input: String, token: String = "") = task {
        val (origin, supplied) = pairingTarget(input, token)
        var credential = supplied
        if (credential.isEmpty()) {
            val start =
                Transport.pair(origin, "request", "name", "Meridian TV · " + Build.MODEL.take(26))
            val until = SystemClock.elapsedRealtime() + start.getLong("expiresIn") * 1000
            while (credential.isEmpty()) {
                val seconds = (until - SystemClock.elapsedRealtime()) / 1000
                if (seconds < 1) throw HttpFailure(410)
                ticket = Ticket(origin, start.getString("code"), seconds.toInt())
                delay(2100)
                val check = Transport.pair(origin, "poll", "secret", start.getString("secret"))
                credential = check.optString("token")
            }
        }
        val server = Server.direct(origin, credential)
        val info = server.info()
        personal.forget(origin)
        live.clearHost(origin)
        temporary =
            withContext(Dispatchers.IO) {
                runCatching { accounts.save(origin, credential) }.isFailure
            }
        addresses = accounts.names()
        enter(Session(server, info, server))
    }

    fun remember(address: String) = task {
        val server = withContext(Dispatchers.IO) { accounts.open(address) }
        val info = try {
            server.info()
        } catch (e: HttpFailure) {
            if (e.status == 401 || e.status == 403) {
                live.clearHost(address)
                personal.forget(address)
            }
            throw e
        }
        temporary = false
        enter(Session(server, info, server))
    }

    fun forget(address: String) {
        cancel()
        accounts.remove(address)
        personal.forget(address)
        live.clearHost(address)
        addresses = accounts.names()
        if (session?.home?.origin == address) {
            session = null
            temporary = false
            page = Page(emptyList(), null)
            peers = emptyList()
            sharedGroups = emptyList()
            sharedSelection = SharedSelection()
            closeVisit()
            clearPlaybackQueue()
            playbackFocus = null
            personal.attach(null)
            forgetMedia()
            localRecords = emptyMap()
            trail.clear()
            returnTo = null
        }
    }

    fun switch(peer: Peer?) = task {
        val base = session?.home ?: return@task
        if (peer != null && peer !in peers) throw HttpFailure(403)
        val server = if (peer == null) base else base.connect(peer)
        enter(Session(server, server.info(), base))
    }

    internal suspend fun enter(next: Session) {
        val saved = withContext(Dispatchers.IO) { store.records(next.info.namespace) }
        session = next
        if (!temporary) accounts.select(next.home.origin)
        forgetMedia()
        localRecords = saved
        personal.attach(next, temporary)
        peers = emptyList()
        sharedGroups = emptyList()
        sharedSelection = SharedSelection()
        closeVisit()
        clearPlaybackQueue()
        playbackFocus = null
        trail.clear()
        returnTo = null
        load(Browse())
    }

    fun choose(tab: Tab) {
        if (session == null && tab != Tab.SERVERS) return
        sharedList = null
        if (tab == Tab.SHARED) {
            val current = session ?: return
            if (current.server.peer == null && !current.info.groups) return
            sharedSelection = SharedSelection()
        }
        if (tab == Tab.SERVERS || tab == Tab.SHARED) {
            if (location.tab != tab) returnTo = location
        } else returnTo = null
        trail.clear()
        task { load(Browse(tab)) }
    }

    fun search(text: String) = task { load(Browse(Tab.SEARCH, query = text.trim())) }

    fun refresh() = task {
        if (location.tab == Tab.HOME || location.tab == Tab.LIBRARY) forgetMedia()
        load(location, focusPath)
    }

    fun anchor(path: String) {
        focusPath = path
    }

    fun folder(path: String) {
        trail.add(location to path)
        task { load(Browse(Tab.FILES, path)) }
    }

    internal fun fileKind(kind: PlaybackQueueKind?) {
        if (
            location.tab != Tab.FILES ||
                location.path == "@locations" ||
                location.mediaKind == kind
        )
            return
        task { load(location.copy(offset = 0, mediaKind = kind)) }
    }

    fun more() {
        val offset = page.next ?: return
        trail.add(location to page.entries.lastOrNull()?.path)
        task { load(location.copy(offset = offset)) }
    }

    fun previous() {
        val (back, anchor) = trail.removeLastOrNull() ?: return
        task { load(back, anchor) }
    }

    fun hasPrevious() = trail.isNotEmpty()

    fun back(): Boolean {
        when {
            liveOpen -> closeLive()
            visit != null || sharedList != null -> closeVisit()
            playing != null -> {
                focusPath = playbackFocus ?: focusPath
                playbackFocus = null
                playing = null
                clearPlaybackQueue()
            }
            photo != null -> photo = null
            busy -> cancel()
            error.isNotEmpty() -> error = ""
            location.tab == Tab.SHARED && sharedSelection.group != null ->
                sharedSelection = sharedSelection.back()
            trail.isNotEmpty() -> previous()
            returnTo != null -> {
                val back = returnTo!!
                returnTo = null
                task { load(back) }
            }
            session != null && location.tab != Tab.HOME -> choose(Tab.HOME)
            else -> return false
        }
        return true
    }

    private suspend fun load(where: Browse, anchor: String? = null) {
        location = where
        page = Page(emptyList(), null)
        focusPath = anchor
        val connection = session ?: return
        val server = connection.server
        when (where.tab) {
            Tab.HOME,
            Tab.LIBRARY,
            Tab.SEARCH -> {
                if (where.tab == Tab.SEARCH && where.query.isBlank()) return
                val query = where.query
                suspend fun fetch(): Page {
                    if (connection.info.library) {
                        try {
                            return server.library(where.offset, query)
                        } catch (e: HttpFailure) {
                            if (e.status != 404) throw e
                        }
                    }
                    return server.files("", where.offset, query)
                }
                page = fetch()
                rememberMedia(page.entries, where)
                if (query.isEmpty() && connection.info.library) catalogNext = page.next
                if (page.scanning) {
                    busy = false
                    // Stop polling once the scan finishes; never poll off-page.
                    while (page.scanning) {
                        delay(3000)
                        visible.first { it }
                        val updated = fetch()
                        // Don't move a focused card during a background scan.
                        if (page.entries.isEmpty() || !updated.scanning) {
                            page = updated
                            rememberMedia(page.entries, where)
                            if (query.isEmpty() && connection.info.library) catalogNext = page.next
                        }
                    }
                }
            }
            Tab.FILES -> {
                val kind = where.mediaKind
                page =
                    if (kind != null && where.path != "@locations") {
                        val folder =
                            server.mediaFolder(
                                where.path,
                                kind,
                                offset = where.offset,
                                limit = PLAYBACK_QUEUE_PAGE_SIZE,
                            )
                        Page(
                            folder.items,
                            folder.nextOffset,
                            false,
                        )
                    } else server.files(where.path, where.offset)
                rememberMedia(page.entries, where)
            }
            Tab.SHARED -> {
                sharedGroups = emptyList()
                sharedGroups = connection.home.sharedGroups()
                sharedSelection = sharedSelection.checked(sharedGroups)
            }
            Tab.SERVERS -> {
                peers = emptyList()
                if (connection.server.peer != null || connection.info.groups) {
                    peers =
                        try {
                            connection.home.peers()
                        } catch (e: HttpFailure) {
                            if (e.status != 404) throw e else emptyList()
                        }
                }
            }
            else -> Unit
        }
    }

    fun open(item: Media, restart: Boolean = false) {
        val conn = session ?: return
        if (item.folder) {
            folder(item.path)
            return
        }
        if (item.kind == "image") {
            photo = item
            return
        }
        if (!item.playable) {
            error = "电视暂不支持打开此类文件"
            return
        }
        invalidatePlaybackQueue()
        task {
            val (current, subs) =
                if (conn.info.metadata) {
                    if (conn.server.activeNamespace() != conn.info.namespace) {
                        enter(conn.copy(info = conn.server.info()))
                        error = "服务器共享目录已切换，请重新选择"
                        return@task
                    }
                    conn.server.inspect(item)
                } else item to emptyList()
            rememberMedia(listOf(current))
            val record = records[current.path]
            val changed = record != null && record.item.version != current.version
            val switchedDuringPlayback = playing != null
            if (!switchedDuringPlayback) playbackFocus = focusPath ?: current.path
            focusPath = current.path
            playing =
                Playback(current, subs, if (restart) 0 else resumePoint(record, current), changed)
            val existing = playbackQueue
            val kind = PlaybackQueueKind.fromMediaKind(current.kind)
            val parent = playbackParent(current.path)
            if (
                switchedDuringPlayback &&
                    kind != null &&
                    existing.kind == kind &&
                    existing.parent == parent &&
                    !existing.loading &&
                    existing.items.any { it.path == current.path }
            ) {
                playbackQueue = existing.copy(error = "")
            } else {
                startPlaybackQueue(
                    current,
                    autoAdvance = if (switchedDuringPlayback) existing.autoAdvance else true,
                )
            }
        }
    }

    internal fun canQueueStep(currentPath: String, step: Int): Boolean {
        if (
            playing?.media?.path != currentPath ||
                playbackQueue.loading ||
                queueTarget != null
        )
            return false
        return playbackQueue.move(currentPath, step) != PlaybackQueueMove.None
    }

    internal fun requestQueueStep(currentPath: String, step: Int): Boolean {
        val server = session?.server ?: return false
        val state = playbackQueue
        if (
            playing?.media?.path != currentPath ||
                busy ||
                queueTarget != null ||
                state.loading
        )
            return false
        return when (val move = state.move(currentPath, step)) {
            is PlaybackQueueMove.Select -> {
                queueTarget = move.item
                true
            }
            is PlaybackQueueMove.Load -> {
                loadQueuePage(server, currentPath, state, move)
                true
            }
            PlaybackQueueMove.None -> false
        }
    }

    internal fun takeQueueTarget(): Media? {
        if (busy) return null
        val target = queueTarget ?: return null
        queueTarget = null
        return target
    }

    internal fun toggleAutoAdvance() {
        if (!playbackQueue.active) return
        playbackQueue = playbackQueue.copy(autoAdvance = !playbackQueue.autoAdvance)
    }

    internal fun retryPlaybackQueue() {
        val current = playing?.media ?: return
        startPlaybackQueue(current, playbackQueue.autoAdvance)
    }

    internal fun cancelQueueAdvance() {
        if (queueTarget == null && !playbackQueue.advancing) return
        invalidatePlaybackQueue()
    }

    private fun queueFallback(
        item: Media,
        parent: String,
        kind: PlaybackQueueKind,
    ): List<Media> {
        if (
            location.tab != Tab.FILES ||
                location.path != parent ||
                location.path == "@locations" ||
                (location.mediaKind != null && location.mediaKind != kind)
        )
            return if (item.bytes > 0) listOf(item) else emptyList()
        val entries = page.entries
        if (entries.none { it.path == item.path && it.kind == kind.wire })
            return if (item.bytes > 0) listOf(item) else emptyList()
        val safe =
            entries
                .filter {
                    (it.bytes > 0 || (it.path == item.path && item.bytes > 0)) &&
                        it.kind == kind.wire &&
                        it.playable &&
                        playbackParent(it.path) == parent
                }
                .distinctBy { it.path }
                .map { if (it.path == item.path) item else it }
        return safe
    }

    private fun startPlaybackQueue(item: Media, autoAdvance: Boolean) {
        val kind = PlaybackQueueKind.fromMediaKind(item.kind)
        val server = session?.server
        if (kind == null || server == null) {
            clearPlaybackQueue()
            return
        }
        invalidatePlaybackQueue()
        val parent = playbackParent(item.path)
        val fallback = queueFallback(item, parent, kind)
        val initial =
            PlaybackQueueState(
                kind = kind,
                parent = parent,
                items = fallback,
                offset = 0,
                total = fallback.size,
                loading = true,
                fallback = true,
                autoAdvance = autoAdvance,
            )
        playbackQueue = initial
        val serial = queueSerial
        queueJob =
            viewModelScope.launch {
                try {
                    val result =
                        server.mediaFolder(
                            parent,
                            kind,
                            around = item.path,
                            offset = 0,
                            limit = PLAYBACK_QUEUE_PAGE_SIZE,
                        )
                    if (
                        serial != queueSerial ||
                            session?.server !== server ||
                            playing?.media?.path != item.path ||
                            playbackQueue.kind != kind ||
                            playbackQueue.parent != parent
                    )
                        return@launch
                    val live = playbackQueue
                    playbackQueue =
                        live.copy(
                            items = result.items,
                            offset = result.offset,
                            total = result.total,
                            loading = false,
                            advancing = false,
                            fallback = false,
                            error = "",
                        )
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    if (
                        serial == queueSerial &&
                            session?.server === server &&
                            playing?.media?.path == item.path
                    ) {
                        val live = playbackQueue
                        playbackQueue =
                            live.copy(
                                loading = false,
                                advancing = false,
                                error = queueFailureText(failure),
                            )
                    }
                } finally {
                    if (serial == queueSerial) queueJob = null
                }
            }
    }

    private fun loadQueuePage(
        server: Server,
        currentPath: String,
        current: PlaybackQueueState,
        move: PlaybackQueueMove.Load,
    ) {
        invalidatePlaybackQueue()
        val loading = current.copy(loading = true, advancing = true, error = "")
        playbackQueue = loading
        val serial = queueSerial
        queueJob =
            viewModelScope.launch {
                try {
                    val result =
                        server.mediaFolder(
                            current.parent,
                            current.kind ?: return@launch,
                            around = null,
                            offset = move.offset,
                            limit = move.limit,
                        )
                    if (
                        serial != queueSerial ||
                            session?.server !== server ||
                            playing?.media?.path != currentPath
                    )
                        return@launch
                    val index = result.resolveAgainst(move.direction, current)
                    if (index == null) {
                        playbackQueue =
                            current.copy(
                                loading = false,
                                advancing = false,
                                error = "目录列表已变化，请重试",
                            )
                        return@launch
                    }
                    val live = playbackQueue
                    playbackQueue =
                        current.copy(
                            loading = false,
                            advancing = false,
                            autoAdvance = live.autoAdvance,
                            error = "",
                        )
                    queueTarget = result.items[index]
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    if (
                        serial == queueSerial &&
                            session?.server === server &&
                            playing?.media?.path == currentPath
                    ) {
                        val live = playbackQueue
                        playbackQueue =
                            current.copy(
                                loading = false,
                                advancing = false,
                                autoAdvance = live.autoAdvance,
                                error = queueFailureText(failure),
                            )
                    }
                } finally {
                    if (serial == queueSerial) queueJob = null
                }
            }
    }

    private fun invalidatePlaybackQueue() {
        queueSerial++
        queueJob?.cancel()
        queueJob = null
        queueTarget = null
        if (playbackQueue.loading || playbackQueue.advancing)
            playbackQueue = playbackQueue.copy(loading = false, advancing = false)
    }

    private fun clearPlaybackQueue() {
        invalidatePlaybackQueue()
        playbackQueue = PlaybackQueueState()
    }

    fun bookmark(item: Media) {
        val current = session ?: return
        val space = current.info.namespace
        val old = records[item.path]
        val favorite = old?.favorite != true
        val ledger = personal.forServer(current.server)
        val key = if (ledger != null) item.videoKey() else null
        if (ledger != null && key != null) {
            if (authorized[item.path]?.second == key) ledger.mark("video", key, "favorite", favorite)
            return
        }
        val updated = old?.copy(favorite = favorite) ?: Record(item, 0, true, 0)
        localRecords = localRecords + (item.path to updated)
        writer.launch { store.put(space, updated.item, favorite = favorite) }
    }

    internal fun progress(
        space: String,
        item: Media,
        position: Long,
        duration: Long,
        ledger: PersonalLedger? = personal.forServer(session?.server),
    ) {
        val updated = item.copy(duration = duration.takeIf { it > 0 } ?: item.duration)
        val key = if (ledger != null) item.videoKey() else null
        if (ledger != null && key != null) {
            if (space == session?.info?.namespace &&
                ledger === personal.forServer(session?.server) && authorized[item.path]?.second == key)
                ledger.videoProgress(key, position, updated.duration)
            return
        }
        if (space == session?.info?.namespace) {
            localRecords =
                localRecords +
                    (item.path to
                        Record(
                            updated,
                            savedPosition(position, updated.duration),
                            localRecords[item.path]?.favorite == true,
                            System.currentTimeMillis(),
                        ))
        }
        writer.launch { store.put(space, updated, position) }
    }

    fun clearHistory() {
        val current = session ?: return
        val space = current.info.namespace
        val ledger = personal.forServer(current.server)
        if (ledger != null) {
            ledger.clearVideoHistory(records.values)
            return
        }
        localRecords =
            localRecords.filterValues { it.favorite }.mapValues { it.value.copy(position = 0, seen = 0) }
        writer.launch { store.clear(space) }
    }

    override fun onCleared() {
        writer.launch { store.close() }
    }
}
