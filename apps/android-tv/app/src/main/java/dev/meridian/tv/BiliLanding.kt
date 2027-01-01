package dev.meridian.tv

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Icon
import androidx.tv.material3.Text
import kotlin.math.min

internal val Pink = Color(0xffffabc6)

@Composable
internal fun WebSearch(open: (String) -> Unit, initial: Boolean = false) {
    var term by remember { mutableStateOf("") }
    var invalid by remember { mutableStateOf(false) }
    fun send() {
        val url = BiliLinks.resolve(term)
        if (url == null) invalid = true else open(url)
    }
    Column {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Entry(
                term,
                "关键词、BV 号或视频链接",
                Modifier.weight(1f),
                initial = initial,
                submit = { send() },
            ) {
                term = it
                invalid = false
            }
            Action("打开") { send() }
        }
        if (invalid) Label("请输入搜索词或有效的哔哩哔哩视频地址", Amber)
    }
}

@Composable
internal fun BiliLanding(
    desktop: Boolean,
    phone: Boolean,
    open: (String) -> Unit,
    mode: () -> Unit,
    remote: () -> Unit,
    erase: () -> Unit,
    leave: () -> Unit,
    search: () -> Unit,
    first: FocusRequester,
) {
    BoxWithConstraints(Modifier.fillMaxSize().background(Ink)) {
        val side = (maxWidth * .043f).coerceIn(36.dp, 56.dp)
        val inset = (maxHeight * .041f).coerceIn(18.dp, 32.dp)
        val spacing = (maxHeight * .035f).coerceIn(14.dp, 26.dp)
        val tileHeight = (maxHeight * .185f).coerceIn(80.dp, 132.dp)
        val heroHeight =
            (maxHeight - inset * 2 - 76.dp - spacing * 2 - tileHeight).coerceAtLeast(218.dp)
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
            // The illustration is measured against the header + introductory
            // content. It never extends behind the shortcut buttons.
            Box(Modifier.fillMaxWidth()) {
                OrbitTv(Modifier.matchParentSize())
                Column(Modifier.fillMaxWidth().padding(start = side, end = side, top = inset)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Brand()
                        Spacer(Modifier.weight(1f))
                        Action(
                            if (desktop) "桌面版" else "移动版",
                            icon = Icons.Default.Settings,
                            onClick = mode,
                        )
                        Spacer(Modifier.width(12.dp))
                        Action("返回 Meridian", onClick = leave)
                    }
                    Column(
                        Modifier.fillMaxWidth(.535f)
                            .heightIn(min = heroHeight)
                            .padding(top = 8.dp, bottom = 8.dp),
                        verticalArrangement =
                            Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            Text(
                                "哔哩哔哩",
                                color = White,
                                fontWeight = FontWeight.Bold,
                                fontSize = 45.sp,
                            )
                            Text(
                                "网页版",
                                color = Pink,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier =
                                    Modifier.clip(pill)
                                        .background(Pink.copy(.15f))
                                        .padding(10.dp, 4.dp),
                            )
                        }
                        Text("登录 B 站，按账号权益观看视频。", color = White.copy(.82f), fontSize = 15.sp)
                        Row(
                            Modifier.horizontalScroll(rememberScrollState())
                                .padding(horizontal = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Action(
                                "进入 B 站",
                                Modifier.focusRequester(first),
                                icon = Icons.Default.PlayArrow,
                                emphasis = true,
                            ) {
                                open(BiliLinks.HOME)
                            }
                            Action("网页登录", icon = Icons.Default.Person) { open(BiliLinks.LOGIN) }
                            Action(
                                if (phone) "遥控已开" else "手机遥控",
                                selected = phone,
                                icon = Icons.Default.Phone,
                                onClick = remote,
                            )
                        }
                        Action(
                            "搜索视频、输入 BV 号或粘贴链接",
                            Modifier.fillMaxWidth(),
                            icon = Icons.Default.Search,
                            onClick = search,
                        )
                    }
                }
            }
            Row(
                Modifier.fillMaxWidth()
                    .padding(start = side, end = side, top = spacing)
                    .height(tileHeight),
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Quick("热门视频", Icons.Default.Star, Pink) { open(BiliLinks.POPULAR) }
                Quick("番剧", Icons.Default.PlayArrow, Color(0xffaba4ff)) { open(BiliLinks.ANIME) }
                Quick("稍后再看", Icons.AutoMirrored.Filled.List, Color(0xff84d5e6)) {
                    open(BiliLinks.LATER)
                }
                Quick("历史记录", Icons.Default.DateRange, Amber) { open(BiliLinks.HISTORY) }
            }
            Row(
                Modifier.fillMaxWidth()
                    .padding(start = side, end = side, top = spacing, bottom = inset),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("方向键移动光标，按确认键点击，长按打开工具栏。", Modifier.weight(1f), fontSize = small, color = Mist)
                Action("清除网页数据", onClick = erase)
            }
        }
    }
}

@Composable
private fun RowScope.Quick(label: String, icon: ImageVector, tint: Color, launch: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val shade =
        remember(tint) {
            Brush.linearGradient(listOf(lerp(Ink, tint, .40f), lerp(Ink, tint, .13f)))
        }
    val shape = RoundedCornerShape(16.dp)
    Box(
        Modifier.weight(1f)
            .fillMaxHeight()
            .onFocusChanged { focused = it.isFocused }
            .lift(focused)
            .clip(shape)
            .background(shade)
            .border(if (focused) 2.5.dp else .7.dp, if (focused) White else White.copy(.13f), shape)
            .clickable(role = Role.Button, onClick = launch)
            .padding(start = 18.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        Text(label, color = White, fontWeight = FontWeight.SemiBold, fontSize = 17.sp, maxLines = 1)
        Icon(
            icon,
            null,
            Modifier.align(Alignment.CenterEnd).size(64.dp).graphicsLayer {
                translationX = -size.width * .12f
                translationY = size.height * .03f
                rotationZ = -12f
            },
            tint = tint.copy(.63f),
        )
    }
}

// An original orbital illustration, rendered once per layout, no WebView or bitmap needed.
@Composable
private fun OrbitTv(modifier: Modifier) {
    Box(
        modifier.drawWithCache {
            val w = size.width
            val h = size.height
            val r = min(w * .099f, h * .246f)
            val c = Offset(w * .756f, h * .555f)
            val nebula =
                Brush.radialGradient(
                    listOf(
                        Color(0xff9a547f),
                        Color(0xff443864),
                        Color(0xff202847),
                        Color.Transparent,
                    ),
                    c,
                    r * 2.65f,
                )
            val casing =
                Brush.linearGradient(
                    listOf(Color(0xffffdfdc), Pink, Color(0xff8753ad)),
                    c - Offset(r, r),
                    c + Offset(r, r),
                )
            val screen =
                Brush.linearGradient(
                    listOf(Color(0xff513763), Color(0xff211f44)),
                    c - Offset(r, r),
                    c + Offset(r, r),
                )
            val fog = Brush.verticalGradient(.80f to Color.Transparent, 1f to Ink)
            val stars =
                (1..56).map {
                    Offset(
                        w * (.42f + ((it * 53) % 101) * .0056f),
                        h * (.06f + ((it * 59) % 97) * .009f),
                    )
                }
            val ringSize = Size(4.55f * r, 1.23f * r)
            val ringOrigin = c - Offset(ringSize.width / 2, ringSize.height / 2)
            val inset = CornerRadius(.22f * r)
            onDrawBehind {
                drawRect(nebula)
                stars.forEachIndexed { i, p ->
                    drawCircle(
                        White.copy(if (i % 4 == 0) .72f else .30f),
                        r * if (i % 5 == 0) .012f else .007f,
                        p,
                    )
                }
                rotate(-19f, c) {
                    drawOval(Pink.copy(.48f), ringOrigin, ringSize, style = Stroke(1.dp.toPx()))
                    drawCircle(White, r * .042f, c - Offset(r * 1.97f, r * .31f))
                }
                rotate(8f, c) {
                    listOf(-1f, 1f).forEach {
                        drawLine(
                            Pink,
                            c + Offset(it * r * .11f, -r * .42f),
                            c + Offset(it * r * .45f, -r * .95f),
                            r * .09f,
                            StrokeCap.Round,
                        )
                        drawCircle(White, .075f * r, c + Offset(it * r * .45f, -r * .95f))
                    }
                    drawRoundRect(
                        Color(0xff382658),
                        c - Offset(r * .84f, r * .52f),
                        Size(1.75f * r, 1.31f * r),
                        inset,
                    )
                    drawRoundRect(
                        casing,
                        c - Offset(r * .88f, r * .61f),
                        Size(1.76f * r, 1.29f * r),
                        inset,
                    )
                    drawRoundRect(
                        screen,
                        c - Offset(r * .75f, r * .47f),
                        Size(1.50f * r, 1.0f * r),
                        CornerRadius(.14f * r),
                    )
                    for (sign in listOf(-1, 1)) drawLine(
                        White,
                        c + Offset(sign * r * .37f, -r * .12f),
                        c + Offset(sign * r * .22f, -r * .055f),
                        .075f * r,
                        StrokeCap.Round,
                    )
                    drawArc(
                        Pink,
                        5f,
                        170f,
                        false,
                        c - Offset(r * .145f, r * .06f),
                        Size(.29f * r, .26f * r),
                        style = Stroke(.05f * r, cap = StrokeCap.Round),
                    )
                }
                rotate(-19f, c) {
                    drawArc(
                        White.copy(.79f),
                        0f,
                        180f,
                        false,
                        ringOrigin,
                        ringSize,
                        style = Stroke(1.3.dp.toPx()),
                    )
                    drawCircle(Pink, .06f * r, c + Offset(r * 1.63f, r * .43f))
                }
                drawRect(fog)
            }
        }
    )
}
