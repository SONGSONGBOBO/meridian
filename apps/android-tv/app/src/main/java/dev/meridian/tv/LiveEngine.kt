@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.content.Context
import android.os.SystemClock
import android.view.View
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.*
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.rtsp.RtspMediaSource
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.ui.PlayerView
import java.util.UUID
import kotlinx.coroutines.*

internal fun liveMediaItem(stream: LiveStream, title: String): MediaItem {
    val mime =
        when (stream.protocol) {
            "hls" -> MimeTypes.APPLICATION_M3U8
            "dash" -> MimeTypes.APPLICATION_MPD
            "rtsp" -> MimeTypes.APPLICATION_RTSP
            "http-ts",
            "ts" -> MimeTypes.VIDEO_MP2T
            "mp4" -> MimeTypes.VIDEO_MP4
            else -> null
        }
    return MediaItem.Builder()
        .setUri(stream.url)
        .setMimeType(mime)
        .setMediaMetadata(MediaMetadata.Builder().setTitle(title).build())
        .build()
}

private fun livePlayer(context: Context, stream: LiveStream, probe: PlaybackProbe): ExoPlayer {
    val source =
        if (stream.protocol == "rtsp") {
            RtspMediaSource.Factory()
                .setForceUseRtpTcp(true)
                .setSocketFactory(LiveRtspSockets(stream.url.toUri()))
                .setTimeoutMs(10000)
        } else DefaultMediaSourceFactory(liveDataSource(stream.gateway, probe))
    val control =
        DefaultLoadControl.Builder()
            .setTargetBufferBytes(
                minOf(videoBufferTarget(Runtime.getRuntime().maxMemory()), 24 shl 20)
            )
            .setBufferDurationsMs(5000, 20000, 1250, 2500)
            .build()
    return ExoPlayer.Builder(context)
        .setMediaSourceFactory(source)
        .setRenderersFactory(preferredVideoRenderers(context))
        .setAudioAttributes(AudioAttributes.DEFAULT, true)
        .setHandleAudioBecomingNoisy(true)
        .setLoadControl(control)
        .setBandwidthMeter(probe.meter)
        .setSeekBackIncrementMs(10000)
        .setSeekForwardIncrementMs(10000)
        .build()
}

// One engine per attempt. A previous decoder's first-frame event or counter can never
// satisfy a new tune. Both stopping and switching release the surface and media session.
internal class LiveEngine(
    context: Context,
    val stream: LiveStream,
    private val request: LiveRequest,
    private val frame: () -> Unit,
    private val fail: (String) -> Unit,
    private val finish: () -> Unit,
) {
    val probe = PlaybackProbe(context)
    val player = livePlayer(context, stream, probe)
    private val watch = VideoWatchdog(if (stream.sessionId == null) 16000 else 26000, 14000)
    private var controls: MediaSession? = null
    private var surface: PlayerView? = null
    private var closed = false
    private var notified = false
    var paused by mutableStateOf(false)
        private set

    var buffering by mutableStateOf(true)
        private set

    var position by mutableLongStateOf(0L)
        private set

    var duration by mutableLongStateOf(0L)
        private set

    var hasLiveWindow by mutableStateOf(false)
        private set

    private fun rendered() {
        if (closed || notified) return
        notified = true
        frame()
    }

    private val listener =
        object : Player.Listener {
            override fun onRenderedFirstFrame() {
                watch.frame(SystemClock.elapsedRealtime())
                rendered()
            }

            override fun onPlayerError(error: PlaybackException) {
                if (closed) return
                fail(
                    when (error.errorCode) {
                        in 2000..2999 -> "连接中断或地址已失效"
                        in 3000..4999 -> "当前格式无法播放"
                        else -> "播放中断（${error.errorCode}）"
                    }
                )
            }

            override fun onEvents(player: Player, events: Player.Events) {
                if (closed) return
                paused = !player.playWhenReady
                buffering = player.playbackState == Player.STATE_BUFFERING
                surface?.keepScreenOn = player.isPlaying || (player.playWhenReady && buffering)
                if (player.playbackState == Player.STATE_ENDED) {
                    if (request.archive && notified) finish() else fail("信号已结束")
                }
            }
        }

    fun attach(view: PlayerView) {
        if (closed) return
        surface = view
        view.player = player
        view.keepScreenOn = player.playWhenReady
    }

    fun start(context: Context, resume: Long, play: Boolean) {
        if (closed) return
        player.addAnalyticsListener(probe)
        player.addListener(listener)
        controls =
            MediaSession.Builder(context, player)
                .setId("meridian.live." + UUID.randomUUID())
                .build()
        val item = liveMediaItem(stream, request.title)
        if (request.archive && resume > 0L) player.setMediaItem(item, resume)
        else player.setMediaItem(item)
        watch.check(SystemClock.elapsedRealtime(), null, false)
        player.prepare()
        if (play) player.play()
    }

    fun toggle() {
        if (closed) return
        if (player.playWhenReady) player.pause() else player.play()
    }

    fun seek(forward: Boolean): String {
        if (closed || !player.isCurrentMediaItemSeekable) return "当前暂无可用的进度范围"
        if (forward) player.seekForward() else player.seekBack()
        watch.check(SystemClock.elapsedRealtime(), null, false)
        return (if (forward) "快进   " else "快退   ") + clockText(player.currentPosition)
    }

    fun returnToLive() {
        if (closed) return
        player.seekToDefaultPosition()
        player.play()
        watch.check(SystemClock.elapsedRealtime(), null, false)
    }

    fun tick() {
        if (closed) return
        val counters = player.videoDecoderCounters
        counters?.ensureUpdated()
        val expected =
            player.playWhenReady &&
                player.playbackSuppressionReason == Player.PLAYBACK_SUPPRESSION_REASON_NONE
        val failure =
            watch.check(
                SystemClock.elapsedRealtime(),
                counters?.renderedOutputBufferCount,
                expected,
            )
        if (watch.rendered) rendered()
        hasLiveWindow =
            stream.mode == "direct" &&
                player.isCurrentMediaItemLive &&
                player.isCurrentMediaItemSeekable &&
                player.duration > 10000
        if (request.archive || request.timeshift || hasLiveWindow) {
            position = player.currentPosition.coerceAtLeast(0)
            duration = player.duration.coerceAtLeast(0)
        }
        if (failure != null) fail(failure)
    }

    fun close() {
        if (closed) return
        closed = true
        surface?.keepScreenOn = false
        surface?.player = null
        surface = null
        controls?.release()
        controls = null
        player.removeListener(listener)
        player.removeAnalyticsListener(probe)
        player.release()
    }
}

@Composable
internal fun LiveVideo(
    request: LiveRequest,
    route: LiveRoute,
    host: LiveHost?,
    resume: Long,
    autoPlay: Boolean,
    engineChanged: (LiveEngine?) -> Unit,
    frame: () -> Unit,
    failed: (String) -> Unit,
    finished: () -> Unit,
) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var resolved by remember { mutableStateOf<LiveStream?>(null) }
    var engine by remember { mutableStateOf<LiveEngine?>(null) }
    LaunchedEffect(Unit) {
        var opened: LiveStream? = null
        try {
            if (route.mode == "direct") {
                val line = request.channel.lines[route.line]
                opened =
                    LiveStream(
                        requireNotNull(directLiveUrl(line.url.orEmpty())),
                        line.protocol,
                        "direct",
                    )
            } else {
                // A host might accept a POST just as the viewer zaps away. Obtain that
                // session's ID and close it in finally, even when this effect was cancelled.
                withContext(NonCancellable) { opened = requireNotNull(host).play(request, route) }
            }
            ensureActive()
            if (!lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return@LaunchedEffect
            resolved = opened
            awaitCancellation()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            ensureActive()
            failed(if (e is HttpFailure) e.forViewer() else "无法打开当前播放线路")
        } finally {
            opened?.sessionId?.let { host?.stopLive(it) }
        }
    }
    // All player calls, including creation and disposal, run on the UI thread. A
    // network callback only publishes the URL and owns the lifetime of its ticket.
    val stream = resolved ?: return
    DisposableEffect(lifecycle, stream) {
        val running =
            try {
                LiveEngine(context, stream, request, frame, failed, finished)
            } catch (_: Exception) {
                failed("电视无法创建播放器")
                return@DisposableEffect onDispose {}
            }
        engine = running
        engineChanged(running)
        try {
            running.start(context, resume, autoPlay)
        } catch (_: Exception) {
            running.close()
            failed("电视无法启动播放器")
        }
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE || event == Lifecycle.Event.ON_STOP)
                running.close()
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            running.close()
            engineChanged(null)
        }
    }
    val active = engine
    if (active != null) {
        if (request.timeshift && active.paused) {
            LaunchedEffect(active) {
                val gateway = active.stream.gateway ?: return@LaunchedEffect
                val client = liveHttpClient(gateway)
                while (isActive) {
                    // A paused player eventually stops fetching segments. Keep the host's
                    // sliding window open only while the viewer remains on this screen.
                    delay(60_000)
                    keepLiveWindow(client, gateway)
                }
            }
        }
        LaunchedEffect(active) {
            while (isActive) {
                delay(750)
                active.tick()
            }
        }
        AndroidView(
            factory = { ctx ->
                PlayerView(ctx).apply {
                    useController = false
                    isFocusable = false
                    isFocusableInTouchMode = false
                    descendantFocusability = android.view.ViewGroup.FOCUS_BLOCK_DESCENDANTS
                    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                    active.attach(this)
                }
            },
            modifier = Modifier.fillMaxSize(),
        )
    }
}
