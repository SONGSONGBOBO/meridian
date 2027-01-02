package dev.meridian.tv

import android.content.ActivityNotFoundException
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text

@Composable
internal fun LiveSources(library: LiveLibrary, add: () -> Unit) {
    var pending by remember { mutableStateOf("") }
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(15.dp),
        ) {
            Action("添加来源", initial = true, emphasis = true, onClick = add)
            Label("在本机管理列表，移除来源不会修改电脑或订阅服务。")
        }
        if (library.sources.isEmpty()) {
            Text("还没有本机来源", color = White, fontSize = 21.sp, fontWeight = FontWeight.SemiBold)
            Label("添加订阅后，可在这里更新列表。主机允许直连的频道会在同步时自动保存。")
        }
        LazyColumn(
            Modifier.fillMaxWidth().weight(1f),
            verticalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            items(library.sources, key = { it.id }) { source ->
                Row(
                    Modifier.fillMaxWidth().background(livePanel, tileShape).padding(15.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            source.name,
                            color = White,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val kind =
                            when {
                                source.owner != null -> "主机直连缓存"
                                source.subscription != null -> "网址订阅"
                                else -> "本机导入"
                            }
                        Label("$kind   ·   ${source.channels.size} 个频道")
                    }
                    if (source.subscription != null) Action("更新订阅") { library.refresh(source) }
                    Action(
                        when {
                            pending == source.id -> "确认移除"
                            source.owner != null -> "清除缓存"
                            else -> "移除"
                        }
                    ) {
                        if (pending == source.id) {
                            library.remove(source)
                            pending = ""
                        } else pending = source.id
                    }
                }
            }
        }
        if (library.editing) Action("取消操作") { library.cancelEdit() }
    }
}

@Composable
internal fun LiveAdd(library: LiveLibrary, done: () -> Unit) {
    var mode by remember { mutableStateOf(LiveImport.SUBSCRIPTION) }
    var name by remember { mutableStateOf("") }
    var value by remember { mutableStateOf("") }
    var message by remember { mutableStateOf("") }
    val picker =
        rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            if (uri != null) library.import(LiveImport.FILE, name, "", uri, done = done)
        }
    fun submit() {
        if (library.editing) return
        message = ""
        if (mode == LiveImport.FILE) {
            try {
                picker.launch(arrayOf("*/*"))
            } catch (_: ActivityNotFoundException) {
                message = "系统没有文件选择器，可改用订阅网址或粘贴列表"
            } catch (_: SecurityException) {
                message = "系统拒绝打开文件选择器，请检查文件管理器"
            }
        } else if (value.isBlank()) {
            message = "请先输入地址或列表"
        } else library.import(mode, name, value, done = done)
    }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(6.dp),
        verticalArrangement = Arrangement.spacedBy(13.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            LiveImport.entries.forEach { kind ->
                Action(
                    kind.title,
                    initial = kind == LiveImport.SUBSCRIPTION,
                    selected = mode == kind,
                ) {
                    if (mode != kind && !library.editing) {
                        mode = kind
                        value = ""
                        message = ""
                    }
                }
            }
        }
        Text(
            when (mode) {
                LiveImport.SUBSCRIPTION -> "输入可信的 HTTP 或 HTTPS 频道列表地址，可在「频道来源」更新。"
                LiveImport.SINGLE -> "输入播放地址，支持 HLS、DASH、HTTP-TS 与 RTSP。"
                LiveImport.FILE -> "从系统文件管理器打开 M3U、IPTV TXT 或 JSON 文件，最大 2 MiB。"
                LiveImport.TEXT -> "粘贴 M3U、IPTV TXT 或 JSON 列表，每行一个频道。较大的列表请使用文件导入。"
            },
            color = White,
            fontSize = 16.sp,
            lineHeight = 23.sp,
        )
        Entry(
            name,
            if (mode == LiveImport.SINGLE) "频道名称（可选）" else "来源名称（可选）",
            Modifier.fillMaxWidth(),
            verticalKeys = true,
            maxLength = 44,
            submit = { if (mode == LiveImport.FILE) submit() },
        ) {
            name = it
        }
        if (mode != LiveImport.FILE) {
            val paste = mode == LiveImport.TEXT
            Entry(
                value,
                when (mode) {
                    LiveImport.SUBSCRIPTION -> "订阅地址"
                    LiveImport.TEXT -> "频道名称,播放地址"
                    else -> "播放地址"
                },
                Modifier.fillMaxWidth(),
                urlField = true,
                maxLength = if (paste) 32768 else MAX_LIVE_URL,
                lines = if (paste) 4 else 1,
                submit = ::submit,
            ) {
                value = it
            }
        }
        Label("仅添加有权收看的可信来源。播放与订阅请求不会携带电脑的设备令牌。")
        if (message.isNotEmpty()) Label(message, Amber)
        if (library.editing) Action("取消读取", initial = true) { library.cancelEdit() }
        else
            Action(
                when (mode) {
                    LiveImport.FILE -> "选择文件"
                    LiveImport.SINGLE -> "添加频道"
                    LiveImport.SUBSCRIPTION -> "读取订阅"
                    LiveImport.TEXT -> "导入列表"
                },
                emphasis = true,
                onClick = ::submit,
            )
    }
}

@Composable
internal fun LiveRecordings(library: LiveLibrary, play: (LiveRequest) -> Unit) {
    val host = library.host
    val recordings = host?.recordings.orEmpty()
    var pending by remember { mutableStateOf("") }
    if (host == null || recordings.isEmpty()) {
        Column(
            Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text("暂无录像", color = White, fontSize = 24.sp, fontWeight = FontWeight.Bold)
            Label("电脑完成录制后，可在这里播放。")
            Action("刷新录像", initial = true) { library.sync() }
        }
        return
    }
    LazyColumn(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        itemsIndexed(recordings, key = { _, item -> item.id }) { index, item ->
            val channel = host.channels.firstOrNull { it.remoteId == item.channelId }
            Row(
                Modifier.fillMaxWidth()
                    .background(livePanel, RoundedCornerShape(16.dp))
                    .padding(16.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        item.title,
                        color = White,
                        fontSize = 19.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Label(
                        listOfNotNull(
                                channel?.name,
                                liveClock(item.start, true) + " – " + liveClock(item.end),
                                item.label,
                            )
                            .joinToString("   ·   "),
                        if (item.status == "failed") Amber else Mint,
                    )
                }
                when {
                    item.status == "ready" ->
                        Action("播放录像", initial = index == 0) {
                            // A finished recording can outlive a removed or renamed channel.
                            val origin =
                                channel
                                    ?: LiveChannel(
                                        "record-${item.id}",
                                        item.title,
                                        0,
                                        "录像",
                                        emptyList(),
                                    )
                            play(LiveRequest(origin, recording = item))
                        }
                    host.admin && item.status in listOf("recording", "scheduled") ->
                        Action(
                            if (pending == item.id) "确认停止"
                            else if (item.status == "recording") "停止录制" else "取消预约",
                            initial = index == 0,
                        ) {
                            if (pending == item.id) {
                                pending = ""
                                library.stop(item)
                            } else pending = item.id
                        }
                    else -> Action("刷新状态", initial = index == 0) { library.sync() }
                }
            }
        }
    }
}
