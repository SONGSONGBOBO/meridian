@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.content.Context
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.view.KeyEvent
import android.view.View
import android.widget.TextView
import androidx.compose.ui.graphics.toArgb
import androidx.media3.ui.DefaultTimeBar
import androidx.media3.ui.PlayerControlView
import androidx.media3.ui.PlayerView
import androidx.media3.ui.R as MediaR
import kotlin.math.roundToInt

internal class RemotePlayerView(context: Context) : PlayerView(context) {
    var skip: (Int) -> Unit = {}
    var showQueue: (() -> Unit)? = null
    var progressiveSeek: Boolean = false
    var showInfo: () -> Unit = {}
    var feedback: (String) -> Unit = {}
    private val handled = mutableSetOf<Int>()
    private val seek = SeekHoldController()
    private var lastSeekTime = 0L

    init {
        // Do not cover the picture or take D-pad focus automatically on pause.
        controllerAutoShow = false
        setControllerAnimationEnabled(false)
        controllerShowTimeoutMs = 5_000
        setShowBuffering(SHOW_BUFFERING_WHEN_PLAYING)
        setShowSubtitleButton(true)
        setShowNextButton(false)
        setShowPreviousButton(false)
        setShowFastForwardButton(true)
        setShowRewindButton(true)
        isFocusable = true
        styleControls()
    }

    private fun styleControls() {
        findViewById<PlayerControlView>(MediaR.id.exo_controller)?.setTimeBarMinUpdateInterval(500)
        findViewById<View>(MediaR.id.exo_controls_background)
            ?.setBackgroundColor(Ink.copy(.52f).toArgb())
        findViewById<View>(MediaR.id.exo_bottom_bar)?.setBackgroundColor(Ink.copy(.94f).toArgb())
        findViewById<DefaultTimeBar>(MediaR.id.exo_progress)?.apply {
            setPlayedColor(Mint.toArgb())
            setScrubberColor(White.toArgb())
            setBufferedColor(Mist.toArgb())
            setUnplayedColor(White.copy(.26f).toArgb())
        }
        listOf(MediaR.id.exo_position, MediaR.id.exo_duration).forEach { id ->
            findViewById<TextView>(id)?.apply {
                textSize = 17f
                setTextColor(if (id == MediaR.id.exo_position) Mint.toArgb() else White.toArgb())
            }
        }
        // Foreground preserves Media3's icons (including the ten-second labels).
        val density = resources.displayMetrics.density
        listOf(
                MediaR.id.exo_play_pause,
                MediaR.id.exo_rew_with_amount,
                MediaR.id.exo_ffwd_with_amount,
                MediaR.id.exo_subtitle,
                MediaR.id.exo_settings,
                MediaR.id.exo_overflow_show,
            )
            .forEach { id ->
                findViewById<View>(id)?.foreground =
                    StateListDrawable().apply {
                        addState(
                            intArrayOf(android.R.attr.state_focused),
                            GradientDrawable().apply {
                                cornerRadius = 9f * density
                                setStroke((2.5f * density).roundToInt(), Mint.toArgb())
                            },
                        )
                    }
            }
    }

    fun setOverlayVisible(visible: Boolean) {
        if (visible == !useController) return
        if (visible) seek.reset()
        useController = !visible
        descendantFocusability = if (visible) FOCUS_BLOCK_DESCENDANTS else FOCUS_AFTER_DESCENDANTS
        isFocusable = !visible
        if (!visible) requestFocus()
    }

    // Handle both halves of a key press even if it changes controller visibility.
    // Leave navigation to the native time bar, track and subtitle menus when open.
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val code = event.keyCode
        if (event.action == KeyEvent.ACTION_UP && handled.remove(code)) {
            if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT)
                seek.reset()
            return true
        }
        val current = player ?: return super.dispatchKeyEvent(event)
        if (event.action != KeyEvent.ACTION_DOWN || !useController)
            return super.dispatchKeyEvent(event)
        val first = event.repeatCount == 0
        if (first) handled.remove(code)
        else if (
            code in handled &&
                code != KeyEvent.KEYCODE_DPAD_LEFT &&
                code != KeyEvent.KEYCODE_DPAD_RIGHT
        )
            return true
        when {
            code == KeyEvent.KEYCODE_MEDIA_NEXT || code == KeyEvent.KEYCODE_MEDIA_PREVIOUS ->
                if (first) skip(if (code == KeyEvent.KEYCODE_MEDIA_NEXT) 1 else -1)
            code == KeyEvent.KEYCODE_INFO || code == KeyEvent.KEYCODE_MENU -> if (first) showInfo()
            isControllerFullyVisible -> return super.dispatchKeyEvent(event)
            code == KeyEvent.KEYCODE_DPAD_UP ->
                if (first) {
                    val openQueue = showQueue
                    if (openQueue != null) openQueue() else showInfo()
                }
            code == KeyEvent.KEYCODE_DPAD_DOWN -> if (first) showController()
            code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT -> {
                if (progressiveSeek) {
                    val direction = if (code == KeyEvent.KEYCODE_DPAD_RIGHT) 1 else -1
                    if (!current.isCurrentMediaItemSeekable) {
                        seek.reset()
                        feedback("当前暂不可快进或快退")
                    } else {
                        val step =
                            seek.onKey(
                                direction,
                                event.eventTime,
                                event.repeatCount,
                                current.currentPosition,
                                current.duration,
                            )
                        if (step != null) {
                            current.seekTo(step.targetMs)
                            feedback(seekFeedback(step))
                        }
                    }
                } else if (first || event.eventTime - lastSeekTime >= 220) {
                    lastSeekTime = event.eventTime
                    if (!current.isCurrentMediaItemSeekable) {
                        feedback("当前暂不可快进或快退")
                    } else {
                        val forward = code == KeyEvent.KEYCODE_DPAD_RIGHT
                        if (forward) current.seekForward() else current.seekBack()
                        feedback(
                            (if (forward) "快进" else "快退") +
                                "   " +
                                clockText(current.currentPosition)
                        )
                    }
                }
            }
            code == KeyEvent.KEYCODE_DPAD_CENTER ||
                code == KeyEvent.KEYCODE_ENTER ||
                code == KeyEvent.KEYCODE_NUMPAD_ENTER ->
                if (first) {
                    if (current.playWhenReady) current.pause() else current.play()
                }
            else -> return super.dispatchKeyEvent(event)
        }
        handled.add(code)
        return true
    }
}
