package dev.meridian.tv

import android.app.ActivityManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.tv.material3.*
import coil.ImageLoader
import coil.compose.AsyncImage
import coil.memory.MemoryCache
import coil.request.CachePolicy
import okhttp3.Dispatcher

class MainActivity : ComponentActivity() {
    private val model by viewModels<TvModel>()

    override fun onStart() {
        super.onStart()
        model.foreground(true)
    }

    override fun onStop() {
        model.foreground(false)
        super.onStop()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
        setContent {
            TvTheme {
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
    val visit = vm.visit
    val session = visit?.session ?: vm.session
    if (session == null) {
        if (vm.liveOpen) LiveScreen(vm, null) else WithBackdrop { Connections(vm) }
        return
    }
    if (vm.personal.enabled && !vm.personal.active &&
        (visit != null || vm.location.tab != Tab.SERVERS || vm.liveOpen)) {
        PersonalPending(vm)
        return
    }
    val context = LocalContext.current.applicationContext
    val loader =
        remember(session) {
            ImageLoader.Builder(context)
                .okHttpClient(
                    session.server.client
                        .newBuilder()
                        .dispatcher(
                            Dispatcher().apply {
                                maxRequests = 3
                                maxRequestsPerHost = 3
                            }
                        )
                        .build()
                )
                .memoryCache {
                    val ram = context.getSystemService(ActivityManager::class.java)
                    MemoryCache.Builder(context)
                        .maxSizeBytes(
                            artBudgetMiB(ram.memoryClass, ram.isLowRamDevice) * 1024 * 1024
                        )
                        .build()
                }
                .diskCachePolicy(CachePolicy.DISABLED)
                .build()
        }
    DisposableEffect(loader) { onDispose { loader.shutdown() } }
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle, loader) {
        val observer =
            androidx.lifecycle.LifecycleEventObserver { _, event ->
                if (event == androidx.lifecycle.Lifecycle.Event.ON_STOP) loader.memoryCache?.clear()
            }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    var details by remember(session) { mutableStateOf<Media?>(null) }
    val playing = vm.playing
    val photo = vm.photo
    var online by remember(session) { mutableStateOf(false) }
    val music = key(visit) {
        rememberMusicDeck(
            session, playing != null || vm.liveOpen || online || visit is SharedVisit.Vod,
            vm.personal.forServer(session.server),
        )
    }
    if (vm.liveOpen) {
        key(session) { LiveScreen(vm, loader) }
        return
    }
    if ((online || visit is SharedVisit.Vod) && session.info.vod && playing == null && photo == null) {
        key(session) {
            VodScreen(session, loader, visit as? SharedVisit.Vod, vm.personal) {
                online = false
                vm.closeVisit()
            }
        }
        return
    }
    if (visit is SharedVisit.Music && music != null) {
        MusicScreen(music, loader, visit) { vm.closeVisit() }
        return
    }
    if (music?.visible == true && playing == null && photo == null) {
        MusicScreen(music, loader) { music.visible = false }
        return
    }
    Box(Modifier.fillMaxSize().background(Ink)) {
        // Only one surface receives keys. Recreate lists at the selected file on return.
        val covered = playing != null || photo != null
        if (!covered) {
            val route = vm.location
            GalleryScenery(vm.location.tab == Tab.HOME || details != null) {
                val item = details
                if (item != null) {
                    MediaDetails(vm, session, item, loader) { details = null }
                } else
                    Box(
                        Modifier.fillMaxSize()
                            .background(Brush.verticalGradient(listOf(Color(0xff1c1d22), Ink)))
                    ) {
                        key(session, route) {
                            when (route.tab) {
                                Tab.SERVERS -> Connections(vm)
                                Tab.SHARED -> SharedScreen(vm)
                                else -> Content(vm, session, loader) { details = it }
                            }
                        }
                        if (!vm.personal.enabled || vm.personal.active)
                            Navigation(vm, openVod = { online = true }) { music?.visible = true }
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

internal fun artBudgetMiB(memoryClass: Int, lowRam: Boolean) =
    minOf(if (lowRam) 12 else 28, (memoryClass / 6).coerceAtLeast(4))

@Composable
private fun Content(vm: TvModel, session: Session, loader: ImageLoader, details: (Media) -> Unit) {
    val page = vm.page
    val route = vm.location
    val tab = route.tab
    val actualDirectory = tab == Tab.FILES && route.path != "@locations"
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
        if (tab == Tab.HOME) {
            if (items.isNotEmpty() || resume.isNotEmpty())
                Home(vm, session, loader, items, resume, ::select)
            else EmptyHome(vm, session)
        } else
            Column(Modifier.fillMaxSize().padding(start = 36.dp, end = 36.dp, top = 84.dp)) {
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
                        fontSize = 29.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (tab == Tab.FILES && route.mediaKind != null)
                        Label(route.mediaKind.label + " · 按文件名", Mint)
                    else if (items.isNotEmpty())
                        Label(
                            if (route.offset > 0) "从第 " + (route.offset + 1) + " 项开始"
                            else session.info.label.take(15),
                            Mint,
                        )
                    if (page.scanning) Label("更新中", Mint)
                    if (vm.hasPrevious()) Action("返回上页") { vm.previous() }
                    if (tab == Tab.FILES && route.path != "@locations")
                        Action("共享位置") { vm.folder("@locations") }
                    if (tab in setOf(Tab.HISTORY, Tab.FAVORITES) && vm.canMatchMore)
                        Action("继续匹配") { vm.matchMore() }
                    if (tab == Tab.HISTORY && items.isNotEmpty()) {
                        var confirm by remember { mutableStateOf(false) }
                        Action(if (confirm) "确认清除" else if (vm.personal.active) "清除已匹配影片" else "清除记录") {
                            if (confirm) vm.clearHistory() else confirm = true
                        }
                    }
                    if (tab !in listOf(Tab.HISTORY, Tab.FAVORITES, Tab.SEARCH))
                        Action("刷新") { vm.refresh() }
                }
                if (actualDirectory) {
                    Row(
                        Modifier.fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(top = 7.dp, start = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Label("查看", Mist)
                        Action("全部", selected = route.mediaKind == null) {
                            vm.fileKind(null)
                        }
                        PlaybackQueueKind.entries.forEach { kind ->
                            Action(
                                kind.label,
                                selected = route.mediaKind == kind,
                            ) {
                                vm.fileKind(kind)
                            }
                        }
                    }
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
                                tab in setOf(Tab.HISTORY, Tab.FAVORITES) && vm.personal.active ->
                                    if (vm.canMatchMore) "已浏览的影片中没有匹配记录，可继续匹配下一页"
                                    else "已浏览的影片中没有匹配记录，可从文件中查找影片"
                                tab == Tab.HISTORY -> "播放过的影片会保留在这里"
                                tab == Tab.FAVORITES -> "打开影片详情，选择「加入收藏」"
                                tab == Tab.SEARCH && route.query.isEmpty() -> "使用遥控器输入搜索内容"
                                tab == Tab.SEARCH -> "未找到匹配的内容"
                                tab == Tab.FILES ->
                                    when (route.mediaKind) {
                                        PlaybackQueueKind.VIDEO -> "此目录没有视频"
                                        PlaybackQueueKind.AUDIO -> "此目录没有音乐"
                                        null -> "此目录为空"
                                    }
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
                    val index = remember {
                        items.indexOfFirst { it.path == vm.focusPath }.coerceAtLeast(0)
                    }
                    var restore by remember { mutableStateOf(true) }
                    val grid = rememberLazyGridState(initialFirstVisibleItemIndex = index)
                    LazyVerticalGrid(
                        GridCells.Adaptive(182.dp),
                        state = grid,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(horizontal = 6.dp, vertical = 20.dp),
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
                                route.offset + i,
                                restore && i == index,
                                { restore = false },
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
