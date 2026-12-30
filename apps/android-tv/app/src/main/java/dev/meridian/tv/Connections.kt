package dev.meridian.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.tv.material3.Text

@Composable
internal fun Entry(
    value: String,
    hint: String,
    modifier: Modifier,
    hide: Boolean = false,
    initial: Boolean = false,
    submit: () -> Unit,
    change: (String) -> Unit,
) {
    var focus by remember { mutableStateOf(false) }
    val requester = remember { FocusRequester() }
    if (initial)
        LaunchedEffect(Unit) {
            withFrameNanos {}
            requester.requestFocus()
        }
    BasicTextField(
        value,
        { change(it.take(256)) },
        singleLine = true,
        modifier =
            modifier
                .focusRequester(requester)
                .onFocusChanged { focus = it.isFocused }
                .background(Panel, tileShape)
                .border(if (focus) 2.dp else 1.dp, if (focus) Mint else Mist.copy(.28f), tileShape)
                .padding(horizontal = 15.dp, vertical = 11.dp),
        cursorBrush = SolidColor(Mint),
        textStyle = TextStyle(color = White, fontSize = 15.sp),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { submit() }),
        visualTransformation =
            if (hide) PasswordVisualTransformation() else VisualTransformation.None,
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
    val context = LocalContext.current.applicationContext
    val discovered by
        remember(context) { nearbyHosts(context) }
            .collectAsStateWithLifecycle(initialValue = emptyList())
    val current = vm.session
    val initial = current == null
    val ticket = vm.ticket
    var address by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var advanced by remember { mutableStateOf(false) }
    var remove by remember { mutableStateOf<String?>(null) }
    fun connect() {
        vm.pair(address, if (advanced) token else "")
    }

    Box(Modifier.fillMaxSize().background(Ink)) {
        if (initial) {
            Horizon(Modifier.fillMaxSize())
            Box(
                Modifier.fillMaxSize()
                    .background(
                        Brush.horizontalGradient(
                            0f to Ink,
                            .39f to Ink.copy(.82f),
                            1f to Ink.copy(.33f),
                        )
                    )
            )
        }
        Row(
            Modifier.fillMaxSize()
                .padding(
                    start = if (initial) 44.dp else 20.dp,
                    end = 40.dp,
                    top = 32.dp,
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
                    fontSize = 30.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = White,
                    lineHeight = 37.sp,
                )
                Text(
                    if (ticket != null) "在电脑上打开「设置与系统」里的「授权设备」，确认数字一致后批准只读访问。"
                    else "在电脑上打开 Meridian 并开启网络共享。\n请将电视和电脑连接到同一可信局域网。",
                    fontSize = 15.sp,
                    lineHeight = 24.sp,
                    color = White.copy(.88f),
                )
                if (current != null) {
                    Label(if (vm.temporary) "本机密钥存储不可用，本次连接不保存" else "当前连接", Mint)
                    Text(current.info.label, color = White, fontSize = 18.sp, maxLines = 1)
                    Label(current.server.origin.removePrefix("http://"))
                }
            }
            Column(Modifier.weight(1.1f).background(Ink.copy(.95f), tileShape).padding(22.dp)) {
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
                        if (
                            current != null &&
                                (vm.peers.isNotEmpty() || current.server.peer != null)
                        ) {
                            item { Label("共享组", Mint) }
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
                            Label(if (discovered.isEmpty()) "局域网内未发现新服务器，可手动连接" else "局域网发现", Mint)
                        }
                        items(
                            discovered.filterNot { it.address in vm.addresses },
                            key = { it.address },
                        ) { nearby ->
                            Action(
                                nearby.name + "  ·  " + nearby.address.removePrefix("http://"),
                                Modifier.fillMaxWidth(),
                            ) {
                                vm.pair(nearby.address)
                            }
                        }
                        item {
                            Entry(
                                address,
                                "服务器地址，例如 192.168.1.20:9001",
                                Modifier.fillMaxWidth(),
                                submit = { connect() },
                            ) {
                                address = it
                            }
                        }
                        if (advanced)
                            item {
                                Entry(
                                    token,
                                    "访问令牌",
                                    Modifier.fillMaxWidth(),
                                    hide = true,
                                    initial = true,
                                    submit = { connect() },
                                ) {
                                    token = it
                                }
                            }
                        item {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Action(
                                    if (advanced) "直接连接" else "申请配对",
                                    Modifier.weight(1f),
                                    initial = vm.addresses.isEmpty() && !advanced,
                                ) {
                                    connect()
                                }
                                Action(if (advanced) "返回配对" else "使用令牌") {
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
