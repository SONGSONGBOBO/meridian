package dev.meridian.tv

import android.view.KeyEvent
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

private data class QueueBrowsePage(
    val offset: Int,
    val items: List<Media>,
    val total: Int,
)

private data class QueueBrowseFailure(val offset: Int, val message: String)

@Composable
internal fun PlaybackQueuePanel(
    server: Server,
    state: PlaybackQueueState,
    current: Media,
    onSelect: (Media) -> Unit,
    onPreviousItem: () -> Unit,
    onNextItem: () -> Unit,
    onToggleAuto: () -> Unit,
    onRetry: () -> Unit,
    onInfo: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val kind = state.kind ?: PlaybackQueueKind.fromMediaKind(current.kind) ?: return
    val scope = rememberCoroutineScope()
    var manualPage by remember(state.kind, state.parent) {
        mutableStateOf<QueueBrowsePage?>(null)
    }
    var browseFailure by remember(state.kind, state.parent) {
        mutableStateOf<QueueBrowseFailure?>(null)
    }
    var browseTarget by remember(state.kind, state.parent) { mutableStateOf<Int?>(null) }
    var browseJob by remember(state.kind, state.parent) { mutableStateOf<Job?>(null) }
    val focusedPaths = remember(state.kind, state.parent) {
        mutableStateMapOf<Int, String>()
    }

    val activePage =
        QueueBrowsePage(
            state.offset,
            state.items,
            state.totalCount(),
        )
    val page = manualPage ?: activePage
    val pageTotal = page.total.coerceAtLeast(page.offset)
    val previousPage =
        if (page.offset > 0) (page.offset - PLAYBACK_QUEUE_PAGE_SIZE).coerceAtLeast(0) else null
    val pageEnd = saturatedOffset(page.offset, page.items.size)
    val nextPage =
        pageEnd.takeIf {
            page.items.isNotEmpty() && pageEnd > page.offset && it < pageTotal
        }
    val listState = rememberLazyListState()
    val requesters =
        remember(page.offset, page.items) {
            List(page.items.size) { FocusRequester() }
        }
    var focusPath by remember { mutableStateOf(current.path) }
    var focusSerial by remember { mutableIntStateOf(0) }
    var focusedIndex by remember(page.offset, page.items) { mutableStateOf(-1) }

    fun requestRow(path: String) {
        focusPath = path
        focusSerial++
    }

    fun showPage(target: Int) {
        if (browseTarget != null) return
        browseJob?.cancel()
        browseFailure = null
        browseTarget = target
        browseJob =
            scope.launch {
                try {
                    val result =
                        server.mediaFolder(
                            state.parent,
                            kind,
                            around = null,
                            offset = target,
                            limit = PLAYBACK_QUEUE_PAGE_SIZE,
                        )
                    manualPage =
                        QueueBrowsePage(
                            result.offset,
                            result.items,
                            result.total,
                        )
                    val restore =
                        focusedPaths[target]?.takeIf { wanted ->
                            result.items.any { it.path == wanted }
                        } ?: result.items.firstOrNull()?.path
                    if (restore != null) requestRow(restore)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    browseFailure = QueueBrowseFailure(target, queueFailureText(failure))
                } finally {
                    if (browseTarget == target) browseTarget = null
                }
            }
    }

    DisposableEffect(server, state.kind, state.parent) {
        onDispose {
            browseJob?.cancel()
            browseJob = null
        }
    }

    LaunchedEffect(state.kind, state.parent) {
        requestRow(current.path)
    }
    LaunchedEffect(manualPage == null, state.offset, state.items, current.path) {
        if (manualPage == null && state.indexOf(current.path) >= 0)
            requestRow(current.path)
    }
    LaunchedEffect(focusSerial, page.offset, page.items) {
        val index = page.items.indexOfFirst { it.path == focusPath }
        if (index < 0) return@LaunchedEffect
        val visible =
            listState.layoutInfo.visibleItemsInfo.any {
                it.index == index && it.key == page.items[index].path
            }
        if (!visible) listState.scrollToItem((index - 1).coerceAtLeast(0))
        withFrameNanos {}
        runCatching { requesters[index].requestFocus() }
    }
    LaunchedEffect(focusedIndex) {
        if (focusedIndex !in page.items.indices) return@LaunchedEffect
        val visible =
            listState.layoutInfo.visibleItemsInfo.any { it.index == focusedIndex }
        if (!visible) listState.animateScrollToItem((focusedIndex - 1).coerceAtLeast(0))
    }

    val globalIndex = state.globalIndex(current.path)
    val total = state.totalCount().coerceAtLeast(if (globalIndex != null) globalIndex + 1 else 0)
    val pageError =
        when {
            browseFailure != null -> browseFailure!!.message
            browseTarget != null -> ""
            manualPage == null -> state.error
            else -> ""
        }
    val pageLoading = browseTarget != null || (manualPage == null && state.loading)

    Column(
        modifier
            .width(400.dp)
            .fillMaxHeight()
            .clip(RoundedCornerShape(24.dp))
            .background(Panel.copy(.97f))
            .border(.6.dp, White.copy(.13f), RoundedCornerShape(24.dp))
            .onPreviewKeyEvent { key ->
                val event = key.nativeKeyEvent
                val first = event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0
                when (event.keyCode) {
                    KeyEvent.KEYCODE_INFO,
                    KeyEvent.KEYCODE_MENU -> {
                        if (first) onInfo()
                        true
                    }
                    KeyEvent.KEYCODE_MEDIA_PREVIOUS -> {
                        if (first) onPreviousItem()
                        true
                    }
                    KeyEvent.KEYCODE_MEDIA_NEXT -> {
                        if (first) onNextItem()
                        true
                    }
                    else -> false
                }
            }
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                kind.listTitle,
                Modifier.weight(1f),
                color = Mint,
                fontSize = 20.sp,
                fontWeight = FontWeight.Bold,
            )
            Action("返回播放", onClick = onClose)
        }
        Column(
            Modifier.fillMaxWidth()
                .clip(RoundedCornerShape(15.dp))
                .background(Mint.copy(.15f))
                .border(.8.dp, Mint.copy(.42f), RoundedCornerShape(15.dp))
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Label("正在播放", Mint, Modifier.weight(1f))
                Text(
                    if (globalIndex != null) "第 ${globalIndex + 1} / $total 项"
                    else "当前项不在本页",
                    color = if (globalIndex != null) White else Amber,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                )
            }
            Text(
                current.displayTitle(),
                color = White,
                fontSize = 19.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(7.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Action("上一项", Modifier.weight(1f), onClick = onPreviousItem)
            Action(
                if (state.autoAdvance) "自动连播：开" else "自动连播：关",
                Modifier.weight(1.35f),
                selected = state.autoAdvance,
                onClick = onToggleAuto,
            )
            Action("下一项", Modifier.weight(1f), onClick = onNextItem)
        }
        if (pageError.isNotEmpty()) {
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                Label(
                    pageError + " · 当前文件仍可单独播放",
                    Amber,
                    Modifier.weight(1f),
                )
                if (browseFailure != null)
                    Action("重试翻页") {
                        browseFailure?.let { showPage(it.offset) }
                    }
                else if (manualPage == null) Action("重试", onClick = onRetry)
            }
        }
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (previousPage != null)
                Action("上一页") { showPage(previousPage) }
            Action(
                "回到当前",
                selected = manualPage == null,
            ) {
                browseJob?.cancel()
                browseJob = null
                browseTarget = null
                browseFailure = null
                if (manualPage != null) {
                    manualPage = null
                }
                requestRow(current.path)
            }
            if (nextPage != null)
                Action("下一页") { showPage(nextPage) }
            Label(
                when {
                    pageLoading -> "读取中…"
                    page.items.isEmpty() -> "0 / $pageTotal"
                    else ->
                        "${saturatedOffset(page.offset, 1)}–$pageEnd / $pageTotal"
                },
                Mist,
                Modifier.weight(1f),
            )
        }
        LazyColumn(
            Modifier.fillMaxWidth().weight(1f),
            state = listState,
            contentPadding = PaddingValues(vertical = 2.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            itemsIndexed(page.items, key = { _, item -> item.path }) { index, item ->
                val isCurrent = item.path == current.path
                var focused by remember(item.path) { mutableStateOf(false) }
                val fill =
                    when {
                        focused -> White
                        isCurrent -> Mint.copy(.24f)
                        else -> White.copy(.07f)
                    }
                val foreground = if (focused) Ink else White
                Row(
                    Modifier.fillMaxWidth()
                        .focusRequester(requesters[index])
                        .onFocusChanged {
                            focused = it.isFocused
                            if (it.isFocused) {
                                focusedIndex = index
                                focusedPaths[page.offset] = item.path
                            }
                        }
                        .semantics { selected = isCurrent }
                        .clip(tileShape)
                        .background(fill)
                        .then(
                            if (isCurrent && !focused)
                                Modifier.border(1.2.dp, Mint.copy(.72f), tileShape)
                            else Modifier
                        )
                        .clickable(role = Role.Button) { onSelect(item) }
                        .padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        (page.offset + index + 1).toString(),
                        Modifier.width(38.dp),
                        color = if (focused) Ink else Mint,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        item.displayTitle(),
                        Modifier.weight(1f),
                        color = foreground,
                        fontSize = 16.sp,
                        fontWeight = if (isCurrent) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (isCurrent)
                        Label("正在播放", if (focused) Ink else Mint)
                }
            }
        }
    }
}
