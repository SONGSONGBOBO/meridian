package dev.meridian.tv

import android.os.SystemClock
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

internal data class MusicDelivery(
    val code: String,
    val receipt: String,
    val workspace: String,
    val track: MusicTrack,
    val position: Long,
    val receivedAt: Long = SystemClock.elapsedRealtime(),
)

private suspend fun Server.musicHandoff(workspace: String, value: JSONObject): JSONObject {
    val call = Transport.request(Transport.url(origin, "/api/music/handoff"), value)
        .newBuilder()
        .header("X-Meridian-Workspace", workspace)
        .build()
    return Transport.json(client, call)
}

internal suspend fun Server.receiveMusic(input: String, index: MusicIndex): MusicDelivery {
    val code = input.replace(" ", "").trim().uppercase()
    require(Regex("[A-F0-9]{10}").matches(code))
    val response = musicHandoff(
        index.workspace,
        JSONObject().put("action", "receive").put("code", code),
    )
    val track = requireNotNull(parseMusicTrack(response.getJSONObject("track")))
    require(track.source == "host" || index.sources.any {
        it.id == track.source && (it.revision.isEmpty() || it.revision == track.version)
    })
    val position = (response.getDouble("position") * 1000).toLong().coerceAtLeast(0)
    return MusicDelivery(code, response.getString("receipt"), index.workspace, track, position)
}

// Send the confirmation only after Media3 has actually started playing the offered item.
internal suspend fun Server.confirmMusic(pending: MusicDelivery) {
    musicHandoff(
        pending.workspace,
        JSONObject().put("action", "confirm").put("code", pending.code).put("receipt", pending.receipt),
    )
}

@Composable
internal fun ReceiveMusic(deck: MusicDeck, done: () -> Unit) {
    val owner = deck.listing ?: return
    var input by remember { mutableStateOf("") }
    var delivery by remember(owner) { mutableStateOf<MusicDelivery?>(null) }
    var issue by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    fun fetch() {
        if (busy) return
        busy = true
        issue = ""
        scope.launch {
            try {
                delivery = deck.session.server.receiveMusic(input, owner)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                issue = "请检查十位接力码、有效期和来源共享权限"
            } finally {
                busy = false
            }
        }
    }
    Column(Modifier.fillMaxWidth().padding(top = 16.dp), verticalArrangement = Arrangement.spacedBy(13.dp)) {
        val offer = delivery
        if (offer == null) {
            Label("在原设备的播放设置中选择「在其他设备继续」")
            if (busy) {
                Label("正在读取歌曲…")
            } else {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Entry(input, "十位接力码", Modifier.weight(1f), submit = { fetch() }) { input = it.take(18) }
                    Action("读取歌曲") { fetch() }
                }
            }
            if (issue.isNotEmpty()) Label(issue, Amber)
        } else {
            Label(offer.track.title, White)
            Label(listOf(offer.track.artist, clockText(offer.position)).filter(String::isNotBlank).joinToString(" · "))
            Action("在电视上播放", emphasis = true) {
                if (SystemClock.elapsedRealtime() - offer.receivedAt > 120000L) {
                    delivery = null
                    issue = "接力请求已过期，请重新发起"
                } else {
                    deck.select(listOf(offer.track), 0, offer)
                    done()
                }
            }
        }
        Action("取消接收", onClick = done)
    }
}
