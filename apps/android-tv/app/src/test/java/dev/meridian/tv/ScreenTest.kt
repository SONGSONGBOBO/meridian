package dev.meridian.tv

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.assertCountEquals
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

    // Allow the background WebP decode and Compose's frame clock to settle.
    private fun waitForArt() {
        rule.waitForIdle()
        rule.mainClock.advanceTimeBy(430)
        org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
        rule.waitForIdle()
    }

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
    fun rapidNavigationOnlyLoadsSettledBackdrop() {
        val api = okhttp3.mockwebserver.MockWebServer()
        api.start()
        api.dispatcher =
            object : okhttp3.mockwebserver.Dispatcher() {
                override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest) =
                    okhttp3.mockwebserver.MockResponse().setResponseCode(404)
            }
        val server = Server.direct("127.0.0.1:" + api.port, "test")
        val loader = coil.ImageLoader.Builder(rule.activity).okHttpClient(server.client).build()
        try {
            rule.mainClock.autoAdvance = false
            val target = androidx.compose.runtime.mutableIntStateOf(0)
            rule.setContent {
                Artwork(
                    Media("clip-" + target.intValue + ".mp4", "演示", "video"),
                    server,
                    loader,
                    true,
                )
            }
            // Drive composition faster than the 100 ms request debounce.
            repeat(12) { index ->
                rule.runOnUiThread { target.intValue = index }
                rule.mainClock.advanceTimeByFrame()
            }
            check(api.requestCount == 0) { "dispatched " + api.requestCount + " premature images" }
            rule.mainClock.autoAdvance = true
            rule.mainClock.advanceTimeBy(210)
            rule.waitUntil(5000) {
                org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
                api.requestCount >= 1
            }
            val req = api.takeRequest()
            check(req.requestUrl!!.queryParameter("path") == "clip-11.mp4")
            check(api.requestCount == 1)
        } finally {
            rule.mainClock.autoAdvance = true
            loader.shutdown()
            api.shutdown()
        }
    }

    @Test
    fun failedPosterUsesThumbnailAndKeepsItUntilNextImage() {
        val api = okhttp3.mockwebserver.MockWebServer()
        api.start()
        val server = Server.direct("127.0.0.1:" + api.port, "test")
        val loader =
            coil.ImageLoader.Builder(rule.activity)
                .okHttpClient(server.client)
                .allowHardware(false)
                .diskCache(null)
                .build()
        val release = java.util.concurrent.CountDownLatch(1)
        val red = android.graphics.Color.RED
        val blue = android.graphics.Color.BLUE
        fun image(color: Int): okhttp3.mockwebserver.MockResponse {
            val data = okio.Buffer()
            val bitmap = Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888)
            bitmap.eraseColor(color)
            check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, data.outputStream()))
            return okhttp3.mockwebserver
                .MockResponse()
                .setHeader("Content-Type", "image/png")
                .setBody(data)
        }
        api.dispatcher =
            object : okhttp3.mockwebserver.Dispatcher() {
                override fun dispatch(
                    request: okhttp3.mockwebserver.RecordedRequest
                ): okhttp3.mockwebserver.MockResponse {
                    if (request.path!!.startsWith("/api/videos/"))
                        return okhttp3.mockwebserver.MockResponse().setResponseCode(404)
                    if (request.requestUrl!!.queryParameter("path") == "a.mp4") return image(red)
                    release.await(8, java.util.concurrent.TimeUnit.SECONDS)
                    return image(blue)
                }
            }
        val target =
            androidx.compose.runtime.mutableStateOf(Media("a.mp4", "甲", "video", poster = 42L))
        val sample = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(sample)
        fun pixel(): Int {
            val view = rule.activity.window.decorView
            canvas.save()
            canvas.translate(-view.width / 2f, -view.height / 2f)
            view.draw(canvas)
            canvas.restore()
            return sample.getPixel(0, 0)
        }
        fun waitFor(condition: () -> Boolean) {
            rule.waitUntil(5000) {
                org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
                condition()
            }
        }
        try {
            rule.setContent { Artwork(target.value, server, loader, large = true) }
            waitFor { pixel() == red }
            rule.runOnIdle { target.value = Media("b.mp4", "乙", "video") }
            waitFor { api.requestCount == 3 }
            rule.mainClock.advanceTimeBy(500)
            rule.runOnIdle { check(pixel() == red) }
            release.countDown()
            waitFor { pixel() == blue }
        } finally {
            release.countDown()
            loader.shutdown()
            api.shutdown()
        }
    }

    @Test
    fun homeAndDetails() {
        val model = TvModel(rule.activity.application)
        val api = okhttp3.mockwebserver.MockWebServer()
        api.start()
        try {
            val films = listOf("山海之间", "夜航", "在路上", "极地之光", "月球日记", "蓝色海洋", "雨夜", "速度边界", "林间")
            val items =
                films
                    .mapIndexed { i, title ->
                        """{"title":"$title","id":$i,"durationSecs":${6345-i*389},"localFiles":[{"fileRel":"$title.mp4","size":3000567210,"exists":true,"modifiedAt":110}]}"""
                    }
                    .joinToString(",")
            val catalog = """{"items":[$items],"total":${films.size}}"""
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
            rule.setContent { TvTheme { Meridian(model) } }
            waitForArt()
            capture("home")
            rule.onNodeWithText("哔哩哔哩").assertIsDisplayed()
            rule.onNodeWithText("播放").assertIsFocused()
            // Use the D-pad from the play button to the first two cards. Only
            // the title follows focus, the action buttons do not take focus back.
            rule.onRoot().performKeyInput {
                pressKey(androidx.compose.ui.input.key.Key.DirectionDown)
                pressKey(androidx.compose.ui.input.key.Key.DirectionRight)
            }
            rule.onNode(isFocused() and hasText("夜航")).assertExists()
            rule.mainClock.advanceTimeBy(350)
            rule.onAllNodesWithText("夜航").assertCountEquals(2)
            rule.onRoot().performKeyInput {
                pressKey(androidx.compose.ui.input.key.Key.DirectionCenter)
            }
            rule.onNodeWithText("加入收藏").assertIsDisplayed()
            waitForArt()
            capture("details")
            rule.onNodeWithText("播放").assertIsFocused()
            rule.onRoot().performKeyInput {
                pressKey(androidx.compose.ui.input.key.Key.DirectionRight)
            }
            rule.onNodeWithText("加入收藏").assertIsFocused()
            rule.onRoot().performKeyInput {
                pressKey(androidx.compose.ui.input.key.Key.DirectionCenter)
            }
            rule.onNode(isFocused() and hasText("夜航")).assertExists()
            rule.runOnIdle { check(model.records["夜航.mp4"]!!.favorite) }
            rule.onRoot().performKeyInput {
                pressKey(androidx.compose.ui.input.key.Key.DirectionCenter)
            }
            rule.onNodeWithText("取消收藏").assertIsDisplayed()
            rule.runOnIdle { rule.activity.onBackPressedDispatcher.onBackPressed() }
            rule.onNode(isFocused() and hasText("夜航")).assertExists()
            rule.onNodeWithText("资料库").performClick()
            rule.waitUntil(5000) {
                org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
                !model.busy
            }
            rule.runOnIdle {
                check(model.location.tab == Tab.LIBRARY && model.page.entries.size == films.size) {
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
            rule.onNodeWithContentDescription("搜索").assertIsDisplayed()
            rule.onNodeWithContentDescription("服务器").assertIsDisplayed()
            rule.onNodeWithText("收藏").performClick()
            rule.waitForIdle()
            rule.onNodeWithText("夜航").assertIsDisplayed()
            rule.onNodeWithText("观看记录").performClick()
            rule.onNodeWithText("播放过的影片会保留在这里").assertIsDisplayed()
        } finally {
            api.shutdown()
        }
    }

    @Test
    @Config(qualifiers = "zh-rCN-w1280dp-h720dp-land-hdpi")
    fun pairingAtTvDensity() {
        val model = TvModel(rule.activity.application)
        rule.setContent { TvTheme { Meridian(model) } }
        waitForArt()
        val primary =
            rule.onNodeWithText("申请配对").assertIsFocused().fetchSemanticsNode().boundsInRoot
        val alternate =
            rule.onNodeWithText("使用令牌").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        check(primary.right < alternate.left)
        check(primary.width / alternate.width in 1.45f..1.75f)
        check(primary.height >= 72f)
        capture("connect-q9k")
    }

    @Test
    fun serverInvitationInTokenFieldReturnsToPairing() {
        val model = TvModel(rule.activity.application)
        rule.setContent { TvTheme { Meridian(model) } }
        rule.onNodeWithText("重新查找").assertIsDisplayed()
        rule.onNodeWithText("使用令牌").performClick()
        val origin = "http://192.168.1.22:9010"
        val invite = origin + "/#meridian-join=" + "a".repeat(32) + "." + "b".repeat(64)
        rule.onNode(hasSetTextAction() and isFocused()).performTextInput(invite)
        rule.onNodeWithText(origin).assertIsDisplayed()
        rule.onNodeWithText("申请配对").assertIsDisplayed()
        rule.onNodeWithText("直接连接").assertDoesNotExist()
        rule.onNodeWithText("已提取邀请中的电脑地址，请选择「申请配对」").assertIsDisplayed()
        check(model.ticket == null && !model.busy)
    }

    @Test
    fun manualAddressWithChineseKeyboard() {
        val model = TvModel(rule.activity.application)
        rule.setContent { TvTheme { Meridian(model) } }
        val address = rule.onNode(hasSetTextAction())
        address.performTextInput("１２７。0．0｡1：３６２３３")
        address.performTextClearance()
        for (part in listOf("１２７。", "0．0｡", "1：３６２３３")) address.performTextInput(part)
        rule.onNodeWithText("127.0.0.1:36233").assertIsDisplayed().assertIsFocused()
        rule.onRoot().performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionDown) }
        rule.onNodeWithText("申请配对").assertIsFocused()
        check(lanOrigin(addressInput("１９２。１６８。８。１：９００１")) == "http://192.168.8.1:9001")
        check(runCatching { lanOrigin(addressInput("８。８。８。８：５３")) }.isFailure)
        check(runCatching { lanOrigin(addressInput("１２７。０。０。１：３６２３３@evil")) }.isFailure)
    }

    @Test
    fun pairingAndRemote() {
        val model = TvModel(rule.activity.application)
        rule.setContent { TvTheme { Meridian(model) } }
        waitForArt()
        capture("connect")
        rule.onNodeWithText("申请配对").assertIsDisplayed().assertIsFocused()
        rule.onRoot().performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionLeft) }
        rule.onNodeWithText("哔哩哔哩").assertIsFocused()
        rule.onRoot().performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionRight) }
        rule.onNodeWithText("申请配对").assertIsFocused()
        rule.onRoot().performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionRight) }
        rule.onNodeWithText("使用令牌").assertIsFocused()
        rule.onRoot().performKeyInput {
            pressKey(androidx.compose.ui.input.key.Key.DirectionCenter)
        }
        rule.onNodeWithText("直接连接").assertIsDisplayed()
    }
}
