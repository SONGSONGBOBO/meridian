@file:Suppress("UnsafeOptInUsageError")

package dev.meridian.tv

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.datasource.DataSourceInputStream
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.dash.manifest.DashManifestParser
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParser
import androidx.media3.extractor.*
import androidx.media3.extractor.text.DefaultSubtitleParserFactory
import androidx.media3.extractor.ts.TsExtractor
import java.io.File
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class LiveMediaTest {
    @Test
    fun hlsAndDashManifestsThroughTheAnonymousPlayerTransport() {
        val api = MockWebServer()
        try {
            val base = "http://127.0.0.1:${api.port}"
            val media = liveDataSource(null, PlaybackProbe(RuntimeEnvironment.getApplication()))
            val hls = "$base/stream/index.m3u8"
            api.enqueue(
                MockResponse()
                    .setBody(
                        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n#EXT-X-ENDLIST\n"
                    )
            )
            val list =
                DataSourceInputStream(media.createDataSource(), DataSpec(Uri.parse(hls))).use {
                    HlsPlaylistParser().parse(Uri.parse(hls), it) as HlsMediaPlaylist
                }
            assertEquals("segment.ts", list.segments.single().url)
            assertEquals(2000000L, list.durationUs)
            val dash = "$base/main.mpd"
            api.enqueue(
                MockResponse()
                    .setBody(
                        """
                <MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT2S" minBufferTime="PT1S">
                  <Period start="PT0S"><AdaptationSet contentType="video" mimeType="video/mp4" codecs="avc1.42c01e">
                    <Representation id="main" bandwidth="300000" width="160" height="90">
                      <BaseURL>clip.mp4</BaseURL>
                    </Representation>
                  </AdaptationSet></Period>
                </MPD>
            """
                            .trimIndent()
                    )
            )
            val mpd =
                DataSourceInputStream(media.createDataSource(), DataSpec(Uri.parse(dash))).use {
                    DashManifestParser().parse(Uri.parse(dash), it)
                }
            val format = mpd.getPeriod(0).adaptationSets.single().representations.single().format
            assertEquals(MimeTypes.VIDEO_H264, format.sampleMimeType)
            assertEquals(160, format.width)
            assertEquals(90, format.height)
            repeat(2) { assertNull(api.takeRequest().getHeader("Authorization")) }
        } finally {
            api.shutdown()
        }
    }

    // Optional locally generated, silent 160×90 AVC TS sample. No external source or hardware
    // decoder is involved. Both index and segment use the exact gateway-scoped data source.
    @Test
    fun extractRealTransportStreamVideoSamplesThroughHls() {
        val path = System.getenv("MERIDIAN_TV_LIVE_SAMPLE").orEmpty()
        assumeTrue(path.isNotBlank())
        val file = File(path)
        require(file.isFile && file.length() in 1..1024 * 1024L)
        val api = MockWebServer()
        try {
            val base = "http://127.0.0.1:${api.port}/api/live/stream/synthetic/"
            val hls = (base + "index.m3u8").toHttpUrl()
            api.enqueue(
                MockResponse()
                    .setBody(
                        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1,\nsegment.ts\n#EXT-X-ENDLIST\n"
                    )
            )
            api.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "video/mp2t")
                    .setBody(Buffer().write(file.readBytes()))
            )
            val media = liveDataSource(hls, PlaybackProbe(RuntimeEnvironment.getApplication()))
            val list =
                DataSourceInputStream(media.createDataSource(), DataSpec(Uri.parse(hls.toString())))
                    .use {
                        HlsPlaylistParser().parse(Uri.parse(hls.toString()), it) as HlsMediaPlaylist
                    }
            val url = requireNotNull(hls.resolve(list.segments.single().url)).toString()
            val source = media.createDataSource()
            var video: Format? = null
            var samples = 0
            val extractor = TsExtractor(DefaultSubtitleParserFactory())
            try {
                source.open(DataSpec(Uri.parse(url)))
                val input = DefaultExtractorInput(source, 0, C.LENGTH_UNSET.toLong())
                assertTrue(extractor.sniff(input))
                extractor.init(
                    object : ExtractorOutput {
                        override fun track(id: Int, type: Int): TrackOutput {
                            if (type != C.TRACK_TYPE_VIDEO) return DiscardingTrackOutput()
                            return object : TrackOutput by DiscardingTrackOutput() {
                                override fun format(format: Format) {
                                    video = format
                                }

                                override fun sampleMetadata(
                                    timeUs: Long,
                                    flags: Int,
                                    size: Int,
                                    offset: Int,
                                    cryptoData: TrackOutput.CryptoData?,
                                ) {
                                    if (size > 0) samples++
                                }
                            }
                        }

                        override fun endTracks() = Unit

                        override fun seekMap(seekMap: SeekMap) = Unit
                    }
                )
                var reads = 0
                val holder = PositionHolder()
                while (extractor.read(input, holder) != Extractor.RESULT_END_OF_INPUT) {
                    check(++reads < 10000)
                }
                assertEquals(MimeTypes.VIDEO_H264, video?.sampleMimeType)
                assertEquals(160, video?.width)
                assertEquals(90, video?.height)
                assertTrue("expected video samples, got $samples", samples >= 8)
                repeat(2) { assertNull(api.takeRequest().getHeader("Authorization")) }
            } finally {
                source.close()
                extractor.release()
            }
        } finally {
            api.shutdown()
        }
    }
}
