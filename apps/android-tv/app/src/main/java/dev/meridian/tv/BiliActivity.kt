package dev.meridian.tv

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.os.Bundle
import android.view.KeyEvent
import android.view.Window
import android.webkit.CookieManager
import android.webkit.WebStorage
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.*
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import androidx.tv.material3.Text
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.*

internal fun Context.openBili() = startActivity(Intent(this, BiliActivity::class.java))

private enum class Overlay {
    PHONE,
    CLEAR,
    ADDRESS,
}

/**
 * Non-exported. Both pairing and playback work without passing any LAN credential or the native
 * player's networking stack to the web process.
 */
class BiliActivity : ComponentActivity() {
    private var status by mutableStateOf(WebStatus())
    private val first = androidx.compose.ui.focus.FocusRequester()
    private var surface by mutableStateOf<BiliWindow?>(null)
    private var overlay by mutableStateOf<Overlay?>(null)
    private var qr by mutableStateOf<ImageBitmap?>(null)
    private var remoteError by mutableStateOf("")
    private var remote: PhoneRemote? = null
    private var expiry: Job? = null
    private var deleting by mutableStateOf(false)
    private val prefs by lazy { getSharedPreferences("tv.web", Context.MODE_PRIVATE) }

    @OptIn(androidx.compose.ui.ExperimentalComposeUiApi::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
        // Pointer navigation must also work before a page takes native focus and
        // while the system presents a video in a separate fullscreen view.
        val owner = window.callback
        window.callback =
            object : Window.Callback by owner {
                override fun dispatchKeyEvent(event: KeyEvent): Boolean {
                    if (overlay == null && surface?.remote(event) == true) return true
                    return owner.dispatchKeyEvent(event)
                }
            }
        status.desktop = prefs.getBoolean("desktop", true)
        setContent {
            TvTheme {
                val input = LocalInputModeManager.current
                DisposableEffect(input) {
                    input.requestInputMode(InputMode.Keyboard)
                    onDispose {}
                }
                BackHandler { back() }
                Box(Modifier.fillMaxSize().background(Ink)) {
                    val s = surface
                    if (s == null) {
                        BiliLanding(
                            status.desktop,
                            qr != null,
                            ::open,
                            ::changeMode,
                            { phoneDialog() },
                            { overlay = Overlay.CLEAR },
                            { finish() },
                            { overlay = Overlay.ADDRESS },
                            first,
                        )
                        LaunchedEffect(first) {
                            withFrameNanos {}
                            input.requestInputMode(InputMode.Keyboard)
                            first.requestFocus()
                        }
                    } else {
                        key(s) {
                            AndroidView(factory = { s }, modifier = Modifier.fillMaxSize())
                            LaunchedEffect(s) {
                                withFrameNanos {}
                                if (!status.dead && !status.tools) s.focusPage()
                            }
                        }
                        if (!status.fullscreen) PageProgress(status)
                        if (status.tools && !status.dead && status.error.isEmpty()) {
                            WebTools(
                                status,
                                qr != null,
                                s,
                                ::hideTools,
                                ::changeMode,
                                { phoneDialog() },
                                { overlay = Overlay.ADDRESS },
                                ::landing,
                            )
                        }
                    }
                    if (status.error.isNotEmpty()) {
                        Column(
                            Modifier.align(Alignment.Center)
                                .background(Ink, tileShape)
                                .padding(26.dp),
                            verticalArrangement = Arrangement.spacedBy(16.dp),
                        ) {
                            Text(status.error, color = White, fontSize = 17.sp)
                            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                if (s != null && !status.dead)
                                    Action("重试", initial = true) { s.reload() }
                                Action("返回 B 站入口", initial = s == null || status.dead) { landing() }
                            }
                        }
                    }
                    if (status.notice.isNotBlank() && !status.tools && status.error.isEmpty()) {
                        val showing = status
                        LaunchedEffect(showing, showing.revision) {
                            delay(4500)
                            showing.notice = ""
                        }
                        Text(
                            status.notice,
                            Modifier.align(Alignment.BottomCenter)
                                .padding(16.dp)
                                .background(Ink.copy(.96f), tileShape)
                                .padding(14.dp, 9.dp),
                            fontSize = 14.sp,
                            color = White,
                        )
                    }
                    overlay?.let { dialog ->
                        Dialog(onDismissRequest = { if (!deleting) dismiss() }) {
                            Column(
                                Modifier.widthIn(max = 430.dp)
                                    .background(Ink, tileShape)
                                    .verticalScroll(rememberScrollState())
                                    .padding(22.dp),
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                when (dialog) {
                                    Overlay.PHONE -> {
                                        Text(
                                            "手机遥控",
                                            color = White,
                                            fontWeight = FontWeight.Bold,
                                            fontSize = 21.sp,
                                        )
                                        qr?.let {
                                            Image(
                                                it,
                                                "扫码连接当前电视",
                                                Modifier.size(174.dp)
                                                    .align(Alignment.CenterHorizontally),
                                            )
                                        }
                                        Text(
                                            remoteError.ifEmpty {
                                                if (qr == null) "正在开启局域网遥控…"
                                                else
                                                    "手机连同一局域网，用浏览器扫码。可发送链接、搜索和滑动触控板。30 分钟后、切到后台或退出 B 站时自动关闭。"
                                            },
                                            color = Mist,
                                            fontSize = 14.sp,
                                            lineHeight = 20.sp,
                                        )
                                        Text(
                                            "只在可信网络使用。持码者能操作当前网页，请勿分享二维码。",
                                            color = Amber,
                                            fontSize = small,
                                        )
                                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                            Action(
                                                if (qr != null) "收起二维码" else "返回",
                                                initial = true,
                                            ) {
                                                dismiss()
                                            }
                                            if (qr != null)
                                                Action("关闭遥控") {
                                                    stopPhone()
                                                    dismiss()
                                                }
                                        }
                                    }
                                    Overlay.CLEAR -> {
                                        Text("清除网页数据？", color = White, fontSize = 20.sp)
                                        Text(
                                            "将退出本应用内的 B 站网页登录并清理网页缓存。媒体库配对、收藏和观看记录会保留。",
                                            color = Mist,
                                        )
                                        if (deleting) Label("正在清理…")
                                        else
                                            Row(
                                                horizontalArrangement = Arrangement.spacedBy(12.dp)
                                            ) {
                                                Action("取消", initial = true) { dismiss() }
                                                Action("清除网页数据") { clearWeb() }
                                            }
                                    }
                                    Overlay.ADDRESS -> {
                                        Text("搜索或打开视频", color = White, fontSize = 20.sp)
                                        WebSearch(::open, true)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private fun open(url: String) {
        if (!BiliLinks.page(url) || deleting || isFinishing) return
        overlay = null
        if (status.dead) landing()
        val s =
            surface
                ?: try {
                    BiliWindow(this, status).also { surface = it }
                } catch (_: RuntimeException) {
                    status.error = "无法启动网页，请检查电视的 Android System WebView"
                    return
                }
        s.navigate(url)
        status.report("方向键移动光标，确认点击，长按确认打开工具栏")
    }

    private fun landing() {
        val old = surface
        surface = null
        overlay = null
        status = WebStatus().apply { desktop = prefs.getBoolean("desktop", true) }
        old?.dispose()
    }

    private fun changeMode() {
        val s = surface
        if (s != null) s.toggleDesktop() else status.desktop = !status.desktop
        prefs.edit().putBoolean("desktop", status.desktop).apply()
    }

    private fun clearWeb() {
        stopPhone()
        deleting = true
        try {
            WebView(this).apply {
                clearCache(true)
                clearHistory()
                clearFormData()
                destroy()
            }
            WebStorage.getInstance().deleteAllData()
            CookieManager.getInstance().removeAllCookies {
                deleting = false
                overlay = null
                status.report("已清理网页数据")
            }
        } catch (_: RuntimeException) {
            deleting = false
            overlay = null
            status.report("无法清理网页，请确认系统 WebView 可用")
        }
    }

    private fun hideTools() {
        status.tools = false
        surface?.focusPage()
    }

    private fun dismiss() {
        if (overlay == Overlay.PHONE && qr == null) stopPhone()
        overlay = null
        if (!status.tools && !status.dead) surface?.focusPage()
    }

    private fun back() {
        when {
            overlay != null -> if (!deleting) dismiss()
            status.error.isNotEmpty() -> landing()
            status.tools -> hideTools()
            surface == null -> finish()
            surface?.goBack() != true -> landing()
        }
    }

    private fun phoneDialog() {
        overlay = Overlay.PHONE
        if (remote != null) return
        remoteError = ""
        val controller = PhoneRemote(this, ::command)
        remote = controller
        expiry =
            lifecycleScope.launch {
                try {
                    val url = controller.start()
                    qr = withContext(Dispatchers.Default) { qrImage(url) }
                    withTimeoutOrNull(30 * 60_000L) { while (!controller.closed) delay(2500) }
                    if (overlay == Overlay.PHONE) overlay = null
                    status.report(if (controller.closed) "网络已变化，请重新开启遥控" else "手机遥控已到期")
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    remoteError = "无法开启，请检查电视的局域网连接，确保使用 Wi-Fi 或网线。"
                } finally {
                    controller.close()
                    if (remote === controller) {
                        remote = null
                        qr = null
                    }
                }
            }
    }

    private fun stopPhone() {
        expiry?.cancel()
        remote?.close()
        remote = null
        expiry = null
        qr = null
    }

    private fun command(action: String, value: String) {
        if (remote == null || qr == null || isFinishing || deleting) return
        if (overlay == Overlay.PHONE) dismiss()
        if (overlay != null) return
        if (action == "open") {
            val url = BiliLinks.resolve(value)
            if (url != null) open(url) else status.report("请发送 B 站视频链接、BV 号或搜索词")
            return
        }
        val s = surface ?: return
        if (status.tools) hideTools()
        if (status.dead || status.error.isNotBlank()) return
        when (action) {
            "move" ->
                s.point(
                    value.substringBefore(',').toFloatOrNull() ?: return,
                    value.substringAfter(',').toFloatOrNull() ?: return,
                )
            "scroll" -> s.pageScroll(value.toIntOrNull() ?: return)
            "click" -> s.tap()
            "back" -> back()
            "play" -> s.play()
            "reload" -> s.reload()
        }
    }

    override fun onPause() {
        stopPhone()
        if (overlay == Overlay.PHONE) overlay = null
        surface?.pause()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        surface?.resume()
    }

    override fun onDestroy() {
        stopPhone()
        surface?.dispose()
        super.onDestroy()
    }
}

private fun qrImage(url: String): ImageBitmap {
    val size = 480
    val matrix =
        QRCodeWriter()
            .encode(url, BarcodeFormat.QR_CODE, size, size, mapOf(EncodeHintType.MARGIN to 3))
    val pixels =
        IntArray(size * size) {
            if (matrix[it % size, it / size]) android.graphics.Color.BLACK
            else android.graphics.Color.WHITE
        }
    return Bitmap.createBitmap(pixels, size, size, Bitmap.Config.RGB_565).asImageBitmap()
}

// Progress changes frequently while a page is opening. Read it only in
// the drawing phase so it cannot recompose or resize the browser.
@Composable
private fun PageProgress(status: WebStatus) {
    Canvas(Modifier.fillMaxWidth().height(3.dp)) {
        val value = status.progress
        if (value in 1..99) drawRect(Pink, size = Size(size.width * value / 100f, size.height))
    }
}

@Composable
private fun WebTools(
    status: WebStatus,
    phone: Boolean,
    s: BiliWindow,
    hide: () -> Unit,
    mode: () -> Unit,
    remote: () -> Unit,
    search: () -> Unit,
    leave: () -> Unit,
) {
    Box(
        Modifier.fillMaxSize().background(Color.Black.copy(.38f)),
        contentAlignment = Alignment.BottomCenter,
    ) {
        Column(
            Modifier.fillMaxWidth().background(Ink.copy(.98f)).padding(26.dp, 18.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Text(
                    status.title.ifBlank { "B 站网页版" },
                    modifier = Modifier.weight(1f),
                    color = White,
                    fontSize = 17.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Label(status.host, Pink)
                Label("WebView " + status.browserVersion.substringBefore('.'))
            }
            @Composable
            fun Strip(content: @Composable RowScope.() -> Unit) {
                Row(
                    Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(9.dp),
                    content = content,
                )
            }
            Strip {
                Action("继续浏览", initial = true) { hide() }
                s.counterpart()?.let { url ->
                    Action(
                        if (url.startsWith("https://player.bilibili.com/")) "外链播放器" else "视频原页",
                        selected = true,
                    ) {
                        s.navigate(url)
                    }
                }
                Action("搜索 / 链接") { search() }
                Action("播放 / 暂停") {
                    s.play()
                    hide()
                }
                Action(if (status.pointer) "光标模式" else "焦点模式", selected = status.pointer) {
                    status.pointer = !status.pointer
                    hide()
                    status.report(if (status.pointer) "光标模式 · 方向键移动，确认点击" else "焦点模式 · 使用网页原生导航")
                }
                Action(if (phone) "遥控已开" else "手机遥控", selected = phone) { remote() }
                Action("退出网页") { leave() }
            }
            Strip {
                Action("向上翻页") { s.pageScroll(-s.height * 3 / 4) }
                Action("向下翻页") { s.pageScroll(s.height * 3 / 4) }
                Action("放大") { s.zoom(true) }
                Action("缩小") { s.zoom(false) }
                Action("刷新") { s.reload() }
                Action(if (status.desktop) "切换移动版" else "切换桌面版") { mode() }
                Action("B 站首页") { s.navigate(BiliLinks.HOME) }
            }
        }
    }
}
