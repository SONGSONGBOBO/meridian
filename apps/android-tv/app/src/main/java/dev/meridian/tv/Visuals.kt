package dev.meridian.tv

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import coil.ImageLoader
import coil.compose.AsyncImage
import coil.request.ImageRequest
import java.util.Locale
import kotlinx.coroutines.delay

internal val Ink = Color(0xff091522)
internal val Panel = Color(0xff162838)
internal val White = Color(0xfff6f6eb)
internal val Mist = Color(0xffadbdca)
internal val Mint = Color(0xff85dfcb)
internal val Amber = Color(0xffffcd9c)
internal val tileShape = RoundedCornerShape(9.dp)
internal val small = 13.sp

internal fun clockText(ms: Long): String {
    val sec = ms.coerceAtLeast(0) / 1000
    return if (sec >= 3600) "%d:%02d:%02d".format(Locale.ROOT, sec / 3600, sec / 60 % 60, sec % 60)
    else "%d:%02d".format(Locale.ROOT, sec / 60, sec % 60)
}

internal fun Media.caption() =
    listOfNotNull(
            format.takeIf { !folder && it.isNotBlank() },
            if (duration > 0) clockText(duration) else null,
            if (bytes >= 1073741824) "%.1f GB".format(Locale.ROOT, bytes / 1073741824.0)
            else if (bytes > 0) "%.1f MB".format(Locale.ROOT, bytes / 1048576.0) else null,
            author.takeIf { it.isNotBlank() },
        )
        .joinToString("   ·   ")

@Composable
internal fun Label(text: String, color: Color = Mist, modifier: Modifier = Modifier) {
    Text(text, modifier, color, fontSize = small, maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@Composable
internal fun Action(
    label: String,
    modifier: Modifier = Modifier,
    initial: Boolean = false,
    selected: Boolean = false,
    onClick: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    val requester = remember { FocusRequester() }
    if (initial)
        LaunchedEffect(Unit) {
            withFrameNanos {}
            requester.requestFocus()
        }
    Box(
        modifier
            .focusRequester(requester)
            .onFocusChanged { focused = it.isFocused }
            .clip(tileShape)
            .background(if (focused) White else if (selected) Mint.copy(.15f) else Panel)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 38.dp)
            .padding(horizontal = 15.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label,
            color = if (focused) Ink else if (selected) Mint else White,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun Brand(large: Boolean = false) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Canvas(Modifier.size(if (large) 42.dp else 26.dp)) {
            drawCircle(Mist.copy(.52f), size.width * .326f, style = Stroke(size.width * .04f))
            rotate(-32f) {
                drawOval(
                    White,
                    Offset(size.width * .04f, size.height * .33f),
                    androidx.compose.ui.geometry.Size(size.width * .92f, size.height * .34f),
                    style = Stroke(size.width * .055f),
                )
            }
            drawCircle(Mint, size.width * .112f)
        }
        Text(
            "Meridian",
            color = White,
            fontSize = if (large) 25.sp else 16.sp,
            fontWeight = FontWeight.SemiBold,
            letterSpacing = (-.5).sp,
        )
    }
}

// Draw once per size. The contour lines echo Meridian's tilted orbit without
// decoding a large splash bitmap on a 4K device.
@Composable
internal fun Horizon(modifier: Modifier, seed: Int = 0) {
    Box(
        modifier.drawWithCache {
            val w = size.width
            val h = size.height
            val variant = (seed xor (seed ushr 12)) and 7
            val colors =
                when (variant) {
                    3 -> listOf(Color(0xff19273d), Color(0xff4b85a4), Color(0xfff4b89f))
                    4 -> listOf(Color(0xff241531), Color(0xff9f4a63), Color(0xffe8a284))
                    5 -> listOf(Color(0xff152843), Color(0xff305477), Color(0xff98d1ea))
                    6 -> listOf(Color(0xff191c37), Color(0xff43477f), Color(0xffda9dae))
                    7 -> listOf(Color(0xff103440), Color(0xff388b89), Color(0xffecdca7))
                    1 -> listOf(Color(0xff243558), Color(0xff865d6c), Color(0xfff4bc8a))
                    2 -> listOf(Color(0xff17223e), Color(0xff535e9b), Color(0xffd7a8be))
                    else -> listOf(Color(0xff0e2337), Color(0xff21606a), Color(0xff8acad0))
                }
            val sky = Brush.verticalGradient(colors, endY = h * .73f)
            val moon =
                Offset(
                    w * (if (w > 2.15f * h || seed == 0) .735f else .28f + variant * .058f),
                    h * (.32f + .025f * (variant % 5)),
                )
            val radius = minOf(w, h) * .165f
            val glow =
                Brush.radialGradient(
                    listOf(Amber.copy(.24f), Color.Transparent),
                    moon,
                    radius * 2.5f,
                )
            val ridges =
                (0..3).map { band ->
                    Path().apply {
                        moveTo(0f, h)
                        for (i in 0..55) {
                            val x = i / 55f
                            val y =
                                .60 +
                                    .095 * band +
                                    .09 * kotlin.math.sin(8.0 * x + band * 2 + seed % 5) +
                                    .025 * kotlin.math.cos(i * 1.18 + band * 5) +
                                    .012 * kotlin.math.sin(i * 11.2)
                            lineTo(x * w, (y * h).toFloat())
                        }
                        lineTo(w, h)
                        close()
                    }
                }
            onDrawBehind {
                drawRect(sky)
                drawRect(glow)
                for (i in 1..24) {
                    drawCircle(
                        White.copy(.42f),
                        if (i % 3 == 0) 1.1.dp.toPx() else .6.dp.toPx(),
                        Offset(w * ((i * 73 % 109) / 109f), h * ((i * 29 % 53) / 114f)),
                    )
                }
                drawCircle(if (variant in 1..3) White else Color(0xffffe0ad), radius, moon)
                if (variant == 1 || variant == 6) {
                    drawCircle(
                        colors.first(),
                        radius * .9f,
                        moon - Offset(radius * .3f, radius * .2f),
                    )
                }
                if (variant % 3 == 0)
                    rotate(-21f, moon) {
                        drawOval(
                            White.copy(.55f),
                            moon - Offset(radius * 2.6f, radius * .55f),
                            androidx.compose.ui.geometry.Size(radius * 5.2f, radius * 1.1f),
                            style = Stroke(.9.dp.toPx()),
                        )
                    }
                if (variant == 2 || variant == 5 || variant == 7) {
                    drawRect(Ink.copy(.42f), Offset(0f, h * .61f))
                    for (i in 0..18) {
                        val y = h * (.62f + i * .018f)
                        val reach = radius * (.12f + (i * 13 % 23) * .021f)
                        drawLine(
                            White.copy(.44f - i * .02f),
                            Offset(moon.x - reach, y),
                            Offset(moon.x + reach, y),
                            strokeWidth = h * .005f,
                        )
                    }
                    drawPath(ridges.last(), Ink.copy(.76f))
                } else if (variant == 1 || variant == 4) {
                    for (i in 0..20) {
                        val x = i * w / 20f
                        val y = h * (.44f + (i * 19 % 29) * .012f)
                        drawRect(
                            Ink.copy(.87f),
                            Offset(x, y),
                            androidx.compose.ui.geometry.Size(w * .052f, h - y),
                        )
                        for (j in 1..4) if ((i + j) % 3 != 0)
                            drawLine(
                                Amber.copy(.5f),
                                Offset(x + w * .012f, y + h * .044f * j),
                                Offset(x + w * .026f, y + h * .044f * j),
                                h * .009f,
                            )
                    }
                } else {
                    ridges.forEachIndexed { i, p -> drawPath(p, Ink.copy(.42f + i * .19f)) }
                }
            }
        }
    )
}

@Composable
internal fun Artwork(item: Media, server: Server, loader: ImageLoader, large: Boolean = false) {
    if (!item.playable && item.kind != "image") return
    val context = LocalContext.current
    // During fast D-pad travel the large backdrop only follows a settled selection.
    var displayed by remember(server) { mutableStateOf<Media?>(if (large) null else item) }
    LaunchedEffect(item, large) {
        if (large) delay(190)
        displayed = item
    }
    val image = displayed ?: return
    var useLocal by remember(image) { mutableStateOf(false) }
    val request =
        remember(server, image, large, useLocal) {
            val source = if (useLocal) image.copy(poster = null) else image
            ImageRequest.Builder(context)
                .data(server.art(source, large))
                .size(if (large) 1280 else 426, if (large) 720 else 240)
                .crossfade(false)
                .build()
        }
    AsyncImage(
        request,
        null,
        loader,
        Modifier.fillMaxSize(),
        contentScale = ContentScale.Crop,
        onError = { if (image.poster != null) useLocal = true },
    )
}

@Composable
internal fun Poster(
    item: Media,
    server: Server,
    loader: ImageLoader,
    record: Record?,
    modifier: Modifier,
    initial: Boolean,
    onFocus: () -> Unit,
    click: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    val scale by animateFloatAsState(if (focused) 1.035f else 1f, tween(110), label = "poster")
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
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            Modifier.fillMaxWidth()
                .aspectRatio(16f / 9f)
                .graphicsLayer {
                    scaleX = scale
                    scaleY = scale
                }
                .clip(tileShape)
                .background(Panel)
                .then(if (focused) Modifier.border(2.5.dp, White, tileShape) else Modifier)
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
                Horizon(Modifier.fillMaxSize(), item.path.hashCode())
                Artwork(item, server, loader)
            }
            if (item.duration > 0 || (record?.item?.duration ?: 0L) > 0L) {
                val duration = record?.item?.duration?.takeIf { it > 0 } ?: item.duration
                Text(
                    clockText(duration),
                    modifier =
                        Modifier.align(Alignment.BottomEnd)
                            .padding(8.dp)
                            .background(Color.Black.copy(.72f), RoundedCornerShape(4.dp))
                            .padding(4.dp, 1.dp),
                    color = White,
                    fontSize = 11.sp,
                )
                val pos = resumePoint(record, item)
                if (pos > 0 && duration > 0)
                    Box(
                        Modifier.align(Alignment.BottomStart)
                            .padding(5.dp)
                            .fillMaxWidth((pos.toFloat() / duration).coerceIn(0f, 1f))
                            .height(3.dp)
                            .background(Mint)
                    )
            }
            if (record?.favorite == true) Text("★", Modifier.padding(8.dp), color = Amber)
        }
        Text(
            item.title,
            color = if (focused) White else Mist,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            fontSize = 14.sp,
            fontWeight = if (focused) FontWeight.SemiBold else FontWeight.Normal,
        )
    }
}
