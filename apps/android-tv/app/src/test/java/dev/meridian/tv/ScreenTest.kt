package dev.meridian.tv

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.tv.material3.MaterialTheme
import java.io.File
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@OptIn(ExperimentalTestApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "zh-rCN-w960dp-h540dp-land-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ScreenTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private fun capture(name: String) {
        rule.waitForIdle()
        rule.runOnIdle {
            val view = rule.activity.window.decorView
            val image = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            view.draw(Canvas(image))
            val folder = File("build/tv-screens").apply { mkdirs() }
            File(folder, "$name.png").outputStream().use {
                image.compress(Bitmap.CompressFormat.PNG, 100, it)
            }
        }
    }

    @Test
    fun releasePlayerWhenLeavingPlayback() {
        val model = TvModel(rule.activity.application)
        val api = okhttp3.mockwebserver.MockWebServer()
        api.start()
        try {
            api.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(404))
            val server = Server.direct("127.0.0.1:" + api.port, "test")
            val session = Session(server, ServerInfo("书房电脑", "demo", true, true, true), server)
            val show = androidx.compose.runtime.mutableStateOf(true)
            val request = Playback(Media("demo.mp4", "测试影片", "video"), emptyList(), 0, false)
            rule.setContent {
                MaterialTheme {
                    if (show.value) PlaybackScreen(model, session, request) else Label("返回资料库")
                }
            }
            rule.waitForIdle()
            val view =
                rule.runOnIdle {
                    val playerView =
                        rule.activity.findViewById<android.view.View>(
                            androidx.media3.ui.R.id.exo_content_frame
                        )
                    checkNotNull(playerView)
                    val container =
                        generateSequence(playerView.parent) { it.parent }
                            .filterIsInstance<androidx.media3.ui.PlayerView>()
                            .first()
                    checkNotNull(container.player)
                    show.value = false
                    container
                }
            rule.onNodeWithText("返回资料库").assertIsDisplayed()
            rule.runOnIdle { check(view.player == null) }
        } finally {
            api.shutdown()
        }
    }

    @Test
    fun homeAndDetails() {
        val model = TvModel(rule.activity.application)
        val api = okhttp3.mockwebserver.MockWebServer()
        api.start()
        try {
            val films = listOf("山海之间", "夜航", "在路上", "极地之光", "月球日记", "蓝色海洋")
            val items =
                films
                    .mapIndexed { i, title ->
                        """{"title":"$title","id":$i,"durationSecs":6345,"localFiles":[{"fileRel":"$title.mp4","size":3000567210,"exists":true,"modifiedAt":110}]}"""
                    }
                    .joinToString(",")
            val catalog = """{"items":[$items],"total":6}"""
            api.dispatcher =
                object : okhttp3.mockwebserver.Dispatcher() {
                    override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest) =
                        if (request.path!!.startsWith("/api/library"))
                            okhttp3.mockwebserver.MockResponse().setBody(catalog)
                        else okhttp3.mockwebserver.MockResponse().setResponseCode(404)
                }
            val server = Server.direct("127.0.0.1:" + api.port, "test")
            val session = Session(server, ServerInfo("书房电脑", "demo", true, true, true), server)
            kotlinx.coroutines.runBlocking { model.enter(session) }
            rule.setContent { MaterialTheme { Meridian(model) } }
            capture("home")
            rule.onNodeWithText("▶  播放").assertIsFocused()
            rule.onNodeWithText("夜航").performClick()
            rule.onNodeWithText("加入收藏").performClick()
            rule.runOnIdle { check(model.records["夜航.mp4"]!!.favorite) }
            rule.onNodeWithText("资料库").performClick()
            rule.waitUntil(5000) {
                org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
                !model.busy
            }
            rule.runOnIdle {
                check(model.location.tab == Tab.LIBRARY && model.page.entries.size == 6) {
                    "screen=" +
                        model.location +
                        ", size=" +
                        model.page.entries.size +
                        ", error=" +
                        model.error
                }
            }
            capture("library")
            rule.onNodeWithText("山海之间").assertIsFocused()
            rule.onRoot().performKeyInput {
                pressKey(androidx.compose.ui.input.key.Key.DirectionRight)
            }
            rule.onNodeWithText("夜航").assertIsFocused()
        } finally {
            api.shutdown()
        }
    }

    @Test
    fun pairingAndRemote() {
        val model = TvModel(rule.activity.application)
        rule.setContent { MaterialTheme { Meridian(model) } }
        capture("connect")
        rule.onNodeWithText("申请配对").assertIsDisplayed().assertIsFocused()
        rule.onRoot().performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionRight) }
        rule.onNodeWithText("使用令牌").assertIsFocused()
        rule.onRoot().performKeyInput {
            pressKey(androidx.compose.ui.input.key.Key.DirectionCenter)
        }
        rule.onNodeWithText("直接连接").assertIsDisplayed()
    }
}
