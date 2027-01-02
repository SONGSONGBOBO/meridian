package dev.meridian.tv

import android.app.Application
import android.os.Build
import android.os.SystemClock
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
    SERVERS("服务器"),
}

data class Session(val server: Server, val info: ServerInfo, val home: Server)

data class Ticket(val address: String, val code: String, val seconds: Int)

data class Browse(
    val tab: Tab = Tab.HOME,
    val path: String = "",
    val query: String = "",
    val offset: Int = 0,
)

data class Playback(
    val media: Media,
    val subs: List<String>,
    val start: Long,
    val changed: Boolean,
)

class TvModel(application: Application) : AndroidViewModel(application) {
    private val accounts = Accounts(application)
    internal val live = LiveLibrary(application, viewModelScope, accounts)
    internal var liveOpen by mutableStateOf(false)
        private set

    internal fun openLive() {
        if (session == null || location.tab == Tab.SERVERS || ticket != null) cancel()
        liveOpen = true
    }

    internal fun closeLive() {
        liveOpen = false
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

    var records by mutableStateOf<Map<String, Record>>(emptyMap())
        private set

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf("")
        private set

    var playing by mutableStateOf<Playback?>(null)
        private set

    var photo by mutableStateOf<Media?>(null)
        private set

    var focusPath by mutableStateOf<String?>(null)
        private set

    private val visible = MutableStateFlow(true)

    fun foreground(active: Boolean) {
        visible.value = active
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
        val origin = lanOrigin(input)
        var credential = token.trim()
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
            if (e.status == 401 || e.status == 403) live.clearHost(address)
            throw e
        }
        temporary = false
        enter(Session(server, info, server))
    }

    fun forget(address: String) {
        cancel()
        accounts.remove(address)
        live.clearHost(address)
        addresses = accounts.names()
        if (session?.home?.origin == address) {
            session = null
            temporary = false
            page = Page(emptyList(), null)
            peers = emptyList()
            records = emptyMap()
            trail.clear()
            returnTo = null
        }
    }

    fun switch(peer: Peer?) = task {
        val base = session?.home ?: return@task
        val server = if (peer == null) base else base.connect(peer)
        enter(Session(server, server.info(), base))
    }

    internal suspend fun enter(next: Session) {
        val saved = withContext(Dispatchers.IO) { store.records(next.info.namespace) }
        session = next
        if (!temporary) accounts.select(next.home.origin)
        records = saved
        peers = emptyList()
        trail.clear()
        returnTo = null
        load(Browse())
    }

    fun choose(tab: Tab) {
        if (session == null && tab != Tab.SERVERS) return
        if (tab == Tab.SERVERS && location.tab != Tab.SERVERS) returnTo = location
        else if (tab != Tab.SERVERS) returnTo = null
        trail.clear()
        task { load(Browse(tab)) }
    }

    fun search(text: String) = task { load(Browse(Tab.SEARCH, query = text.trim())) }

    fun refresh() = task { load(location, focusPath) }

    fun anchor(path: String) {
        focusPath = path
    }

    fun folder(path: String) {
        trail.add(location to path)
        task { load(Browse(Tab.FILES, path)) }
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
            playing != null -> playing = null
            photo != null -> photo = null
            busy -> cancel()
            error.isNotEmpty() -> error = ""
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
                if (page.scanning) {
                    busy = false
                    // Stop polling once the scan finishes; never poll off-page.
                    while (page.scanning) {
                        delay(3000)
                        visible.first { it }
                        val updated = fetch()
                        // Don't move a focused card during a background scan.
                        if (page.entries.isEmpty() || !updated.scanning) page = updated
                    }
                }
            }
            Tab.FILES -> page = server.files(where.path, where.offset)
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
            val record = records[current.path]
            val changed = record != null && record.item.version != current.version
            focusPath = current.path
            playing =
                Playback(current, subs, if (restart) 0 else resumePoint(record, current), changed)
        }
    }

    fun neighbor(step: Int): Media? {
        val now = playing?.media ?: return null
        val all = page.entries.filter { it.playable }
        val index = all.indexOfFirst { it.path == now.path }
        return if (index < 0) null else all.getOrNull(index + step)
    }

    fun bookmark(item: Media) {
        val space = session?.info?.namespace ?: return
        val old = records[item.path]
        val favorite = old?.favorite != true
        val updated = old?.copy(favorite = favorite) ?: Record(item, 0, true, 0)
        records = records + (item.path to updated)
        writer.launch { store.put(space, updated.item, favorite = favorite) }
    }

    fun progress(space: String, item: Media, position: Long, duration: Long) {
        val updated = item.copy(duration = duration.takeIf { it > 0 } ?: item.duration)
        if (space == session?.info?.namespace) {
            records =
                records +
                    (item.path to
                        Record(
                            updated,
                            savedPosition(position, updated.duration),
                            records[item.path]?.favorite == true,
                            System.currentTimeMillis(),
                        ))
        }
        writer.launch { store.put(space, updated, position) }
    }

    fun clearHistory() {
        val space = session?.info?.namespace ?: return
        records =
            records.filterValues { it.favorite }.mapValues { it.value.copy(position = 0, seen = 0) }
        writer.launch { store.clear(space) }
    }

    override fun onCleared() {
        writer.launch { store.close() }
    }
}
