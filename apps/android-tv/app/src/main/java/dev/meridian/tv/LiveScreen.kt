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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.tv.material3.Text
import coil.ImageLoader
import coil.compose.AsyncImage
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

internal val liveRose = Color(0xffff9395)
internal val livePanel = Color(0xff20242c)
private val liveBackground = Brush.linearGradient(listOf(Color(0xff222c3c), Color(0xff10141d), Ink))
private val clockFormat = DateTimeFormatter.ofPattern("HH:mm", Locale.CHINA)
private val dateFormat = DateTimeFormatter.ofPattern("MM月dd日 HH:mm", Locale.CHINA)

internal fun liveClock(seconds: Long, date: Boolean = false): String =
    if (seconds !in 1..253402300799L) "—"
    else
        Instant.ofEpochSecond(seconds)
            .atZone(ZoneId.systemDefault())
            .format(if (date) dateFormat else clockFormat)

internal fun epochSeconds() = System.currentTimeMillis() / 1000

@Composable
internal fun LiveEntry(open: () -> Unit) {
    var focus by remember { mutableStateOf(false) }
    val tint = if (focus) Ink else White
    Row(
        Modifier.widthIn(min = 266.dp)
            .onFocusChanged { focus = it.isFocused }
            .lift(focus, 1.045f)
            .clip(RoundedCornerShape(18.dp))
            .background(if (focus) White else White.copy(.14f))
            .border(.7.dp, White.copy(.20f), RoundedCornerShape(18.dp))
            .clickable(role = Role.Button, onClick = open)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Canvas(Modifier.size(27.dp)) {
            val p = size.width / 24
            listOf(8, 14, 21, 13, 7).forEachIndexed { i, h ->
                drawLine(
                    if (focus) Ink else liveRose,
                    Offset((2 + i * 5) * p, (12 - h / 2f) * p),
                    Offset((2 + i * 5) * p, (12 + h / 2f) * p),
                    2.4f * p,
                    StrokeCap.Round,
                )
            }
        }
        Column {
            Text("电视直播", color = tint, fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
            Label("直接看直播，无需连接电脑", tint.copy(.80f))
        }
        Text("›", color = tint, fontSize = 23.sp)
    }
}

private enum class LivePage {
    GUIDE,
    SOURCES,
    ADD,
    RECORDINGS,
}

internal fun liveDigit(code: Int): Int? =
    when (code) {
        in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> code - KeyEvent.KEYCODE_0
        in KeyEvent.KEYCODE_NUMPAD_0..KeyEvent.KEYCODE_NUMPAD_9 -> code - KeyEvent.KEYCODE_NUMPAD_0
        else -> null
    }

internal fun liveChannelStep(code: Int): Int? =
    when (code) {
        KeyEvent.KEYCODE_CHANNEL_UP,
        KeyEvent.KEYCODE_MEDIA_NEXT,
        KeyEvent.KEYCODE_PAGE_UP -> 1
        KeyEvent.KEYCODE_CHANNEL_DOWN,
        KeyEvent.KEYCODE_MEDIA_PREVIOUS,
        KeyEvent.KEYCODE_PAGE_DOWN -> -1
        else -> null
    }

internal fun Iterable<LiveChannel>.neighborOf(key: String, step: Int): LiveChannel? {
    val entries = toList()
    if (entries.isEmpty()) return null
    val index = entries.indexOfFirst { it.key == key }
    return if (index < 0) entries.first() else entries[(index + step).mod(entries.size)]
}

@Composable
internal fun LiveScreen(vm: TvModel, loader: ImageLoader?) {
    val library = vm.live
    val visit = vm.visit as? SharedVisit.Live
    val session = visit?.session ?: vm.session
    var attached by remember(visit) { mutableStateOf(visit == null) }
    DisposableEffect(library, session, visit) {
        library.attach(session, vm.temporary, visit)
        attached = true
        onDispose { library.detach() }
    }
    // Never render or focus the previous library while applying a restricted catalogue.
    if (!attached) return
    var page by remember { mutableStateOf(LivePage.GUIDE) }
    var filter by remember { mutableStateOf(LiveFilter.ALL) }
    var group by remember { mutableStateOf("") }
    var search by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var playing by remember { mutableStateOf<LiveRequest?>(null) }
    var digits by remember { mutableStateOf("") }
    val digitConfirmation = remember { mutableSetOf<Int>() }
    var missing by remember { mutableStateOf("") }
    var searchFocused by remember { mutableStateOf(false) }
    val channels = library.channels
    val favorites = library.favorites
    val recent = library.recent
    val visible =
        remember(channels, filter, group, query, favorites, recent) {
            filterLiveChannels(channels, filter, group, query, favorites, recent)
        }
    val selected = visible.firstOrNull { it.key == library.lastKey } ?: visible.firstOrNull()
    val current = playing
    fun tune(
        channel: LiveChannel,
        request: LiveRequest = LiveRequest(channel, preferredLiveLine(channel)),
    ) {
        library.lastKey = channel.key
        playing = request
        missing = ""
        digits = ""
    }
    fun step(direction: Int) {
        val key = playing?.channel?.key ?: selected?.key ?: return
        val list = if (visible.any { it.key == key }) visible else channels
        list.neighborOf(key, direction)?.let { tune(it) }
    }
    fun number() {
        val typed = digits
        digits = ""
        val item = channels.firstOrNull { it.number == typed.toIntOrNull() }
        if (item == null) missing = "没有 $typed 号频道"
        else {
            if (item !in visible) {
                filter = LiveFilter.ALL
                query = ""
                search = false
            }
            tune(item)
        }
    }
    fun goBack() {
        when {
            digits.isNotEmpty() -> digits = ""
            playing != null -> playing = null
            page == LivePage.ADD -> {
                library.cancelEdit()
                page = LivePage.SOURCES
            }
            page != LivePage.GUIDE -> page = LivePage.GUIDE
            search || query.isNotEmpty() -> {
                search = false
                query = ""
            }
            else -> vm.closeLive()
        }
    }
    BackHandler { goBack() }
    LaunchedEffect(digits) {
        if (digits.isNotEmpty()) {
            delay(1250)
            number()
        }
    }
    LaunchedEffect(missing) {
        if (missing.isNotEmpty()) {
            delay(1800)
            missing = ""
        }
    }
    Box(
        Modifier.fillMaxSize().background(liveBackground).onPreviewKeyEvent { event ->
            if (current == null && (page != LivePage.GUIDE || (search && searchFocused)))
                return@onPreviewKeyEvent false
            val key = event.nativeKeyEvent
            val code = key.keyCode
            if (key.action == KeyEvent.ACTION_UP && digitConfirmation.remove(code))
                return@onPreviewKeyEvent true
            val digit = liveDigit(code)
            val direction = liveChannelStep(code)
            val first = key.action == KeyEvent.ACTION_DOWN && key.repeatCount == 0
            when {
                digit != null ->
                    if (first) {
                        digits = (digits + digit).takeLast(5)
                        missing = ""
                    }
                digits.isNotEmpty() &&
                    code in
                        listOf(
                            KeyEvent.KEYCODE_DPAD_CENTER,
                            KeyEvent.KEYCODE_ENTER,
                            KeyEvent.KEYCODE_NUMPAD_ENTER,
                        ) ->
                    if (first) {
                        digitConfirmation.add(code)
                        number()
                    }
                direction != null -> if (first) step(direction)
                else -> return@onPreviewKeyEvent false
            }
            true
        }
    ) {
        if (current != null) {
            LivePlayback(
                current,
                library,
                { direction -> step(direction) },
                { tune(it.channel, it) },
                { goBack() },
            )
        } else {
            Column(
                Modifier.fillMaxSize().padding(horizontal = 34.dp, vertical = 20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OrbitMark(28)
                    Text(
                        when (page) {
                            LivePage.GUIDE -> "电视直播"
                            LivePage.SOURCES -> "频道来源"
                            LivePage.RECORDINGS -> "我的录像"
                            LivePage.ADD -> "添加来源"
                        },
                        Modifier.weight(1f),
                        color = White,
                        fontSize = 26.sp,
                        fontWeight = FontWeight.Bold,
                    )
                    if (page == LivePage.GUIDE && channels.isNotEmpty()) {
                        Action(if (search) "关闭搜索" else "搜索频道", selected = search) {
                            search = !search
                            if (!search) query = ""
                        }
                    }
                    if (page != LivePage.ADD && library.canSync)
                        Action(if (library.busy) "同步中" else "同步主机") {
                            if (!library.busy) library.sync()
                        }
                    if (page == LivePage.GUIDE) {
                        if (visit == null) {
                            if (library.host != null) Action("录像") { page = LivePage.RECORDINGS }
                            Action("频道来源") { page = LivePage.SOURCES }
                        }
                    }
                    Action(if (page == LivePage.GUIDE) "退出直播" else "返回", onClick = ::goBack)
                }
                if (page == LivePage.GUIDE && search) {
                    val focus = androidx.compose.ui.platform.LocalFocusManager.current
                    Entry(
                        query,
                        "频道名称、号码或分组",
                        Modifier.fillMaxWidth().onFocusChanged { searchFocused = it.isFocused },
                        initial = true,
                        verticalKeys = true,
                        submit = { focus.moveFocus(androidx.compose.ui.focus.FocusDirection.Down) },
                    ) {
                        query = it
                    }
                }
                Box(Modifier.fillMaxWidth().weight(1f)) {
                    when (page) {
                        LivePage.GUIDE ->
                            if (channels.isEmpty()) {
                                if (visit != null)
                                    Action("返回共享组", initial = true) { vm.closeLive() }
                                else LiveEmpty { page = LivePage.ADD }
                            } else
                                LiveGuide(
                                    library,
                                    loader,
                                    visible,
                                    selected,
                                    filter,
                                    group,
                                    search && searchFocused,
                                    { next, value ->
                                        if (next == LiveFilter.ALL && visible.isEmpty()) {
                                            query = ""
                                            search = false
                                        }
                                        filter = next
                                        group = value
                                    },
                                    { tune(it.channel, it) },
                                )
                        LivePage.SOURCES -> LiveSources(library) { page = LivePage.ADD }
                        LivePage.ADD ->
                            LiveAdd(library) {
                                filter = LiveFilter.ALL
                                search = false
                                query = ""
                                page = LivePage.GUIDE
                            }
                        LivePage.RECORDINGS -> LiveRecordings(library) { playing = it }
                    }
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    Label(
                        when {
                            library.editing -> "正在处理…"
                            library.busy -> "正在同步频道…"
                            else -> library.note
                        },
                        Mint,
                        Modifier.weight(1f),
                    )
                    if (library.warning.isNotEmpty()) Label(library.warning, Amber)
                    else if (page == LivePage.GUIDE && channels.isNotEmpty())
                        Label("数字键选台   ·   频道键换台   ·   确认播放")
                }
            }
        }
        if (digits.isNotEmpty() || missing.isNotEmpty()) {
            Text(
                digits.ifBlank { missing },
                Modifier.align(Alignment.TopEnd)
                    .padding(36.dp)
                    .background(Ink.copy(.95f), tileShape)
                    .padding(20.dp),
                fontWeight = FontWeight.Bold,
                fontSize = 28.sp,
                color = White,
            )
        }
    }
}

@Composable
private fun LiveEmpty(add: () -> Unit) {
    WithBackdrop {
        Box(Modifier.fillMaxSize().clip(RoundedCornerShape(24.dp))) {
            Fjords(Modifier.fillMaxSize())
            Box(
                Modifier.fillMaxSize()
                    .background(Brush.horizontalGradient(listOf(Ink.copy(.91f), Ink.copy(.03f))))
            )
            Column(
                Modifier.align(Alignment.CenterStart).padding(36.dp),
                verticalArrangement = Arrangement.spacedBy(13.dp),
            ) {
                Label("在电视上直接收看", Mint)
                Text("添加第一个频道", color = White, fontSize = 32.sp, fontWeight = FontWeight.Bold)
                Text(
                    "订阅频道列表、打开本地文件，或输入播放地址。\n仅添加你有权收看的内容。",
                    color = White.copy(.90f),
                    fontSize = 16.sp,
                    lineHeight = 25.sp,
                )
                Action("添加来源", emphasis = true, initial = true, onClick = add)
            }
        }
    }
}

@Composable
private fun LiveGuide(
    library: LiveLibrary,
    loader: ImageLoader?,
    visible: List<LiveChannel>,
    selected: LiveChannel?,
    filter: LiveFilter,
    group: String,
    typing: Boolean,
    select: (LiveFilter, String) -> Unit,
    tune: (LiveRequest) -> Unit,
) {
    val groups = remember(library.channels) { library.channels.map { it.group }.distinct() }
    Row(Modifier.fillMaxSize(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        LazyColumn(
            Modifier.width(163.dp).fillMaxHeight(),
            verticalArrangement = Arrangement.spacedBy(5.dp),
            contentPadding = PaddingValues(horizontal = 4.dp, vertical = 6.dp),
        ) {
            items(LiveFilter.entries.dropLast(1)) { tab ->
                Action(tab.title, Modifier.fillMaxWidth(), selected = filter == tab) {
                    select(tab, "")
                }
            }
            item {
                Label(
                    "频道分组",
                    modifier = Modifier.padding(start = 14.dp, top = 10.dp, bottom = 4.dp),
                )
            }
            items(groups, key = { "group-$it" }) {
                Action(
                    it,
                    Modifier.fillMaxWidth(),
                    selected = filter == LiveFilter.GROUP && it == group,
                ) {
                    select(LiveFilter.GROUP, it)
                }
            }
        }
        if (selected == null) {
            Box(
                Modifier.weight(1f).fillMaxHeight().background(livePanel, tileShape),
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Label(
                        when (filter) {
                            LiveFilter.FAVORITE -> "暂无匹配的收藏频道"
                            LiveFilter.RECENT -> "收到画面后，频道会出现在最近收看中"
                            else -> "没有匹配的频道，请调整搜索或分组"
                        }
                    )
                    Action("查看全部", initial = !typing) { select(LiveFilter.ALL, "") }
                }
            }
            return@Row
        }
        val selection = remember(visible, filter, group) { Any() }
        key(selection) {
            val target = remember {
                visible.indexOfFirst { it.key == selected.key }.coerceAtLeast(0)
            }
            var restore by remember { mutableStateOf(!typing) }
            val state = rememberLazyListState(initialFirstVisibleItemIndex = target)
            LazyColumn(
                Modifier.weight(.95f).fillMaxHeight(),
                state,
                contentPadding = PaddingValues(horizontal = 5.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                itemsIndexed(visible, key = { _, item -> item.key }) { index, item ->
                    LiveChannelRow(
                        item,
                        loader,
                        library.host,
                        selected.key == item.key,
                        item.key in library.favorites,
                        restore && index == target,
                        {
                            restore = false
                            library.lastKey = item.key
                        },
                        { tune(LiveRequest(item, preferredLiveLine(item))) },
                    )
                }
            }
        }
        Box(
            Modifier.weight(1.27f)
                .fillMaxHeight()
                .background(livePanel.copy(.78f), RoundedCornerShape(20.dp))
        ) {
            key(selected.key) { LiveDetails(library, selected, tune) }
        }
    }
}

@Composable
private fun LiveChannelRow(
    item: LiveChannel,
    loader: ImageLoader?,
    host: LiveHost?,
    selected: Boolean,
    favorite: Boolean,
    initial: Boolean,
    focus: () -> Unit,
    play: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    val requester = remember { FocusRequester() }
    if (initial)
        LaunchedEffect(requester) {
            withFrameNanos {}
            requester.requestFocus()
        }
    val text = if (focused) Ink else White
    Row(
        Modifier.fillMaxWidth()
            .focusRequester(requester)
            .onFocusChanged {
                focused = it.isFocused
                if (it.isFocused) focus()
            }
            .lift(focused, 1.02f)
            .clip(tileShape)
            .background(if (focused) White else White.copy(if (selected) .18f else .055f))
            .clickable(role = Role.Button, onClick = play)
            .padding(horizontal = 13.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            item.number.toString().padStart(2, '0'),
            Modifier.width(43.dp),
            color = if (focused) Ink else Mint,
            fontSize = 14.sp,
            fontWeight = FontWeight.Bold,
            maxLines = 1,
        )
        if (host != null && item.logo != null && loader != null) {
            AsyncImage(host.server.origin + item.logo, null, loader, Modifier.size(32.dp))
        }
        Column(Modifier.weight(1f)) {
            Text(
                item.name,
                color = text,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Label("${item.group}   ·   ${item.lines.size} 条线路", text.copy(.75f))
        }
        if (favorite) Text("★", color = if (focused) Ink else Amber, fontSize = 17.sp)
    }
}

@Composable
private fun LiveDetails(library: LiveLibrary, item: LiveChannel, tune: (LiveRequest) -> Unit) {
    val host = library.host
    val favorite = item.key in library.favorites
    val line = preferredLiveLine(item)
    val server = host?.takeIf { item.remoteId != null }
    var programs by remember { mutableStateOf<List<LiveProgram>>(emptyList()) }
    var tip by remember { mutableStateOf("") }
    var now by remember { mutableLongStateOf(epochSeconds()) }
    var confirm by remember { mutableStateOf("") }
    var replayOnly by remember { mutableStateOf(false) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(host, item.remoteId, lifecycle) {
        programs = emptyList()
        if (server == null) return@LaunchedEffect
        tip = "正在读取节目表…"
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            delay(230)
            while (true) {
                try {
                    programs = server.guide(requireNotNull(item.remoteId))
                    if (programs.none { it.catchup }) replayOnly = false
                    tip = if (programs.isEmpty()) "电脑尚未提供此频道的节目表" else ""
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    tip = "节目表暂时不可用，仍可尝试直播"
                }
                delay(5 * 60_000L)
            }
        }
    }
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                now = epochSeconds()
                delay(30_000)
            }
        }
    }
    val current = programs.firstOrNull { now in it.start until it.end }
    val schedule =
        remember(programs, now, replayOnly) {
            if (replayOnly) programs.filter { it.end <= now && it.catchup }.asReversed()
            else programs.filter { it.end > now }
        }
    Column(
        Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                item.name,
                Modifier.weight(1f),
                color = White,
                fontSize = 22.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Label(if (item.lines[line].url != null) "电视直连" else "主机播放", Mint)
        }
        Label(
            current?.let { "正在播出   ${it.title}" }
                ?: "${item.group}   ·   ${item.lines[line].protocol.uppercase(Locale.ROOT)}",
            White,
        )
        if (current != null)
            ProgressLine(now - current.start, current.end - current.start, Modifier.fillMaxWidth())
        Row(
            Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 3.dp),
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            Action("看直播", emphasis = true) { tune(LiveRequest(item, line)) }
            Action(if (favorite) "取消收藏" else "加入收藏", selected = favorite) {
                library.bookmark(item.key)
            }
            if (server?.ffmpeg == true)
                Action("时移") { tune(LiveRequest(item, line, timeshift = true)) }
            if (server?.admin == true && server.ffmpeg)
                Action(if (confirm == "now") "确认录制" else "录制一小时") {
                    if (confirm == "now") {
                        library.record(item)
                        confirm = ""
                    } else confirm = "now"
                }
        }
        if (item.lines.size > 1) {
            LazyRow(
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                contentPadding = PaddingValues(horizontal = 3.dp),
            ) {
                itemsIndexed(item.lines) { index, route ->
                    Action(route.name, selected = index == line) { tune(LiveRequest(item, index)) }
                }
            }
        }
        if (server != null && programs.any { it.catchup && it.end <= now }) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Action("节目表", selected = !replayOnly) { replayOnly = false }
                Action("往期回看", selected = replayOnly) { replayOnly = true }
            }
        } else Label("节目表", Mint)
        if (server == null) {
            Text(
                "此频道可在电视上直接收看。同步主机频道后，可查看主机提供的节目表、回看和录像。",
                color = Mist,
                fontSize = 14.sp,
                lineHeight = 22.sp,
            )
        } else {
            if (tip.isNotBlank()) Label(tip)
            if (schedule.isEmpty() && tip.isBlank()) Label(if (replayOnly) "暂无可回看节目" else "暂无后续节目")
            key(replayOnly) {
                LazyColumn(
                    Modifier.fillMaxWidth().weight(1f),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                    contentPadding = PaddingValues(3.dp),
                ) {
                    items(schedule) { program ->
                        val past = program.end <= now
                        val active = now in program.start until program.end
                        val catchup = past && program.catchup
                        val canRecord = !past && server.admin && server.ffmpeg
                        val marker =
                            when {
                                catchup -> "回看"
                                past -> "已结束"
                                active -> "直播中"
                                else -> "预告"
                            }
                        val tag = program.start.toString()
                        var expanded by remember(program) { mutableStateOf(false) }
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Action(
                                "${liveClock(program.start, true)}   $marker   ${program.title}",
                                Modifier.fillMaxWidth().onFocusChanged { expanded = it.hasFocus },
                                selected = active,
                            ) {
                                when {
                                    catchup -> tune(LiveRequest(item, line, program = program))
                                    active -> tune(LiveRequest(item, line))
                                    canRecord -> confirm = tag
                                }
                            }
                            if (expanded && program.description.isNotBlank())
                                Text(
                                    program.description,
                                    color = Mist,
                                    fontSize = 13.sp,
                                    lineHeight = 18.sp,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            if (canRecord)
                                Action(
                                    if (confirm == tag) "确认预约录制"
                                    else if (active) "录制本节目" else "预约录制"
                                ) {
                                    if (confirm == tag) {
                                        library.record(item, program)
                                        confirm = ""
                                    } else confirm = tag
                                }
                        }
                    }
                }
            }
        }
    }
}
