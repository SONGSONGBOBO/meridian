@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.content.Context
import android.net.Uri
import android.view.KeyEvent
import android.view.ViewGroup.LayoutParams
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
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

// Intercept transport keys before PlayerView opens its control bar. When the
// bar is visible, leave the D-pad to its time bar, subtitle and track menus.
private class RemotePlayerView(context: Context) : PlayerView(context) {
    var skip: (Int) -> Unit = {}
    var showInfo: () -> Unit = {}
    private var handled = KeyEvent.KEYCODE_UNKNOWN

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val code = event.keyCode
        val current = player ?: return super.dispatchKeyEvent(event)
        if (event.action == KeyEvent.ACTION_UP && code == handled) {
            handled = KeyEvent.KEYCODE_UNKNOWN
            return true
        }
        if (event.action == KeyEvent.ACTION_DOWN) {
            when (code) {
                KeyEvent.KEYCODE_MEDIA_NEXT,
                KeyEvent.KEYCODE_MEDIA_PREVIOUS -> {
                    if (event.repeatCount == 0)
                        skip(if (code == KeyEvent.KEYCODE_MEDIA_NEXT) 1 else -1)
                }
                else -> {
                    if (isControllerFullyVisible) return super.dispatchKeyEvent(event)
                    when (code) {
                        KeyEvent.KEYCODE_DPAD_UP -> if (event.repeatCount == 0) showInfo()
                        KeyEvent.KEYCODE_DPAD_LEFT -> current.seekBack()
                        KeyEvent.KEYCODE_DPAD_RIGHT -> current.seekForward()
                        KeyEvent.KEYCODE_DPAD_CENTER,
                        KeyEvent.KEYCODE_ENTER ->
                            if (event.repeatCount == 0) {
                                if (current.playWhenReady) current.pause() else current.play()
                            }
                        else -> return super.dispatchKeyEvent(event)
                    }
                }
            }
            handled = code
            return true
        }
        return super.dispatchKeyEvent(event)
    }
}

@Composable
fun PlaybackScreen(model: TvModel, connection: Session, request: Playback) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val file = request.media
    var failure by remember { mutableStateOf("") }
    var intro by remember { mutableStateOf(true) }
    var info by remember { mutableStateOf(false) }
    var loaded by remember { mutableStateOf(false) }
    var ended by remember { mutableStateOf(false) }
    val player = remember {
        val factory = OkHttpDataSource.Factory(connection.server.client)
        ExoPlayer.Builder(context)
            .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
            .setSeekBackIncrementMs(10_000)
            .setSeekForwardIncrementMs(10_000)
            .setAudioAttributes(AudioAttributes.DEFAULT, true)
            .setHandleAudioBecomingNoisy(true)
            .build()
    }
    var view by remember { mutableStateOf<PlayerView?>(null) }
    fun save() {
        if (loaded && player.currentPosition >= 0)
            model.progress(
                connection.info.namespace,
                file,
                if (ended) 0 else player.currentPosition,
                player.duration,
            )
    }
    DisposableEffect(player) {
        val session = MediaSession.Builder(context, player).build()
        val listener =
            object : Player.Listener {
                override fun onPlaybackStateChanged(playbackState: Int) {
                    if (playbackState == Player.STATE_READY) {
                        loaded = true
                        ended = false
                    }
                    if (playbackState == Player.STATE_ENDED) {
                        ended = true
                        save()
                    }
                }

                override fun onIsPlayingChanged(isPlaying: Boolean) {
                    if (!isPlaying) save()
                }

                override fun onPlayerError(error: PlaybackException) {
                    failure =
                        when (error.errorCode) {
                            in 3000..4999 -> "电视无法解码此文件，请尝试其他版本"
                            in 2000..2999 -> "读取中断，请检查网络、共享权限和组主机"
                            else -> "播放失败 · " + error.errorCodeName
                        }
                }
            }
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) {
                player.pause()
                save()
            }
        }
        lifecycle.addObserver(observer)
        player.addListener(listener)
        player.setMediaItem(playlistItem(request, connection.server), request.start)
        player.prepare()
        player.playWhenReady = true
        onDispose {
            save()
            lifecycle.removeObserver(observer)
            player.removeListener(listener)
            view?.player = null
            session.release()
            player.release()
        }
    }

    LaunchedEffect(player) {
        delay(3200)
        intro = false
        while (true) {
            delay(10_000)
            if (player.isPlaying) save()
        }
    }

    fun exit() {
        if (info) {
            info = false
            view?.requestFocus()
        } else if (view?.isControllerFullyVisible == true && failure.isEmpty() && !ended)
            view?.hideController()
        else {
            model.cancel()
            model.back()
        }
    }
    BackHandler { exit() }
    Box(Modifier.fillMaxSize().background(Color.Black)) {
        AndroidView(
            factory = { ctx ->
                RemotePlayerView(ctx).apply {
                    layoutParams =
                        LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
                    this.player = player
                    controllerShowTimeoutMs = 3800
                    setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
                    setShowSubtitleButton(true)
                    setShowNextButton(false)
                    setShowPreviousButton(false)
                    setShowFastForwardButton(true)
                    setShowRewindButton(true)
                    isFocusable = true
                    showInfo = { info = true }
                    skip = { step -> model.neighbor(step)?.let { model.open(it) } }
                    view = this
                    requestFocus()
                }
            },
            modifier = Modifier.fillMaxSize(),
        )
        if (intro && !info && !ended && failure.isBlank()) {
            val hint =
                when {
                    request.changed -> "文件已更新，从头播放"
                    request.start > 0 -> "已从 " + clockText(request.start) + " 继续播放"
                    else -> "左右快进快退  ·  上键查看信息  ·  下键打开控制栏"
                }
            Column(
                Modifier.padding(32.dp).background(Color(0xb5081420), tileShape).padding(14.dp)
            ) {
                Text(file.title, color = White, maxLines = 1)
                Text(hint, color = Mint, fontSize = small)
            }
        }
        if (file.kind == "audio" && failure.isBlank() && !ended)
            Text(file.title, modifier = Modifier.align(Alignment.Center), color = White)
        if (info && !ended && failure.isEmpty() && model.error.isEmpty()) {
            val video = player.videoFormat
            val audio = player.audioFormat
            val format =
                listOfNotNull(
                        video
                            ?.takeIf { it.width > 0 && it.height > 0 }
                            ?.let { it.width.toString() + " × " + it.height },
                        video?.sampleMimeType?.removePrefix("video/"),
                        audio?.sampleMimeType?.removePrefix("audio/"),
                        if (player.duration > 0) clockText(player.duration) else null,
                    )
                    .joinToString("   ·   ")
            Column(
                Modifier.align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .background(Ink.copy(.95f))
                    .padding(horizontal = 34.dp, vertical = 22.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(file.title, color = White, fontSize = 20.sp, maxLines = 1)
                Label(connection.info.label + "   ·   原片直放   ·   " + format, Mint)
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Action("收起", initial = true) { exit() }
                    Action("从头播放") {
                        player.seekTo(0)
                        player.play()
                        exit()
                    }
                    model.neighbor(-1)?.let { previous -> Action("上一项") { model.open(previous) } }
                    model.neighbor(1)?.let { next -> Action("下一项") { model.open(next) } }
                    Action(if (model.records[file.path]?.favorite == true) "取消收藏" else "收藏") {
                        model.bookmark(file)
                    }
                }
            }
        }
        if (ended || failure.isNotEmpty() || model.error.isNotEmpty()) {
            val error = model.error.ifBlank { failure }
            Column(
                Modifier.align(Alignment.Center).background(Ink, tileShape).padding(28.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Text(error.ifBlank { "已播放完毕" }, color = White)
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    val next = model.neighbor(1)
                    if (ended && next != null && error.isBlank()) {
                        Action("下一项", initial = true) { model.open(next) }
                    }
                    Action(
                        if (ended) "重新播放" else "重试",
                        initial = !ended || next == null || error.isNotEmpty(),
                    ) {
                        model.cancel()
                        if (ended) player.seekTo(0)
                        failure = ""
                        ended = false
                        player.prepare()
                        player.play()
                        view?.requestFocus()
                    }
                    Action("返回") {
                        model.cancel()
                        model.back()
                    }
                }
            }
        }
    }
}
