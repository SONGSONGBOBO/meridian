@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.net.Uri
import androidx.media3.common.MimeTypes
import java.io.File
import java.nio.charset.Charset
import javax.crypto.spec.SecretKeySpec
import okhttp3.HttpUrl.Companion.toHttpUrl
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

class LiveLogicTest {
    @Test
    fun hardwareIsPreferredWithoutInventingAHardwareDiagnosis() {
        assertEquals(
            listOf(0, 1, 2),
            listOf(
                decoderPriority(true, false),
                decoderPriority(false, false),
                decoderPriority(false, true),
            ),
        )
        assertEquals(VideoDecoderType.HARDWARE, decoderType("a", 29, true, false))
        assertEquals(VideoDecoderType.SOFTWARE, decoderType("b", 34, false, true))
        assertEquals(VideoDecoderType.UNKNOWN, decoderType("vendor.decoder", 29, null, null))
        assertEquals(VideoDecoderType.UNKNOWN, decoderType("vendor.decoder", 29, false, false))
        assertEquals(VideoDecoderType.UNKNOWN, decoderType("vendor.decoder", 34, true, true))
        assertEquals(VideoDecoderType.UNKNOWN, decoderType("vendor.decoder", 28, true, false))
        assertEquals(
            VideoDecoderType.LIKELY_SOFTWARE,
            decoderType("c2.android.avc.decoder", 26, null, null),
        )
    }

    @Test
    fun actualFramesAreRequiredAndPausedTimeDoesNotTriggerFailover() {
        val watch = VideoWatchdog(16000, 12000)
        assertNull(watch.check(100, null, true))
        assertNull(watch.check(15999, 0, true))
        assertEquals("未收到视频首帧", watch.check(16100, 0, true))
        assertFalse(watch.rendered)
        watch.frame(17000)
        assertTrue(watch.rendered)
        assertNull(watch.check(20000, 17, true))
        assertNull(watch.check(32000, 17, false))
        assertNull(watch.check(59000, 17, false))
        assertNull(watch.check(68000, 20, true))
        assertEquals("画面长时间没有更新", watch.check(80000, 20, true))
        assertEquals("画面长时间没有更新", watch.check(81000, 0, true))
        assertNull(watch.check(82000, 1, true))
        val separate = VideoWatchdog(100, 100)
        assertFalse(separate.rendered)
        separate.check(10, 1, true)
        assertTrue(separate.rendered)
    }

    @Test
    fun mixedM3uGroupsNumberingRoutesAndRawLinks() {
        val input =
            """
            #EXTM3U
            #EXTINF:-1 group-title="城市,风光" tvg-id="sea" tvg-chno="19",海湾
            https://example.invalid/one.m3u8?token=provider
            #EXTINF:-1 group-title="城市,风光" tvg-id="sea" tvg-chno="19",海湾
            https://example.invalid/backup.mpd
            #EXTINF:-1 group-title="城市,风光" tvg-id="sea",海湾
            https://example.invalid/backup.mpd
            #EXTINF:-1 tvg-name="雪山" tvg-chno="19",
            #EXTGRP:旅行
            rtsp://example.invalid/live
            #EXTINF:-1,不可用
            file:///sdcard/media
        """
                .trimIndent()
        val channels = numberLiveChannels(parseLiveList("\ufeff" + input, "source"))
        assertEquals(2, channels.size)
        assertEquals("海湾", channels.first().name)
        assertEquals("城市,风光", channels.first().group)
        assertEquals(19, channels.first().number)
        assertEquals(listOf("hls", "dash"), channels.first().lines.map { it.protocol })
        assertEquals(1, channels.last().number)
        assertEquals("雪山", channels.last().name)
        assertEquals("旅行", channels.last().group)
        assertEquals("rtsp", channels.last().lines.first().protocol)
        assertFalse(channels.toString().contains("provider"))
        val raw = parseLiveList("http://example.invalid/v.ts", "single", defaultName = "单台")
        assertEquals("单台", raw.single().name)
        assertEquals("http-ts", raw.single().lines.single().protocol)
        val renumbered = numberLiveChannels(raw + channels)
        assertEquals(listOf(2, 19, 1), renumbered.map { it.number })
    }

    @Test
    fun relativeSubscriptionAndIptvTxtAndSelectionRules() {
        val base = "https://example.invalid/user/sub.txt".toHttpUrl()
        val text =
            """
            旅行,#genre#
            山川,one.m3u8#https://example.invalid/backup.ts
            海边,/channels/two.mpd
            不允许,//other.invalid/stream
            不支持,ftp://other.invalid/stream
            新闻,#genre#
            早间,http://example.invalid/n
        """
                .trimIndent()
        val channels = numberLiveChannels(parseLiveList(text, "list", base))
        assertEquals(listOf("山川", "海边", "早间"), channels.map { it.name })
        assertEquals(
            listOf("https://example.invalid/user/one.m3u8", "https://example.invalid/backup.ts"),
            channels[0].lines.map { it.url },
        )
        val saved = setOf(channels[1].key)
        val recent = listOf("deleted", channels[2].key, channels[1].key)
        fun visible(mode: LiveFilter, q: String = "") =
            filterLiveChannels(channels, mode, "旅行", q, saved, recent)
        assertEquals(listOf(channels[1]), visible(LiveFilter.FAVORITE))
        assertEquals(channels.take(2), visible(LiveFilter.GROUP))
        assertEquals(channels.takeLast(2).reversed(), visible(LiveFilter.RECENT))
        assertEquals(listOf(channels[1]), visible(LiveFilter.ALL, "2"))
        assertEquals(listOf(channels[2]), visible(LiveFilter.ALL, "早"))
        assertEquals(channels.first(), channels.neighborOf(channels.last().key, 1))
        assertEquals(channels.last(), channels.neighborOf(channels.first().key, -1))
        assertEquals(5, liveDigit(android.view.KeyEvent.KEYCODE_NUMPAD_5))
        assertEquals(0, liveDigit(android.view.KeyEvent.KEYCODE_0))
        assertNull(liveDigit(android.view.KeyEvent.KEYCODE_ENTER))
    }

    @Test
    fun domesticTxtAndSubscriptionsRetainRouteLabelsAndDoNotImportHlsSegments() {
        val text =
            "本地，#genre#\n\"早间,\"\"窗外\"\"\",one.ts\$高清#two.ts\$备用\n不支持,https://example.invalid/x|Cookie=secret"
        val base = "https://example.invalid/news/sub.txt".toHttpUrl()
        val channel = parseLiveList(text, "local", base).single()
        assertEquals("本地", channel.group)
        assertEquals("早间,\"窗外\"", channel.name)
        assertEquals(listOf("高清", "备用"), channel.lines.map { it.name })
        assertEquals(
            listOf("https://example.invalid/news/one.ts", "https://example.invalid/news/two.ts"),
            channel.lines.map { it.url },
        )
        val stream =
            parseLiveList(
                    "#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:2,\npart-1.ts\n#EXTINF:2,\npart-2.ts",
                    "s",
                    base,
                    "测试频道",
                )
                .single()
        assertEquals(base.toString(), stream.lines.single().url)
        assertEquals("hls", stream.lines.single().protocol)
        assertEquals("hls", liveProtocol("https://example.invalid/?type=m3u8"))
    }

    @Test
    fun rejectsCredentialAndSchemeConfusionAndUnboundedInput() {
        for (raw in
            listOf(
                "file:///x",
                "content://x/y",
                "ftp://example.invalid/a",
                "javascript:x",
                "https://foo:bar@example.invalid/",
                "https://@example.invalid",
                "https://a.invalid\\@b.invalid/",
                "http://127.0.0.1/api/live/stream/a/index.m3u8?t=s",
                "http://127.0.0.1/a?ticket=abc",
                "http://127.0.0.1/#meridian-join=bad",
                "rtsp://user:pass@example.invalid/live",
                "rtsp://example.invalid:99999/channel",
                "https://example.invalid/\nheader",
                "https://example.invalid/" + "a".repeat(MAX_LIVE_URL),
            )) assertNull(raw.take(60), directLiveUrl(raw))
        assertNull(directLiveUrl("rtsp://example.invalid/live", subscription = true))
        assertTrue(
            runCatching { liveText(Buffer().write(ByteArray(MAX_LIST_BYTES.toInt() + 1))) }
                .isFailure
        )
        assertTrue(
            runCatching {
                    parseLiveList(
                        "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2,\nhttps://example.invalid/chunk.ts",
                        "s",
                    )
                }
                .isFailure
        )
        assertTrue(runCatching { checkLiveJsonDepth("[".repeat(40) + "]".repeat(40)) }.isFailure)
        assertTrue(runCatching { checkLiveJsonDepth("""[{"url":"x"}""") }.isFailure)
        assertEquals("频道", liveText(Buffer().write("频道".toByteArray(Charset.forName("GB18030")))))
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class LiveCatalogTest {
    @Test
    fun jsonSupportsArraysAndMultipleLinesAndProtocolHints() {
        val json =
            """{"channels":[{"name":"窗口","number":42,"group":"生活","lines":[
            {"name":"高清","protocol":"hls","url":"https://example.invalid/live?format=x"},
            "rtsp://example.invalid/other","blob:x"]},{"title":"天空","url":"https://example.invalid/list.mpd"}]}"""
        val channels = parseLiveList(json, "source")
        assertEquals(2, channels.size)
        assertEquals(listOf("hls", "rtsp"), channels[0].lines.map { it.protocol })
        assertEquals("高清", channels[0].lines[0].name)
        assertEquals(42, channels[0].number)
        assertEquals("生活", channels[0].group)
        assertEquals(
            channels[0].key,
            parseLiveList(json.replace("format=x", "format=y"), "source")[0].key,
        )
        assertNotEquals(channels[0].key, parseLiveList(json, "other")[0].key)
        val wrapped =
            parseLiveList("""[{"title":"天空","urls":["https://example.invalid/one"]}]""", "source")
        assertEquals("天空", wrapped.single().name)
        val grouped =
            parseLiveList(
                """{"groups":[{"name":"都市","channels":[{"title":"午后","number":"7","lines":[{"name":"主线","directUrl":"rtsp://example.invalid/one"}]}]}],"sources":[{"url":"https://example.invalid/ignored"}]}""",
                "s",
            )
        assertEquals("都市", grouped.single().group)
        assertEquals(7, grouped.single().number)
        assertEquals("主线", grouped.single().lines.single().name)
    }

    @Test
    fun encryptedStoreRoundTripDoesNotPersistTicketsOrPlaintext() {
        val context = RuntimeEnvironment.getApplication()
        val key = SecretKeySpec(ByteArray(32) { 7 }, "AES")
        val store = LiveStore(context) { key }
        val file = File(context.noBackupFilesDir, "tv-live-v1")
        val source =
            LiveSource(
                "test",
                "本机",
                parseLiveList("https://example.invalid/live?secret=sourceKey", "test"),
                "https://example.invalid/list?secret=userKey",
            )
        try {
            store.save(listOf(source))
            assertEquals(listOf(source), store.read())
            val encrypted = file.readBytes()
            assertFalse(String(encrypted).contains("sourceKey"))
            assertFalse(String(encrypted).contains("userKey"))
            val ticket =
                source.copy(
                    subscription = "http://127.0.0.1/api/live/stream/test/index.m3u8?ticket=t"
                )
            assertTrue(runCatching { store.save(listOf(ticket)) }.isFailure)
            assertEquals(listOf(source), store.read())
            store.save(emptyList())
            assertTrue(store.read().isEmpty())
            assertFalse(file.exists())
        } finally {
            store.save(emptyList())
        }
    }

    @Test
    fun protocolSelectionAndRtspSocketPinning() {
        val modes =
            mapOf(
                "dash" to MimeTypes.APPLICATION_MPD,
                "hls" to MimeTypes.APPLICATION_M3U8,
                "rtsp" to MimeTypes.APPLICATION_RTSP,
                "http-ts" to MimeTypes.VIDEO_MP2T,
                "mp4" to MimeTypes.VIDEO_MP4,
            )
        modes.forEach { (mode, mime) ->
            val item =
                liveMediaItem(LiveStream("https://example.invalid/live", mode, "direct"), "演示")
            assertEquals(mime, item.localConfiguration!!.mimeType)
        }
        val sockets = LiveRtspSockets(Uri.parse("rtsp://127.0.0.1:8000/feed"))
        assertTrue(runCatching { sockets.createSocket("other.invalid", 8000) }.isFailure)
        assertTrue(runCatching { sockets.createSocket("127.0.0.1", 554) }.isFailure)
    }
}
