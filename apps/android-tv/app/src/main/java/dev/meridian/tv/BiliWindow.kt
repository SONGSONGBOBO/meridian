package dev.meridian.tv

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.os.Message
import android.os.SystemClock
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.webkit.*
import android.widget.FrameLayout
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.io.ByteArrayInputStream
import kotlin.math.roundToInt

internal class WebStatus {
    var progress by mutableIntStateOf(0)
    var error by mutableStateOf("")
    var title by mutableStateOf("")
    var host by mutableStateOf("")
    var desktop by mutableStateOf(true)
    var pointer by mutableStateOf(true)
    var fullscreen by mutableStateOf(false)
    var dead by mutableStateOf(false)
    var tools by mutableStateOf(false)
    var browserVersion by mutableStateOf("")
    var notice by mutableStateOf("")
    var revision by mutableIntStateOf(0)

    fun report(text: String) {
        notice = text
        revision++
    }
}

/**
 * System WebView owns the official site's login, media and playback decisions. No JavaScript
 * bridge, injected credentials, download handler or Meridian HTTP client.
 */
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor")
internal class BiliWindow(context: Context, private val state: WebStatus) : FrameLayout(context) {
    private val browser = WebView(context)
    private val normalAgent = browser.settings.userAgentString.orEmpty()
    private var pointerScale = resources.displayMetrics.density
    private var custom: View? = null
    private var customCallback: WebChromeClient.CustomViewCallback? = null
    private var popup: WebView? = null
    private var disposed = false
    private var address = BiliLinks.HOME
    private var held = 0
    private var longPressed = false
    private val cursor = Pointer(context)
    private val hide = Runnable { cursor.visibility = INVISIBLE }
    private val openTools = Runnable {
        if (held != 0 && !disposed) {
            longPressed = true
            state.tools = true
            cursor.visibility = INVISIBLE
        }
    }
    private val dismissPopup = Runnable { discardPopup() }
    private val timeout = Runnable {
        if (!disposed && !state.dead && state.progress < 100) {
            browser.stopLoading()
            fail("页面加载超时，请检查电视网络后重试")
        }
    }

    init {
        setBackgroundColor(Color.BLACK)
        browser.isFocusable = true
        browser.isFocusableInTouchMode = true
        browser.setBackgroundColor(Color.rgb(9, 21, 34))
        browser.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(true)
            setSupportZoom(true)
            builtInZoomControls = true
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
            mediaPlaybackRequiresUserGesture = true
            safeBrowsingEnabled = true
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(browser, false)
        browser.webViewClient = Client()
        browser.webChromeClient = Chrome()
        browser.setDownloadListener { _, _, _, _, _ -> state.report("请使用 B 站官方客户端管理下载") }
        state.browserVersion = WebView.getCurrentWebViewPackage()?.versionName.orEmpty()
        applyMode()
        addView(browser, LayoutParams(-1, -1))
        addView(cursor, LayoutParams(cursor.edge, cursor.edge))
        cursor.visibility = INVISIBLE
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        post { if (!disposed && !state.dead && !state.tools) focusPage() }
    }

    private fun applyMode() {
        // Conventional desktop-site layout. Leave the site in charge of entitlement checks.
        val chrome = Regex("""Chrome/[\d.]+""").find(normalAgent)?.value ?: "Chrome/120.0.0.0"
        browser.settings.userAgentString =
            if (state.desktop)
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) $chrome Safari/537.36"
            else normalAgent
        updateScale()
    }

    private fun updateScale() {
        browser.setInitialScale(
            if (state.desktop && width > 0) (width / 13.66f).roundToInt().coerceIn(40, 320) else 0
        )
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (w <= 0 || h <= 0 || disposed || state.dead) return
        pointerScale = tvScale(w, h)
        cursor.resize(pointerScale)
        cursor.x = (w - cursor.edge) / 2f
        cursor.y = (h - cursor.edge) / 2f
        if (oldw != w) updateScale()
    }

    fun toggleDesktop() {
        if (state.dead || disposed) return
        state.desktop = !state.desktop
        applyMode()
        reload()
    }

    fun navigate(url: String) {
        if (disposed || state.dead || !BiliLinks.page(url)) return
        exitFull()
        state.error = ""
        state.tools = false
        state.progress = 0
        state.title = ""
        address = url
        browser.loadUrl(url)
        browser.requestFocus()
        if (state.pointer && isAttachedToWindow) post { point(0f, 0f) }
    }

    fun reload() = navigate(browser.url?.takeIf(BiliLinks::page) ?: address)

    fun counterpart(): String? =
        BiliLinks.counterpart(browser.url?.takeIf(BiliLinks::page) ?: address)

    fun pause() {
        releaseKey()
        if (disposed || state.dead) return
        browser.onPause()
    }

    fun resume() {
        if (!disposed && !state.dead) {
            browser.onResume()
        }
    }

    fun dispose() {
        if (disposed) return
        disposed = true
        releaseKey()
        removeCallbacks(timeout)
        removeCallbacks(hide)
        discardPopup()
        exitFull()
        removeView(browser)
        if (!state.dead) {
            browser.stopLoading()
            browser.webChromeClient = null
            browser.webViewClient = WebViewClient()
        }
        browser.destroy()
    }

    private fun fail(message: String) {
        removeCallbacks(timeout)
        exitFull()
        state.progress = 100
        state.error = message
    }

    private fun discardPopup() {
        removeCallbacks(dismissPopup)
        popup?.destroy()
        popup = null
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (!request.isForMainFrame) return !BiliLinks.resource(url)
            if (BiliLinks.page(url)) return false
            if (request.hasGesture()) state.report("仅支持 B 站网页，不能唤起外部应用")
            return true
        }

        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
        ): WebResourceResponse? {
            val url = request.url.toString()
            val allowed =
                if (request.isForMainFrame) BiliLinks.page(url) else BiliLinks.resource(url)
            if (allowed) return null
            return WebResourceResponse(
                "text/plain",
                "UTF-8",
                403,
                "Blocked",
                emptyMap(),
                ByteArrayInputStream(ByteArray(0)),
            )
        }

        override fun onPageStarted(view: WebView, url: String, icon: Bitmap?) {
            if (disposed || state.dead) return
            if (!BiliLinks.page(url)) {
                view.stopLoading()
                fail("此链接不属于 B 站，请返回重新选择")
                return
            }
            address = url
            state.error = ""
            state.host = android.net.Uri.parse(url).host.orEmpty()
            state.progress = 0
            removeCallbacks(timeout)
            postDelayed(timeout, 30_000)
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (disposed || state.dead || !BiliLinks.page(url)) return
            removeCallbacks(timeout)
            state.progress = 100
        }

        override fun onReceivedError(
            view: WebView,
            request: WebResourceRequest,
            error: WebResourceError,
        ) {
            if (request.isForMainFrame && !disposed) fail("网页加载失败，请检查网络或更新系统 WebView")
        }

        override fun onReceivedHttpError(
            view: WebView,
            request: WebResourceRequest,
            errorResponse: WebResourceResponse,
        ) {
            if (request.isForMainFrame && !disposed)
                fail("B 站暂时无法打开此页面（" + errorResponse.statusCode + "）")
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (!disposed) {
                state.dead = true
                fail("系统已释放网页进程，请重新打开")
            }
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onProgressChanged(view: WebView, progress: Int) {
            if (!disposed && !state.dead) state.progress = progress
        }

        override fun onReceivedTitle(view: WebView, title: String?) {
            if (!disposed && !state.dead) state.title = title.orEmpty().take(100)
        }

        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            if (custom != null || disposed) {
                callback.onCustomViewHidden()
                return
            }
            custom = view
            customCallback = callback
            addView(view, LayoutParams(-1, -1))
            cursor.bringToFront()
            state.fullscreen = true
            state.tools = false
            view.requestFocus()
        }

        override fun onHideCustomView() {
            exitFull()
        }

        // Desktop search results commonly use target=_blank. Resolve only the
        // first navigation in a throwaway view with scripting disabled.
        override fun onCreateWindow(
            view: WebView,
            dialog: Boolean,
            gesture: Boolean,
            result: Message,
        ): Boolean {
            if (!gesture || disposed || state.dead) return false
            discardPopup()
            val transport = result.obj as? WebView.WebViewTransport ?: return false
            val temp = WebView(context)
            temp.settings.allowFileAccess = false
            temp.settings.allowContentAccess = false
            temp.webViewClient =
                object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        view: WebView,
                        request: WebResourceRequest,
                    ): Boolean {
                        val url = request.url.toString()
                        post {
                            if (popup === temp) {
                                discardPopup()
                                if (BiliLinks.page(url)) navigate(url) else state.report("已阻止站外窗口")
                            }
                        }
                        return true
                    }

                    override fun shouldInterceptRequest(
                        view: WebView,
                        request: WebResourceRequest,
                    ) =
                        WebResourceResponse(
                            "text/plain",
                            "UTF-8",
                            ByteArrayInputStream(ByteArray(0)),
                        )

                    override fun onRenderProcessGone(
                        view: WebView,
                        detail: RenderProcessGoneDetail,
                    ): Boolean {
                        if (popup === temp) discardPopup()
                        return true
                    }
                }
            popup = temp
            transport.webView = temp
            result.sendToTarget()
            postDelayed(dismissPopup, 4000)
            return true
        }
    }

    fun exitFull(): Boolean {
        val view = custom ?: return false
        custom = null
        removeView(view)
        val cb = customCallback
        customCallback = null
        state.fullscreen = false
        if (!state.dead) cb?.onCustomViewHidden()
        if (!disposed && !state.dead) browser.requestFocus()
        return true
    }

    fun goBack(): Boolean {
        if (exitFull()) return true
        if (!state.dead && !disposed && browser.canGoBack()) {
            state.error = ""
            browser.goBack()
            return true
        }
        return false
    }

    fun pageScroll(dy: Int) {
        if (!disposed && !state.dead && custom == null) browser.scrollBy(0, dy)
    }

    fun zoom(closer: Boolean) {
        if (!disposed && !state.dead && custom == null) {
            if (closer) browser.zoomIn() else browser.zoomOut()
        }
    }

    fun focusPage() {
        (custom ?: browser).requestFocus()
        if (state.pointer) point(0f, 0f) else cursor.visibility = INVISIBLE
    }

    fun point(dx: Float, dy: Float) {
        if (width == 0 || height == 0 || disposed || state.dead) return
        val r = cursor.edge / 2f
        val x = cursor.x + r + dx
        val y = cursor.y + r + dy
        if (y > height || y < 0) pageScroll((dy * 3).roundToInt())
        cursor.x = x.coerceIn(2f, width.toFloat().coerceAtLeast(4f) - 2f) - r
        cursor.y = y.coerceIn(2f, height.toFloat().coerceAtLeast(4f) - 2f) - r
        cursor.visibility = VISIBLE
        removeCallbacks(hide)
        postDelayed(hide, 2800)
        // Hover makes the website's own video controls accessible on a D-pad.
        val now = SystemClock.uptimeMillis()
        val event =
            MotionEvent.obtain(
                now,
                now,
                MotionEvent.ACTION_HOVER_MOVE,
                cursor.x + r,
                cursor.y + r,
                0,
            )
        event.source = android.view.InputDevice.SOURCE_MOUSE
        try {
            (custom ?: browser).dispatchGenericMotionEvent(event)
        } finally {
            event.recycle()
        }
    }

    fun tap() {
        if (disposed || state.dead) return
        point(0f, 0f)
        val target = custom ?: browser
        val now = SystemClock.uptimeMillis()
        for (action in intArrayOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            val e =
                MotionEvent.obtain(
                    now,
                    now + if (action == MotionEvent.ACTION_DOWN) 0 else 24,
                    action,
                    cursor.x + cursor.edge / 2f,
                    cursor.y + cursor.edge / 2f,
                    0,
                )
            e.source = android.view.InputDevice.SOURCE_TOUCHSCREEN
            try {
                target.dispatchTouchEvent(e)
            } finally {
                e.recycle()
            }
        }
    }

    fun play() {
        if (disposed || state.dead) return
        val view = custom ?: browser
        view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_SPACE))
        view.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_SPACE))
    }

    fun releaseKey() {
        held = 0
        removeCallbacks(openTools)
    }

    fun remote(event: KeyEvent): Boolean {
        if (disposed || state.dead) return false
        val key = event.keyCode
        val down = event.action == KeyEvent.ACTION_DOWN
        if (key == held && !down) {
            releaseKey()
            if (!longPressed && !state.tools) {
                if (state.pointer) tap()
                else {
                    val target = custom ?: browser
                    target.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, key))
                    target.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, key))
                }
            }
            return true
        }
        if (state.tools || state.error.isNotBlank()) return false
        when (key) {
            KeyEvent.KEYCODE_MENU,
            KeyEvent.KEYCODE_INFO -> if (down && event.repeatCount == 0) state.tools = true
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> if (down && event.repeatCount == 0) play()
            KeyEvent.KEYCODE_PAGE_DOWN,
            KeyEvent.KEYCODE_PAGE_UP ->
                if (down)
                    pageScroll(
                        (height * .78f).toInt() * if (key == KeyEvent.KEYCODE_PAGE_DOWN) 1 else -1
                    )
            KeyEvent.KEYCODE_ENTER,
            KeyEvent.KEYCODE_DPAD_CENTER,
            KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                if (browser.onCheckIsTextEditor() && !state.pointer) return false
                if (down && event.repeatCount == 0) {
                    held = key
                    longPressed = false
                    postDelayed(openTools, 620)
                }
            }
            KeyEvent.KEYCODE_DPAD_DOWN,
            KeyEvent.KEYCODE_DPAD_UP,
            KeyEvent.KEYCODE_DPAD_LEFT,
            KeyEvent.KEYCODE_DPAD_RIGHT -> {
                if (!state.pointer) return false
                if (down) {
                    val speed =
                        pointerScale *
                            when (event.repeatCount) {
                                0 -> 7
                                in 1..4 -> 13
                                else -> 24
                            }
                    point(
                        when (key) {
                            KeyEvent.KEYCODE_DPAD_LEFT -> -speed
                            KeyEvent.KEYCODE_DPAD_RIGHT -> speed
                            else -> 0f
                        },
                        when (key) {
                            KeyEvent.KEYCODE_DPAD_UP -> -speed
                            KeyEvent.KEYCODE_DPAD_DOWN -> speed
                            else -> 0f
                        },
                    )
                }
            }
            else -> return false
        }
        return true
    }

    private class Pointer(context: Context) : View(context) {
        var edge = (24 * resources.displayMetrics.density).roundToInt()
            private set

        fun resize(scale: Float) {
            val next = (24 * scale).roundToInt().coerceAtLeast(1)
            if (edge == next) return
            edge = next
            layoutParams = LayoutParams(edge, edge)
            invalidate()
        }

        private val paint = Paint(Paint.ANTI_ALIAS_FLAG)

        override fun onDraw(canvas: Canvas) {
            val r = edge * .5f
            paint.style = Paint.Style.STROKE
            paint.color = Color.BLACK
            paint.strokeWidth = r * .28f
            canvas.drawCircle(r, r, r * .65f, paint)
            paint.color = Color.WHITE
            paint.strokeWidth = r * .16f
            canvas.drawCircle(r, r, r * .65f, paint)
            paint.style = Paint.Style.FILL
            paint.color = Color.BLACK
            canvas.drawCircle(r, r, r * .24f, paint)
            paint.color = Color.rgb(116, 244, 223)
            canvas.drawCircle(r, r, r * .16f, paint)
        }
    }
}
