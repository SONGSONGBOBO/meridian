@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.tv.material3.Text
import kotlinx.coroutines.delay

@Composable
internal fun LivePlayback(
    request: LiveRequest,
    library: LiveLibrary,
    step: (Int) -> Unit,
    tune: (LiveRequest) -> Unit,
    leave: () -> Unit,
) {
    key(request) { LiveViewer(request, library, step, tune, leave) }
}

@Composable
private fun LiveViewer(
    request: LiveRequest,
    library: LiveLibrary,
    step: (Int) -> Unit,
    tune: (LiveRequest) -> Unit,
    leave: () -> Unit,
) {
    val host = remember { library.host }
    val channel = request.channel
    val routes = remember { request.routes(host) }
    var slot by remember { mutableIntStateOf(0) }
    var generation by remember { mutableIntStateOf(0) }
    var engine by remember { mutableStateOf<LiveEngine?>(null) }
    var rendered by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf(if (routes.isEmpty()) "当前频道没有可用线路" else "") }
    var previous by remember { mutableStateOf("") }
    var ended by remember { mutableStateOf(false) }
    var controls by remember { mutableStateOf(false) }
    var details by remember { mutableStateOf(false) }
    var hint by remember { mutableStateOf("") }
    var resume by remember { mutableLongStateOf(0L) }
    var autoPlay by remember { mutableStateOf(true) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var visible by remember {
        mutableStateOf(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
    }
    val requester = remember { FocusRequester() }
    val route = routes.getOrNull(slot)
    val index = route?.line ?: request.selectedLine
    val canSwitch = channel.lines.size > 1 && request.recording == null
    val finished = ended || failure.isNotEmpty()
    val hasOverlay = controls || details || finished
    var nativeShift by remember(slot, generation) { mutableStateOf(false) }
    val canSeek = request.timeshift || request.archive || nativeShift
    val canShift = host?.ffmpeg == true && channel.remoteId != null && !request.archive

    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> visible = true
                Lifecycle.Event.ON_PAUSE -> {
                    engine?.let {
                        resume = if (request.archive) it.position else 0L
                        autoPlay = !it.paused
                    }
                    visible = false
                    generation++
                    rendered = false
                    details = false
                }
                else -> Unit
            }
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    var intro by remember { mutableStateOf(true) }
    LaunchedEffect(rendered) {
        if (rendered) {
            delay(4000)
            intro = false
        }
    }
    LaunchedEffect(hint) {
        if (hint.isNotEmpty()) {
            delay(1800)
            hint = ""
        }
    }
    LaunchedEffect(hasOverlay, visible) {
        if (!hasOverlay && visible) {
            withFrameNanos {}
            requester.requestFocus()
        }
    }
    fun retry(restart: Boolean = false) {
        if (restart) resume = 0L
        failure = ""
        previous = ""
        ended = false
        slot = 0
        generation++
        rendered = false
        autoPlay = true
        controls = false
        details = false
    }
    fun switchLine(step: Int) {
        if (!canSwitch) hint = "当前只有一条线路"
        else {
            val next = request.copy(selectedLine = (index + step).mod(channel.lines.size))
            if (next == request) retry() else tune(next)
        }
    }
    fun seek(forward: Boolean) {
        hint = engine?.seek(forward) ?: "正在连接"
    }
    fun toggleShift() {
        tune(request.copy(timeshift = !request.timeshift, selectedLine = index))
    }
    BackHandler(hasOverlay) {
        when {
            finished -> leave()
            details -> details = false
            else -> controls = false
        }
    }

    Box(
        Modifier.fillMaxSize()
            .background(Color.Black)
            .onPreviewKeyEvent { event ->
                val native = event.nativeKeyEvent
                val first = native.action == KeyEvent.ACTION_DOWN && native.repeatCount == 0
                val code = native.keyCode
                when {
                    code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> if (first) engine?.toggle()
                    code == KeyEvent.KEYCODE_MEDIA_PLAY ->
                        if (first && engine?.paused == true) engine?.toggle()
                    code == KeyEvent.KEYCODE_MEDIA_PAUSE ->
                        if (first && engine?.paused == false) engine?.toggle()
                    code == KeyEvent.KEYCODE_INFO && !finished ->
                        if (first) {
                            details = !details
                            controls = false
                        }
                    code == KeyEvent.KEYCODE_MENU && !finished ->
                        if (first) {
                            controls = !controls
                            details = false
                        }
                    hasOverlay -> return@onPreviewKeyEvent false
                    code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN ->
                        if (first) step(if (code == KeyEvent.KEYCODE_DPAD_UP) 1 else -1)
                    code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT ->
                        if (first) {
                            val right = code == KeyEvent.KEYCODE_DPAD_RIGHT
                            if (canSeek) seek(right) else switchLine(if (right) 1 else -1)
                        }
                    code == KeyEvent.KEYCODE_DPAD_CENTER ||
                        code == KeyEvent.KEYCODE_ENTER ||
                        code == KeyEvent.KEYCODE_NUMPAD_ENTER -> if (first) controls = true
                    else -> return@onPreviewKeyEvent false
                }
                true
            }
            .focusRequester(requester)
            .focusable(!hasOverlay)
    ) {
        if (visible && route != null && !finished) {
            val attempt = slot
            val epoch = generation
            key(attempt, epoch) {
                LiveVideo(
                    request,
                    route,
                    host,
                    resume,
                    autoPlay,
                    { engine = it },
                    {
                        if (generation == epoch && slot == attempt) {
                            rendered = true
                            previous = ""
                            if (request.recording == null) library.watched(channel)
                        }
                    },
                    { reason ->
                        if (generation == epoch && slot == attempt && !ended && failure.isEmpty()) {
                            rendered = false
                            previous = reason
                            details = false
                            if (request.archive) resume = engine?.position ?: resume
                            if (attempt + 1 < routes.size) slot++ else failure = reason
                        }
                    },
                    { if (slot == attempt && generation == epoch) ended = true },
                )
            }
        }
        val active = engine
        val title =
            if (channel.number > 0) "${channel.number}   ${request.title}" else request.title
        val mode =
            when {
                request.recording != null -> "主机录像"
                request.timeshift -> "主机时移 · 最多 " + host?.timeshiftMinutes + " 分钟"
                nativeShift -> "片源时移"
                request.program != null -> "节目回看"
                else -> "直播"
            }
        val line = channel.lines.getOrNull(index)
        val status =
            listOfNotNull(
                    line?.name,
                    active?.stream?.protocol?.uppercase(),
                    liveRouteName(active?.stream?.mode ?: route?.mode.orEmpty()),
                    active?.stream?.encoder?.takeIf { it.isNotBlank() },
                )
                .joinToString("   ·   ")
        if (
            !hasOverlay &&
                (intro || !rendered || active?.paused == true || active?.buffering == true)
        ) {
            Column(
                Modifier.align(Alignment.BottomStart)
                    .fillMaxWidth()
                    .background(Brush.verticalGradient(listOf(Color.Transparent, Ink.copy(.94f))))
                    .padding(start = 38.dp, end = 38.dp, top = 44.dp, bottom = 32.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                val state =
                    when {
                        active?.paused == true -> "已暂停"
                        !rendered && previous.isNotBlank() ->
                            "$previous，尝试备用线路（${slot + 1}/${routes.size}）"
                        !rendered -> "正在等待画面…"
                        active?.buffering == true -> "正在缓冲…"
                        else -> mode
                    }
                Label("$state   ·   $status", Mint)
                Text(
                    title,
                    color = White,
                    fontSize = 26.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Label(
                    if (canSeek) "左右快退快进   ·   确认键打开控制栏   ·   返回频道列表"
                    else "上下换台   ·   左右换线   ·   确认键打开控制栏   ·   返回频道列表",
                    White,
                )
            }
        }
        if (finished) {
            Column(
                Modifier.align(Alignment.Center)
                    .widthIn(max = 610.dp)
                    .padding(26.dp)
                    .background(livePanel.copy(.97f), RoundedCornerShape(20.dp))
                    .padding(25.dp),
                verticalArrangement = Arrangement.spacedBy(13.dp),
            ) {
                Label(title, Mint)
                Text(
                    if (ended) "已播放完毕" else failure,
                    color = White,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                )
                if (!ended)
                    Label(
                        if (routes.size > 1) "已尝试 ${routes.size} 种播放方式，可重试或切换频道"
                        else "请检查地址、网络或设备支持的格式",
                        Amber,
                    )
                Row(
                    Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(9.dp),
                ) {
                    if (routes.isNotEmpty())
                        Action(if (ended) "重新播放" else "重试", initial = true) { retry(ended) }
                    if (canSwitch) Action("换一条线路") { switchLine(1) }
                    if (request.timeshift) Action("返回直播") { toggleShift() }
                    Action("返回列表", initial = routes.isEmpty(), onClick = leave)
                }
            }
        } else if (details) {
            Column(
                Modifier.align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .padding(24.dp)
                    .background(livePanel.copy(.96f), RoundedCornerShape(20.dp))
                    .padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Label("$mode   ·   $status", Mint)
                if (active != null) PlaybackMetrics(active.player, active.probe, false)
                else Label("等待播放器启动…")
                Action("收起诊断", initial = true) { details = false }
            }
        } else if (controls) {
            Column(
                Modifier.align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .background(
                        Brush.verticalGradient(listOf(Color.Transparent, Ink.copy(.97f), Ink))
                    )
                    .padding(horizontal = 32.dp, vertical = 26.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    title,
                    color = White,
                    fontSize = 23.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Label("$mode   ·   $status", Mint)
                if (canSeek && active != null && active.duration > 0) {
                    ProgressLine(active.position, active.duration, Modifier.fillMaxWidth())
                    Label(clockText(active.position) + " / " + clockText(active.duration))
                }
                Row(
                    Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(9.dp),
                ) {
                    Action(if (active?.paused == true) "继续播放" else "暂停", initial = true) {
                        active?.toggle()
                    }
                    Action("收起") { controls = false }
                    if (canSeek) {
                        Action("快退 10 秒") { seek(false) }
                        Action("快进 10 秒") { seek(true) }
                    }
                    if (
                        !request.archive &&
                            !request.timeshift &&
                            (nativeShift || active?.hasLiveWindow == true)
                    ) {
                        Action(if (nativeShift) "返回直播" else "片源时移") {
                            if (nativeShift) active?.returnToLive()
                            nativeShift = !nativeShift
                            controls = false
                            hint = if (nativeShift) "左右快退快进，范围由片源提供" else "已返回直播"
                        }
                    }
                    if (canShift && !nativeShift)
                        Action(if (request.timeshift) "返回直播" else "主机时移") { toggleShift() }
                    if (request.recording == null) {
                        if (canSwitch) Action("切换线路") { switchLine(1) }
                        val saved = channel.key in library.favorites
                        Action(if (saved) "取消收藏" else "加入收藏", selected = saved) {
                            library.bookmark(channel.key)
                        }
                        Action("上一台") { step(-1) }
                        Action("下一台") { step(1) }
                    }
                    Action("播放诊断") {
                        details = true
                        controls = false
                    }
                    Action("返回列表", onClick = leave)
                }
            }
        }
        if (hint.isNotBlank())
            Text(
                hint,
                Modifier.align(Alignment.TopCenter)
                    .padding(32.dp)
                    .background(Ink.copy(.90f), tileShape)
                    .padding(14.dp),
                color = White,
                fontSize = 18.sp,
            )
    }
}
