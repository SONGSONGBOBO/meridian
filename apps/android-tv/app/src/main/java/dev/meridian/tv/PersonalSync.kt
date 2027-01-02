package dev.meridian.tv

import android.content.Context
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import org.json.JSONArray

// Confined to the main dispatcher. Independent of WatchStore, the music shelf, and live URL
// storage. The only data persisted by this client is an opt-in digest and unacknowledged edits.
internal class PersonalLedger(
    recovered: List<PersonalEdit> = emptyList(),
    private val edited: () -> Unit = {},
) {
    private val server = mutableMapOf<PersonalKey, PersonalItem>()
    private val pending = recovered.associateByTo(linkedMapOf()) { it.id }
    private val editingTime = mutableMapOf<PersonalKey, Long>()
    private val stopped = mutableSetOf<String>()
    private var playing: String? = null
    private var version by mutableIntStateOf(0)
    private var closed = false
    var cursor = 0L
        private set

    fun get(kind: String, key: String): PersonalItem? {
        @Suppress("UNUSED_VARIABLE") val snapshot = version
        val id = PersonalKey(kind, key)
        val edit = pending[id] ?: return server[id]
        return PersonalItem(id, edit.base, edit.value, editingTime[id] ?: 0L)
    }

    fun batch() = pending.values.take(100)

    val watchedBySeries: Map<String, Set<Int>> by derivedStateOf {
        @Suppress("UNUSED_VARIABLE") val snapshot = version
        (server.keys + pending.keys)
            .asSequence()
            .filter { it.kind == "watched" }
            .mapNotNull { get(it.kind, it.key)?.value as? PersonalValue.Watched }
            .groupBy { it.series }
            .mapValues { (_, entries) -> entries.mapTo(mutableSetOf()) { it.index + 1 } }
    }

    fun encode(): String =
        JSONArray().also { rows -> pending.values.forEach { rows.put(it.json()) } }.toString()

    fun edit(key: String, vararg changes: Pair<String, PersonalValue?>) =
        editAll(listOf(key), *changes)

    fun editAll(keys: Collection<String>, vararg changes: Pair<String, PersonalValue?>) {
        if (closed) return
        var changed = false
        for (key in keys) for ((kind, value) in changes) {
            val id = PersonalKey(kind, key)
            val existing = get(kind, key)
            val revisit = kind == "history" && value != null && id !in pending
            if (existing != null && existing.value == value && !revisit) continue
            pending[id] = PersonalEdit(id, existing?.revision ?: 0, value)
            editingTime[id] = System.currentTimeMillis()
            changed = true
        }
        if (changed) {
            version++
            edited()
        }
    }

    fun page(page: PersonalPage) {
        check(!closed)
        var changed = false
        for (item in page.items) {
            if ((server[item.id]?.revision ?: -1) < item.revision) {
                // A periodic pull can see a deletion before the next automatic progress
                // callback. That callback is still part of the previous viewing session.
                if (
                    playing == item.id.key &&
                        item.id !in pending &&
                        item.id.kind in setOf("playback", "episode", "history")
                )
                    stopped.add(item.id.key)
                server[item.id] = item
                changed = true
            }
        }
        cursor = page.cursor
        if (changed) version++
    }

    fun acknowledge(sent: List<PersonalEdit>, reply: PersonalAck) {
        check(!closed)
        val batch = sent.associateBy { it.id }
        for (item in reply.applied + reply.conflicts) {
            val old = batch.getValue(item.id)
            val latest = pending.getValue(item.id)
            if ((server[item.id]?.revision ?: -1) <= item.revision) server[item.id] = item
            // If the user edited again during this request, only a successful ACK for our
            // own previous edit supplies a new base. A conflict always wins on the server.
            if (item in reply.applied && latest != old && latest.value != item.value) {
                pending[item.id] = latest.copy(base = item.revision)
            } else {
                pending.remove(item.id)
                editingTime.remove(item.id)
            }
            if (item in reply.conflicts && item.id.kind in setOf("episode", "playback", "history"))
                stopped.add(item.id.key)
        }
        version++
    }

    fun beginPlayback(key: String) {
        playing = key
        stopped.remove(key)
    }

    fun acceptsProgress(key: String) = !closed && key !in stopped

    fun close() {
        closed = true
        pending.clear()
        server.clear()
        editingTime.clear()
        stopped.clear()
        playing = null
        version++
    }
}

internal class PersonalSync(context: Context, private val scope: CoroutineScope) {
    private val prefs = context.getSharedPreferences("tv.personal", Context.MODE_PRIVATE)
    private var session: Session? = null
    private var temporary = false
    private val volatileEdits = mutableMapOf<String, String>()
    private var binding: String? = null
    private var foreground = true
    private var work: Job? = null
    private var timer: Job? = null
    private var consent by mutableStateOf<String?>(null)
    private var data by mutableStateOf<PersonalLedger?>(null)
    private var candidate by mutableStateOf<PersonalIdentity?>(null)
    var name by mutableStateOf("")
        private set

    var status by mutableStateOf("")
        private set

    var busy by mutableStateOf(false)
        private set

    val enabled
        get() = consent != null

    val confirmName
        get() = candidate?.name

    val active
        get() = data != null

    fun forServer(server: Server?) = data?.takeIf { server != null && server === session?.server }

    fun vodBinding(server: Server): String? =
        binding?.takeIf { server.peer == null && forServer(server) != null }

    fun indexFailure(server: Server, attempted: String?, e: Exception) {
        if (
            attempted != null &&
                attempted == vodBinding(server) &&
                (e as? HttpFailure)?.status in setOf(401, 403, 409)
        )
            invalidate()
    }

    private fun storageKey(origin: String) = syncHash("tv\n$origin")

    private fun queueKey(s: Session, consent: String): String {
        val scope =
            syncHash(
                listOf(consent, s.server.origin, s.server.peer?.id.orEmpty(), s.info.namespace)
                    .joinToString("\n")
            )
        return storageKey(s.home.origin) + "." + scope
    }

    private fun api(s: Session) = PersonalApi(s.server, s.info.workspace)

    fun attach(next: Session?, memoryOnly: Boolean = false) {
        val keep = memoryOnly && temporary && next != null && next.home === session?.home
        val previous = if (keep) consent else null
        if (!keep) volatileEdits.clear()
        reset()
        session = next
        temporary = memoryOnly
        val s = session ?: return
        consent = if (memoryOnly) previous else prefs.getString(storageKey(s.home.origin), null)
        if (enabled) sync()
    }

    fun switchTo(next: Session?, memoryOnly: Boolean) {
        if (
            next?.server !== session?.server ||
                next?.info?.workspace != session?.info?.workspace ||
                next?.info?.namespace != session?.info?.namespace
        )
            attach(next, memoryOnly)
    }

    fun forget(origin: String) {
        val key = storageKey(origin)
        val editor = prefs.edit().remove(key)
        prefs.all.keys.filter { it.startsWith("$key.") }.forEach { editor.remove(it) }
        editor.apply()
        if (session?.home?.origin == origin) {
            volatileEdits.clear()
            reset()
        }
    }

    fun stop() {
        val s = session ?: return
        if (temporary) {
            volatileEdits.clear()
            reset()
        } else forget(s.home.origin)
        status = "已关闭个人同步，继续使用本机记录"
    }

    private fun reset() {
        work?.cancel()
        timer?.cancel()
        timer = null
        work = null
        busy = false
        name = ""
        status = ""
        consent = null
        candidate = null
        binding = null
        data?.close()
        data = null
    }

    fun foreground(visible: Boolean) {
        if (foreground == visible) return
        foreground = visible
        timer?.cancel()
        if (visible && enabled) {
            // A shared TV may have been reassigned while the app was in the background.
            work?.cancel()
            data?.close()
            data = null
            binding = null
            name = ""
            sync()
        }
    }

    fun checkName() {
        val s = session ?: return
        if (enabled || busy) return
        candidate = null
        status = ""
        work =
            scope.launch {
                busy = true
                try {
                    candidate = api(s).identity()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    status =
                        when ((e as? HttpFailure)?.status) {
                            403 -> "请先在电脑上为电视绑定个人身份"
                            404 -> "当前电脑未提供个人同步"
                            401 -> "请重新配对电视"
                            else -> "暂时无法核对个人身份"
                        }
                } finally {
                    if (isActive) busy = false
                }
            }
    }

    fun dismiss() {
        if (!enabled) reset()
    }

    fun confirm() {
        val s = session ?: return
        val identity = candidate ?: return
        if (enabled || busy) return
        candidate = null
        consent = identity.scope(s.home.origin)
        if (!temporary) {
            val key = storageKey(s.home.origin)
            prefs.edit().putString(key, consent).apply()
        }
        sync()
    }

    private fun saveQueue(ledger: PersonalLedger) {
        if (ledger !== data) return
        val s = session ?: return
        val key = queueKey(s, consent ?: return)
        if (temporary) volatileEdits[key] = ledger.encode()
        else prefs.edit().putString(key, ledger.encode()).apply()
    }

    private fun invalidate() {
        stop()
        status = "个人身份或权限已变更，已停止同步。请重新核对姓名。"
    }

    private suspend fun pull(api: PersonalApi, identity: PersonalIdentity, ledger: PersonalLedger) {
        do {
            val page = api.pull(identity, ledger.cursor)
            ledger.page(page)
        } while (page.more)
    }

    fun sync(debounce: Boolean = false) {
        val s = session ?: return
        val expected = consent ?: return
        if (work?.isActive == true) return
        timer?.cancel()
        work =
            scope.launch {
                if (debounce) delay(250)
                busy = true
                try {
                    val api = api(s)
                    val identity = api.identity()
                    if (identity.scope(s.home.origin) != expected) {
                        invalidate()
                        return@launch
                    }
                    val existing = data
                    val ledger =
                        existing
                            ?: run {
                                // No cache access until the full binding tuple has been
                                // revalidated.
                                val key = queueKey(s, expected)
                                val queued =
                                    if (temporary) volatileEdits[key] ?: "[]"
                                    else prefs.getString(key, "[]") ?: "[]"
                                val restored =
                                    withContext(Dispatchers.Default) { personalEdits(queued) }
                                val fresh =
                                    PersonalLedger(restored) {
                                        data?.let(::saveQueue)
                                        sync(debounce = true)
                                    }
                                pull(api, identity, fresh)
                                binding = identity.binding
                                data = fresh
                                fresh
                            }
                    name = identity.name
                    var conflict = false
                    var needsPull = existing != null
                    do {
                        val edits = ledger.batch()
                        if (edits.isNotEmpty()) {
                            val reply = api.push(identity, edits)
                            ledger.acknowledge(edits, reply)
                            saveQueue(ledger)
                            if (reply.conflicts.isNotEmpty()) conflict = true
                            needsPull = true
                        } else {
                            if (needsPull) pull(api, identity, ledger)
                            needsPull = false
                        }
                    } while (needsPull || ledger.batch().isNotEmpty())
                    status = if (conflict) "其他设备已修改记录，已保留电脑上的版本" else "个人记录已同步"
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if ((e as? HttpFailure)?.status in setOf(401, 403, 409)) invalidate()
                    else status = if (data == null) "暂时无法核对个人记录，请重试" else "连接中断，待同步的修改将在重连后核对"
                } finally {
                    if (isActive) {
                        busy = false
                        if (foreground && enabled) {
                            timer =
                                scope.launch {
                                    delay(60_000)
                                    sync()
                                }
                        }
                    }
                }
            }
    }
}
