package dev.meridian.tv

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.tv.material3.Text

// Some TV input methods emit CJK punctuation even for hardware keys.
// Only normalize the editable IPv4 field. Leave searches, credentials,
// discovered hosts and the network allowlist untouched.
internal fun addressInput(text: String): String =
    buildString(text.length) {
        for (c in text) append(
            when (c) {
                '。',
                '．',
                '｡' -> '.'
                '：' -> ':'
                in '０'..'９' -> '0' + (c - '０')
                else -> c
            }
        )
    }

// An IME may send a whole burst of edits before Compose draws a frame.
// Preserve its composition and selection. Each substitution is one code unit.
private val addressDisplay = VisualTransformation { raw ->
    TransformedText(AnnotatedString(addressInput(raw.text)), OffsetMapping.Identity)
}

@Composable
internal fun Entry(
    value: String,
    hint: String,
    modifier: Modifier,
    hide: Boolean = false,
    addressField: Boolean = false,
    initial: Boolean = false,
    urlField: Boolean = false,
    verticalKeys: Boolean = false,
    maxLength: Int = 256,
    lines: Int = 1,
    submit: () -> Unit,
    change: (String) -> Unit,
) {
    var focus by remember { mutableStateOf(false) }
    val requester = remember { FocusRequester() }
    val focusManager = LocalFocusManager.current
    if (initial)
        LaunchedEffect(Unit) {
            withFrameNanos {}
            requester.requestFocus()
        }
    BasicTextField(
        value,
        { change(it.take(maxLength)) },
        singleLine = lines == 1,
        maxLines = lines,
        modifier =
            modifier
                .focusRequester(requester)
                .onPreviewKeyEvent { event ->
                    if ((!addressField && !urlField && !verticalKeys) || event.type != KeyEventType.KeyDown) false
                    else
                        when (event.key) {
                            Key.DirectionDown -> focusManager.moveFocus(FocusDirection.Down)
                            Key.DirectionUp -> focusManager.moveFocus(FocusDirection.Up)
                            else -> false
                        }
                }
                .onFocusChanged { focus = it.isFocused }
                .background(Panel, tileShape)
                .border(if (focus) 2.dp else 1.dp, if (focus) Mint else Mist.copy(.28f), tileShape)
                .padding(horizontal = 15.dp, vertical = 11.dp),
        cursorBrush = SolidColor(Mint),
        textStyle = TextStyle(color = White, fontSize = 15.sp),
        keyboardOptions =
            KeyboardOptions(
                imeAction = ImeAction.Done,
                keyboardType = if (addressField || urlField) KeyboardType.Uri else KeyboardType.Text,
                autoCorrectEnabled = if (urlField) false else null,
            ),
        keyboardActions = KeyboardActions(onDone = { submit() }),
        visualTransformation =
            when {
                hide -> PasswordVisualTransformation()
                addressField -> addressDisplay
                else -> VisualTransformation.None
            },
        decorationBox = { editor ->
            Box {
                if (value.isBlank()) Label(hint)
                editor()
            }
        },
    )
}

@Composable
internal fun Connections(vm: TvModel) {
    var personalOpen by remember(vm.session) { mutableStateOf(false) }
    if (personalOpen) {
        PersonalSettings(vm.personal) { personalOpen = false }
        return
    }
    val activity = LocalContext.current
    val context = activity.applicationContext
    var scan by remember { mutableIntStateOf(0) }
    val discovered by key(scan) {
        remember(context) { nearbyHosts(context) }.collectAsStateWithLifecycle(initialValue = emptyList())
    }
    var searching by remember { mutableStateOf(true) }
    LaunchedEffect(scan) {
        searching = true
        kotlinx.coroutines.delay(5000)
        searching = false
    }
    val current = vm.session
    val initial = current == null
    val ticket = vm.ticket
    var address by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var advanced by remember { mutableStateOf(false) }
    var fromInvite by remember { mutableStateOf(false) }
    var remove by remember { mutableStateOf<String?>(null) }
    val nearby = discovered.filterNot { it.address in vm.addresses }
    fun editInput(value: String, isToken: Boolean) {
        val host = runCatching { invitationHost(value) }.getOrNull()
        fromInvite = host != null
        if (host != null) {
            address = host
            token = ""
            advanced = false
        } else if (isToken) token = value else address = value
    }
    fun connect() {
        vm.pair(addressInput(address), if (advanced) token else "")
    }

    Box(Modifier.fillMaxSize().background(Ink)) {
        if (initial) {
            Fjords(Modifier.fillMaxSize())
            Box(
                Modifier.fillMaxSize()
                    .background(
                        Brush.horizontalGradient(
                            0f to Ink,
                            .39f to Ink.copy(.47f),
                            1f to Ink.copy(.06f),
                        )
                    )
            )
        }
        Row(
            Modifier.fillMaxSize()
                .padding(
                    start = 44.dp,
                    end = 40.dp,
                    top = if (initial) 32.dp else 80.dp,
                    bottom = 30.dp,
                ),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(
                Modifier.weight(.9f).padding(end = 32.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                if (initial) Brand(true)
                Text(
                    if (ticket != null) "核对配对码" else if (initial) "连接你的媒体库" else "切换服务器",
                    fontSize = 32.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = White,
                    lineHeight = 40.sp,
                )
                Text(
                    if (ticket != null) "在电脑的「设置与系统 → 授权设备」核对这 6 位数字，批准后电视会自动连接。"
                    else "打开电脑端的网络共享，选择同一局域网中的电脑申请配对。\n电视无需共享组邀请码。",
                    fontSize = 15.sp,
                    lineHeight = 24.sp,
                    color = White.copy(.88f),
                )
                if (initial && ticket == null) {
                    BiliEntry { activity.openBili() }
                    LiveEntry(vm::openLive)
                }
                if (current != null) {
                    Label(if (vm.temporary) "本机密钥存储不可用，本次连接不保存" else "当前连接", Mint)
                    Text(current.info.label, color = White, fontSize = 18.sp, maxLines = 1)
                    Label(current.server.origin.removePrefix("http://"))
                }
            }
            Column(
                Modifier.weight(1.1f)
                    .clip(RoundedCornerShape(22.dp))
                    .background(Color(0xff15161b).copy(.82f))
                    .border(.75.dp, White.copy(.18f), RoundedCornerShape(22.dp))
                    .padding(24.dp)
            ) {
                if (vm.busy || ticket != null) {
                    if (ticket != null) {
                        Label(ticket.address, Mint)
                        Text(
                            ticket.code.chunked(3).joinToString(" "),
                            color = White,
                            fontSize = 45.sp,
                            fontWeight = FontWeight.SemiBold,
                            letterSpacing = 4.sp,
                        )
                        Label("等待电脑确认   ·   剩余 " + ticket.seconds + " 秒")
                    } else Text("正在连接…", color = White)
                    Spacer(Modifier.height(18.dp))
                    Action("取消", initial = true) { vm.cancel() }
                } else {
                    LazyColumn(verticalArrangement = Arrangement.spacedBy(9.dp)) {
                        if (vm.error.isNotEmpty())
                            item { Text(vm.error, color = Amber, fontSize = small) }
                        if (current != null && (current.info.groups || current.server.peer != null))
                            item {
                                Action("浏览共享组", Modifier.fillMaxWidth()) { vm.choose(Tab.SHARED) }
                            }
                        if (current?.info?.workspace?.isNotBlank() == true && (current.info.groups || current.server.peer != null))
                            item {
                                Action("个人同步", Modifier.fillMaxWidth(), selected = vm.personal.enabled) {
                                    personalOpen = true
                                }
                            }
                        if (
                            current != null &&
                                (vm.peers.isNotEmpty() || current.server.peer != null)
                        ) {
                            item { Label("组内服务器", Mint) }
                            item {
                                Action(
                                    "组主机   ·   " + current.home.origin.removePrefix("http://"),
                                    Modifier.fillMaxWidth(),
                                    initial = true,
                                    selected = current.server.peer == null,
                                ) {
                                    vm.switch(null)
                                }
                            }
                            items(vm.peers, key = { it.id }) { peer ->
                                Action(
                                    peer.group + "   /   " + peer.name,
                                    Modifier.fillMaxWidth(),
                                    selected = current.server.peer?.id == peer.id,
                                ) {
                                    vm.switch(peer)
                                }
                            }
                        }
                        if (vm.addresses.isNotEmpty()) {
                            item { Label("已配对", Mint) }
                            items(vm.addresses, key = { it }) { origin ->
                                Row(horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                                    Action(
                                        origin.removePrefix("http://"),
                                        Modifier.weight(1f),
                                        initial =
                                            origin == vm.addresses.first() &&
                                                vm.peers.isEmpty() &&
                                                current?.server?.peer == null,
                                    ) {
                                        vm.remember(origin)
                                    }
                                    Action("重新配对") { vm.pair(origin) }
                                    Action(if (remove == origin) "确认移除" else "移除") {
                                        if (remove == origin) {
                                            vm.forget(origin)
                                            remove = null
                                        } else remove = origin
                                    }
                                }
                            }
                        }
                        item {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Box(Modifier.weight(1f)) {
                                    Label(
                                        when {
                                            nearby.isNotEmpty() -> "选择电脑申请配对"
                                            searching -> "正在查找局域网中的电脑…"
                                            else -> "未发现新电脑，可手动输入地址"
                                        },
                                        Mint,
                                    )
                                }
                                Action("重新查找") { scan++ }
                            }
                        }
                        items(
                            nearby,
                            key = { it.address },
                        ) { nearby ->
                            Action(
                                nearby.name + "  ·  " + nearby.address.removePrefix("http://"),
                                Modifier.fillMaxWidth(),
                                initial = vm.addresses.isEmpty() && !advanced && address.isBlank() &&
                                    nearby.address == discovered.firstOrNull()?.address,
                            ) {
                                vm.pair(nearby.address)
                            }
                        }
                        if (fromInvite)
                            item { Label("已提取邀请中的电脑地址，请选择「申请配对」", Mint) }
                        item {
                            Entry(
                                address,
                                "服务器地址，例如 192.168.1.20:9001",
                                Modifier.fillMaxWidth(),
                                addressField = true,
                                submit = { connect() },
                            ) {
                                editInput(it, false)
                            }
                        }
                        if (advanced)
                            item {
                                Entry(
                                    token,
                                    "仅填设备令牌，电视配对无需令牌",
                                    Modifier.fillMaxWidth(),
                                    hide = true,
                                    initial = true,
                                    submit = { connect() },
                                ) {
                                    editInput(it, true)
                                }
                            }
                        item {
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                                horizontalArrangement = Arrangement.spacedBy(14.dp),
                            ) {
                                Action(
                                    if (advanced) "直接连接" else "申请配对",
                                    Modifier.weight(1.55f),
                                    initial = !advanced && (fromInvite || (vm.addresses.isEmpty() && nearby.isEmpty())),
                                ) {
                                    connect()
                                }
                                Action(if (advanced) "返回配对" else "使用令牌", Modifier.weight(1f)) {
                                    advanced = !advanced
                                    token = ""
                                }
                            }
                        }
                        if (current != null)
                            item { Action("刷新服务器", Modifier.fillMaxWidth()) { vm.refresh() } }
                    }
                }
            }
        }
    }
}

@Composable
private fun BiliEntry(open: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    Row(
        Modifier.widthIn(min = 266.dp).padding(top = 6.dp)
            .onFocusChanged { focused = it.isFocused }
            .lift(focused, 1.045f)
            .clip(RoundedCornerShape(18.dp))
            .background(if (focused) White else White.copy(.14f))
            .border(.7.dp, White.copy(.20f), RoundedCornerShape(18.dp))
            .clickable(onClick = open)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        val tint = if (focused) Ink else White
        Canvas(Modifier.size(27.dp)) {
            val p = size.width / 24
            drawRoundRect(
                tint,
                Offset(2 * p, 6 * p),
                Size(20 * p, 15 * p),
                CornerRadius(4 * p),
                style = Stroke(2 * p),
            )
            drawLine(tint, Offset(7 * p, 2 * p), Offset(10 * p, 6 * p), 2 * p, StrokeCap.Round)
            drawLine(tint, Offset(17 * p, 2 * p), Offset(14 * p, 6 * p), 2 * p, StrokeCap.Round)
            for (x in listOf(8, 16)) drawLine(
                tint,
                Offset(x * p, 11 * p),
                Offset(x * p, 14 * p),
                2 * p,
                StrokeCap.Round,
            )
        }
        Column {
            Text("哔哩哔哩", color = tint, fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
            Label("直接看网页，无需连接电脑", if (focused) Ink else White.copy(.80f))
        }
        Text("›", color = tint, fontSize = 23.sp)
    }
}
