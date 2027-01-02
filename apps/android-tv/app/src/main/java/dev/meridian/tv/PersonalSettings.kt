package dev.meridian.tv

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text

@Composable
internal fun PersonalPending(vm: TvModel) {
    val sync = vm.personal
    fun leave() {
        if (vm.visit != null) {
            if (vm.liveOpen) vm.closeLive() else vm.closeVisit()
        } else {
            if (vm.liveOpen) vm.closeLive()
            if (vm.playing != null || vm.photo != null) vm.back()
            vm.choose(Tab.SERVERS)
        }
    }
    BackHandler { leave() }
    WithBackdrop {
        Column(
            Modifier.fillMaxSize().padding(44.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp, Alignment.CenterVertically),
        ) {
            Text("个人同步", color = White, fontSize = 28.sp, fontWeight = FontWeight.Bold)
            Label(if (sync.busy || sync.status.isBlank()) "正在核对当前电脑的个人身份…" else sync.status)
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Action(if (vm.visit != null) "返回共享组" else "连接设置", initial = true, onClick = ::leave)
                if (!sync.busy) Action("重新核对") { sync.sync() }
            }
        }
    }
}

@Composable
internal fun PersonalSettings(sync: PersonalSync, close: () -> Unit) {
    var disabling by remember { mutableStateOf(false) }
    val candidate = sync.confirmName
    fun back() {
        when {
            disabling -> disabling = false
            candidate != null -> sync.dismiss()
            else -> close()
        }
    }
    BackHandler { back() }
    DisposableEffect(sync) { onDispose { sync.dismiss() } }
    Column(
        Modifier.fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(start = 48.dp, top = 105.dp, end = 48.dp, bottom = 36.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text("个人同步", color = White, fontSize = 30.sp, fontWeight = FontWeight.Bold)
        Text(
            when {
                disabling -> "关闭后将移除这台电视上尚未发送的修改，电脑上的记录会保留。"
                candidate != null -> "核对电脑上绑定的姓名。确认后，这台电视上的使用者都能查看并更新此人的记录。"
                sync.enabled -> "同步当前电脑向电视开放的影片、点播和直播记录。返回服务器页后仍会同步。"
                else -> "先在电脑上为这台电视绑定个人身份，再核对姓名。启用后同步观看进度、收藏、追剧和播放偏好。原有的电视记录不会上传。"
            },
            color = Mist,
            fontSize = 16.sp,
            lineHeight = 26.sp,
        )
        if (candidate != null || sync.name.isNotEmpty())
            Text(candidate ?: sync.name, color = Mint, fontSize = 22.sp, maxLines = 2)
        if (sync.status.isNotBlank()) Label(sync.status)
        if (sync.busy) Label("正在核对…", Mint)
        key(candidate, disabling, sync.enabled) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                when {
                    disabling -> {
                        Action("取消", initial = true) { disabling = false }
                        Action("确认关闭") {
                            sync.stop()
                            disabling = false
                        }
                    }
                    candidate != null -> {
                        Action("取消", initial = true) { sync.dismiss() }
                        Action("确认姓名并启用") { sync.confirm() }
                    }
                    sync.enabled -> {
                        Action("返回", initial = true) { back() }
                        Action("立即同步") { sync.sync() }
                        Action("关闭同步") { disabling = true }
                    }
                    else -> {
                        Action("核对绑定姓名", initial = true, emphasis = true) { sync.checkName() }
                        Action("返回") { back() }
                    }
                }
            }
        }
    }
}
