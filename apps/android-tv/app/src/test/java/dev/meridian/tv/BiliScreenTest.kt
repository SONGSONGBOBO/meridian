package dev.meridian.tv

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.io.File
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@OptIn(ExperimentalTestApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "zh-rCN-w960dp-h540dp-land-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class BiliScreenTest {
    @get:Rule val rule = createAndroidComposeRule<BiliActivity>()

    private fun View.findWeb(): WebView? {
        if (this is WebView) return this
        if (this is ViewGroup)
            for (i in 0 until childCount) getChildAt(i).findWeb()?.let {
                return it
            }
        return null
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

    private fun checkLayout(name: String, width: Int, height: Int) {
        rule.mainClock.advanceTimeBy(360)
        val root = rule.activity.window.decorView
        assertEquals(width, root.width)
        assertEquals(height, root.height)
        val button =
            rule
                .onNodeWithText("进入 B 站")
                .assertIsDisplayed()
                .assertIsFocused()
                .fetchSemanticsNode()
                .boundsInRoot
        val tile = rule.onNodeWithText("热门视频").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val footer =
            rule.onNodeWithText("清除网页数据").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val search =
            rule
                .onNodeWithText("搜索视频、输入 BV 号或粘贴链接")
                .assertIsDisplayed()
                .fetchSemanticsNode()
                .boundsInRoot
        assertTrue("button size: " + button, button.height / width in 0.038f..0.060f)
        assertTrue("shortcuts: " + tile, tile.top > search.bottom && tile.bottom < footer.top)
        assertTrue("footer: " + footer, footer.bottom / height in 0.89f..0.985f)
        rule.onNodeWithText("手机遥控").assertIsDisplayed()
        rule.onNodeWithText("历史记录").assertIsDisplayed()
        capture(name)
        rule.onRoot().performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionDown) }
        rule.onNodeWithText("搜索视频、输入 BV 号或粘贴链接").assertIsFocused()
        rule.onRoot().performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionDown) }
        rule.onNode(isFocused() and (hasText("热门视频") or hasText("番剧"))).assertExists()
    }

    @Test
    @Config(qualifiers = "zh-rCN-w1280dp-h720dp-land-hdpi")
    fun q9kFullHd() = checkLayout("bili-q9k", 1920, 1080)

    @Test
    @Config(qualifiers = "zh-rCN-w1280dp-h720dp-land-mdpi")
    fun hdReady() = checkLayout("bili-hd", 1280, 720)

    @Test
    @Config(qualifiers = "zh-rCN-w1024dp-h768dp-land-mdpi")
    fun tallerWindow() = checkLayout("bili-tall", 1024, 768)

    @Test
    @Config(qualifiers = "zh-rCN-w1920dp-h1080dp-land-xhdpi")
    fun ultraHd() = checkLayout("bili-uhd", 3840, 2160)

    @Test
    fun webViewIsLazyAndHasNoLanClient() {
        rule.mainClock.advanceTimeBy(120)
        capture("bili")
        val root = rule.activity.window.decorView
        rule.onNodeWithText("进入 B 站").assertIsDisplayed().assertIsFocused()
        rule.runOnIdle { assertNull(root.findWeb()) }
        rule.onNodeWithText("进入 B 站").performClick()
        val web = rule.runOnIdle { root.findWeb() ?: error("no WebView") }
        rule.runOnIdle {
            val shadow = Shadows.shadowOf(web)
            assertEquals(BiliLinks.HOME, shadow.lastLoadedUrl)
            assertFalse(web.settings.allowContentAccess)
            assertFalse(web.settings.allowFileAccess)
            assertTrue(web.settings.javaScriptEnabled)
            assertEquals(WebSettings.MIXED_CONTENT_NEVER_ALLOW, web.settings.mixedContentMode)
            assertTrue(shadow.lastAdditionalHttpHeaders.isNullOrEmpty())
            for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) rule.activity.window
                .decorView
                .dispatchKeyEvent(KeyEvent(action, KeyEvent.KEYCODE_MENU))
        }
        rule.onNodeWithText("退出网页").performClick()
        rule.onNodeWithText("进入 B 站").assertIsDisplayed()
        rule.runOnIdle {
            assertNull(root.findWeb())
            assertTrue(Shadows.shadowOf(web).wasDestroyCalled())
        }
    }

    @Test
    fun remoteMovementAndFullScreenBack() {
        rule.onNodeWithText("热门视频").performClick()
        rule.mainClock.advanceTimeBy(120)
        rule.runOnIdle {
            val web = rule.activity.window.decorView.findWeb()!!
            val holder = web.parent as BiliWindow
            // Exercise the actual dispatch path even when WebView has not acquired focus.
            web.clearFocus()
            val pointer = holder.getChildAt(1)
            assertEquals(24, pointer.width)
            val x = pointer.x
            rule.activity.window.decorView.dispatchKeyEvent(
                KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_RIGHT)
            )
            rule.activity.window.decorView.dispatchKeyEvent(
                KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_RIGHT)
            )
            assertTrue(pointer.x > x)
            var hidden = false
            val custom = View(rule.activity)
            web.webChromeClient!!.onShowCustomView(custom) { hidden = true }
            assertSame(holder, custom.parent)
            rule.activity.onBackPressedDispatcher.onBackPressed()
            assertTrue(hidden)
            assertNull(custom.parent)
        }
        rule.runOnIdle {
            rule.activity.window.decorView.dispatchKeyEvent(
                KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_CENTER)
            )
            Shadows.shadowOf(android.os.Looper.getMainLooper())
                .idleFor(java.time.Duration.ofMillis(700))
            rule.activity.window.decorView.dispatchKeyEvent(
                KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_CENTER)
            )
        }
        rule.onNodeWithText("手机遥控").assertIsDisplayed()
        rule.onNodeWithText("继续浏览").assertIsFocused()
        rule.onNodeWithText("切换移动版").performClick()
        rule.runOnIdle {
            val web = rule.activity.window.decorView.findWeb()!!
            assertFalse(web.settings.userAgentString.orEmpty().contains("X11"))
        }
    }

    @Test
    fun typedVideoIsOpenedInOfficialPage() {
        rule.onNodeWithText("搜索视频、输入 BV 号或粘贴链接").performClick()
        rule.onNode(hasSetTextAction()).performTextInput("BV1B7411m7LV?p=5")
        rule.onNodeWithText("打开").performClick()
        rule.runOnIdle {
            val web = rule.activity.window.decorView.findWeb() ?: error("no WebView")
            assertEquals(
                "https://www.bilibili.com/video/BV1B7411m7LV/?p=5",
                Shadows.shadowOf(web).lastLoadedUrl,
            )
            for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) rule.activity.window
                .decorView
                .dispatchKeyEvent(KeyEvent(action, KeyEvent.KEYCODE_MENU))
        }
        rule.onNodeWithText("外链播放器").performClick()
        rule.runOnIdle {
            val url = Shadows.shadowOf(rule.activity.window.decorView.findWeb()!!).lastLoadedUrl
            assertTrue(url.startsWith("https://player.bilibili.com/player.html?bvid=BV1B7411m7LV"))
            assertTrue(url.endsWith("p=5"))
        }
    }
}
