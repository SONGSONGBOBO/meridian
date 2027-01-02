package dev.meridian.tv

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Icon
import androidx.tv.material3.Text
import coil.ImageLoader
import kotlinx.coroutines.delay

@Composable
internal fun Navigation(vm: TvModel, openVod: () -> Unit = {}, openMusic: () -> Unit) {
    val session = vm.session ?: return
    val context = LocalContext.current
    val tab = vm.location.tab
    BoxWithConstraints(
        Modifier.fillMaxWidth()
            .height(80.dp)
            .background(Brush.verticalGradient(listOf(Color.Black.copy(.49f), Color.Transparent)))
            .padding(horizontal = 30.dp, vertical = 15.dp)
    ) {
        val narrow = maxWidth < 805.dp
        Box(Modifier.align(Alignment.CenterStart)) { if (narrow) OrbitMark(30) else Brand() }
        Row(
            Modifier.align(Alignment.Center)
                .widthIn(max = if (narrow) maxWidth - 180.dp else maxWidth - 260.dp)
                .clip(pill)
                .background(Color(0xff24262d).copy(.74f))
                .border(.7.dp, White.copy(.15f), pill)
                .horizontalScroll(rememberScrollState())
                .padding(4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            listOf(Tab.HOME, Tab.LIBRARY, Tab.FILES, Tab.FAVORITES, Tab.HISTORY).forEach { entry ->
                if (entry != Tab.LIBRARY || session.info.library)
                    NavItem(entry.label, tab == entry, narrow) { vm.choose(entry) }
                if (entry == Tab.HOME) {
                    if (session.info.vod) NavItem("在线影视", false, narrow, openVod)
                    NavItem("直播", false, narrow, vm::openLive)
                    NavItem("哔哩哔哩", false, narrow) { context.openBili() }
                }
                if (entry == Tab.LIBRARY && session.info.music)
                    NavItem("音乐", false, narrow, openMusic)
                if (entry == Tab.FILES && (session.info.groups || session.server.peer != null))
                    NavItem(Tab.SHARED.label, tab == Tab.SHARED, narrow) { vm.choose(Tab.SHARED) }
            }
        }
        Row(
            Modifier.align(Alignment.CenterEnd),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            RoundAction("搜索", Icons.Default.Search, tab == Tab.SEARCH) { vm.choose(Tab.SEARCH) }
            RoundAction("服务器", Icons.Default.Settings, tab == Tab.SERVERS) {
                vm.choose(Tab.SERVERS)
            }
        }
    }
}

@Composable
private fun NavItem(title: String, active: Boolean, narrow: Boolean, choose: () -> Unit) {
    var focus by remember { mutableStateOf(false) }
    val opacity by
        animateFloatAsState(if (focus) 1f else if (active) .24f else 0f, tween(120), label = "tab")
    Box(
        Modifier.onFocusChanged { focus = it.isFocused }
            .clip(pill)
            .background(White.copy(alpha = opacity))
            .clickable(role = Role.Tab, onClick = choose)
            .height(36.dp)
            .padding(horizontal = if (narrow) 11.dp else 16.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            title,
            color = if (opacity > .58f) Ink else if (active) White else White.copy(.85f),
            fontSize = 14.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
private fun Veil(modifier: Modifier) {
    Box(
        modifier
            .background(
                Brush.horizontalGradient(
                    0f to Ink.copy(.83f),
                    .22f to Ink.copy(.54f),
                    .64f to Color.Transparent,
                )
            )
            .background(
                Brush.verticalGradient(
                    0f to Ink.copy(.10f),
                    .45f to Color.Transparent,
                    .67f to Ink.copy(.24f),
                    1f to Ink,
                )
            )
    )
}

@Composable
private fun Heading(
    item: Media,
    session: Session,
    record: Record?,
    temporary: Boolean,
    modifier: Modifier,
    compact: Boolean = false,
) {
    val start = resumePoint(record, item)
    val title = item.displayTitle()
    val size =
        when {
            compact -> 26
            title.length > 22 -> 28
            title.length > 12 -> 34
            else -> 43
        }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(if (compact) 7.dp else 10.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            OrbitMark(19)
            Text(
                if (temporary) "临时连接" else session.info.label,
                Modifier.widthIn(max = 201.dp),
                color = White.copy(.90f),
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (start > 0) Label("  继续观看  " + clockText(start), White)
        }
        Text(
            title,
            color = White,
            fontSize = size.sp,
            lineHeight = (size + 5).sp,
            letterSpacing = if (size > 36) 1.sp else 0.sp,
            fontWeight = FontWeight.Bold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        val duration =
            record?.item?.takeIf { it.version == item.version && it.duration > 0 }?.duration
                ?: item.duration
        val info =
            listOfNotNull(
                item.author.takeIf { it.isNotBlank() }?.take(18),
                if (duration > 0) clockText(duration) else null,
                item.sizeLabel(),
            )
        Row(
            horizontalArrangement = Arrangement.spacedBy(11.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (item.format.isNotBlank() && !item.folder) {
                Text(
                    item.format,
                    Modifier.border(.8.dp, White.copy(.74f), RoundedCornerShape(4.dp))
                        .padding(horizontal = 5.dp, vertical = 1.dp),
                    color = White,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                )
            }
            Text(
                info.joinToString("   ·   ").ifEmpty { if (item.folder) "共享目录" else "本地媒体" },
                color = White.copy(.85f),
                fontSize = 14.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (start > 0)
            ProgressLine(start, duration, Modifier.width(if (compact) 165.dp else 224.dp))
    }
}

@Composable
internal fun Home(
    vm: TvModel,
    session: Session,
    loader: ImageLoader,
    items: List<Media>,
    resume: List<Media>,
    select: (Media) -> Unit,
) {
    val rows =
        remember(resume, items, session) {
            buildList {
                if (resume.isNotEmpty()) add("继续观看" to resume)
                if (items.isNotEmpty()) add((if (session.info.library) "最近入库" else "共享文件") to items)
            }
        }
    val anchor = remember { vm.focusPath }
    val anchorRow = remember { rows.indexOfFirst { row -> row.second.any { it.path == anchor } } }
    val initial = remember {
        rows.flatMap { it.second }.find { it.path == anchor } ?: rows.first().second.first()
    }
    var hover by remember { mutableStateOf(initial) }
    var hero by remember { mutableStateOf(initial) }
    val selected =
        remember(rows, hero) {
            rows.asSequence().flatMap { it.second.asSequence() }.find { it.path == hero.path }
                ?: rows.first().second.first()
        }
    val record = vm.records[selected.path]
    val start = resumePoint(record, selected)
    LaunchedEffect(hover) {
        if (hover != hero) {
            delay(90)
            hero = hover
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val height = maxHeight
        val width = maxWidth
        val shelfTop = (height * .61f).coerceAtLeast(293.dp)
        val cardWidth = (width * .207f).coerceIn(154.dp, 262.dp)
        val scroll = rememberScrollState()
        Column(Modifier.fillMaxSize().verticalScroll(scroll)) {
            Box(Modifier.fillMaxWidth().height(shelfTop)) {
                Box(
                    Modifier.fillMaxWidth()
                        .wrapContentHeight(Alignment.Top, unbounded = true)
                        .height(shelfTop + 64.dp)
                        .graphicsLayer { translationY = scroll.value * .28f }
                ) {
                    Artwork(selected, session.server, loader, large = true)
                    Veil(Modifier.fillMaxSize())
                }
                Column(
                    Modifier.align(Alignment.BottomStart)
                        .padding(start = 40.dp, end = 35.dp, bottom = 22.dp),
                    verticalArrangement = Arrangement.spacedBy(19.dp),
                ) {
                    Heading(
                        selected,
                        session,
                        record,
                        vm.temporary,
                        Modifier.widthIn(max = width * .58f),
                        compact = height < 515.dp,
                    )
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(13.dp),
                    ) {
                        Action(
                            if (start > 0) "继续播放" else if (selected.playable) "播放" else "打开",
                            icon = Icons.Default.PlayArrow,
                            emphasis = true,
                            initial = anchorRow < 0,
                        ) {
                            vm.anchor(selected.path)
                            if (selected.playable) vm.open(selected) else select(selected)
                        }
                        if (selected.playable)
                            RoundAction(
                                if (record?.favorite == true) "取消收藏" else "加入收藏",
                                if (record?.favorite == true) Icons.Default.Check
                                else Icons.Default.Add,
                                record?.favorite == true,
                            ) {
                                vm.bookmark(selected)
                            }
                        if (!selected.folder)
                            RoundAction("影片详情", Icons.Default.Info) { select(selected) }
                    }
                }
            }
            rows.forEachIndexed { index, (heading, cards) ->
                key(heading) {
                    val initialIndex =
                        if (anchorRow == index) cards.indexOfFirst { it.path == anchor } else -1
                    var restore by remember { mutableStateOf(initialIndex >= 0) }
                    val state = rememberLazyListState(initialIndex.coerceAtLeast(0))
                    Row(
                        Modifier.fillMaxWidth().padding(start = 38.dp, end = 35.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            heading,
                            Modifier.weight(1f),
                            fontSize = 20.sp,
                            color = White,
                            fontWeight = FontWeight.Bold,
                        )
                        if (vm.page.scanning) Label("资料库更新中  ")
                        AllItems {
                            vm.choose(
                                if (heading == "继续观看") Tab.HISTORY
                                else if (session.info.library) Tab.LIBRARY else Tab.FILES
                            )
                        }
                    }
                    LazyRow(
                        contentPadding =
                            PaddingValues(start = 38.dp, end = 38.dp, top = 10.dp, bottom = 20.dp),
                        state = state,
                        horizontalArrangement = Arrangement.spacedBy(15.dp),
                    ) {
                        itemsIndexed(cards, key = { _, item -> item.path }) { i, item ->
                            Poster(
                                item,
                                session.server,
                                loader,
                                vm.records[item.path],
                                Modifier.width(cardWidth),
                                i,
                                restore && i == initialIndex,
                                {
                                    restore = false
                                    hover = item
                                },
                                { select(item) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun AllItems(choose: () -> Unit) {
    var focus by remember { mutableStateOf(false) }
    val color = if (focus) Ink else White.copy(.82f)
    Row(
        Modifier.onFocusChanged { focus = it.isFocused }
            .clip(pill)
            .background(if (focus) White else Color.Transparent)
            .clickable(role = Role.Button, onClick = choose)
            .height(32.dp)
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("查看全部", color = color, fontSize = 13.sp)
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, Modifier.size(17.dp), tint = color)
    }
}

@Composable
internal fun MediaDetails(
    vm: TvModel,
    session: Session,
    item: Media,
    loader: ImageLoader,
    close: () -> Unit,
) {
    BackHandler(onBack = close)
    Box(Modifier.fillMaxSize().background(Ink)) {
        Artwork(item, session.server, loader, true)
        Veil(Modifier.fillMaxSize())
        Column(
            Modifier.align(Alignment.BottomStart)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 44.dp, vertical = 52.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            val record = vm.records[item.path]
            val start = resumePoint(record, item)
            Heading(item, session, record, vm.temporary, Modifier.fillMaxWidth(.70f))
            Label(item.path, White.copy(.72f))
            Row(
                Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (item.playable || item.kind == "image") {
                    Action(
                        if (start > 0) "继续播放" else if (item.playable) "播放" else "查看图片",
                        initial = true,
                        emphasis = true,
                        icon = Icons.Default.PlayArrow,
                    ) {
                        close()
                        vm.open(item)
                    }
                    if (start > 0)
                        Action("从头播放") {
                            close()
                            vm.open(item, true)
                        }
                    Action(if (record?.favorite == true) "取消收藏" else "加入收藏") {
                        vm.bookmark(item)
                        close()
                    }
                } else Label("暂不支持此格式", Amber)
                Action("关闭", initial = !item.playable && item.kind != "image", onClick = close)
            }
        }
    }
}

@Composable
internal fun EmptyHome(vm: TvModel, session: Session) {
    val context = LocalContext.current
    val scanning = vm.page.scanning
    Box(Modifier.fillMaxSize()) {
        Fjords(Modifier.fillMaxSize())
        Veil(Modifier.fillMaxSize())
        Column(
            Modifier.align(Alignment.CenterStart).fillMaxWidth(.65f).padding(start = 40.dp),
            verticalArrangement = Arrangement.spacedBy(15.dp),
        ) {
            Label(session.info.label, White)
            Text(
                when {
                    vm.busy -> "正在读取影片"
                    scanning -> "正在整理资料库"
                    vm.error.isNotBlank() -> "暂时无法连接"
                    else -> "从文件开始观看"
                },
                fontSize = 34.sp,
                lineHeight = 43.sp,
                color = White,
                fontWeight = FontWeight.Bold,
            )
            if (vm.busy || vm.error.isNotBlank()) return@Column
            Text(
                if (scanning) "首批影片准备好后会自动显示。" else "打开共享文件夹，或从哔哩哔哩网页开始。",
                fontSize = 15.sp,
                color = Mist,
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Action("浏览文件", initial = true, emphasis = true, icon = Icons.Default.PlayArrow) {
                    vm.choose(Tab.FILES)
                }
                Action("打开 B 站") { context.openBili() }
                if (!scanning) Action("刷新") { vm.refresh() }
            }
        }
    }
}
