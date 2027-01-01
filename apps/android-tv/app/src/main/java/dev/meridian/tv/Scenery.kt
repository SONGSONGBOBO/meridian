package dev.meridian.tv

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.annotation.DrawableRes
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private val LocalSheet = compositionLocalOf<ImageBitmap?> { null }
private val LocalFjords = compositionLocalOf<ImageBitmap?> { null }

// One off-main decode for the whole gallery. Don't hold the gallery in the
// player, or decode a bitmap separately per card. WebP is stored at nodpi.
@Composable
private fun rememberScenery(@DrawableRes id: Int): ImageBitmap? {
    val resources = LocalContext.current.applicationContext.resources
    val image by
        produceState<ImageBitmap?>(null, id) {
            value =
                withContext(Dispatchers.IO) {
                    BitmapFactory.decodeResource(
                            resources,
                            id,
                            BitmapFactory.Options().apply {
                                inPreferredConfig = Bitmap.Config.RGB_565
                                inScaled = false
                            },
                        )
                        ?.asImageBitmap()
                }
        }
    return image
}

@Composable
internal fun GalleryScenery(needBackdrop: Boolean, content: @Composable () -> Unit) {
    val art = if (needBackdrop) rememberScenery(R.drawable.fjords) else null
    CompositionLocalProvider(
        LocalSheet provides rememberScenery(R.drawable.scenes),
        LocalFjords provides art,
        content = content,
    )
}

@Composable
internal fun WithBackdrop(content: @Composable () -> Unit) {
    CompositionLocalProvider(
        LocalFjords provides rememberScenery(R.drawable.fjords),
        content = content,
    )
}

@Composable
internal fun Fjords(modifier: Modifier) {
    CropScene(LocalFjords.current, modifier, 1, 0)
}

@Composable
// Rotate the nine generic backgrounds in shelf order, even for similar filenames.
internal fun MissingArt(slot: Int, modifier: Modifier) {
    CropScene(LocalSheet.current, modifier, 3, slot % 9)
}

@Composable
private fun CropScene(bitmap: ImageBitmap?, modifier: Modifier, columns: Int, slot: Int) {
    if (bitmap == null) {
        Box(modifier.background(Brush.linearGradient(listOf(Color(0xff26364b), Ink))))
        return
    }
    Canvas(modifier) {
        val col = slot % columns
        val row = slot / columns
        val x = (bitmap.width * col / columns) + 2
        val y = (bitmap.height * row / columns) + 2
        val cellW = bitmap.width / columns - 4
        val cellH = bitmap.height / columns - 4
        if (size.width <= 0f || size.height <= 0f) return@Canvas
        val scale = maxOf(size.width / cellW, size.height / cellH)
        val width = (size.width / scale).roundToInt().coerceIn(1, cellW)
        val height = (size.height / scale).roundToInt().coerceIn(1, cellH)
        drawImage(
            bitmap,
            srcOffset = IntOffset(x + (cellW - width) / 2, y + (cellH - height) / 2),
            srcSize = IntSize(width, height),
            dstSize = IntSize(size.width.roundToInt(), size.height.roundToInt()),
        )
    }
}
