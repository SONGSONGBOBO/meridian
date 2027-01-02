@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.content.Context
import android.net.Uri
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup.LayoutParams
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.media3.common.*
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.ui.PlayerView
import androidx.tv.material3.Text
import kotlinx.coroutines.delay

internal fun playlistItem(play: Playback, server: Server): MediaItem {
    val media = play.media
    val subs =
        play.subs.map { raw ->
            val uri = Uri.parse(raw)
            val path = uri.getQueryParameter("path").orEmpty()
            val language =
                when (path.substringBeforeLast('.').substringAfterLast('.').lowercase()) {
                    "zh",
                    "zh-cn",
                    "zh-tw" -> "zh"
                    "en" -> "en"
                    else -> null
                }
            MediaItem.SubtitleConfiguration.Builder(uri)
                .setLabel(path.substringAfterLast('/'))
                .setLanguage(language)
                .setMimeType(
                    if (path.endsWith(".vtt", true)) MimeTypes.TEXT_VTT
                    else MimeTypes.APPLICATION_SUBRIP
                )
                .build()
        }
    return MediaItem.Builder()
        .setUri(server.raw(media))
        .setSubtitleConfigurations(subs)
        .setMediaMetadata(MediaMetadata.Builder().setTitle(media.title).build())
        .build()
}

// This is a loading target for Media3's sample buffers, not a total memory limit.
internal fun videoBufferTarget(heapBytes: Long): Int =
    (heapBytes / 4)
        .coerceIn(
            DefaultLoadControl.DEFAULT_MIN_BUFFER_SIZE.toLong(),
            DefaultLoadControl.DEFAULT_MUXED_BUFFER_SIZE.toLong(),
        )
        .toInt()

private fun buildPlayer(
    context: Context,
    connection: Session,
    audioOnly: Boolean,
    probe: PlaybackProbe,
): ExoPlayer {
    val factory = OkHttpDataSource.Factory(connection.server.client).setTransferListener(probe)
    val loadControl = DefaultLoadControl.Builder()
    if (!audioOnly) {
        // Media3's default video target alone can exceed a small TV's entire app heap.
        loadControl.setTargetBufferBytes(videoBufferTarget(Runtime.getRuntime().maxMemory()))
    }
    return ExoPlayer.Builder(context)
        .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
        .setRenderersFactory(preferredVideoRenderers(context))
        .setLoadControl(loadControl.build())
        .setBandwidthMeter(probe.meter)
        .setSeekBackIncrementMs(10_000)
        .setSeekForwardIncrementMs(10_000)
        .setAudioAttributes(AudioAttributes.DEFAULT, true)
        .setHandleAudioBecomingNoisy(true)
        .build()
}

@Composable
fun PlaybackScreen(model: TvModel, connection: Session, request: Playback) {
    key(request, LocalLifecycleOwner.current) { PlaybackContent(model, connection, request) }
}

@Composable
private fun PlaybackContent(model: TvModel, connection: Session, request: Playback) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val file = request.media
    val audioOnly = file.kind == "audio"
    val namespace = remember { connection.info.namespace }
    val changedRoot = namespace != connection.info.namespace
    var failure by remember { mutableStateOf("") }
    var intro by remember { mutableStateOf(true) }
    var info by remember { mutableStateOf(false) }
    var queueOpen by remember { mutableStateOf(false) }
    var loaded by remember { mutableStateOf(false) }
    var ended by remember { mutableStateOf(false) }
    var paused by remember { mutableStateOf(false) }
    var controlsVisible by remember { mutableStateOf(false) }
    var seekHint by remember { mutableStateOf("") }
    var seekHintRefresh by remember { mutableIntStateOf(0) }
    var pending by remember { mutableStateOf<Media?>(null) }
    var autoAdvanceQueued by remember { mutableStateOf(false) }
    var autoAdvanceSuppressed by remember { mutableStateOf(false) }
    var resumed by remember {
        mutableStateOf(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
    }
    val probe = remember { PlaybackProbe(context) }
    val player = remember { buildPlayer(context, connection, audioOnly, probe) }
    val ledger by rememberUpdatedState(model.personal.forServer(connection.server))
    val personalPlayback = remember { ledger != null }
    var view by remember { mutableStateOf<RemotePlayerView?>(null) }
    val save: () -> Unit =
        remember(player) {
            // Pause, stop and disposal often arrive together. Save an identical
            // position only once, without writing on every buffering transition.
            var previous: Pair<Long, Long>? = null
            return@remember {
                val position = if (ended) 0L else player.currentPosition
                val current = position to player.duration
                if (loaded && position >= 0 && previous != current) {
                    previous = current
                    if (!personalPlayback || ledger != null)
                        model.progress(namespace, file, position, current.second, ledger.takeIf { personalPlayback })
                }
            }
        }

    DisposableEffect(player, lifecycle) {
        var session: MediaSession? = null
        var firstResume = true
        if (!audioOnly) ledger?.let { active ->
            file.videoKey()?.let(active::beginPlayback)
            player.setPlaybackSpeed(active.preferences().rate.toFloat())
        }
        val listener =
            object : Player.Listener {
                override fun onPlaybackParametersChanged(playbackParameters: PlaybackParameters) {
                    val rate = playbackParameters.speed
                    val active = ledger ?: return
                    if (!audioOnly && rate in 0.5f..2f && active.preferences().rate.toFloat() != rate)
                        active.preference(rate = rate.toDouble())
                }

                override fun onPlaybackStateChanged(playbackState: Int) {
                    if (playbackState == Player.STATE_READY) {
                        loaded = true
                        ended = false
                        autoAdvanceQueued = false
                        autoAdvanceSuppressed = false
                    }
                    if (playbackState == Player.STATE_ENDED) {
                        info = false
                        queueOpen = false
                        ended = true
                        autoAdvanceQueued = false
                        autoAdvanceSuppressed = false
                        save()
                    }
                }

                override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                    paused = !playWhenReady
                    if (!playWhenReady) save()
                }

                override fun onEvents(player: Player, events: Player.Events) {
                    view?.keepScreenOn =
                        player.isPlaying ||
                            (player.playWhenReady && player.playbackState == Player.STATE_BUFFERING)
                }

                override fun onPlayerError(error: PlaybackException) {
                    save()
                    info = false
                    queueOpen = false
                    failure =
                        when (error.errorCode) {
                            in 3000..4999 -> "电视无法解码此文件，请尝试其他版本"
                            in 2000..2999 -> "读取中断，请检查网络、共享权限和组主机"
                            else -> "播放失败 · " + error.errorCodeName
                        }
                }
            }
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> {
                    if (!ended && failure.isEmpty() && model.error.isEmpty()) player.prepare()
                }
                Lifecycle.Event.ON_RESUME -> {
                    resumed = true
                    if (!ended) autoAdvanceSuppressed = false
                    session = MediaSession.Builder(context, player).build()
                    if (firstResume && model.error.isEmpty()) player.play()
                    firstResume = false
                }
                Lifecycle.Event.ON_PAUSE -> {
                    resumed = false
                    if (
                        ended ||
                            pending != null ||
                            autoAdvanceQueued ||
                            model.playbackQueue.advancing ||
                            model.queueTarget != null
                    )
                        autoAdvanceSuppressed = true
                    autoAdvanceQueued = false
                    model.cancelQueueAdvance()
                    if (pending != null) {
                        model.cancel()
                        pending = null
                    }
                    session?.release()
                    session = null
                    player.pause()
                    view?.keepScreenOn = false
                    save()
                }
                // stop() releases codecs and network loaders, retaining the item,
                // track choices and playback position for the next prepare().
                Lifecycle.Event.ON_STOP -> {
                    model.cancelQueueAdvance()
                    player.stop()
                }
                else -> Unit
            }
        }
        player.addAnalyticsListener(probe)
        player.addListener(listener)
        player.setMediaItem(playlistItem(request, connection.server), request.start)
        lifecycle.addObserver(observer)
        onDispose {
            save()
            lifecycle.removeObserver(observer)
            player.removeListener(listener)
            player.removeAnalyticsListener(probe)
            view?.keepScreenOn = false
            view?.player = null
            session?.release()
            player.release()
        }
    }

    LaunchedEffect(player, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                delay(10_000)
                if (player.isPlaying) save()
            }
        }
    }
    LaunchedEffect(player) {
        delay(3_800)
        intro = false
    }
    LaunchedEffect(seekHint, seekHintRefresh) {
        if (seekHint.isNotEmpty()) {
            delay(1_200)
            seekHint = ""
        }
    }
    LaunchedEffect(model.error, changedRoot) {
        if (changedRoot) player.stop() else if (model.error.isNotEmpty()) player.pause()
    }
    LaunchedEffect(
        ended,
        resumed,
        autoAdvanceSuppressed,
        failure,
        changedRoot,
        model.playbackQueue.loading,
        model.playbackQueue.autoAdvance,
        model.playbackQueue.items,
        file.path,
    ) {
        if (
            !ended ||
                !resumed ||
                autoAdvanceSuppressed ||
                autoAdvanceQueued ||
                changedRoot ||
                failure.isNotEmpty() ||
                !model.playbackQueue.autoAdvance ||
                model.playbackQueue.loading
        )
            return@LaunchedEffect
        if (!model.canQueueStep(file.path, 1)) return@LaunchedEffect
        autoAdvanceQueued = true
        if (!model.requestQueueStep(file.path, 1)) autoAdvanceQueued = false
    }

    val error = model.error.ifBlank { failure }
    val switching = pending != null && model.busy
    val autoAdvanceReady =
        ended &&
            error.isEmpty() &&
            !changedRoot &&
            model.playbackQueue.autoAdvance &&
            !autoAdvanceSuppressed &&
            model.canQueueStep(file.path, 1)
    val advanceWaiting =
        ended &&
            error.isEmpty() &&
            !changedRoot &&
            model.playbackQueue.autoAdvance &&
            !autoAdvanceSuppressed &&
            (model.playbackQueue.loading ||
                model.playbackQueue.advancing ||
                model.queueTarget != null ||
                (autoAdvanceReady && !autoAdvanceQueued))
    val finished = (ended && !advanceWaiting) || error.isNotEmpty() || changedRoot
    val covered = info || queueOpen || finished || switching
    fun leave() {
        save()
        model.cancel()
        model.back()
    }
    fun closeInfo(controls: Boolean = false) {
        info = false
        view?.setOverlayVisible(false)
        if (controls) view?.showController()
    }
    fun openInfo() {
        intro = false
        queueOpen = false
        info = true
    }
    fun openQueue() {
        intro = false
        info = false
        view?.hideController()
        queueOpen = true
    }
    fun closeQueue() {
        queueOpen = false
        view?.requestFocus()
    }
    fun switchTo(item: Media) {
        if (model.busy) return
        save()
        pending = item
        info = false
        queueOpen = false
        model.open(item)
    }
    fun stepQueue(step: Int) {
        if (model.busy) return
        if (model.playbackQueue.loading) {
            seekHint = "正在读取同类列表…"
            return
        }
        if (model.requestQueueStep(file.path, step)) {
            if (model.playbackQueue.advancing || model.queueTarget != null)
                seekHint = if (step > 0) "正在读取下一项…" else "正在读取上一项…"
        } else {
            seekHint = if (step > 0) "已是最后一项" else "已是第一项"
        }
    }
    fun chooseQueueItem(item: Media) {
        queueOpen = false
        if (item.path == file.path) {
            view?.requestFocus()
            return
        }
        switchTo(item)
    }
    LaunchedEffect(model.queueTarget?.path, model.busy, file.path) {
        val target = model.takeQueueTarget() ?: return@LaunchedEffect
        if (target.path != file.path) switchTo(target)
    }
    BackHandler {
        when {
            queueOpen -> closeQueue()
            switching -> {
                model.cancel()
                pending = null
            }
            finished -> leave()
            info -> closeInfo()
            view?.isControllerFullyVisible == true -> {
                view?.hideController()
                view?.requestFocus()
            }
            else -> leave()
        }
    }

    Box(Modifier.fillMaxSize().background(Color.Black)) {
        AndroidView(
            factory = { ctx ->
                RemotePlayerView(ctx).apply {
                    layoutParams =
                        LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
                    this.player = player
                    setControllerVisibilityListener(
                        PlayerView.ControllerVisibilityListener {
                            controlsVisible = it == View.VISIBLE
                        }
                    )
                    showQueue = { openQueue() }
                    progressiveSeek = true
                    showInfo = { openInfo() }
                    feedback = {
                        seekHint = it
                        seekHintRefresh++
                    }
                    skip = { stepQueue(it) }
                    view = this
                    requestFocus()
                }
            },
            update = { it.setOverlayVisible(covered) },
            modifier = Modifier.fillMaxSize(),
        )
        if (!covered) {
            if (audioOnly) {
                Text(
                    file.title,
                    Modifier.align(Alignment.Center).padding(horizontal = 48.dp),
                    color = White,
                    fontSize = 26.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (!controlsVisible && (intro || paused)) {
                val hint =
                    when {
                        paused -> "已暂停   ·   确认键继续播放"
                        request.changed -> "文件已更新，从头播放"
                        request.start > 0 -> "已从 " + clockText(request.start) + " 继续播放"
                        else -> "确认键暂停   ·   左右快退快进 10 秒"
                    }
                Column(
                    Modifier.padding(horizontal = 36.dp, vertical = 26.dp)
                        .background(Panel.copy(.86f), RoundedCornerShape(18.dp))
                        .padding(horizontal = 20.dp, vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Text(
                        file.title,
                        color = White,
                        fontSize = 21.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(hint, color = Mint, fontSize = 16.sp)
                    Label(
                        "上键查看${if (audioOnly) "音乐" else "视频"}列表   ·   " +
                            "信息键播放性能   ·   下键打开控制栏",
                        White,
                    )
                }
            }
            if (!controlsVisible && seekHint.isNotEmpty()) {
                Text(
                    seekHint,
                    Modifier.align(Alignment.BottomCenter)
                        .padding(bottom = 72.dp)
                        .background(Ink.copy(.94f), tileShape)
                        .padding(horizontal = 20.dp, vertical = 10.dp),
                    color = Mint,
                    fontSize = 19.sp,
                )
            }
            if (advanceWaiting && seekHint.isEmpty()) {
                Text(
                    "正在读取下一项…",
                    Modifier.align(Alignment.BottomCenter)
                        .padding(bottom = 72.dp)
                        .background(Ink.copy(.94f), tileShape)
                        .padding(horizontal = 20.dp, vertical = 10.dp),
                    color = Mint,
                    fontSize = 18.sp,
                )
            }
        }
        if (queueOpen && !finished && !switching) {
            PlaybackQueuePanel(
                server = connection.server,
                state = model.playbackQueue,
                current = file,
                onSelect = { chooseQueueItem(it) },
                onPreviousItem = { stepQueue(-1) },
                onNextItem = { stepQueue(1) },
                onToggleAuto = { model.toggleAutoAdvance() },
                onRetry = { model.retryPlaybackQueue() },
                onInfo = {
                    queueOpen = false
                    openInfo()
                },
                onClose = { closeQueue() },
                modifier =
                    Modifier.align(Alignment.CenterEnd)
                        .padding(end = 22.dp, top = 18.dp, bottom = 18.dp),
            )
        }
        if (info && !finished && !switching) {
            Column(
                Modifier.align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .padding(horizontal = 26.dp, vertical = 18.dp)
                    .background(Panel.copy(.94f), RoundedCornerShape(22.dp))
                    .padding(horizontal = 36.dp, vertical = 22.dp)
                    .onPreviewKeyEvent { key ->
                        val event = key.nativeKeyEvent
                        val code = event.keyCode
                        val first = event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0
                        when (code) {
                            KeyEvent.KEYCODE_INFO,
                            KeyEvent.KEYCODE_MENU -> if (first) closeInfo()
                            KeyEvent.KEYCODE_DPAD_DOWN -> if (first) closeInfo(controls = true)
                            KeyEvent.KEYCODE_MEDIA_PREVIOUS -> if (first) stepQueue(-1)
                            KeyEvent.KEYCODE_MEDIA_NEXT -> if (first) stepQueue(1)
                            else -> return@onPreviewKeyEvent false
                        }
                        true
                    },
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Text("播放性能", color = Mint, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                    Text(
                        file.title,
                        Modifier.weight(1f),
                        color = White,
                        fontSize = 21.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Label(
                        connection.info.label + "   ·   原片直放",
                        Mist,
                        Modifier.widthIn(max = 235.dp),
                    )
                }
                PlaybackMetrics(player, probe, audioOnly)
                Row(
                    Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Action("收起", initial = true) { closeInfo() }
                    Action("从头播放") {
                        player.seekTo(0)
                        player.play()
                        closeInfo()
                    }
                    Action("上一项") { stepQueue(-1) }
                    Action("下一项") { stepQueue(1) }
                    val favorite = model.records[file.path]?.favorite == true
                    Action(if (favorite) "取消收藏" else "收藏", selected = favorite) {
                        model.bookmark(file)
                    }
                    Action("控制栏") { closeInfo(controls = true) }
                }
            }
        }
        if (switching) {
            Text(
                "正在打开  " + pending?.title,
                Modifier.align(Alignment.Center)
                    .padding(32.dp)
                    .background(Ink.copy(.95f), tileShape)
                    .padding(20.dp),
                color = White,
                fontSize = 18.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        } else if (finished) {
            val target = pending?.takeIf { model.error.isNotEmpty() }
            Column(
                Modifier.align(Alignment.Center)
                    .padding(32.dp)
                    .widthIn(max = 540.dp)
                    .background(Panel.copy(.96f), RoundedCornerShape(24.dp))
                    .padding(28.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Label(target?.title ?: file.title, if (error.isBlank()) Mint else Amber)
                Text(
                    error.ifBlank {
                        when {
                            changedRoot -> "共享目录已切换，请重新选择"
                            ended && model.playbackQueue.error.isNotEmpty() ->
                                "下一项读取失败，已停在当前项"
                            else -> "已播放完毕"
                        }
                    },
                    color = White,
                    fontSize = 21.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    val hasNext =
                        ended &&
                            error.isBlank() &&
                            !changedRoot &&
                            model.canQueueStep(file.path, 1)
                    if (hasNext) Action("下一项", initial = true) { stepQueue(1) }
                    if (!changedRoot) {
                        Action(
                            if (error.isBlank()) "重新播放" else "重试",
                            initial = !hasNext,
                        ) {
                            if (target != null) switchTo(target)
                            else {
                                model.cancelQueueAdvance()
                                model.cancel()
                                autoAdvanceQueued = false
                                autoAdvanceSuppressed = true
                                if (ended) player.seekTo(0)
                                failure = ""
                                ended = false
                                player.prepare()
                                player.play()
                            }
                        }
                    }
                    Action("返回", initial = changedRoot) { leave() }
                }
            }
        }
    }
}
