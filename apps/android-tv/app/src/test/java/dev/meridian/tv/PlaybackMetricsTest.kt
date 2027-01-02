@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.net.Uri
import android.view.KeyEvent
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.Timeline
import androidx.media3.datasource.ByteArrayDataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

class PlaybackRateTest {
    private val start = PlaybackSample(5_000L, 100L, 200, 2)

    @Test
    fun videoBufferBudgetScalesWithTvHeapWithinMedia3Bounds() {
        assertEquals(DefaultLoadControl.DEFAULT_MIN_BUFFER_SIZE, videoBufferTarget(32L shl 20))
        assertEquals(32 shl 20, videoBufferTarget(128L shl 20))
        assertEquals(DefaultLoadControl.DEFAULT_MUXED_BUFFER_SIZE, videoBufferTarget(1L shl 30))
    }

    @Test
    fun ratesUseElapsedTimeAndDistinguishIdleFromUnknown() {
        val now = PlaybackSample(6_250L, 1_250_100L, 230, 2)
        assertEquals(24.0, now.framesPerSecond(start)!!, 0.001)
        assertEquals("8.00 Mbps", networkRate(now.bitsPerSecond(start)))
        assertEquals("0 Mbps", networkRate(now.copy(bytes = 100).bitsPerSecond(start)))
        assertEquals("—", networkRate(now.bitsPerSecond(null)))
        assertEquals("—", networkRate(now.bitsPerSecond(now)))
        assertEquals("—", networkRate(start.bitsPerSecond(now)))
        assertEquals("—", networkRate(now.copy(bytes = 0).bitsPerSecond(start)))
        assertEquals("450.0 kbps", networkRate(450_000.0))
    }

    @Test
    fun fpsDoesNotSpanPauseDecoderChangeOrCounterReset() {
        val now = start.copy(timeMs = 6_000L)
        assertEquals(0.0, now.framesPerSecond(start)!!, 0.001)
        assertNull(now.framesPerSecond(null))
        assertNull(now.framesPerSecond(now))
        assertNull(now.copy(frames = null).framesPerSecond(start))
        assertNull(now.framesPerSecond(start.copy(frames = null)))
        assertNull(now.copy(renderEpoch = 3).framesPerSecond(start))
        assertNull(now.copy(frames = 5).framesPerSecond(start))
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PlaybackMetricsTest {
    @Test
    fun audioTrackOnlyDisplaysKnownFields() {
        assertEquals("—", audioTrackText(null))
        assertEquals("—", audioTrackText(Format.Builder().build()))
        val track =
            Format.Builder()
                .setLanguage("en")
                .setSampleMimeType(MimeTypes.AUDIO_AAC)
                .setChannelCount(6)
                .setSampleRate(48_000)
                .setLabel("Commentary")
                .build()
        assertEquals("en · AAC · 6 声道 · 48000 Hz · Commentary", audioTrackText(track))
    }

    @Test
    fun probeCountsOnlyNetworkBytesAndClearsReleasedDecoder() {
        val context = RuntimeEnvironment.getApplication()
        val player = ExoPlayer.Builder(context).build()
        try {
            val probe = PlaybackProbe(context)
            val source = ByteArrayDataSource(byteArrayOf(1))
            val spec = DataSpec(Uri.EMPTY)
            probe.onBytesTransferred(source, spec, false, 4096)
            probe.onBytesTransferred(source, spec, true, 1000)
            probe.onBytesTransferred(source, spec, true, 24)
            val event =
                AnalyticsListener.EventTime(
                    0,
                    Timeline.EMPTY,
                    0,
                    null,
                    0,
                    Timeline.EMPTY,
                    0,
                    null,
                    0,
                    0,
                )
            probe.onVideoDecoderInitialized(event, "sample.decoder", 0, 0)
            val snapshot = probe.sample(player)
            assertEquals(1024L, snapshot.bytes)
            assertEquals("sample.decoder", snapshot.decoder)
            assertNull(snapshot.frames)
            probe.onVideoDecoderReleased(event, "sample.decoder")
            assertNull(probe.sample(player).decoder)
        } finally {
            player.release()
        }
    }

    @Test
    fun remoteSwitchesBetweenPlayerAndPanelWithoutLeakingKeyUp() {
        val context = RuntimeEnvironment.getApplication()
        val player = ExoPlayer.Builder(context).build()
        val view = RemotePlayerView(context)
        try {
            view.player = player
            fun press(code: Int) {
                assertTrue(view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, code)))
                assertTrue(view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, code)))
            }
            var queues = 0
            var diagnostics = 0
            view.showQueue = { queues++ }
            view.showInfo = { diagnostics++ }
            press(KeyEvent.KEYCODE_DPAD_UP)
            assertEquals(1, queues)
            assertEquals(0, diagnostics)
            assertFalse(view.isControllerFullyVisible)
            press(KeyEvent.KEYCODE_DPAD_DOWN)
            assertTrue(view.isControllerFullyVisible)
            val beforeControllerKeys = queues
            var controllerFeedback = ""
            view.feedback = { controllerFeedback += it }
            view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_UP))
            view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_UP))
            view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_RIGHT))
            view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_RIGHT))
            assertEquals(beforeControllerKeys, queues)
            assertEquals("", controllerFeedback)
            press(KeyEvent.KEYCODE_INFO)
            assertEquals(1, diagnostics)
            view.setOverlayVisible(true)
            assertFalse(view.isControllerFullyVisible)
            assertFalse(view.isFocusable)
            view.setOverlayVisible(false)
            assertTrue(view.isFocusable)
            press(KeyEvent.KEYCODE_DPAD_CENTER)
            assertTrue(player.playWhenReady)
            press(KeyEvent.KEYCODE_DPAD_CENTER)
            assertFalse(player.playWhenReady)
            assertFalse(view.isControllerFullyVisible)
        } finally {
            view.player = null
            player.release()
        }
    }

    @Test
    fun vodKeepsUpperKeyDiagnosticsWhenQueueIsDisabled() {
        val context = RuntimeEnvironment.getApplication()
        val player = ExoPlayer.Builder(context).build()
        val view = RemotePlayerView(context)
        try {
            view.player = player
            var diagnostics = 0
            view.showInfo = { diagnostics++ }
            assertTrue(view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_UP)))
            assertTrue(view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_UP)))
            assertEquals(1, diagnostics)
            assertFalse(view.progressiveSeek)
        } finally {
            view.player = null
            player.release()
        }
    }
}
