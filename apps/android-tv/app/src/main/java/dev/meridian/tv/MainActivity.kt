package dev.meridian.tv

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.tv.material3.*
import coil.ImageLoader
import coil.compose.AsyncImage
import coil.memory.MemoryCache
import coil.request.CachePolicy

class MainActivity : ComponentActivity() {
    private val model by viewModels<TvModel>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
        setContent {
            MaterialTheme {
                BackHandler { if (!model.back()) finish() }
                Meridian(model)
            }
        }
    }
}

@OptIn(androidx.compose.ui.ExperimentalComposeUiApi::class)
@Composable
fun Meridian(vm: TvModel) {
    val input = LocalInputModeManager.current
    LaunchedEffect(input) { input.requestInputMode(InputMode.Keyboard) }
    val session = vm.session
    if (session == null) {
        Connections(vm)
        return
    }
    val context = LocalContext.current.applicationContext
    val loader =
        remember(session) {
            ImageLoader.Builder(context)
                .okHttpClient(session.server.client)
                .memoryCache { MemoryCache.Builder(context).maxSizeBytes(28 * 1024 * 1024).build() }
                .diskCachePolicy(CachePolicy.DISABLED)
                .build()
        }
    DisposableEffect(loader) { onDispose { loader.shutdown() } }
    var details by remember(session) { mutableStateOf<Media?>(null) }
    val playing = vm.playing
    val photo = vm.photo
    Box(Modifier.fillMaxSize().background(Ink)) {
        // Only one surface receives keys. Recreate lists at the selected file on return.
        val covered = playing != null || photo != null
        if (!covered) {
            Row(Modifier.fillMaxSize()) {
                Navigation(vm)
                key(session, vm.location) {
                    if (vm.location.tab == Tab.SERVERS) Connections(vm)
                    else Content(vm, session, loader) { details = it }
                }
            }
            if (details != null) {
                val item = details!!
                Dialog(onDismissRequest = { details = null }) {
                    Column(
                        Modifier.widthIn(max = 405.dp).background(Panel, tileShape).padding(22.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(
                            item.title,
                            color = White,
                            fontSize = 21.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Label(item.caption(), Mint)
                        Label(item.path)
                        val record = vm.records[item.path]
                        val start = resumePoint(record, item)
                        if (item.playable || item.kind == "image") {
                            Action(
                                if (start > 0) "继续播放  " + clockText(start)
                                else if (item.playable) "播放" else "查看图片",
                                Modifier.fillMaxWidth(),
                                initial = true,
                            ) {
                                details = null
                                vm.open(item)
                            }
                            if (start > 0)
                                Action("从头播放", Modifier.fillMaxWidth()) {
                                    details = null
                                    vm.open(item, true)
                                }
                            Action(
                                if (record?.favorite == true) "取消收藏" else "加入收藏",
                                Modifier.fillMaxWidth(),
                            ) {
                                vm.bookmark(item)
                                details = null
                            }
                        } else Label("此类型暂不支持在电视上打开", Amber)
                        Action(
                            "关闭",
                            Modifier.fillMaxWidth(),
                            initial = !item.playable && item.kind != "image",
                        ) {
                            details = null
                        }
                    }
                }
            }
        } else if (playing != null) {
            key(playing) { PlaybackScreen(vm, session, playing) }
        } else if (photo != null) {
            var failed by remember(photo) { mutableStateOf(false) }
            Box(
                Modifier.fillMaxSize().background(Color.Black),
                contentAlignment = Alignment.Center,
            ) {
                AsyncImage(
                    session.server.raw(photo),
                    photo.title,
                    loader,
                    Modifier.fillMaxSize(),
                    contentScale = ContentScale.Fit,
                    onError = { failed = true },
                )
                if (failed) Label("图片读取失败，按返回键退出", Amber)
            }
        }
    }
}

@Composable
private fun Navigation(vm: TvModel) {
    val session = vm.session ?: return
    val icons =
        listOf(
            Icons.Default.Home,
            Icons.Default.PlayArrow,
            Icons.AutoMirrored.Filled.List,
            Icons.Default.Search,
            Icons.Default.Favorite,
            Icons.Default.DateRange,
            Icons.Default.Settings,
        )
    Column(
        Modifier.width(141.dp)
            .fillMaxHeight()
            .padding(start = 19.dp, end = 9.dp, top = 26.dp, bottom = 20.dp)
    ) {
        Brand()
        Spacer(Modifier.height(21.dp))
        Column(
            Modifier.weight(1f).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            for (tab in Tab.entries) {
                if (!session.info.library && tab == Tab.LIBRARY) continue
                val active = tab == vm.location.tab
                var focused by remember(tab) { mutableStateOf(false) }
                val ink = if (focused) Ink else if (active) Mint else Mist
                Row(
                    Modifier.fillMaxWidth()
                        .onFocusChanged { focused = it.isFocused }
                        .clip(tileShape)
                        .background(
                            if (focused) White
                            else if (active) Mint.copy(.10f) else Color.Transparent
                        )
                        .clickable { vm.choose(tab) }
                        .height(39.dp)
                        .padding(horizontal = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(9.dp),
                ) {
                    Icon(
                        icons[tab.ordinal],
                        contentDescription = null,
                        modifier = Modifier.size(17.dp),
                        tint = ink,
                    )
                    Text(tab.label, color = ink, fontSize = 14.sp, maxLines = 1)
                }
            }
        }
        Spacer(Modifier.height(12.dp))
        Label(if (vm.temporary) "临时连接" else session.info.label, Mint)
        Label(session.server.origin.removePrefix("http://"))
    }
}

@Composable
private fun Content(vm: TvModel, session: Session, loader: ImageLoader, details: (Media) -> Unit) {
    val page = vm.page
    val route = vm.location
    val tab = route.tab
    val records = vm.records
    val ordered = remember(records) { records.values.sortedByDescending { it.seen } }
    val items =
        when (tab) {
            Tab.HISTORY -> ordered.filter { it.seen > 0 }.map { it.item }
            Tab.FAVORITES -> ordered.filter { it.favorite }.map { it.item }
            else -> page.entries
        }
    val resume = remember(ordered) { ordered.filter { it.position > 0 }.map { it.item }.take(15) }
    fun select(media: Media) {
        vm.anchor(media.path)
        if (media.folder) vm.folder(media.path) else details(media)
    }
    Box(Modifier.fillMaxSize()) {
        if (tab == Tab.HOME && (items.isNotEmpty() || resume.isNotEmpty())) {
            Home(vm, session, loader, items, resume, ::select)
        } else
            Column(Modifier.fillMaxSize().padding(start = 18.dp, end = 32.dp, top = 26.dp)) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(9.dp),
                ) {
                    Text(
                        if (route.path.isEmpty()) tab.label
                        else if (route.path == "@locations") "共享位置"
                        else route.path.substringAfterLast('/'),
                        modifier = Modifier.weight(1f),
                        color = White,
                        fontSize = 23.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (page.scanning) Label("更新中", Mint)
                    if (vm.hasPrevious()) Action("返回上页") { vm.previous() }
                    if (tab == Tab.FILES && route.path != "@locations")
                        Action("共享位置") { vm.folder("@locations") }
                    if (tab == Tab.HISTORY && items.isNotEmpty()) {
                        var confirm by remember { mutableStateOf(false) }
                        Action(if (confirm) "确认清除" else "清除记录") {
                            if (confirm) vm.clearHistory() else confirm = true
                        }
                    }
                    if (tab !in listOf(Tab.HISTORY, Tab.FAVORITES, Tab.SEARCH))
                        Action("刷新") { vm.refresh() }
                }
                if (tab == Tab.SEARCH) {
                    var term by remember(route.query) { mutableStateOf(route.query) }
                    Spacer(Modifier.height(14.dp))
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Entry(
                            term,
                            if (session.info.library) "影片、作者或文件名" else "输入文件名",
                            Modifier.weight(1f),
                            initial = route.query.isEmpty(),
                            submit = { vm.search(term) },
                        ) {
                            term = it
                        }
                        Action("搜索") { vm.search(term) }
                    }
                }
                if (items.isEmpty() && !vm.busy) {
                    Column(
                        Modifier.fillMaxSize(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement =
                            Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
                    ) {
                        val message =
                            when {
                                page.scanning -> "正在建立索引，首批影片会自动出现"
                                tab == Tab.HISTORY -> "播放过的影片会保留在这里"
                                tab == Tab.FAVORITES -> "打开影片详情，选择「加入收藏」"
                                tab == Tab.SEARCH && route.query.isEmpty() -> "使用遥控器输入搜索内容"
                                tab == Tab.SEARCH -> "未找到匹配的内容"
                                tab == Tab.FILES -> "此目录为空"
                                else -> "资料库中还没有可播放的视频"
                            }
                        Label(message)
                        if (tab != Tab.SEARCH || route.query.isNotEmpty()) {
                            Action(
                                if (page.next != null) "下一页"
                                else if (tab == Tab.FILES) "返回" else "浏览文件",
                                initial = vm.error.isEmpty(),
                            ) {
                                if (page.next != null) vm.more()
                                else if (tab == Tab.FILES) vm.back() else vm.choose(Tab.FILES)
                            }
                        }
                    }
                } else if (items.isNotEmpty()) {
                    val index = items.indexOfFirst { it.path == vm.focusPath }.coerceAtLeast(0)
                    val grid = rememberLazyGridState(initialFirstVisibleItemIndex = index)
                    LazyVerticalGrid(
                        GridCells.Adaptive(158.dp),
                        state = grid,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(horizontal = 5.dp, vertical = 18.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        itemsIndexed(items, key = { _, item -> item.path }) { i, item ->
                            Poster(
                                item,
                                session.server,
                                loader,
                                records[item.path],
                                Modifier.fillMaxWidth(),
                                i == index,
                                {},
                                { select(item) },
                            )
                        }
                        if (page.next != null)
                            item(span = { GridItemSpan(maxLineSpan) }) {
                                Action("下一页", Modifier.fillMaxWidth()) { vm.more() }
                            }
                    }
                }
            }
        if (vm.busy || vm.error.isNotEmpty()) {
            Row(
                Modifier.align(Alignment.BottomCenter)
                    .padding(14.dp)
                    .background(Ink.copy(.96f), tileShape)
                    .padding(12.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Label(vm.error.ifBlank { "正在读取…" }, if (vm.error.isEmpty()) Mint else Amber)
                if (vm.error.isNotEmpty()) {
                    Action("重试", initial = true) { vm.refresh() }
                    Action("连接设置") { vm.choose(Tab.SERVERS) }
                }
            }
        }
    }
}

@Composable
private fun Home(
    vm: TvModel,
    session: Session,
    loader: ImageLoader,
    items: List<Media>,
    resume: List<Media>,
    select: (Media) -> Unit,
) {
    val primary = resume.ifEmpty { items }
    val anchor = primary.indexOfFirst { it.path == vm.focusPath }.coerceAtLeast(0)
    var hero by remember { mutableStateOf(primary[anchor]) }
    val record = vm.records[hero.path]
    val start = resumePoint(record, hero)
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
        Box(Modifier.fillMaxWidth().height(292.dp)) {
            Horizon(Modifier.fillMaxSize(), hero.path.hashCode())
            Artwork(hero, session.server, loader, true)
            Box(
                Modifier.fillMaxSize()
                    .background(
                        Brush.horizontalGradient(
                            0f to Ink,
                            .16f to Ink.copy(.94f),
                            .58f to Ink.copy(.48f),
                            1f to Color.Transparent,
                        )
                    )
                    .background(Brush.verticalGradient(.46f to Color.Transparent, 1f to Ink))
            )
            Column(
                Modifier.padding(start = 22.dp, end = 24.dp)
                    .fillMaxWidth(.68f)
                    .align(Alignment.CenterStart),
                verticalArrangement = Arrangement.spacedBy(11.dp),
            ) {
                Label(if (start > 0) "上次播放至  " + clockText(start) else session.info.label, Mint)
                Text(
                    if (hero.title.endsWith("." + hero.format, true))
                        hero.title.substringBeforeLast('.')
                    else hero.title,
                    color = White,
                    fontSize = 32.sp,
                    lineHeight = 39.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Label(hero.caption().ifBlank { if (hero.folder) "共享目录" else "本地媒体" })
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Action(
                        if (start > 0) "▶  继续播放" else if (hero.playable) "▶  播放" else "打开",
                        initial = vm.focusPath == null,
                        selected = true,
                    ) {
                        vm.anchor(hero.path)
                        if (hero.playable) vm.open(hero) else select(hero)
                    }
                    if (hero.playable)
                        Action(if (record?.favorite == true) "★  已收藏" else "☆  收藏") {
                            vm.bookmark(hero)
                        }
                }
            }
        }
        val rows = buildList {
            if (resume.isNotEmpty()) add("继续观看" to resume)
            if (items.isNotEmpty()) add((if (session.info.library) "最近入库" else "共享文件") to items)
        }
        rows.forEachIndexed { index, (heading, cards) ->
            Row(
                Modifier.fillMaxWidth().padding(start = 22.dp, end = 28.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    heading,
                    Modifier.weight(1f),
                    color = White,
                    fontWeight = FontWeight.Medium,
                    fontSize = 18.sp,
                )
                if (vm.page.scanning) Label("资料库更新中", Mint)
                Action("查看全部") {
                    vm.choose(
                        if (heading == "继续观看") Tab.HISTORY
                        else if (session.info.library) Tab.LIBRARY else Tab.FILES
                    )
                }
            }
            val target = cards.indexOfFirst { it.path == vm.focusPath }
            val restore = target >= 0 && (index == 0 || resume.none { it.path == vm.focusPath })
            LazyRow(
                contentPadding =
                    PaddingValues(start = 22.dp, end = 36.dp, top = 10.dp, bottom = 20.dp),
                state =
                    androidx.compose.foundation.lazy.rememberLazyListState(
                        if (restore) target else 0
                    ),
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                itemsIndexed(cards, key = { _, item -> item.path }) { i, item ->
                    Poster(
                        item,
                        session.server,
                        loader,
                        vm.records[item.path],
                        Modifier.width(177.dp),
                        restore && i == target,
                        { hero = item },
                        { select(item) },
                    )
                }
            }
        }
    }
}
