package dev.meridian.tv

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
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

private val musicRose = Color(0xffffa0ad)
private val playingSurface =
    Brush.linearGradient(listOf(Color(0xff743449), Color(0xff302035), Color(0xff1d1827)))

@Composable
internal fun MusicScreen(
    deck: MusicDeck,
    loader: ImageLoader,
    visit: SharedVisit.Music? = null,
    exit: () -> Unit,
) {
    val server = deck.session.server
    var typing by remember { mutableStateOf(deck.query) }
    var mode by remember { mutableStateOf("art") }
    var refresh by remember { mutableIntStateOf(0) }
    var loaded by remember { mutableIntStateOf(-1) }
    var receive by remember { mutableStateOf(false) }
    var queueMode by remember { mutableStateOf(false) }
    var added by remember { mutableStateOf("") }
    LaunchedEffect(added) { if (added.isNotEmpty()) { delay(1800); added = "" } }
    var dark by remember { mutableStateOf(false) }
    var listChoice by remember { mutableStateOf("") }
    var confirmRecent by remember(deck.filter) { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf("") }
    var more by remember { mutableStateOf(false) }
    var tracks by remember { mutableStateOf<List<MusicTrack>>(emptyList()) }
    val display = deck.listing
    val saved = deck.profile
    val listName = listChoice.takeIf { it in saved.lists } ?: saved.lists.keys.lastOrNull().orEmpty()
    val personal = when (deck.filter) {
        "liked" -> saved.liked
        "recent" -> saved.recent
        "lists" -> saved.lists[listName].orEmpty()
        else -> null
    }
    val visible = remember(personal, deck.query, tracks) {
        if (personal == null) tracks
        else if (deck.query.isBlank()) personal
        else personal.filter { t ->
            listOf(t.artist, t.title, t.album).any { it.contains(deck.query, ignoreCase = true) }
        }
    }
    BackHandler {
        when {
            dark -> dark = false
            receive -> receive = false
            mode != "art" -> mode = "art"
            queueMode -> queueMode = false
            else -> exit()
        }
    }
    LaunchedEffect(deck, refresh, deck.filter, deck.query, deck.page) {
        if (visit != null && deck.filter != visit.source) {
            deck.filter = visit.source
            return@LaunchedEffect
        }
        busy = true
        note = ""
        more = false
        tracks = emptyList()
        try {
            val index = deck.listing?.takeIf { refresh == loaded }
                ?: visit?.index?.takeIf { refresh == 0 } ?: server.musicIndex()
            if (deck.listing != null &&
                (index.workspace != deck.listing?.workspace || index.device != deck.listing?.device)) {
                deck.clear()
                note = "主机工作区已更改，请重新连接"
                return@LaunchedEffect
            }
            if (refresh != loaded) {
                deck.shelf.attach(index)
                deck.catalog(index, emptyList())
            }
            loaded = refresh
            deck.listing = index
            if (personal != null) return@LaunchedEffect
            val scope = deck.filter
            val term = deck.query
            val n = deck.page
            val ids =
                if (scope == "all")
                    listOf("host") + index.sources.filter { it.aggregate }.take(10).map { it.id }
                else listOf(scope)
            if (scope != "host" && scope != "all" && index.sources.none { it.id == scope }) {
                if (visit != null) {
                    deck.clear()
                    note = "共享来源已不可用，请返回共享组"
                    return@LaunchedEffect
                }
                deck.page = 0
                deck.filter = "host"
                return@LaunchedEffect
            }
            val limit = Semaphore(3)
            var failed = 0
            coroutineScope {
                ids.forEach { id ->
                    launch {
                        try {
                            val result = limit.withPermit { server.musicTracks(id, term, n) }
                            ensureActive()
                            deck.catalog(index, result.items)
                            tracks = tracks + result.items
                            more = more || result.more
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            failed++
                            note = if (ids.size == 1) e.forViewer() else "有 $failed 个来源暂时不可用"
                        }
                    }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            note = e.forViewer()
        } finally {
            busy = false
        }
    }
    fun search() {
        if (deck.query == typing.trim() && deck.page == 0) refresh++
        deck.query = typing.trim()
        deck.page = 0
        receive = false
    }
    if (dark) {
        MusicDim { dark = false }
        return
    }
    val keyHandling =
        Modifier.onPreviewKeyEvent { event ->
            val e = event.nativeKeyEvent
            if (e.action != KeyEvent.ACTION_DOWN || e.repeatCount > 0) false
            else
                when (e.keyCode) {
                    KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                        deck.toggle()
                        true
                    }
                    KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> {
                        deck.seek(deck.progress + if (e.keyCode == KeyEvent.KEYCODE_MEDIA_REWIND) -10000 else 10000)
                        true
                    }
                    KeyEvent.KEYCODE_MEDIA_NEXT -> {
                        deck.move(1)
                        true
                    }
                    KeyEvent.KEYCODE_MEDIA_PREVIOUS -> {
                        deck.move(-1)
                        true
                    }
                    else -> false
                }
        }
    Row(Modifier.fillMaxSize().background(Ink).then(keyHandling)) {
        Column(
            Modifier.weight(1f)
                .fillMaxHeight()
                .padding(start = 32.dp, end = 22.dp, top = 23.dp, bottom = 18.dp)
        ) {
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(13.dp),
            ) {
                Action("返回", initial = true) { if (receive) receive = false else exit() }
                Text("音乐", color = White, fontWeight = FontWeight.Bold, fontSize = 25.sp)
                Spacer(Modifier.weight(1f))
                Label(deck.session.info.label, modifier = Modifier.widthIn(max = 118.dp))
                if (display != null && visit == null) Action("接力", selected = receive) { receive = !receive }
                Action("刷新") { refresh++ }
            }
            if (receive) {
                ReceiveMusic(deck) { receive = false }
                return@Column
            }
            Spacer(Modifier.height(13.dp))
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(9.dp),
            ) {
                Entry(typing, "歌曲、艺人或专辑", Modifier.weight(1f), submit = { search() }) {
                    typing = it
                }
                Action("搜索") { search() }
            }
            Spacer(Modifier.height(9.dp))
            Row(
                Modifier.fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                fun choose(id: String) {
                    deck.page = 0
                    deck.filter = id
                    deck.query = typing.trim()
                }
                if (visit == null) Action("主机曲库", selected = deck.filter == "host") { choose("host") }
                if (visit != null) {
                    Label(display?.sources?.find { it.id == visit.source }?.name.orEmpty(), Mint)
                } else if (display != null) {
                    if (display.sources.isNotEmpty())
                        Action("全部来源", selected = deck.filter == "all") { choose("all") }
                    Action("收藏", selected = deck.filter == "liked") { choose("liked") }
                    Action("最近", selected = deck.filter == "recent") { choose("recent") }
                    Action("歌单", selected = deck.filter == "lists") { choose("lists") }
                    display.sources.forEach { src ->
                        Action(src.name.take(16), selected = src.id == deck.filter) {
                            choose(src.id)
                        }
                    }
                }
            }
            if (deck.filter == "lists") MusicListBar(deck, listName) { listChoice = it }
            Row(
                Modifier.fillMaxWidth().heightIn(min = 49.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Label(
                    if (added.isNotEmpty()) added
                    else if (busy) "正在查找…"
                    else if (note.isNotBlank()) note
                    else if (personal != null) "${visible.size} 首 · " +
                        if (deck.personal != null && deck.filter != "lists") "个人同步" else "这台电视"
                    else "第 " + (deck.page + 1) + " 页  ·  " + visible.size + " 首",
                    if (added.isNotEmpty()) musicRose else if (note.isBlank()) Mist else Amber,
                    Modifier.weight(1f),
                )
                if (deck.filter == "recent" && saved.recent.isNotEmpty()) {
                    Action(if (confirmRecent) "确认清空" else "清空最近") {
                        if (confirmRecent) deck.clearRecent()
                        confirmRecent = !confirmRecent
                    }
                }
                if (visible.isNotEmpty()) {
                    Label(if (queueMode) "按确认键加入队列" else "按确认键播放", musicRose)
                    Action(if (queueMode) "结束排队" else "排队", selected = queueMode) { queueMode = !queueMode }
                }
            }
            val state = rememberLazyListState()
            LaunchedEffect(deck.query, deck.page, deck.filter, listName) { state.scrollToItem(0) }
            if (visible.isEmpty() && !busy && note.isEmpty()) {
                when {
                    deck.query.isNotEmpty() -> Label("没有找到歌曲，试试其他来源")
                    deck.filter == "liked" -> Label("播放时选择「收藏歌曲」，就可以在这里找到它")
                    deck.filter == "recent" -> Label("这台电视还没有播放记录")
                    personal == null -> Label("请先在主机的音乐模块添加目录或共享来源")
                }
            }
            LazyColumn(
                Modifier.fillMaxWidth().weight(1f),
                state,
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                itemsIndexed(visible, key = { i, t -> "$i:" + t.source + ":" + t.id }) { i, t ->
                    val name = display?.sources?.find { it.id == t.source }?.name ?: "主机"
                    MusicRow(
                        t,
                        deck.song == t,
                        name,
                        server,
                        display?.workspace.orEmpty(),
                        loader,
                    ) {
                        if (queueMode) added = deck.enqueue(t) else deck.select(visible, i)
                    }
                }
                if (personal == null && (more || deck.page > 0))
                    item {
                        Row(
                            Modifier.padding(vertical = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            if (deck.page > 0) Action("上一页") { deck.page-- }
                            if (more && deck.page < 250) Action("下一页") { deck.page++ }
                        }
                    }
            }
        }
        MusicNow(deck, mode, loader, Modifier.fillMaxHeight().fillMaxWidth(.41f)) {
            if (it == "dark") dark = true
            else {
                if (mode == "save" && it == "queue") {
                    typing = deck.query
                    listChoice = ""
                }
                mode = if (mode == it) "art" else it
            }
        }
    }
}

@Composable
internal fun MusicRow(
    t: MusicTrack,
    selected: Boolean,
    label: String,
    server: Server,
    workspace: String,
    loader: ImageLoader,
    onClick: () -> Unit,
) {
    var focus by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth()
            .onFocusChanged { focus = it.isFocused }
            .clip(tileShape)
            .background(if (focus) White else if (selected) White.copy(.12f) else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        MusicArt(t, server, workspace, loader, Modifier.size(42.dp), false)
        Column(Modifier.weight(1f)) {
            Text(
                t.title,
                color = if (focus) Ink else if (selected) musicRose else White,
                fontWeight = FontWeight.SemiBold,
                fontSize = 16.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Label(
                listOf(t.artist, label).filter { it.isNotBlank() }.joinToString(" · "),
                if (focus) Panel else Mist,
            )
        }
        Label(if (t.duration > 0) clockText(t.duration) else "", if (focus) Panel else Mist)
    }
}

@Composable
private fun MusicArt(
    t: MusicTrack?,
    server: Server,
    workspace: String,
    loader: ImageLoader,
    modifier: Modifier,
    large: Boolean,
) {
    Box(
        modifier
            .clip(RoundedCornerShape(if (large) 16.dp else 7.dp))
            .background(Brush.linearGradient(listOf(Color(0xffb84f56), Color(0xff47233c)))),
        contentAlignment = Alignment.Center,
    ) {
        Text("♫", fontSize = if (large) 66.sp else 21.sp, color = White)
        if (t == null && large)
            Image(painterResource(R.drawable.music_horizon), null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        else if (t?.cover == true)
            AsyncImage(
                t.url(server, workspace, "cover", if (large) 640 else 144),
                null,
                loader,
                Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop,
            )
    }
}

@Composable
private fun MusicNow(
    deck: MusicDeck,
    mode: String,
    loader: ImageLoader,
    modifier: Modifier,
    change: (String) -> Unit,
) {
    val t = deck.song
    val workspace = deck.listing?.workspace.orEmpty()
    Column(
        modifier.background(playingSurface).padding(horizontal = 25.dp, vertical = 19.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(7.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Label(if (t == null) "音乐播放器" else if (deck.playing) "正在播放" else "当前曲目", White, Modifier.weight(1f))
            if (t != null) {
                val liked = deck.profile.liked.any(t::sameItem)
                Label(t.quality, White.copy(.8f), Modifier.widthIn(max = 62.dp))
                Action(if (liked) "已收藏" else "收藏歌曲", selected = liked) {
                    val note = deck.toggleLike(t)
                    if (note.startsWith("电视")) deck.failure = note
                }
                Action("暗屏") { change("dark") }
            }
        }
        Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
            when {
                mode == "queue" && t != null -> MusicQueue(deck, loader, change)
                mode == "save" && t != null -> SaveMusicQueue(deck, change)
                mode == "clear" && t != null ->
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Label("停止播放并清空队列？", White)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Action("确认清空") {
                                deck.clear()
                                change("art")
                            }
                            Action("取消") { change("queue") }
                        }
                    }
                mode == "lyrics" && t != null -> TvLyrics(deck, t, workspace)
                else ->
                    MusicArt(
                        t,
                        deck.session.server,
                        workspace,
                        loader,
                        Modifier.fillMaxHeight(.95f).aspectRatio(1f),
                        true,
                    )
            }
        }
        if (t == null) {
            Text("选一首歌开始聆听", color = White, fontWeight = FontWeight.Bold, fontSize = 20.sp)
            Label("选择来源后可搜索歌曲和专辑")
            Spacer(Modifier.height(48.dp))
        } else {
            Text(
                t.title,
                color = White,
                fontWeight = FontWeight.Bold,
                fontSize = 21.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Label(
                deck.failure.ifEmpty {
                    listOf(t.artist, t.album).filter { it.isNotBlank() }.joinToString(" · ")
                },
                if (deck.failure.isEmpty()) Mist else Amber,
            )
            Position(deck)
            Row(
                Modifier.fillMaxWidth().height(54.dp),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                MusicControl("后退 10 秒", -2) { deck.seek(deck.progress - 10000) }
                MusicControl("上一首", -1) { deck.move(-1) }
                MusicControl(if (deck.playing) "暂停" else "播放", 0, deck.playing) { deck.toggle() }
                MusicControl("下一首", 1) { deck.move(1) }
                MusicControl("前进 10 秒", 2) { deck.seek(deck.progress + 10000) }
            }
            Row(
                Modifier.horizontalScroll(rememberScrollState()).padding(vertical = 3.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Action("歌词", selected = mode == "lyrics") { change("lyrics") }
                Action("队列", selected = mode == "queue") { change("queue") }
                Action("随机", selected = deck.shuffled) { deck.shuffle() }
                Action(listOf("顺序", "单曲", "循环")[deck.repeat]) { deck.cycle() }
                if (deck.personal != null) Action("${deck.rate}×") { deck.cycleRate() }
            }
        }
    }
}

@Composable
private fun Position(deck: MusicDeck) {
    var at by remember { mutableLongStateOf(deck.progress) }
    LaunchedEffect(deck.song, deck.playing) {
        while (isActive) {
            at = deck.progress
            delay(500)
        }
    }
    val duration = deck.duration
    Row(
        Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Label(clockText(at), White)
        Box(Modifier.height(4.dp).weight(1f).clip(pill).background(White.copy(.23f))) {
            Box(
                Modifier.fillMaxHeight()
                    .fillMaxWidth(
                        if (duration > 0) (at.toFloat() / duration).coerceIn(0f, 1f) else 0f
                    )
                    .background(White)
            )
        }
        Label(clockText(duration), White)
    }
}

@Composable
private fun TvLyrics(deck: MusicDeck, t: MusicTrack, workspace: String) {
    val state = rememberLazyListState()
    var lines by remember(t) { mutableStateOf<List<MusicLine>?>(null) }
    var selected by remember(t) { mutableIntStateOf(-1) }
    var browsing by remember(t) { mutableStateOf(false) }
    LaunchedEffect(t) {
        lines =
            try {
                deck.session.server.musicLyrics(t, workspace)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                emptyList()
            }
        val all = lines.orEmpty()
        if (all.firstOrNull()?.ms?.let { it >= 0 } != true) return@LaunchedEffect
        while (isActive) {
            val now = deck.progress
            var low = 0
            var high = all.size
            while (low < high) {
                val mid = (low + high) ushr 1
                if (all[mid].ms <= now) low = mid + 1 else high = mid
            }
            val next = low - 1
            if (next != selected) {
                selected = next
                if (!browsing) state.scrollToItem((next - 1).coerceAtLeast(0))
            }
            delay(400)
        }
    }
    if (lines.isNullOrEmpty()) Label(if (lines == null) "正在读取歌词…" else "没有可用歌词")
    else
        LazyColumn(
            Modifier.fillMaxSize().onFocusChanged { browsing = it.hasFocus },
            state,
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            itemsIndexed(lines.orEmpty()) { i, line ->
                var focused by remember { mutableStateOf(false) }
                Text(
                    line.value,
                    Modifier.fillMaxWidth()
                        .onFocusChanged { focused = it.isFocused }
                        .background(if (focused) White.copy(.13f) else Color.Transparent, tileShape)
                        .focusable(enabled = line.ms < 0)
                        .clickable(enabled = line.ms >= 0) { deck.seek(line.ms) }
                        .padding(7.dp),
                    color = if (i == selected) White else Mist,
                    fontSize = if (i == selected) 20.sp else 17.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
        }
}

@Composable
private fun MusicControl(label: String, step: Int, playing: Boolean = false, click: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val ink = if (focused) Ink else White
    val fill = if (focused) White else White.copy(if (step == 0) .25f else .07f)
    Box(
        Modifier.onFocusChanged { focused = it.isFocused }
            .lift(focused, 1.08f)
            .size(if (step == 0) 51.dp else 43.dp)
            .clip(pill)
            .background(fill)
            .semantics { contentDescription = label }
            .clickable(onClick = click),
        contentAlignment = Alignment.Center,
    ) {
        if (step == -2 || step == 2) {
            Text(if (step == -2) "−10" else "+10", color = ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        } else {
            Canvas(Modifier.size(if (step == 0) 24.dp else 21.dp)) {
                val u = size.minDimension / 24f
                fun bar(x: Float) = drawRect(ink, Offset(x*u, 3*u), Size(4*u,18*u))
                if (step == 0 && playing) {
                    bar(5f)
                    bar(15f)
                } else {
                    if (step != 0) bar(if (step > 0) 18f else 2f)
                    val base = if (step < 0) 20f else 4f
                    val tip = if (step < 0) 6f else if (step > 0) 18f else 21f
                    val triangle = Path().apply {
                        moveTo(base*u, 3*u)
                        lineTo(tip*u, 12*u)
                        lineTo(base*u, 21*u)
                        close()
                    }
                    drawPath(triangle, ink)
                }
            }
        }
    }
}
