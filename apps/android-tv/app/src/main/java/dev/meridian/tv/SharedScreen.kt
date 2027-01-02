package dev.meridian.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text

internal data class SharedSelection(
    val group: String? = null,
    val category: SharedKind? = null,
    val item: String? = null,
    val lastGroup: String? = null,
    val lastItem: String? = null,
    val lastNode: Int = 0,
) {
    fun back() =
        if (item != null) copy(item = null, lastItem = item, lastNode = 0)
        else SharedSelection(lastGroup = group)

    fun checked(groups: List<SharedGroup>): SharedSelection {
        val entries =
            groups.find { it.id == group }?.entries ?: return SharedSelection(lastGroup = lastGroup)
        return copy(
            category = category?.takeIf { kind -> entries.any { it.kind == kind } },
            item = item?.takeIf { id -> entries.any { it.id == id && it.canOpen } },
        )
    }
}

@Composable
internal fun SharedScreen(vm: TvModel) {
    val detail = vm.sharedList
    if (detail != null) {
        SharedTitles(detail) { vm.closeVisit() }
        return
    }
    val groups = vm.sharedGroups
    val state = vm.sharedSelection
    val group = groups.find { it.id == state.group }
    val entry = group?.entries?.find { it.id == state.item }
    Column(
        Modifier.fillMaxSize().padding(start = 40.dp, end = 40.dp, top = 85.dp, bottom = 22.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                entry?.name ?: group?.name ?: "共享来源",
                Modifier.weight(1f),
                color = White,
                fontSize = 26.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (vm.busy) {
                Label("正在核对来源…", Mint)
                Action("取消") { vm.cancel() }
            } else {
                Action("刷新目录", initial = groups.isEmpty()) { vm.refresh() }
                Action("返回") { vm.back() }
            }
        }
        if (vm.busy) return@Column
        if (vm.error.isNotEmpty()) Label(vm.error, Amber)
        key(group?.id, entry?.id, state.category) {
            when {
                group == null -> {
                    if (groups.isEmpty() && vm.error.isEmpty()) Label("暂无共享来源。可在组主机上检查电视的组成员和来源权限。")
                    else if (groups.isNotEmpty()) {
                        Label("选择共享组，查看这台电视可以访问的来源")
                        SharedRows(groups, groups.indexOfFirst { it.id == state.lastGroup }) {
                            item,
                            initial,
                            modifier ->
                            SourceRow(
                                item.name,
                                "组主机 · ${item.host}    ${item.entries.size} 个来源",
                                modifier,
                                initial,
                            ) {
                                vm.sharedSelection = SharedSelection(group = item.id)
                            }
                        }
                    }
                }
                entry == null -> {
                    val kinds = group.entries.map { it.kind }.distinct()
                    val entries =
                        group.entries.filter { state.category == null || it.kind == state.category }
                    Row(
                        Modifier.fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(4.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Action(
                            "全部",
                            selected = state.category == null,
                            initial = entries.isEmpty(),
                        ) {
                            vm.sharedSelection = state.copy(category = null, lastItem = null)
                        }
                        kinds.forEach { kind ->
                            Action(kind.title, selected = kind == state.category) {
                                vm.sharedSelection = state.copy(category = kind, lastItem = null)
                            }
                        }
                    }
                    if (entries.isEmpty()) Label("这个组还没有向电视开放来源。")
                    else
                        SharedRows(entries, entries.indexOfFirst { it.id == state.lastItem }) {
                            item,
                            initial,
                            modifier ->
                            val caption =
                                listOfNotNull(
                                        item.kind.title,
                                        when {
                                            !item.kind.supported -> "电视暂不支持"
                                            !item.canOpen -> "暂不可用"
                                            item.kind.isList -> "只读"
                                            item.nodes.size > 1 -> "${item.nodes.size} 个节点"
                                            else -> null
                                        },
                                        item.nodes.firstOrNull()?.owner,
                                        if (item.count > 0) "${item.count} 项" else null,
                                        item.health.ifEmpty { null },
                                    )
                                    .joinToString("  ·  ")
                            SourceRow(item.name, caption, modifier, initial, item.canOpen) {
                                if (item.canOpen) {
                                    val chooseNode = !item.kind.isList && item.nodes.size > 1
                                    vm.sharedSelection =
                                        state.copy(
                                            lastItem = item.id,
                                            item = item.id.takeIf { chooseNode },
                                        )
                                    if (!chooseNode) vm.openShared(group, item, item.nodes.first())
                                }
                            }
                        }
                }
                else -> {
                    Label("选择播放节点。连接失败时可以返回这里选择其他节点。")
                    SharedRows(entry.nodes, state.lastNode) { node, initial, modifier ->
                        val index = entry.nodes.indexOf(node)
                        val place = if (node.peer == null) "组主机" else "组内电脑"
                        SourceRow(
                            node.owner,
                            if (index == 0) "首选  ·  $place" else "备用  ·  $place",
                            modifier,
                            initial,
                        ) {
                            vm.sharedSelection = state.copy(lastNode = index)
                            vm.openShared(group, entry, node)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SharedTitles(detail: SharedList, close: () -> Unit) {
    Column(
        Modifier.fillMaxSize().padding(start = 40.dp, end = 40.dp, top = 85.dp, bottom = 22.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(
                detail.name,
                Modifier.weight(1f),
                color = White,
                fontSize = 26.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Label("${detail.kind.title} · ${detail.lines.size} 项 · 只读")
            Action("返回来源", initial = true, onClick = close)
        }
        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            itemsIndexed(detail.lines) { i, text ->
                var focused by remember { mutableStateOf(false) }
                Row(
                    Modifier.fillMaxWidth()
                        .semantics(mergeDescendants = true) {}
                        .onFocusChanged { focused = it.isFocused }
                        .focusable()
                        .background(if (focused) White else Panel, tileShape)
                        .padding(12.dp),
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Label((i + 1).toString(), if (focused) Ink else Mint, Modifier.width(36.dp))
                    Text(
                        text,
                        color = if (focused) Ink else White,
                        fontSize = 16.sp,
                        lineHeight = 24.sp,
                    )
                }
            }
        }
    }
}

@Composable
private fun <T> SharedRows(
    rows: List<T>,
    anchor: Int,
    row: @Composable (T, Boolean, Modifier) -> Unit,
) {
    val index = remember { anchor.coerceIn(0, rows.lastIndex) }
    val scroll = rememberLazyListState(index)
    var restore by remember { mutableStateOf(true) }
    LazyColumn(
        Modifier.fillMaxWidth(),
        state = scroll,
        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 7.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        itemsIndexed(rows) { i, item ->
            row(
                item,
                restore && i == index,
                Modifier.onFocusChanged { if (it.hasFocus) restore = false },
            )
        }
    }
}

@Composable
private fun SourceRow(
    title: String,
    caption: String,
    modifier: Modifier,
    initial: Boolean,
    available: Boolean = true,
    choose: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth()
            .background(Panel, tileShape)
            .padding(horizontal = 13.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        Action(title, modifier.weight(.44f), initial = initial, onClick = choose)
        Label(caption, if (available) Mist else Amber, Modifier.weight(.56f))
    }
}
