@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.content.Context
import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.Player
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.DecoderCounters
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.upstream.DefaultBandwidthMeter
import androidx.tv.material3.Text
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive

// Only Media3 callbacks run when the panel is closed. No frame listener, Compose state
// or timer on the decoder or network paths. Different tracks can load concurrently.
internal class PlaybackProbe(context: Context) : AnalyticsListener, TransferListener {
    private val received = AtomicLong()
    // A dedicated meter avoids inheriting another file's samples. Use the same
    // identifiable seed for every network type, including after a network reset.
    val meter =
        DefaultBandwidthMeter.Builder(context)
            .setInitialBitrateEstimate(DefaultBandwidthMeter.DEFAULT_INITIAL_BITRATE_ESTIMATE)
            .build()
    private var decoder: String? = null
    private var decoderType: VideoDecoderType? = null
    private var renderEpoch = 0

    override fun onTransferInitializing(
        source: DataSource,
        dataSpec: DataSpec,
        isNetwork: Boolean,
    ) {}

    override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}

    override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}

    override fun onBytesTransferred(
        source: DataSource,
        dataSpec: DataSpec,
        isNetwork: Boolean,
        bytesTransferred: Int,
    ) {
        if (isNetwork && bytesTransferred > 0) received.addAndGet(bytesTransferred.toLong())
    }

    override fun onVideoDecoderInitialized(
        eventTime: AnalyticsListener.EventTime,
        decoderName: String,
        initializedTimestampMs: Long,
        initializationDurationMs: Long,
    ) {
        decoder = decoderName
        decoderType = actualDecoderType(decoderName)
        renderEpoch++
    }

    override fun onVideoDecoderReleased(
        eventTime: AnalyticsListener.EventTime,
        decoderName: String,
    ) {
        if (decoder == decoderName) {
            decoder = null
            decoderType = null
        }
    }

    override fun onVideoDisabled(
        eventTime: AnalyticsListener.EventTime,
        decoderCounters: DecoderCounters,
    ) {
        decoder = null
        decoderType = null
    }

    override fun onIsPlayingChanged(eventTime: AnalyticsListener.EventTime, isPlaying: Boolean) {
        renderEpoch++
    }

    fun sample(player: ExoPlayer): PlaybackSample {
        val counters = player.videoDecoderCounters
        counters?.ensureUpdated()
        return PlaybackSample(
            SystemClock.elapsedRealtime(),
            received.get(),
            if (player.isPlaying) counters?.renderedOutputBufferCount else null,
            renderEpoch,
            counters?.droppedBufferCount,
            decoder,
            decoderType,
        )
    }
}

internal data class PlaybackSample(
    val timeMs: Long,
    val bytes: Long,
    val frames: Int?,
    val renderEpoch: Int,
    val dropped: Int? = null,
    val decoder: String? = null,
    val decoderType: VideoDecoderType? = null,
) {
    // Measure over the actual monotonic interval, even if the UI thread ran late.
    fun bitsPerSecond(previous: PlaybackSample?): Double? {
        if (previous == null || previous.timeMs >= timeMs || previous.bytes > bytes) return null
        return (bytes - previous.bytes) * 8000.0 / (timeMs - previous.timeMs)
    }

    fun framesPerSecond(previous: PlaybackSample?): Double? {
        if (previous == null || previous.timeMs >= timeMs || previous.renderEpoch != renderEpoch)
            return null
        if (frames == null || previous.frames == null || frames < previous.frames) return null
        return (frames - previous.frames) * 1000.0 / (timeMs - previous.timeMs)
    }
}

private const val UNKNOWN = "—"

internal fun networkRate(bps: Double?): String =
    when {
        bps == null || !bps.isFinite() || bps < 0 -> UNKNOWN
        bps == 0.0 -> "0 Mbps"
        bps < 1_000 -> "%.0f bps".format(Locale.ROOT, bps)
        bps < 1_000_000 -> "%.1f kbps".format(Locale.ROOT, bps / 1_000)
        else -> "%.2f Mbps".format(Locale.ROOT, bps / 1_000_000)
    }

private fun Format.codec(): String? =
    when (sampleMimeType) {
        MimeTypes.VIDEO_H264 -> "H.264"
        MimeTypes.VIDEO_H265 -> "HEVC"
        MimeTypes.AUDIO_AAC -> "AAC"
        else -> sampleMimeType?.substringAfter('/')?.uppercase(Locale.ROOT)
    }

internal fun audioTrackText(track: Format?): String {
    if (track == null) return UNKNOWN
    return listOfNotNull(
            track.language?.takeIf { it.isNotBlank() && it != "und" },
            track.codec(),
            track.channelCount.takeIf { it > 0 }?.let { "$it 声道" },
            track.sampleRate.takeIf { it > 0 }?.let { "$it Hz" },
            track.label?.takeIf { it.isNotBlank() && it != track.language },
        )
        .joinToString(" · ")
        .ifEmpty { UNKNOWN }
}

private data class PlaybackReadout(
    val progress: String,
    val picture: String,
    val decoder: String,
    val audio: String,
    val fps: String,
    val dropped: Int?,
    val buffer: String,
    val speed: String,
    val estimate: String,
)

private fun PlaybackProbe.readout(
    player: ExoPlayer,
    sample: PlaybackSample,
    previous: PlaybackSample?,
): PlaybackReadout {
    val video = player.videoFormat
    val size = player.videoSize
    val dimensions =
        when {
            size.width > 0 && size.height > 0 -> "${size.width} × ${size.height}"
            video != null && video.width > 0 && video.height > 0 ->
                "${video.width} × ${video.height}"
            else -> null
        }
    val sourceFps =
        video
            ?.frameRate
            ?.takeIf { it.isFinite() && it > 0 }
            ?.let { "%.3f".format(Locale.ROOT, it).trimEnd('0').trimEnd('.') + " fps" }
    val state =
        when {
            !player.playWhenReady -> "已暂停"
            player.playbackState == Player.STATE_BUFFERING -> "缓冲中"
            player.isPlaying -> "播放中"
            else -> "等待播放"
        }
    val duration = player.duration.takeIf { it > 0 }?.let { clockText(it) } ?: UNKNOWN
    val estimate =
        meter.bitrateEstimate.takeIf {
            it > 0 && it != DefaultBandwidthMeter.DEFAULT_INITIAL_BITRATE_ESTIMATE
        }
    return PlaybackReadout(
        "$state   ${clockText(player.currentPosition)} / $duration",
        listOfNotNull(dimensions, sourceFps).joinToString(" · ").ifEmpty { UNKNOWN },
        listOfNotNull(sample.decoderType?.label, video?.codec(), sample.decoder ?: UNKNOWN)
            .joinToString(" · "),
        audioTrackText(player.audioFormat),
        sample.framesPerSecond(previous)?.let { "%.1f fps".format(Locale.ROOT, it) } ?: UNKNOWN,
        sample.dropped,
        player.totalBufferedDuration
            .takeIf { it >= 0 }
            ?.let { "%.1f 秒".format(Locale.ROOT, it / 1000.0) } ?: UNKNOWN,
        networkRate(sample.bitsPerSecond(previous)),
        networkRate(estimate?.toDouble()),
    )
}

// Keep the one-second invalidation local to this subtree. Reopening the panel or
// resuming the Activity always starts a fresh measurement window.
@Composable
internal fun PlaybackMetrics(player: ExoPlayer, probe: PlaybackProbe, audioOnly: Boolean) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val initial = remember(player, probe) { probe.readout(player, probe.sample(player), null) }
    val data by
        produceState(initial, player, probe, lifecycle) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                var previous: PlaybackSample? = null
                while (isActive) {
                    val now = probe.sample(player)
                    value = probe.readout(player, now, previous)
                    previous = now
                    delay(1_000)
                }
            }
        }
    Column(
        Modifier.fillMaxWidth()
            .background(White.copy(.06f), tileShape)
            .padding(horizontal = 18.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            Metric("播放进度", data.progress, Modifier.weight(1f))
            Metric("当前音轨", data.audio, Modifier.weight(1.55f))
        }
        if (!audioOnly) {
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                Metric("分辨率与片源帧率", data.picture, Modifier.weight(1f))
                Metric("视频编码与解码器", data.decoder, Modifier.weight(1.55f))
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            if (!audioOnly) {
                Metric("渲染帧率", data.fps, Modifier.weight(1f))
                Metric(
                    "解码丢帧",
                    data.dropped?.let { "$it 帧" } ?: UNKNOWN,
                    Modifier.weight(1f),
                    if ((data.dropped ?: 0) > 0) Amber else White,
                )
            }
            Metric("缓冲时长", data.buffer, Modifier.weight(1f))
            Metric("实时接收", data.speed, Modifier.weight(1.2f), Mint)
            Metric("估算带宽", data.estimate, Modifier.weight(1.2f))
        }
    }
}

@Composable
private fun Metric(label: String, value: String, modifier: Modifier, color: Color = White) {
    Column(modifier, horizontalAlignment = Alignment.Start) {
        Label(label, Mist)
        Text(
            value,
            color = color,
            fontSize = 17.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
