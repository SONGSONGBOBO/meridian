@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.os.SystemClock
import android.view.ViewGroup.LayoutParams
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.*
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.tv.material3.Text
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

internal fun VodRequest.adjacent(delta: Int, automatic: Boolean, preview: Boolean): VodRequest? {
    if (delta !in setOf(-1, 1) || automatic && (preview || !autoNext)) return null
    val next = book.episodes.getOrNull(index + delta)?.takeIf { it.playable } ?: return null
    return VodRequest(book, index + delta, next.preferred, 0L, autoNext = autoNext)
}

@Composable
internal fun VodPlayback(
    host: VodGateway,
    request: VodRequest,
    change: (VodRequest) -> Unit,
    exit: (Int, Long, Long, Boolean, Int) -> Unit,
    ledger: PersonalLedger? = null,
    index: () -> Unit = {},
) {
    val profile by rememberUpdatedState(ledger)
    val personalPlayback = remember { ledger != null }
    val ctx = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var grant by remember { mutableStateOf<VodGrant?>(null) }
    val start = remember { SystemClock.elapsedRealtime() }
    var issue by remember { mutableStateOf("") }
    var message by remember { mutableStateOf("") }
    var overlay by remember { mutableStateOf(false) }
    var autoNext by remember { mutableStateOf(request.autoNext) }
    var ended by remember { mutableStateOf(false) }
    var frame by remember { mutableStateOf(false) }
    var intro by remember { mutableStateOf(true) }
    var player by remember { mutableStateOf<ExoPlayer?>(null) }
    var view by remember { mutableStateOf<RemotePlayerView?>(null) }
    val book = request.book
    val ep = book.episodes[request.index]
    fun position() = player?.currentPosition?.takeIf { it > 0 } ?: request.position
    fun save() {
        val p = player ?: return
        if (frame && grant?.preview == false && p.duration > 0) {
            if (personalPlayback) {
                profile?.episode(book.uid, request.index, p.currentPosition, p.duration, ended)
                index()
            }
            else host.progress(book, request.index, p.currentPosition, p.duration, ended)
        }
    }
    fun leave() {
        val real = frame && grant?.preview == false
        exit(
            request.index,
            position(),
            if (real) player?.duration ?: 0L else 0L,
            ended && real,
            grant?.line ?: request.line,
        )
    }
    fun move(delta: Int, automatic: Boolean = false) {
        val target =
            request.copy(autoNext = autoNext).adjacent(delta, automatic, grant?.preview == true)
        if (target != null) change(target) else if (!automatic) message = "相邻分集暂无线路，请返回选集"
    }
    fun switch(line: Int, height: Int = 0, retry: Int = 0) {
        change(
            request.copy(
                position = position(),
                line = line,
                height = height,
                retry = retry,
                autoNext = autoNext,
                launch = request.launch + 1,
            )
        )
    }
    BackHandler {
        when {
            issue.isNotBlank() || ended -> leave()
            overlay -> {
                overlay = false
                view?.setOverlayVisible(false)
                view?.requestFocus()
            }
            view?.isControllerFullyVisible == true -> {
                view?.hideController()
                view?.requestFocus()
            }
            else -> leave()
        }
    }
    LaunchedEffect(request) {
        try {
            grant = host.play(book, request.index, request.line, request.height)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            issue = vodProblem(e)
        }
    }
    LaunchedEffect(message) {
        if (message.isNotBlank()) {
            delay(2200)
            message = ""
        }
    }
    val active = grant
    if (active != null) {
        DisposableEffect(active, lifecycle) {
            val factory = OkHttpDataSource.Factory(host.streamClient(active))
            val p =
                ExoPlayer.Builder(ctx)
                    .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
                    .setRenderersFactory(preferredVideoRenderers(ctx))
                    .setLoadControl(
                        DefaultLoadControl.Builder()
                            .setTargetBufferBytes(
                                videoBufferTarget(Runtime.getRuntime().maxMemory())
                            )
                            .build()
                    )
                    .setAudioAttributes(AudioAttributes.DEFAULT, true)
                    .setHandleAudioBecomingNoisy(true)
                    .setSeekBackIncrementMs(10000)
                    .setSeekForwardIncrementMs(10000)
                    .build()
            player = p
            profile?.preferences()?.rate?.takeIf { it in 0.5..2.0 }?.let { p.setPlaybackSpeed(it.toFloat()) }
            var session: MediaSession? = null
            val listener =
                object : Player.Listener {
                    override fun onPlaybackParametersChanged(playbackParameters: PlaybackParameters) {
                        val rate = playbackParameters.speed
                        val current = profile ?: return
                        if (rate in 0.5f..2f && current.preferences().rate.toFloat() != rate)
                            current.preference(rate = rate.toDouble())
                    }

                    override fun onRenderedFirstFrame() {
                        if (!frame) {
                            frame = true
                            val size = p.videoSize
                            if (size.width > 0 && size.height > 0)
                                host.feedback(
                                    active,
                                    true,
                                    size.width,
                                    size.height,
                                    SystemClock.elapsedRealtime() - start,
                                )
                        }
                    }

                    override fun onEvents(player: Player, events: Player.Events) {
                        view?.keepScreenOn =
                            player.playWhenReady &&
                                (player.isPlaying || player.playbackState == Player.STATE_BUFFERING)
                    }

                    override fun onPlaybackStateChanged(state: Int) {
                        if (state == Player.STATE_ENDED && !ended) {
                            ended = true
                            save()
                            if (frame && !active.preview && autoNext) move(1, true)
                        }
                    }

                    override fun onPlayerError(error: PlaybackException) {
                        if (!frame) host.feedback(active, false, 0, 0, 0)
                        save()
                        if (request.retry == 0) {
                            val lower = active.heights.filter { it < active.height }.maxOrNull()
                            if (lower != null) switch(active.line, lower, 1)
                            else switch((active.line + 1) % ep.labels.size, 0, 1)
                        } else
                            issue =
                                if (error.errorCode in 3000..4999) "当前解码器不支持这个版本，请尝试其他清晰度或线路"
                                else "读取中断，请检查片源或返回选集"
                    }
                }
            p.addListener(listener)
            p.setMediaItem(
                MediaItem.Builder()
                    .setUri(active.url.toString())
                    .setMediaMetadata(
                        MediaMetadata.Builder().setTitle(book.title + " · " + ep.title).build()
                    )
                    .build(),
                if (active.preview) 0L else request.position,
            )
            var firstResume = true
            val observer = LifecycleEventObserver { _, event ->
                when (event) {
                    Lifecycle.Event.ON_START -> if (!ended && issue.isEmpty()) p.prepare()
                    Lifecycle.Event.ON_RESUME -> {
                        session = MediaSession.Builder(ctx, p).build()
                        if (firstResume) p.play()
                        firstResume = false
                    }
                    Lifecycle.Event.ON_PAUSE -> {
                        session?.release()
                        session = null
                        p.pause()
                        save()
                        view?.keepScreenOn = false
                    }
                    Lifecycle.Event.ON_STOP -> p.stop()
                    else -> Unit
                }
            }
            lifecycle.addObserver(observer)
            onDispose {
                save()
                lifecycle.removeObserver(observer)
                p.removeListener(listener)
                view?.keepScreenOn = false
                view?.player = null
                session?.release()
                p.release()
                host.stop(active)
            }
        }
        LaunchedEffect(active) {
            var last = position()
            var stable = 0
            while (!ended && issue.isEmpty()) {
                delay(1000)
                val p = player ?: continue
                val at = position()
                if (p.playWhenReady && p.playbackState == Player.STATE_BUFFERING && at == last)
                    stable++
                else stable = 0
                if (stable >= 25) {
                    if (!frame) host.feedback(active, false, 0, 0, 0)
                    if (request.retry == 0) switch((active.line + 1) % ep.labels.size, 0, 1)
                    else issue = "等待视频超时，请选择其他线路"
                    break
                }
                if (frame && p.isPlaying && at / 10000 != last / 10000) save()
                last = at
            }
        }
    }
    LaunchedEffect(frame) {
        if (frame) {
            delay(3400)
            intro = false
        }
    }
    val covered = overlay || issue.isNotBlank() || ended
    Box(Modifier.fillMaxSize().background(Color.Black)) {
        val current = player
        if (current != null)
            AndroidView(
                factory = { context ->
                    RemotePlayerView(context).apply {
                        layoutParams =
                            LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
                        this.player = current
                        skip = { move(it) }
                        showInfo = { overlay = true }
                        feedback = { message = it }
                        view = this
                        requestFocus()
                    }
                },
                update = { it.setOverlayVisible(covered) },
                modifier = Modifier.fillMaxSize(),
            )
        if (intro && !covered)
            Label(
                book.title +
                    " · " +
                    ep.title +
                    (active?.let {
                        "   " + it.engine + if (it.height > 0) " · ${it.height}p" else ""
                    } ?: "   正在检查播放线路") +
                    (if (active?.preview == true) "   片段" else "   ↑ 选集及线路"),
                White,
                Modifier.padding(32.dp).background(Ink.copy(.78f), tileShape).padding(14.dp),
            )
        if (covered) {
            Column(
                Modifier.align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .background(Ink.copy(.94f))
                    .verticalScroll(rememberScrollState())
                    .padding(34.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(book.title + " · " + ep.title, fontSize = 22.sp, color = White)
                if (issue.isNotEmpty()) Label(issue, Amber)
                if (ended)
                    Label(
                        when {
                            active?.preview == true -> "片段结束"
                            request.index + 1 < book.episodes.size &&
                                !book.episodes[request.index + 1].playable -> "下一集暂无线路"
                            else -> "本集结束"
                        },
                        Mint,
                    )
                Row(
                    Modifier.horizontalScroll(rememberScrollState()).padding(5.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Action(
                        if (ended || issue.isNotBlank()) "返回选集" else "继续播放",
                        initial = true,
                        emphasis = true,
                    ) {
                        if (ended || issue.isNotBlank()) leave()
                        else {
                            overlay = false
                            view?.setOverlayVisible(false)
                            view?.requestFocus()
                            current?.play()
                        }
                    }
                    if (ended)
                        Action("重播") {
                            change(request.copy(position = 0, launch = request.launch + 1))
                        }
                    if (issue.isNotBlank()) Action("重试") { switch(active?.line ?: request.line) }
                    if (book.episodes.getOrNull(request.index - 1)?.playable == true)
                        Action("上一集") { move(-1) }
                    if (book.episodes.getOrNull(request.index + 1)?.playable == true)
                        Action("下一集") { move(1) }
                    if (book.episodes.size > 1)
                        Action(if (autoNext) "自动连播 · 开" else "自动连播 · 关", selected = autoNext) {
                            autoNext = !autoNext
                            profile?.preference(autoNext = autoNext)
                        }
                    if (!ended && issue.isBlank()) Action("返回选集") { leave() }
                }
                Row(
                    Modifier.horizontalScroll(rememberScrollState()).padding(5.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    ep.labels.forEachIndexed { i, text ->
                        Action(text.take(24), selected = i == (active?.line ?: request.line)) {
                            switch(i)
                        }
                    }
                }
                if (active != null && active.heights.size > 1)
                    Row(
                        Modifier.horizontalScroll(rememberScrollState()).padding(5.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        active.heights.forEach { h ->
                            Action("${h}p", selected = h == active.height) {
                                switch(active.line, h)
                            }
                        }
                    }
            }
        }
        if (message.isNotEmpty())
            Label(
                message,
                White,
                Modifier.align(Alignment.Center)
                    .background(Ink.copy(.78f), tileShape)
                    .padding(15.dp),
            )
    }
}
