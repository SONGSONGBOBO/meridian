package dev.meridian.tv

import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

private val opaqueId = Regex("""[a-zA-Z0-9_.:-]{1,180}""")
private val privateText =
    Regex(
        """(?i)[/\\?#=@]|\p{Cc}|\p{Cf}|\b(?:www\.|bearer|authorization|cookie|token|x-meridian|mg1\.)|[a-z0-9_-]{32,}"""
    )

internal fun JSONObject.syncId(field: String): String? =
    (opt(field) as? String)?.takeIf { it != "." && it != ".." && opaqueId.matches(it) }

internal fun JSONObject.syncLabel(field: String, fallback: String, limit: Int = 48): String =
    (opt(field) as? String)
        ?.trim()
        ?.takeIf { it.isNotEmpty() && !privateText.containsMatchIn(it) }
        ?.take(limit) ?: fallback

internal enum class SharedKind(
    val wire: String,
    val title: String,
    val supported: Boolean = false,
) {
    LIVE("live", "直播", true),
    GUIDE("guide", "节目表", true),
    VOD("vod", "在线影视", true),
    MUSIC("music", "音乐", true),
    BOOK("book", "书籍"),
    PLAYLIST("playlist", "共享歌单", true),
    COLLECTION("collection", "合集", true),
    LIST("list", "清单", true),
    TAG("tag", "标签", true),
    OTHER("", "其他");

    val isList
        get() = this == LIST || this == PLAYLIST || this == COLLECTION || this == TAG
}

internal data class SharedNode(val peer: String?, val owner: String, val localId: String?)

internal data class SharedEntry(
    val id: String,
    val name: String,
    val kind: SharedKind,
    val count: Int,
    val health: String,
    val available: Boolean,
    val nodes: List<SharedNode>,
) {
    val canOpen
        get() = kind.supported && available && nodes.isNotEmpty()
}

internal data class SharedGroup(
    val id: String,
    val name: String,
    val host: String,
    val entries: List<SharedEntry>,
)

// Missing, empty and malformed peer IDs must never become a request to the home host.
// Directory records carry opaque references, never a URL or credentials.
private fun JSONObject.node(): SharedNode? {
    if (!has("peer")) return null
    val peer = if (isNull("peer")) null else syncId("peer") ?: return null
    val local = if (isNull("localId")) null else syncId("localId") ?: return null
    return SharedNode(peer, syncLabel("owner", if (peer == null) "组主机" else "组内电脑"), local)
}

internal fun parseSharedGroups(response: JSONObject): List<SharedGroup> =
    response
        .optJSONArray("groups")
        .liveObjects(256)
        .mapNotNull { group ->
            val groupId = group.syncId("id") ?: return@mapNotNull null
            val entries =
                group
                    .optJSONArray("entries")
                    .liveObjects(4096)
                    .mapNotNull entry@{ item ->
                        val id = item.syncId("id") ?: return@entry null
                        val kind =
                            SharedKind.entries.find { it.wire == item.opt("kind") }
                                ?: SharedKind.OTHER
                        val nodes =
                            listOfNotNull(item.node()) +
                                item.optJSONArray("alternates").liveObjects(64).mapNotNull {
                                    it.node()
                                }
                        SharedEntry(
                            id,
                            item.syncLabel("name", kind.title + "来源"),
                            kind,
                            item.optInt("count").coerceAtLeast(0),
                            item.syncLabel("health", "", 36),
                            item.opt("available") == true,
                            nodes.distinctBy { it.peer to it.localId },
                        )
                    }
                    .distinctBy { it.id }
            SharedGroup(
                groupId,
                group.syncLabel("name", "共享组"),
                group.syncLabel("host", "组主机"),
                entries,
            )
        }
        .distinctBy { it.id }

internal suspend fun Server.sharedGroups(): List<SharedGroup> =
    withContext(Dispatchers.Default) {
        check(peer == null)
        try {
            val request =
                Transport.request(Transport.url(origin, "/api/sync/directory"))
                    .newBuilder()
                    .header("Cache-Control", "no-store")
                    .build()
            parseSharedGroups(Transport.json(client, request))
        } catch (error: HttpFailure) {
            if (error.status == 404) emptyList() else throw error
        }
    }

// A visit lives only for the lifetime of the opened module. It never replaces the pairing,
// writes a delegated credential to Accounts, or borrows the home host's media loader.
internal sealed class SharedVisit(val session: Session) {
    class Live(session: Session, val source: String?, val catalog: LiveHost) : SharedVisit(session)

    class Vod(session: Session, val source: String?, val gateway: VodGateway) :
        SharedVisit(session)

    class Music(session: Session, val source: String, val index: MusicIndex) : SharedVisit(session)
}

internal class SourceUnavailable : IOException()

internal data class SharedList(val name: String, val kind: SharedKind, val lines: List<String>)

internal suspend fun Server.sharedList(group: SharedGroup, entry: SharedEntry): SharedList {
    if (peer != null || !entry.kind.isList || entry !in group.entries || !entry.canOpen)
        throw SourceUnavailable()
    val url =
        Transport.url(origin, "/api/sync/directory")
            .newBuilder()
            .addPathSegment(group.id)
            .addPathSegment(entry.id)
            .build()
    if (!url.encodedPath.startsWith("/api/sync/directory/")) throw SourceUnavailable()
    val doc =
        Transport.json(
            client,
            Transport.request(url).newBuilder().header("Cache-Control", "no-store").build(),
        )
    if (doc.syncId("id") != entry.id || doc.opt("kind") != entry.kind.wire)
        throw SourceUnavailable()
    val rows = doc.optJSONArray("lines") ?: throw SourceUnavailable()
    if (rows.length() !in 1..1000) throw SourceUnavailable()
    val lines =
        List(rows.length()) { i ->
            (rows.opt(i) as? String)?.trim()?.takeIf {
                it.length in 1..160 && !privateText.containsMatchIn(it)
            } ?: "此项无法显示"
        }
    return SharedList(doc.syncLabel("name", entry.name), entry.kind, lines)
}

internal suspend fun Server.openShared(
    groupId: String,
    entry: SharedEntry,
    node: SharedNode,
): SharedVisit {
    if (peer != null || !entry.canOpen || node !in entry.nodes) throw SourceUnavailable()
    // Recheck publication and membership on use. A withdrawn item, a peer from another
    // group, or a stale alternate is not an instruction to open some other catalogue.
    val current =
        sharedGroups()
            .singleOrNull { it.id == groupId }
            ?.entries
            ?.singleOrNull { it.id == entry.id && it.kind == entry.kind }
    if (current?.canOpen != true || node !in current.nodes) throw SourceUnavailable()
    val target =
        if (node.peer == null) this
        else {
            val allowed =
                peers().singleOrNull { it.id == node.peer && it.groupId == groupId }
                    ?: throw SourceUnavailable()
            connect(allowed)
        }
    val session = Session(target, target.info(), this)
    val id = node.localId
    return when (entry.kind) {
        SharedKind.LIVE,
        SharedKind.GUIDE -> {
            if (!session.info.liveTv) throw SourceUnavailable()
            // Guide IDs identify an EPG feed, not a channel or a line source. The existing
            // programme guide API resolves that feed for each authorized channel.
            val source = id.takeIf { entry.kind == SharedKind.LIVE }
            val catalog = session.liveCatalog(source)
            if (catalog.channels.isEmpty()) throw SourceUnavailable()
            SharedVisit.Live(session, source, catalog.copy(recordings = emptyList(), admin = false))
        }
        SharedKind.VOD -> {
            if (!session.info.vod) throw SourceUnavailable()
            val gateway = VodGateway.connect(session, id)
            if (gateway.sources.isEmpty()) throw SourceUnavailable()
            SharedVisit.Vod(session, id, gateway)
        }
        SharedKind.MUSIC -> {
            if (!session.info.music) throw SourceUnavailable()
            val index = target.musicIndex()
            val source =
                index.sources.firstOrNull { id == null || it.id == id } ?: throw SourceUnavailable()
            SharedVisit.Music(session, source.id, index)
        }
        else -> throw SourceUnavailable()
    }
}
