package dev.meridian.tv

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.unit.dp
import coil.ImageLoader
import kotlinx.coroutines.delay

@Composable
internal fun MusicQueue(deck: MusicDeck, loader: ImageLoader, change: (String) -> Unit) {
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Label("${deck.queue.size} 首", White, Modifier.weight(1f))
            Action("存歌单") { change("save") }
            Action("清空") { change("clear") }
        }
        LazyColumn(Modifier.fillMaxWidth().weight(1f)) {
            itemsIndexed(deck.queue) { i, song ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.weight(1f)) {
                        MusicRow(
                            song, i == deck.current, (i + 1).toString(),
                            deck.session.server, deck.listing?.workspace.orEmpty(), loader,
                        ) { deck.jump(i) }
                    }
                    if (i != deck.current) Action("移除") { deck.remove(i) }
                }
            }
        }
    }
}

@Composable
internal fun SaveMusicQueue(deck: MusicDeck, change: (String) -> Unit) {
    var name by remember { mutableStateOf("") }
    var issue by remember { mutableStateOf("") }
    fun save() {
        val result = deck.shelf.save(name, deck.queue)
        if (result == null) {
            deck.filter = "lists"
            deck.page = 0
            deck.query = ""
            change("queue")
        } else issue = result
    }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(9.dp)) {
        Label("在这台电视上保存队列 · ${deck.queue.size} 首", White)
        Entry(name, "歌单名称", Modifier.fillMaxWidth(), maxLength = 50, submit = { save() }) {
            name = it
        }
        if (issue.isNotEmpty()) Label(issue, Amber)
        Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
            Action("保存", emphasis = true) { save() }
            Action("取消") { change("queue") }
        }
    }
}

@Composable
internal fun MusicListBar(
    deck: MusicDeck,
    selected: String,
    choose: (String) -> Unit,
) {
    val lists = deck.shelf.profile.lists
    var removing by remember(selected) { mutableStateOf(false) }
    if (lists.isEmpty()) {
        Label("在播放队列选择「存歌单」，便可在这里收听")
        return
    }
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (removing) {
            Action("确认删除歌单") {
                deck.shelf.remove(selected)
                removing = false
                choose("")
            }
            Action("取消") { removing = false }
        } else {
            lists.forEach { (name, _) ->
                Action(name.take(16), selected = name == selected) { choose(name) }
            }
            if (selected in lists) Action("删除歌单") { removing = true }
        }
    }
}

// Do not change the system's brightness or power settings. The hint moves
// between two corners to keep a paused TV from displaying a static label.
@Composable
internal fun MusicDim(exit: () -> Unit) {
    val focus = remember { FocusRequester() }
    var left by remember { mutableStateOf(true) }
    LaunchedEffect(Unit) {
        focus.requestFocus()
        while (true) {
            delay(90000)
            left = !left
        }
    }
    Box(
        Modifier.fillMaxSize().background(Color.Black)
            .focusRequester(focus)
            .onPreviewKeyEvent { event ->
                if (event.nativeKeyEvent.action == android.view.KeyEvent.ACTION_DOWN) exit()
                true
            }
            .focusable()
            .padding(42.dp),
        contentAlignment = if (left) Alignment.BottomStart else Alignment.TopEnd,
    ) {
        Label("按任意键返回", White.copy(.36f))
    }
}
