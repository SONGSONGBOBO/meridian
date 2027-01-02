package dev.meridian.tv

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.compose.runtime.*
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import coil.ImageLoader
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@OptIn(ExperimentalTestApi::class, androidx.compose.ui.ExperimentalComposeUiApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "zh-rCN-w960dp-h540dp-land-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class VodScreenTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val id = "1".repeat(32)
    private val ver = "2".repeat(32)
    private val batch = "3".repeat(32)
    private val uid = "4".repeat(64)
    private val followed = AtomicBoolean(false)

    private fun saved() =
        """{"uid":"$uid","title":"海风","year":"2026","following":${followed.get()},"favorite":false,"watched":[1],"newEpisodes":[4],"position":{"index":2,"seconds":4,"duration":10,"finished":false}}"""

    private fun page() =
        """{"sourceId":"$id","version":"$ver","batch":"$batch","page":1,"hits":[{"title":"海风","index":0,"uid":"$uid","year":"2026","category":"短剧","numbered":true,"total":4,"available":3}]}"""

    private fun server(): MockWebServer {
        val host = MockWebServer()
        host.dispatcher =
            object : okhttp3.mockwebserver.Dispatcher() {
                override fun dispatch(req: RecordedRequest): MockResponse {
                    if (req.getHeader("Authorization") != "Bearer test-device")
                        return MockResponse().setResponseCode(401)
                    if (
                        req.method == "POST" && req.getHeader("X-Meridian-Workspace") != "workspace"
                    )
                        return MockResponse().setResponseCode(409)
                    val value =
                        when (req.path) {
                            "/api/vod/sources" ->
                                """{"workspaceId":"workspace","sources":[{"name":"周末影库","enabled":true,"id":"$id","version":"$ver","kind":"inline"}]}"""
                            "/api/vod/shelf" ->
                                """{"items":[${if(followed.get())saved()else ""}]}"""
                            "/api/vod/search" -> page()
                            "/api/vod/open",
                            "/api/vod/revisit" ->
                                """{"title":"海风","id":"$id","info":{"summary":"一部四集短剧。保存进度后可以在电视上继续观看。"},"episodes":[
         {"number":1,"title":"第 1 集","lines":1,"labels":["原片"]},
         {"number":2,"title":"第 2 集","lines":0,"labels":[]},
         {"number":3,"title":"第 3 集","lines":2,"preferred":1,"labels":["高清","流畅"]},
         {"number":4,"title":"第 4 集","lines":1,"labels":["高清"]}],"saved":${saved()}}"""
                            "/api/vod/mark" -> {
                                val v = JSONObject(req.body.readUtf8())
                                if (v.optString("action") == "follow")
                                    followed.set(v.optBoolean("value"))
                                """{"item":${saved()}}"""
                            }
                            else -> return MockResponse().setResponseCode(404)
                        }
                    return MockResponse().setBody(value)
                }
            }
        host.start()
        return host
    }

    private fun shown(text: String) {
        rule.waitUntil(12000) { rule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithText(text).assertIsDisplayed()
    }

    private fun capture(name: String) {
        val path = System.getenv("VOD_CAPTURE") ?: return
        rule.waitForIdle()
        rule.runOnIdle {
            val view = rule.activity.window.decorView
            val img = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            view.draw(Canvas(img))
            val folder = File(path).apply { mkdirs() }
            File(folder, "$name.png").outputStream().use {
                img.compress(Bitmap.CompressFormat.PNG, 100, it)
            }
            img.recycle()
        }
    }

    @Test
    fun selectSearchEpisodeGapAndFollowWithRemote() {
        server().use { host ->
            val api = Server.direct("127.0.0.1:" + host.port, "test-device")
            val loader = ImageLoader.Builder(rule.activity).okHttpClient(api.client).build()
            val s = Session(api, ServerInfo("书房电脑", "qa", false, false, true, vod = true), api)
            try {
                rule.setContent {
                    val input = androidx.compose.ui.platform.LocalInputModeManager.current
                    LaunchedEffect(input) {
                        input.requestInputMode(androidx.compose.ui.input.InputMode.Keyboard)
                    }
                    TvTheme { VodScreen(s, loader) {} }
                }
                shown("海风")
                rule.waitForIdle()
                capture("vod-start")
                rule.onNodeWithText("浏览片库").assertIsFocused()
                rule.onNodeWithText("浏览片库").performKeyInput { pressKey(Key.DirectionDown) }
                rule.onNodeWithText("海风").assertIsFocused()
                capture("vod-list")
                rule.onRoot().performKeyInput { pressKey(Key.DirectionCenter) }
                shown("继续 · 0:04")
                rule.onNodeWithText("流畅").assertIsDisplayed()
                rule.onNodeWithText("2 —").performClick()
                shown("第 2 集 · 暂无线路，连播不会跳过本集")
                rule.onNodeWithText("播放第 2 集").assertDoesNotExist()
                rule.onNodeWithText("3").performClick()
                shown("继续 · 0:04")
                rule.onNodeWithText("追剧").performClick()
                shown("追剧中")
                capture("vod-episodes")
                rule.onNodeWithText("返回").performClick()
                shown("追剧")
                rule.onNodeWithText("追剧").performClick()
                shown("新增 1 集")
                capture("vod-shelf")
                rule.onNodeWithText("海风").performClick()
                shown("继续 · 0:04")
                assertTrue(followed.get())
            } finally {
                loader.shutdown()
            }
        }
    }
}
