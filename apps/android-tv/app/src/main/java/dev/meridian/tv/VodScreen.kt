package dev.meridian.tv

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import coil.ImageLoader
import coil.compose.AsyncImage
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit

private enum class VodTab(val label: String) {
    Browse("片库"),
    Following("追剧"),
    Favorites("收藏"),
    Recent("继续观看"),
}

internal data class VodRequest(
    val book: VodBook,
    val index: Int,
    val line: Int,
    val position: Long,
    val height: Int = 0,
    val retry: Int = 0,
    val autoNext: Boolean = true,
    val launch: Int = 0,
)

private class VodDeck(
    private val session: Session,
    val scope: CoroutineScope,
    private val visit: SharedVisit.Vod?,
    private val personal: PersonalSync?,
) {
    val ledger = personal?.forServer(session.server)
    private val binding = personal?.vodBinding(session.server)
    val canIndex = ledger == null || binding != null
    private var indexed: String? = null
    private var indexJob: Job? = null
    var gateway by mutableStateOf<VodGateway?>(null)
    var tab by mutableStateOf(VodTab.Browse)
    var selected by mutableStateOf<VodSource?>(null)
    var keyword by mutableStateOf("")
    var searched by mutableStateOf("")
    var hits by mutableStateOf<List<VodHit>>(emptyList())
    private var deviceRecords by mutableStateOf<List<VodSaved>>(emptyList())
    val records: List<VodSaved> by derivedStateOf {
        val profile = ledger ?: return@derivedStateOf deviceRecords
        // An opaque personal key is never sent to /revisit. Join it to currently authorized
        // shelf rows and search hits, and reopen an unsaved hit through its live batch.
        val saved = deviceRecords.mapNotNull { profile.vodRecord(it.uid, it.title, it.year, it.edition, it.fresh) }
        val matches = if (canIndex) emptyList() else
            hits.mapNotNull { profile.vodRecord(it.uid, it.title, it.year, it.edition) }
        (saved + matches).distinctBy { it.uid }.sortedByDescending { it.changed }
    }
    var versions by mutableStateOf<List<VodHit>>(emptyList())
    private var rawBook by mutableStateOf<VodBook?>(null)
    val book: VodBook?
        get() {
            val item = rawBook ?: return null
            val profile = ledger ?: return item
            val fresh = deviceRecords.find { it.uid == item.uid }?.fresh.orEmpty()
            val saved = profile.vodRecord(item.uid, item.title, fresh = fresh)
            return item.copy(saved = saved)
        }
    var playing by mutableStateOf<VodRequest?>(null)
    var episode by mutableIntStateOf(0)
    var line by mutableIntStateOf(0)
    var loading by mutableStateOf("")
    var error by mutableStateOf("")
    var more by mutableStateOf<Map<VodSource, Int>>(emptyMap())
    var failures by mutableStateOf<Map<VodSource, Int>>(emptyMap())
    var anchor by mutableStateOf("")
    private var job: Job? = null
    private val gate = Semaphore(4)

    private suspend fun <T> withIndex(block: suspend () -> T): T {
        check(canIndex && (ledger == null || personal?.forServer(session.server) === ledger))
        try {
            return block()
        } catch (e: Exception) {
            personal?.indexFailure(session.server, binding, e)
            throw e
        }
    }

    private suspend fun loadShelf(host: VodGateway) {
        if (canIndex && visit == null) {
            deviceRecords = emptyList()
            deviceRecords = withIndex { host.shelf(binding) }
        }
    }

    // Only the opaque ID from this authorized open goes to the VOD index. The versioned
    // personal ledger is the sole source for favorites, history, progress and watched flags.
    fun ensureIndex(b: VodBook, clearNew: Boolean = false) {
        val guard = binding ?: return
        val host = gateway ?: return
        if (ledger == null || personal?.forServer(session.server) !== ledger ||
            (b.id == indexed && !clearNew) || book?.saved == null) return
        if (indexed == b.id) indexJob?.cancel()
        indexed = b.id
        indexJob = scope.launch {
            try {
                val meta = withIndex { host.index(b, guard, clearNew) }
                if (personal.forServer(session.server) === ledger)
                    deviceRecords = listOf(meta) + deviceRecords.filterNot { it.uid == b.uid }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (indexed == b.id) indexed = null
                error = "片目索引暂时无法更新，请稍后重试"
            }
        }
    }

    fun cancel() {
        job?.cancel()
        job = null
        loading = ""
    }

    private fun task(title: String, block: suspend () -> Unit) {
        cancel()
        loading = title
        error = ""
        job =
            scope.launch {
                try {
                    block()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    error = vodProblem(e)
                } finally {
                    if (isActive) loading = ""
                }
            }
    }

    fun refresh(initial: Boolean = false) {
        gateway = null
        hits = emptyList()
        deviceRecords = emptyList()
        more = emptyMap()
        failures = emptyMap()
        selected = null
        task("连接片库") {
            val host = visit?.gateway?.takeIf { initial } ?: VodGateway.connect(session, visit?.source)
            gateway = host
            if (visit?.source != null) selected = host.sources.singleOrNull()
            loadShelf(host)
            if (tab == VodTab.Browse) {
                query(host, host.sources.associateWith { 1 }, "", false, true)
            }
        }
    }

    fun choose(next: VodTab) {
        val host = gateway ?: return
        tab = next
        error = ""
        if (next != VodTab.Browse) task("读取个人片单") { loadShelf(host) }
    }

    fun search(source: VodSource? = selected, next: Map<VodSource, Int>? = null) {
        val host = gateway ?: return
        selected = source
        val terms = if (next == null) keyword.trim() else searched
        val offered =
            next ?: host.sources.filter { source == null || source == it }.associateWith { 1 }
        task("正在搜索") { query(host, offered, terms, next != null) }
    }

    private suspend fun query(
        host: VodGateway,
        offered: Map<VodSource, Int>,
        term: String,
        append: Boolean,
        cached: Boolean = false,
    ) = supervisorScope {
        if (!append) {
            hits = emptyList()
            more = emptyMap()
            failures = emptyMap()
            searched = term
            anchor = ""
        }
        val mismatches = mutableListOf<String>()
        offered.entries
            .map { (source, p) ->
                async {
                    gate.withPermit {
                        try {
                            val result = host.search(source, term, p, cached)
                            ensureActive()
                            failures = failures - source
                            val existing = hits.map { it.uid }.toHashSet()
                            val new = result.hits.filter { existing.add(it.uid) }
                            hits =
                                (hits + new).sortedBy { host.sources.indexOf(it.source) }.take(1500)
                            more =
                                if (
                                    result.more &&
                                        (new.isNotEmpty() || result.hits.isEmpty()) &&
                                        hits.size < 1500
                                )
                                    more + (source to p + 1)
                                else more - source
                            if (result.mismatch) mismatches += source.name
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            failures = failures + (source to p)
                        }
                    }
                }
            }
            .awaitAll()
        if (mismatches.isNotEmpty()) error = "已略过未匹配关键词的片源 · " + mismatches.joinToString("、")
    }

    fun select(group: List<VodHit>) {
        anchor = group.first().uid
        if (group.size == 1) open(group)
        else {
            cancel()
            versions = group
            error = ""
        }
    }

    fun open(items: List<VodHit>) {
        val host = gateway ?: return
        task("读取分集") {
            showBook(host.open(items, personal = ledger != null))
            versions = emptyList()
        }
    }

    fun revisit(s: VodSaved) {
        val host = gateway ?: return
        if (!canIndex) {
            hits.find { it.uid == s.uid }?.let { open(listOf(it)) }
            return
        }
        if (canIndex) task("重新读取线路") {
            val item = withIndex { host.revisit(s.uid, binding) }
            if (ledger != null) item.saved?.let { meta ->
                deviceRecords = listOf(meta) + deviceRecords.filterNot { it.uid == meta.uid }
            }
            showBook(item)
            if (binding != null) indexed = item.id
        }
    }

    fun updates() {
        val host = gateway ?: return
        task("检查更新") {
            var failed = 0
            val followed = records.filter { it.following && deviceRecords.any { row -> row.uid == it.uid } }
            for ((index, s) in followed.withIndex()) {
                loading = "检查更新 " + (index + 1) + " / " + followed.size
                try {
                    withIndex { host.check(s.uid, binding) }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (ledger != null && personal?.forServer(session.server) !== ledger) throw e
                    failed++
                }
                if (index + 1 < followed.size) delay(300)
            }
            loadShelf(host)
            error =
                if (failed > 0) "有 " + failed + " 部暂时无法检查"
                else "已检查，" + records.count { it.fresh.isNotEmpty() } + " 部有新集"
        }
    }

    private fun showBook(b: VodBook) {
        indexed = null
        rawBook = if (ledger == null) b else b.copy(saved = null)
        chooseEpisode(book?.start() ?: 0)
    }

    fun chooseEpisode(index: Int) {
        val ep = book?.episodes?.getOrNull(index) ?: return
        episode = index
        line = ep.preferred
    }

    fun mark(action: String, value: Boolean) {
        val b = book ?: return
        val host = gateway ?: return
        val profile = ledger
        if (profile != null) {
            val key = vodKeyFor(b.uid) ?: return
            when (action) {
                "favorite", "follow" -> profile.mark("vod", key, action, value)
                "watched" -> profile.watched(b.uid, episode, value)
                "clear" -> profile.clearVod(b.uid)
            }
            if (action != "clear") ensureIndex(b, action == "read" || (action == "follow" && value))
            return
        }
        task("保存记录") {
            val new = host.mark(b, action, value, episode)
            if (book?.id == b.id) rawBook = b.copy(saved = new)
        }
    }

    fun play(resume: Boolean) {
        val b = book ?: return
        if (b.episodes[episode].playable) {
            val profile = ledger
            vodKeyFor(b.uid)?.let { profile?.beginPlayback(it) }
            playing = VodRequest(
                b, episode, line, if (resume) b.position(episode) else 0L,
                autoNext = profile?.preferences()?.autoNext ?: true,
            )
        }
    }

    fun endVideo(index: Int, last: Long, total: Long, ended: Boolean, actualLine: Int) {
        playing = null
        val b = book ?: return
        chooseEpisode(index)
        line = actualLine
        if (total > 0 && ledger == null) {
            val prior =
                b.saved
                    ?: VodSaved(
                        "",
                        b.title,
                        "",
                        "",
                        false,
                        false,
                        emptyList(),
                        emptySet(),
                        -1,
                        0L,
                        0L,
                        false,
                    )
            rawBook =
                b.copy(
                    saved =
                        prior.copy(
                            index = index,
                            position = last,
                            duration = total,
                            finished = ended,
                            watched = if (ended) prior.watched + (index + 1) else prior.watched,
                            fresh = prior.fresh - (index + 1),
                        )
                )
        }
    }

    fun back(exit: () -> Unit) {
        if (loading.isNotEmpty()) {
            cancel()
            return
        }
        error = ""
        when {
            book != null -> {
                rawBook = null
                choose(tab)
            }
            versions.isNotEmpty() -> versions = emptyList()
            tab != VodTab.Browse -> choose(VodTab.Browse)
            else -> exit()
        }
    }
}

@Composable
internal fun VodScreen(
    session: Session,
    loader: ImageLoader,
    visit: SharedVisit.Vod? = null,
    personal: PersonalSync? = null,
    exit: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val d = remember(session, visit, personal) { VodDeck(session, scope, visit, personal) }
    if (d.ledger !== personal?.forServer(session.server)) {
        LaunchedEffect(d) { exit() }
        return
    }
    LaunchedEffect(d) { d.refresh(initial = true) }
    BackHandler { d.back(exit) }
    val playing = d.playing
    val gateway = d.gateway
    if (playing != null && gateway != null) {
        key(playing) {
            VodPlayback(gateway, playing, { d.playing = it }, d::endVideo, d.ledger) {
                d.ensureIndex(playing.book)
            }
        }
        return
    }
    Column(
        Modifier.fillMaxSize().background(Ink).padding(horizontal = 32.dp, vertical = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            Text("在线影视", color = White, fontSize = 24.sp, fontWeight = FontWeight.Bold)
            if (d.book == null && d.versions.isEmpty() && gateway != null && visit == null) {
                VodTab.entries.forEach { tab ->
                    val count =
                        if (tab == VodTab.Following) d.records.count { it.fresh.isNotEmpty() }
                        else 0
                    Action(
                        tab.label + if (count > 0) " · $count" else "",
                        selected = d.tab == tab,
                    ) {
                        d.choose(tab)
                    }
                }
            }
            Spacer(Modifier.weight(1f))
            if (d.book == null && d.versions.isEmpty())
                Action("刷新", initial = gateway == null) { d.refresh() }
            Action(if (d.loading.isNotBlank()) "停止" else "返回") { d.back(exit) }
        }
        if (d.loading.isNotBlank()) Label(d.loading, Mint)
        if (d.error.isNotBlank()) Label(d.error, Amber)
        if (gateway != null)
            when {
                d.book != null -> VodDetail(d, gateway, d.book!!, loader)
                d.versions.isNotEmpty() -> VodChoose(d)
                d.tab != VodTab.Browse -> VodShelf(d)
                else -> VodSearch(d, gateway, loader)
            }
    }
}

@Composable
private fun VodSearch(d: VodDeck, host: VodGateway, loader: ImageLoader) {
    if (host.sources.isEmpty()) {
        Label("还没有共享片库。在电脑的「视频 → 在线影视 → 管理来源」中给这台电视授权。")
        return
    }
    Row(
        Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Entry(
            d.keyword,
            "搜索片名或演员",
            Modifier.weight(1f),
            verticalKeys = true,
            maxLength = 96,
            submit = { d.search() },
        ) {
            d.keyword = it
        }
        Action(
            if (d.keyword.isBlank()) "浏览片库" else "搜索",
            initial = d.anchor.isBlank(),
            emphasis = true,
        ) {
            d.search()
        }
        if (d.more.isNotEmpty()) Action("下一页") { d.search(next = d.more) }
        if (d.failures.isNotEmpty())
            Action("重试 " + d.failures.size + " 个来源") { d.search(next = d.failures) }
    }
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(vertical = 3.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Action("全部片源", selected = d.selected == null) { d.search(null) }
        for (s in host.sources) Action(s.name.take(15), selected = d.selected == s) { d.search(s) }
    }
    val groups = remember(d.hits) { d.hits.groupBy { vodNormalize(it.title) }.values.toList() }
    if (groups.isEmpty() && d.loading.isBlank())
        Label(if (d.searched.isNotBlank()) "没有匹配作品，可换个片名试试" else "按浏览片库，或输入片名搜索已共享来源")
    // Restore only on re-entry. Updating the anchor while leaving must never
    // schedule a focus request on an already detached lazy-grid item.
    var restore by remember { mutableStateOf(d.anchor) }
    val first = groups.indexOfFirst { it.first().uid == restore }.coerceAtLeast(0)
    val state = rememberLazyGridState(initialFirstVisibleItemIndex = first)
    LaunchedEffect(d.searched, d.selected) {
        if (d.anchor.isEmpty() && state.firstVisibleItemIndex > 0) state.scrollToItem(0)
    }
    LazyVerticalGrid(
        GridCells.Adaptive(146.dp),
        state = state,
        contentPadding = PaddingValues(8.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        items(groups, key = { it.first().uid }) { g ->
            val h = g.first()
            var focused by remember { mutableStateOf(false) }
            val focus = remember { FocusRequester() }
            Column(
                Modifier.focusRequester(focus)
                    .onGloballyPositioned { position ->
                        if (
                            position.isAttached &&
                                h.uid == restore &&
                                d.book == null &&
                                d.versions.isEmpty()
                        ) {
                            restore = ""
                            focus.requestFocus()
                        }
                    }
                    .onFocusChanged { focused = it.isFocused }
                    .lift(focused, 1.035f)
                    .clip(tileShape)
                    .background(Panel)
                    .border(2.dp, if (focused) White else Panel, tileShape)
                    .clickable { d.select(g) }
                    .padding(8.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Box(
                    Modifier.fillMaxWidth().aspectRatio(1.55f).clip(tileShape).background(Ink),
                    contentAlignment = Alignment.Center,
                ) {
                    Label(h.category.ifBlank { "在线影视" })
                    if (h.cover)
                        AsyncImage(
                            host.poster(h.batch, h.index),
                            null,
                            loader,
                            Modifier.fillMaxSize(),
                            contentScale = ContentScale.Crop,
                        )
                }
                Text(
                    h.title,
                    color = White,
                    maxLines = 1,
                    fontSize = 15.sp,
                    overflow = TextOverflow.Ellipsis,
                )
                Label(
                    listOf(h.year, if (g.size > 1) "${g.size} 个版本" else h.source.name)
                        .filter { it.isNotEmpty() }
                        .joinToString(" · "),
                    if (focused) Mint else Mist,
                )
            }
        }
    }
}

@Composable
private fun VodChoose(d: VodDeck) {
    val editions = d.versions
    var selected by remember(editions) { mutableStateOf(listOf(editions.first())) }
    Text(editions.first().title, color = White, fontSize = 23.sp, maxLines = 1)
    Label("可单独打开，或依次勾选同一版本的来源合并线路，最多 8 个。")
    Action(if (selected.size > 1) "确认同版并合并" else "打开选中项", initial = true, emphasis = true) {
        if (selected.isNotEmpty()) d.open(selected)
    }
    Column(
        Modifier.verticalScroll(rememberScrollState()).padding(6.dp),
        verticalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        for (h in editions) {
            val chosen = h in selected
            val allowed = chosen || (selected.size < 8 && selected.all { it.compatible(h) })
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Action("单独打开") { d.open(listOf(h)) }
                if (allowed)
                    Action(if (chosen) "已勾选" else "勾选", selected = chosen) {
                        selected = if (chosen) selected - h else selected + h
                    }
                else Label("版本不同", Amber)
                Label(
                    listOf(
                            h.source.name,
                            h.year,
                            h.area,
                            h.edition,
                            h.language,
                            if (h.pending) "打开查看" else "${h.count} 项有线路",
                        )
                        .filter { it.isNotEmpty() }
                        .joinToString(" · "),
                    White,
                )
            }
        }
    }
}

@Composable
private fun VodShelf(d: VodDeck) {
    val filtered =
        d.records.filter {
            when (d.tab) {
                VodTab.Following -> it.following
                VodTab.Favorites -> it.favorite
                else -> it.history || it.index >= 0 || it.watched.isNotEmpty()
            }
        }
    if (d.tab == VodTab.Following && filtered.isNotEmpty() && d.canIndex)
        Action("检查更新") { d.updates() }
    if (filtered.isEmpty()) Label("这台电视还没有相关记录。可进入影片详情收藏或追剧。")
    LazyVerticalGrid(
        GridCells.Adaptive(265.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        contentPadding = PaddingValues(7.dp),
    ) {
        items(filtered, key = { it.uid }) { s ->
            Column(
                Modifier.clip(tileShape).background(Panel).padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Action(s.title.take(22), initial = s.uid == filtered.first().uid) { d.revisit(s) }
                Label(
                    listOf(
                            s.year,
                            s.edition,
                            if (s.index >= 0)
                                "第 ${s.index+1} 集 · " +
                                    if (s.finished) "已看完" else clockText(s.position)
                            else "",
                        )
                        .filter { it.isNotBlank() }
                        .joinToString(" · ")
                )
                if (s.fresh.isNotEmpty()) Label("新增 ${s.fresh.size} 集", Amber)
            }
        }
    }
}

@Composable
private fun VodDetail(d: VodDeck, host: VodGateway, book: VodBook, loader: ImageLoader) {
    val ep = book.episodes[d.episode]
    val saved = book.saved
    val page = d.episode / 36
    val selected = d.episode + 1
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(7.dp),
        verticalArrangement = Arrangement.spacedBy(11.dp),
    ) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(20.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            book.poster?.let {
                AsyncImage(
                    host.poster(it, 0),
                    null,
                    loader,
                    Modifier.size(157.dp, 110.dp).clip(tileShape),
                    contentScale = ContentScale.Crop,
                )
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    book.title,
                    color = White,
                    fontWeight = FontWeight.Bold,
                    fontSize = 26.sp,
                    maxLines = 1,
                )
                if (book.summary.isNotBlank())
                    Text(
                        book.summary,
                        color = Mist,
                        fontSize = 13.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                Label(
                    "${book.episodes.count{it.playable}} / ${book.episodes.size} 集有线路   ·   已看 ${saved?.watched?.size?:0} 集",
                    Mint,
                )
            }
        }
        Row(
            Modifier.horizontalScroll(rememberScrollState()).padding(vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            if (ep.playable)
                Action(
                    if (book.position(d.episode) > 0) "继续 · " + clockText(book.position(d.episode))
                    else "播放第 $selected 集",
                    initial = true,
                    emphasis = true,
                ) {
                    d.play(true)
                }
            if (book.position(d.episode) > 0) Action("从头播放") { d.play(false) }
            Action(
                if (saved?.favorite == true) "已收藏" else "收藏",
                selected = saved?.favorite == true,
            ) {
                d.mark("favorite", saved?.favorite != true)
            }
            Action(
                if (saved?.following == true) "追剧中" else "追剧",
                selected = saved?.following == true,
            ) {
                d.mark("follow", saved?.following != true)
            }
            val watched = saved?.watched?.contains(selected) == true
            if (ep.playable)
                Action(if (watched) "标为未看" else "标为已看") { d.mark("watched", !watched) }
            if (!saved?.fresh.isNullOrEmpty()) Action("标为已读") { d.mark("read", true) }
            if (d.ledger != null && saved != null) {
                var confirm by remember(book.id) { mutableStateOf(false) }
                Action(if (confirm) "确认移除" else "移除个人记录") {
                    if (confirm) d.mark("clear", true) else confirm = true
                }
            }
        }
        Label(
            ep.title + if (!ep.playable) " · 暂无线路，连播不会跳过本集" else "  ·  首选线路",
            if (ep.playable) White else Amber,
        )
        if (ep.playable)
            Row(
                Modifier.horizontalScroll(rememberScrollState()).padding(vertical = 3.dp),
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                ep.labels.forEachIndexed { i, label ->
                    Action(label.take(28), selected = d.line == i) { d.line = i }
                }
            }
        if (book.episodes.size > 36)
            Row(
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (page > 0) Action("上一页") { d.chooseEpisode((page - 1) * 36) }
                Label("第 ${page+1} / ${(book.episodes.size+35)/36} 页")
                if ((page + 1) * 36 < book.episodes.size)
                    Action("下一页") { d.chooseEpisode((page + 1) * 36) }
            }
        if (book.episodes.size > 1) {
            val span = if (book.episodes.size > 999) 7 else 9
            for (indices in
                (page * 36 until minOf(book.episodes.size, page * 36 + 36)).chunked(span)) {
                Row(
                    Modifier.fillMaxWidth().padding(vertical = 2.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (i in indices) {
                        val suffix =
                            when {
                                !book.episodes[i].playable -> " —"
                                saved?.fresh?.contains(i + 1) == true -> " 新"
                                saved?.watched?.contains(i + 1) == true -> " ✓"
                                else -> ""
                            }
                        Action(
                            (i + 1).toString() + suffix,
                            Modifier.weight(1f),
                            selected = i == d.episode,
                        ) {
                            d.chooseEpisode(i)
                        }
                    }
                    repeat(span - indices.size) { Spacer(Modifier.weight(1f)) }
                }
            }
        }
    }
}
