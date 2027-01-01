package dev.meridian.tv

import android.graphics.drawable.BitmapDrawable
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Icon
import androidx.tv.material3.Text
import coil.ImageLoader
import coil.compose.AsyncImage
import coil.request.ImageRequest
import java.util.Locale
import kotlinx.coroutines.delay

internal val Ink = Color(0xff08090c)
internal val Panel = Color(0xff202126)
internal val White = Color(0xfffafafc)
internal val Mist = Color(0xffbfc1c9)
internal val Mint = Color(0xffa2dbff)
internal val Amber = Color(0xffffcf92)
internal val tileShape = RoundedCornerShape(12.dp)
internal val pill = RoundedCornerShape(50)
internal val small = 13.sp

internal fun clockText(ms: Long): String {
    val sec = ms.coerceAtLeast(0) / 1000
    return if (sec >= 3600) "%d:%02d:%02d".format(Locale.ROOT, sec / 3600, sec / 60 % 60, sec % 60)
    else "%d:%02d".format(Locale.ROOT, sec / 60, sec % 60)
}

internal fun Media.displayTitle(): String =
    if (playable && title.endsWith(".$format", true)) title.substringBeforeLast('.') else title

internal fun Media.sizeLabel(): String? =
    when {
        bytes >= 1073741824 -> "%.1f GB".format(Locale.ROOT, bytes / 1073741824.0)
        bytes > 0 -> "%.1f MB".format(Locale.ROOT, bytes / 1048576.0)
        else -> null
    }

@Composable
internal fun Label(text: String, color: Color = Mist, modifier: Modifier = Modifier) {
    Text(text, modifier, color, fontSize = small, maxLines = 1, overflow = TextOverflow.Ellipsis)
}

// Animate only a composited layer so horizontal navigation doesn't lay out the
// adjacent controls a second time. Keep focus state visible without animation.
@Composable
internal fun Modifier.lift(focused: Boolean, peak: Float = 1.055f): Modifier {
    val scale =
        animateFloatAsState(
            if (focused) peak else 1f,
            tween(if (focused) 150 else 115),
            label = "Focus lift",
        )
    return graphicsLayer {
        scaleX = scale.value
        scaleY = scale.value
    }
}

@Composable
internal fun Action(
    label: String,
    modifier: Modifier = Modifier,
    initial: Boolean = false,
    selected: Boolean = false,
    icon: ImageVector? = null,
    emphasis: Boolean = false,
    onClick: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    val requester = remember { FocusRequester() }
    if (initial)
        LaunchedEffect(requester) {
            withFrameNanos {}
            requester.requestFocus()
        }
    val foreground = if (focused) Ink else if (selected && !emphasis) Mint else White
    val fill =
        when {
            focused -> White
            emphasis -> Color(0xffefeff4).copy(.23f)
            selected -> Mint.copy(.16f)
            else -> White.copy(.115f)
        }
    Row(
        modifier
            .focusRequester(requester)
            .onFocusChanged { focused = it.isFocused }
            .lift(focused, if (emphasis) 1.065f else 1.026f)
            .clip(pill)
            .background(fill)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = if (emphasis) 43.dp else 38.dp)
            .padding(horizontal = if (emphasis) 22.dp else 15.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
    ) {
        if (icon != null)
            Icon(icon, null, Modifier.size(if (emphasis) 22.dp else 17.dp), tint = foreground)
        Text(
            label,
            color = foreground,
            fontSize = if (emphasis) 16.sp else 14.sp,
            fontWeight = if (emphasis) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun RoundAction(
    label: String,
    icon: ImageVector,
    active: Boolean = false,
    onClick: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    Box(
        Modifier.onFocusChanged { focused = it.isFocused }
            .lift(focused, 1.09f)
            .size(42.dp)
            .clip(pill)
            .background(
                if (focused) White
                else if (active) White.copy(.31f) else Color(0xff54565e).copy(.58f)
            )
            .border(.7.dp, White.copy(.17f), pill)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, label, Modifier.size(21.dp), tint = if (focused) Ink else White)
    }
}

@Composable
internal fun Brand(large: Boolean = false) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        OrbitMark(if (large) 40 else 26)
        Text(
            "Meridian",
            color = White,
            fontSize = if (large) 24.sp else 17.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = (-.5).sp,
        )
    }
}

@Composable
internal fun OrbitMark(edge: Int) {
    Canvas(Modifier.size(edge.dp)) {
        drawCircle(Mist.copy(.52f), size.width * .326f, style = Stroke(size.width * .04f))
        rotate(-32f) {
            drawOval(
                White,
                Offset(size.width * .04f, size.height * .33f),
                androidx.compose.ui.geometry.Size(size.width * .92f, size.height * .34f),
                style = Stroke(size.width * .055f),
            )
        }
        drawCircle(White, size.width * .112f)
    }
}

@Composable
internal fun Artwork(
    item: Media,
    server: Server,
    loader: ImageLoader,
    large: Boolean = false,
    placeholder: Int = 0,
) {
    if (!item.playable && item.kind != "image") {
        MissingArt(placeholder, Modifier.fillMaxSize())
        return
    }
    val context = LocalContext.current
    if (large) {
        // Only commit a finished request. While travelling across a shelf, leave
        // the previous image in place. Never draw the generic backdrop between
        // two successful loads. Cancel old requests when the selection changes.
        val frame by
            produceState<ImageBitmap?>(null, loader, item.path, item.version, item.poster) {
                delay(100)
                suspend fun fetch(source: Media): ImageBitmap? {
                    val request =
                        ImageRequest.Builder(context)
                            .data(server.art(source, large = true))
                            .size(1280, 720)
                            .build()
                    val result = loader.execute(request)
                    return (result.drawable as? BitmapDrawable)?.bitmap?.asImageBitmap()
                }
                value =
                    fetch(item)
                        ?: if (item.poster != null) fetch(item.copy(poster = null)) else null
            }
        Crossfade(
            targetState = frame,
            modifier = Modifier.fillMaxSize(),
            animationSpec = tween(240),
            label = "Featured artwork",
        ) { image ->
            if (image != null)
                Image(image, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
            else Fjords(Modifier.fillMaxSize())
        }
        return
    }
    var localFallback by remember(item.path, item.version) { mutableStateOf(false) }
    val source = if (localFallback) item.copy(poster = null) else item
    val url = remember(server, source.path, source.version, source.poster) { server.art(source) }
    val request =
        remember(url) {
            ImageRequest.Builder(context).data(url).size(426, 240).crossfade(120).build()
        }
    // A quickly traversed card never enters Coil or occupies a server slot.
    var ready by remember(url) { mutableStateOf(false) }
    var loaded by remember(url) { mutableStateOf(false) }
    LaunchedEffect(url) {
        delay(55L)
        ready = true
    }
    if (!loaded) MissingArt(placeholder, Modifier.fillMaxSize())
    if (ready)
        AsyncImage(
            request,
            null,
            loader,
            Modifier.fillMaxSize(),
            contentScale = ContentScale.Crop,
            onSuccess = { loaded = true },
            onError = { if (item.poster != null) localFallback = true },
        )
}

@Composable
internal fun Poster(
    item: Media,
    server: Server,
    loader: ImageLoader,
    record: Record?,
    modifier: Modifier,
    slot: Int,
    initial: Boolean,
    onFocus: () -> Unit,
    click: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    val scale = animateFloatAsState(if (focused) 1.06f else 1f, tween(150), label = "poster")
    val requester = remember { FocusRequester() }
    if (initial)
        LaunchedEffect(Unit) {
            withFrameNanos {}
            requester.requestFocus()
        }
    Column(
        modifier
            .focusRequester(requester)
            .onFocusChanged {
                focused = it.isFocused
                if (focused) onFocus()
            }
            .clickable(role = Role.Button, onClick = click),
        verticalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        Box(
            Modifier.fillMaxWidth()
                .aspectRatio(16f / 9f)
                .graphicsLayer {
                    scaleX = scale.value
                    scaleY = scale.value
                    shadowElevation = if (focused) 14.dp.toPx() else 0f
                    shape = tileShape
                }
                .clip(tileShape)
                .background(Panel)
                .then(if (focused) Modifier.border(2.dp, White, tileShape) else Modifier)
        ) {
            if (item.folder || !item.playable && item.kind != "image") {
                Canvas(Modifier.align(Alignment.Center).size(42.dp)) {
                    val w = size.width
                    val h = size.height
                    val path =
                        Path().apply {
                            moveTo(0f, .2f * h)
                            lineTo(.38f * w, .2f * h)
                            lineTo(.5f * w, .32f * h)
                            lineTo(w, .32f * h)
                            lineTo(w, .86f * h)
                            lineTo(0f, .86f * h)
                            close()
                        }
                    if (item.folder)
                        drawPath(path, Mint, style = Stroke(2.dp.toPx(), join = StrokeJoin.Round))
                    else drawRect(Mist.copy(.45f), style = Stroke(2.dp.toPx()))
                }
                if (!item.folder) Label(item.format, White, Modifier.align(Alignment.Center))
            } else {
                Artwork(item, server, loader, placeholder = slot)
            }
            val validRecord = record?.takeIf { it.item.version == item.version }
            val duration = validRecord?.item?.duration?.takeIf { it > 0 } ?: item.duration
            if (duration > 0) {
                val pos = resumePoint(validRecord, item)
                Box(
                    Modifier.align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .fillMaxHeight(.46f)
                        .background(
                            Brush.verticalGradient(
                                listOf(Color.Transparent, Color.Black.copy(.64f))
                            )
                        )
                )
                Text(
                    clockText(duration),
                    Modifier.align(Alignment.BottomEnd)
                        .padding(end = 10.dp, bottom = if (pos > 0) 13.dp else 7.dp),
                    fontWeight = FontWeight.SemiBold,
                    color = White,
                    fontSize = 11.sp,
                )
                if (pos > 0)
                    ProgressLine(
                        pos,
                        duration,
                        Modifier.align(Alignment.BottomCenter).padding(9.dp),
                    )
            }
            if (record?.favorite == true)
                Box(
                    Modifier.align(Alignment.TopEnd)
                        .padding(8.dp)
                        .size(23.dp)
                        .clip(pill)
                        .background(Color.Black.copy(.5f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Default.Favorite, "已收藏", Modifier.size(14.dp), tint = White)
                }
        }
        Text(
            item.displayTitle(),
            color = if (focused) White else Color(0xffd2d2d7),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
        )
    }
}

@Composable
internal fun ProgressLine(position: Long, duration: Long, modifier: Modifier) {
    if (duration <= 0) return
    Box(modifier.fillMaxWidth().height(3.dp).clip(pill).background(White.copy(.32f))) {
        Box(
            Modifier.fillMaxHeight()
                .fillMaxWidth((position.toFloat() / duration).coerceIn(0f, 1f))
                .background(White)
        )
    }
}
