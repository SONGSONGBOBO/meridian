package dev.meridian.tv

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.tv.material3.MaterialTheme

// Layout in TV viewing-distance units. A 1080p window can report 160, 240 or
// 320 dpi depending on the manufacturer. Size the chrome to the actual window,
// leave Android resources, video surfaces and the WebView's CSS density alone.
internal fun tvScale(widthPx: Int, heightPx: Int): Float {
    if (widthPx <= 0 || heightPx <= 0) return 1f
    val byWidth = widthPx / 960f
    val byHeight = heightPx / 540f
    // Wider windows have room for more cards. Bound the reduction when a
    // keyboard temporarily takes up part of the screen.
    return byHeight.coerceIn(widthPx / 1120f, byWidth)
}

@Composable
internal fun TvTheme(content: @Composable () -> Unit) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val system = LocalDensity.current
        val scale =
            if (constraints.hasBoundedWidth && constraints.hasBoundedHeight)
                tvScale(constraints.maxWidth, constraints.maxHeight)
            else system.density
        val density = remember(scale, system.fontScale) { Density(scale, system.fontScale) }
        CompositionLocalProvider(LocalDensity provides density) { MaterialTheme(content = content) }
    }
}
