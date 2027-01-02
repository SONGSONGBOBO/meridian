@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.content.Context
import android.media.MediaCodecList
import android.os.Build
import androidx.media3.common.MimeTypes
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector

// Keep ExoPlayer's order within each class, all secure/tunneled requirements and all
// fallback decoders. Audio stays in the platform's normal order.
internal fun decoderPriority(hardware: Boolean, software: Boolean): Int =
    when {
        hardware && !software -> 0
        software && !hardware -> 2
        else -> 1
    }

internal fun preferredVideoRenderers(context: Context): DefaultRenderersFactory =
    DefaultRenderersFactory(context)
        .setMediaCodecSelector { mime, secure, tunneling ->
            val codecs = MediaCodecSelector.DEFAULT.getDecoderInfos(mime, secure, tunneling)
            if (MimeTypes.isVideo(mime))
                codecs.sortedBy { decoderPriority(it.hardwareAccelerated, it.softwareOnly) }
            else codecs
        }
        .setEnableDecoderFallback(true)

internal enum class VideoDecoderType(val label: String) {
    HARDWARE("硬解"),
    SOFTWARE("软解"),
    LIKELY_SOFTWARE("疑似软解"),
    UNKNOWN("类型未知"),
}

internal fun decoderType(
    name: String,
    api: Int,
    hardware: Boolean?,
    software: Boolean?,
): VideoDecoderType =
    when {
        api >= 29 && hardware == true && software == false -> VideoDecoderType.HARDWARE
        api >= 29 && software == true && hardware == false -> VideoDecoderType.SOFTWARE
        api < 29 &&
            listOf("omx.google.", "c2.android.", "c2.google.", "omx.ffmpeg.").any {
                name.startsWith(it, ignoreCase = true)
            } -> VideoDecoderType.LIKELY_SOFTWARE
        else -> VideoDecoderType.UNKNOWN
    }

// Classify the decoder that actually initialized, not the first candidate or the gateway's
// encoder. Some TV firmware omits codec aliases or reports neither flag.
internal fun actualDecoderType(name: String): VideoDecoderType {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q)
        return decoderType(name, Build.VERSION.SDK_INT, null, null)
    return runCatching {
            val infos = MediaCodecList(MediaCodecList.ALL_CODECS).codecInfos
            val info =
                infos.firstOrNull { !it.isEncoder && it.name == name }
                    ?: infos.firstOrNull { !it.isEncoder && it.canonicalName == name }
            decoderType(
                name,
                Build.VERSION.SDK_INT,
                info?.isHardwareAccelerated,
                info?.isSoftwareOnly,
            )
        }
        .getOrDefault(VideoDecoderType.UNKNOWN)
}

// Elapsed time and actual rendered output are the only success signals. Position and
// isPlaying may advance continuously on an audio-only or frozen stream.
internal class VideoWatchdog(private val startupMs: Long, private val stallMs: Long) {
    private var lastProgress: Long? = null
    private var previousFrames: Int? = null
    var rendered = false
        private set

    fun frame(now: Long) {
        rendered = true
        lastProgress = now
    }

    fun check(now: Long, frames: Int?, expected: Boolean): String? {
        val before = previousFrames
        if (frames != null && frames > 0 && (before == null || frames > before)) frame(now)
        if (frames != null) previousFrames = frames
        if (!expected || lastProgress == null) {
            lastProgress = now
            return null
        }
        val elapsed = now - requireNotNull(lastProgress)
        return when {
            !rendered && elapsed >= startupMs -> "未收到视频首帧"
            rendered && elapsed >= stallMs -> "画面长时间没有更新"
            else -> null
        }
    }
}
