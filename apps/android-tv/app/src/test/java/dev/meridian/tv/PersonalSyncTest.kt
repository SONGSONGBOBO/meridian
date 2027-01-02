package dev.meridian.tv

import android.content.Context
import kotlinx.coroutines.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PersonalSyncTest {
    private val context
        get() = RuntimeEnvironment.getApplication() as Context

    private val film = Media("授权文件夹/电影.MP4", "原始标题", "video", 13872, 1700012345678, 90000)
    private val key = "921c47eaf94b920e52056aabffeecc349ccea34daa58e331befe0ebe04a2ce71"
    private val uid = "f".repeat(64)
    private val identity = PersonalIdentity("小梅", "owner", "p", "binding")

    private fun me(binding: String = "binding", profile: String = "p", space: String = "owner") =
        MockResponse()
            .setBody(
                """{"name":"小梅","profileId":"$profile","bindingId":"$binding","spaceId":"$space","revision":0}"""
            )

    private fun page(items: String = "", cursor: Long = 0, more: Boolean = false) =
        MockResponse().setBody("""{"items":[$items],"cursor":$cursor,"more":$more}""")

    private fun row(kind: String, value: String, rev: Long, hash: String = key) =
        """{"kind":"$kind","key":"$hash","value":$value,"revision":$rev,"updatedAt":1700000000000}"""

    private fun session(server: MockWebServer, workspace: String = "workspace"): Session {
        val target = Server.direct("127.0.0.1:${server.port}", "device-only")
        return Session(
            target,
            ServerInfo("电脑", "server/root", true, true, true, workspace = workspace),
            target,
        )
    }

    private suspend fun until(condition: () -> Boolean) {
        withTimeout(8000) { while (!condition()) delay(10) }
    }

    private suspend fun enable(sync: PersonalSync, host: MockWebServer, s: Session) {
        sync.attach(s)
        assertEquals(0, host.requestCount)
        host.enqueue(me())
        sync.checkName()
        until { sync.confirmName == "小梅" }
        assertFalse(sync.enabled)
        assertNull(sync.forServer(s.server))
        assertEquals(1, host.requestCount)
        host.enqueue(me())
        host.enqueue(page(row("favorite", "null", 4), 4))
        sync.confirm()
        until { sync.active && !sync.busy }
        assertEquals(3, host.requestCount)
    }

    @Test
    fun noImplicitOptInAndIdentityChangeBetweenPromptAndConfirmationAborts() = runBlocking {
        MockWebServer().use { host ->
            val life = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val sync = PersonalSync(context, life)
                sync.attach(session(host))
                sync.sync()
                sync.confirm()
                sync.foreground(false)
                sync.foreground(true)
                assertEquals(0, host.requestCount)
                host.enqueue(MockResponse().setResponseCode(403))
                sync.checkName()
                until { sync.status.isNotBlank() }
                assertFalse(sync.enabled)
                assertEquals(1, host.requestCount)
                host.enqueue(me())
                sync.checkName()
                until { sync.confirmName != null }
                host.enqueue(me(binding = "new-binding"))
                sync.confirm()
                until { !sync.enabled }
                assertFalse(sync.active)
                assertNull(sync.confirmName)
                assertEquals(3, host.requestCount)
                repeat(3) { assertEquals("/api/sync/me", host.takeRequest().path) }
            } finally {
                life.cancel()
            }
        }
    }

    @Test
    fun durableQueueRestartsOnlyAfterSameIdentityAndSendsOriginalBase() = runBlocking {
        MockWebServer().use { host ->
            val life = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val sync = PersonalSync(context, life)
                val s = session(host)
                enable(sync, host, s)
                val ledger = sync.forServer(s.server)!!
                assertNull(sync.forServer(Server.direct(s.server.origin, "different-device")))
                host.enqueue(MockResponse().setResponseCode(503))
                ledger.mark("video", key, "favorite", true)
                ledger.mark("video", key, "favorite", false)
                ledger.mark("video", key, "favorite", true)
                until { host.requestCount == 4 && !sync.busy }
                assertEquals(4L, ledger.batch().single().base)
                sync.attach(null)
                assertNull(ledger.get("favorite", key))
                val retry = PersonalSync(context, life)
                val next = session(host, "new-runtime-workspace")
                val deleted = row("favorite", "null", 9)
                host.enqueue(me())
                host.enqueue(page(deleted, 9))
                host.enqueue(MockResponse().setBody("""{"applied":[],"conflicts":[$deleted]}"""))
                host.enqueue(page(cursor = 9))
                retry.attach(next)
                assertNull(retry.forServer(next.server))
                until { host.requestCount >= 8 && !retry.busy }
                assertEquals(8, host.requestCount)
                val requests = List(8) { host.takeRequest() }
                assertEquals(
                    listOf(
                        "/api/sync/me",
                        "/api/sync/me/pull",
                        "/api/sync/me/push",
                        "/api/sync/me/pull",
                    ),
                    requests.takeLast(4).map { it.path },
                )
                val sent = requests[6]
                assertEquals("new-runtime-workspace", sent.getHeader("X-Meridian-Workspace"))
                val edits = JSONObject(sent.body.readUtf8()).getJSONArray("changes")
                assertEquals(1, edits.length())
                assertEquals(4L, edits.getJSONObject(0).getLong("base"))
                val active = retry.forServer(next.server)!!
                assertNull(active.get("favorite", key)!!.value)
                assertEquals(9L, active.get("favorite", key)!!.revision)
                assertTrue(active.batch().isEmpty())
                assertTrue(retry.status.contains("保留"))
                retry.stop()
                assertFalse(retry.enabled)
            } finally {
                life.cancel()
            }
        }
    }

    @Test
    fun eachIdentityComponentAndAuthorizationFailureStopsWithoutReplayingEdits() = runBlocking {
        for (invalid in
            listOf(
                me(binding = "b2"),
                me(space = "s2"),
                me(profile = "p2"),
                MockResponse().setResponseCode(401),
                MockResponse().setResponseCode(403),
                MockResponse().setResponseCode(409),
            )) {
            MockWebServer().use { host ->
                val life = CoroutineScope(coroutineContext + SupervisorJob())
                try {
                    val s = session(host)
                    val sync = PersonalSync(context, life)
                    enable(sync, host, s)
                    val old = sync.forServer(s.server)!!
                    old.videoProgress(key, 10000, 50000)
                    host.enqueue(invalid)
                    sync.attach(session(host))
                    until { !sync.enabled }
                    sync.sync()
                    assertFalse(sync.active)
                    assertEquals(4, host.requestCount)
                    assertNull(old.get("playback", key))
                    sync.attach(session(host))
                    assertFalse(sync.enabled)
                    assertEquals(4, host.requestCount)
                } finally {
                    life.cancel()
                }
            }
        }
    }

    @Test
    fun revokedDuringPushErasesPendingChangesAndCannotWriteFromOldCallbacks() = runBlocking {
        MockWebServer().use { host ->
            val life = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val s = session(host)
                val sync = PersonalSync(context, life)
                enable(sync, host, s)
                val data = sync.forServer(s.server)!!
                host.enqueue(me())
                host.enqueue(MockResponse().setResponseCode(409))
                data.videoProgress(key, 32000, 68000)
                until { !sync.enabled }
                data.videoProgress(key, 33000, 68000)
                assertNull(sync.forServer(s.server))
                assertTrue(data.batch().isEmpty())
                assertNull(sync.vodBinding(s.server))
                assertEquals(5, host.requestCount)
                assertEquals("/api/sync/me/push", List(5) { host.takeRequest() }.last().path)
                sync.attach(s)
                assertFalse(sync.enabled)
                assertEquals(5, host.requestCount)
            } finally {
                life.cancel()
            }
        }
    }

    @Test
    fun delegatedWorkspaceRequiresVerifiedProfileAndKeepsHomeEditsSeparate() = runBlocking {
        MockWebServer().use { host ->
            MockWebServer().use { target ->
                val life = CoroutineScope(coroutineContext + SupervisorJob())
                try {
                    val home = session(host)
                    val sync = PersonalSync(context, life)
                    enable(sync, host, home)
                    val address = "http://127.0.0.1:" + target.port
                    host.enqueue(
                        MockResponse()
                            .setBody("""{"origin":"$address","token":"mg1.member.temporary"}""")
                    )
                    val guest = home.server.connect(Peer("书房", "家人", "member", address))
                    val next =
                        Session(
                            guest,
                            home.info.copy(workspace = "guest-workspace", vod = true),
                            home.server,
                        )
                    sync.forServer(home.server)!!.mark("video", key, "favorite", true)
                    target.enqueue(me())
                    target.enqueue(page())
                    sync.switchTo(next, false)
                    until { sync.active && !sync.busy }
                    assertNull(sync.forServer(home.server))
                    assertNull(sync.vodBinding(guest))
                    assertTrue(sync.forServer(guest)!!.batch().isEmpty())
                    val checked = target.takeRequest()
                    assertEquals("/api/sync/me", checked.path)
                    assertEquals("Bearer mg1.member.temporary", checked.getHeader("Authorization"))
                    val pulled = target.takeRequest()
                    assertEquals("/api/sync/me/pull", pulled.path)
                    assertEquals("guest-workspace", pulled.getHeader("X-Meridian-Workspace"))
                    assertNull(pulled.getHeader("X-Meridian-Personal"))
                    target.enqueue(
                        MockResponse().setBody("""{"workspaceId":"guest-workspace","sources":[]}""")
                    )
                    val gateway = VodGateway.connect(next)
                    assertTrue(runCatching { gateway.shelf("binding") }.isFailure)
                    assertEquals(3, target.requestCount)
                    target.enqueue(MockResponse().setResponseCode(401))
                    sync.sync()
                    until { !sync.enabled }
                    assertEquals(4, target.requestCount)
                    assertEquals(4, host.requestCount)
                } finally {
                    life.cancel()
                }
            }
        }
    }

    @Test
    fun musicAndWatchedUseSharedFingerprintsAndReaderPreferencesDoNotBlockThePage() = runBlocking {
        val audio = MusicTrack("host", "t-12", "v1", "清晨", "", "", "", 80000, false)
        val musicKey = "994e9e37e0f39e49b3ee9eef21d3e70a90cc27498d742569f3d575fdeb062040"
        assertEquals(musicKey, audio.musicKey())
        assertNull(audio.copy(source = "file").musicKey())
        assertNull(audio.copy(source = "device").musicKey())
        assertNull(audio.copy(id = "D:\\音乐\\原始文件").musicKey())
        val series = vodKeyFor(uid)!!
        val watched = "0e5f51cc3ae4af249465e8fdcb731911ae07e6dd6f6353d031791133f98eb77e"
        assertEquals(watched, watchedKey(series, 4))
        val reader = syncHash("preference\nreader")
        val contents =
            listOf(
                row("preference", """{"theme":"white","zoom":1}""", 1, reader),
                row("watched", """{"series":"$series","index":4}""", 2, watched),
                row(
                    "preference",
                    """{"rate":1.25,"repeat":"one","shuffle":true}""",
                    3,
                    musicPreferenceKey,
                ),
                row("favorite", """{"media":"music"}""", 4, musicKey),
                row("playback", """{"seconds":22.5,"duration":80}""", 5, musicKey),
            )
        MockWebServer().use { host ->
            val api = PersonalApi(session(host).server, "scope")
            host.enqueue(page(contents.joinToString(","), 5))
            val ledger = PersonalLedger()
            ledger.page(api.pull(identity, 0))
            assertEquals(5L, ledger.cursor)
            assertEquals(setOf(5), ledger.vodRecord(uid, "追剧")!!.watched)
            assertEquals(PersonalValue.MusicPref(1.25, "one", true), ledger.musicPrefs())
            assertEquals(22500L, ledger.musicResume(audio))
            assertEquals(0L, ledger.musicResume(audio.copy(duration = 90000)))
            assertTrue(ledger.musicItems(emptyMap(), "favorite").isEmpty())
            assertEquals(listOf(audio), ledger.musicItems(mapOf(musicKey to audio), "favorite"))
            ledger.musicProgress(audio, 79500, 80000)
            assertEquals(0L, ledger.musicResume(audio))
            assertEquals(PersonalValue.Mark("music"), ledger.get("history", musicKey)!!.value)
            ledger.watched(uid, 4, false)
            val removal = ledger.batch().single { it.id.kind == "watched" }
            assertEquals(2L, removal.base)
            assertNull(removal.value)
            ledger.episode(uid, 5, 50000, 50000, true)
            assertEquals(setOf(6), ledger.vodRecord(uid, "剧目")!!.watched)
            ledger.clearVod(uid)
            assertNull(ledger.vodRecord(uid, "剧目"))
            assertFalse(ledger.encode().contains("清晨"))
            assertEquals(ledger.batch(), personalEdits(ledger.encode()))
        }
    }

    @Test
    fun musicShelfMatchesOnlyCurrentSourcesAndStoresNoPersonalMarksOnDevice() = runBlocking {
        MockWebServer().use { host ->
            val ledger = PersonalLedger()
            val deck = MusicDeck(context, session(host), ledger)
            val id = "65b90547-c878-4eaf-9995-819f4851ddb3"
            val source = MusicOrigin(id, "书房", true, "v1")
            val track = MusicTrack(id, "t-12", "v1", "夜曲", "", "", "", 20000, false)
            val allowed = MusicIndex("workspace", listOf(source))
            try {
                deck.shelf.attach(allowed)
                deck.catalog(allowed, listOf(track))
                deck.toggleLike(track)
                ledger.musicProgress(track, 5400L, track.duration)
                assertEquals(listOf(track), deck.profile.liked)
                assertEquals(listOf(track), deck.profile.recent)
                assertTrue(
                    deck.shelf.profile.liked.isEmpty() && deck.shelf.profile.recent.isEmpty()
                )
                deck.cycle()
                deck.shuffle()
                deck.cycleRate()
                assertEquals(PersonalValue.MusicPref(1.25, "one", true), ledger.musicPrefs())
                deck.clearRecent()
                assertTrue(deck.profile.recent.isEmpty())
                assertTrue(deck.profile.liked.isNotEmpty())
                deck.catalog(allowed.copy(sources = emptyList()), emptyList())
                assertTrue(deck.profile.liked.isEmpty())
                assertEquals(0, host.requestCount)
            } finally {
                deck.release()
            }
        }
    }

    @Test
    fun canonicalHashesUseExactBasenameAndNeverExportTitles() {
        assertEquals(key, film.videoKey())
        assertEquals(key, film.copy(path = "X:\\其他路径\\电影.MP4").videoKey())
        assertNotEquals(key, film.copy(path = "电影.mp4").videoKey())
        assertNull(film.copy(bytes = 0).videoKey())
        assertNull(film.copy(modified = 0).videoKey())
        assertNull(film.copy(kind = "audio").videoKey())
        assertEquals(
            "69f9b678b541944b269c53af50f2ab83998651ce49465922bc2b98da3300c2ad",
            vodKeyFor(uid),
        )
        assertEquals(
            "463ee5ee7e3bf7588d0c977a727e375d578838c36c09d95a5e2a2a664d050f08",
            videoPreferenceKey,
        )
        val data = PersonalLedger()
        data.videoProgress(key, 12300, film.duration)
        data.mark("video", key, "favorite", true)
        val text = data.encode()
        assertFalse(text.contains("电影"))
        assertFalse(text.contains("原始标题"))
        assertEquals(3, personalEdits(text).size)
        assertEquals(12300L, data.recordFor(film, key)!!.position)
        assertTrue(data.recordFor(film, key)!!.favorite)
        data.videoProgress(key, 89000, film.duration)
        assertEquals(0L, data.recordFor(film, key)!!.position)
        data.clearVideoHistory(listOf(data.recordFor(film, key)!!))
        val deletion = data.batch().associateBy { it.id.kind }
        assertSame(JSONObject.NULL, deletion.getValue("playback").json().get("value"))
        assertSame(JSONObject.NULL, deletion.getValue("history").json().get("value"))
        assertNotNull(deletion.getValue("favorite").value)
        assertTrue(data.recordFor(film, key)!!.favorite)
    }

    @Test
    fun pendingOriginalBasesTombstonesAndConcurrentAcksAreIndependentOfCursor() {
        val ledger = PersonalLedger()
        val id = PersonalKey("favorite", key)
        val mark = PersonalValue.Mark("video")
        val existing = PersonalItem(id, 8, null, 42)
        ledger.page(PersonalPage(listOf(existing), 8, false))
        ledger.edit(key, "favorite" to mark)
        val sent = ledger.batch()
        assertEquals(8L, sent.single().base)
        ledger.edit(key, "favorite" to null)
        ledger.acknowledge(
            sent,
            PersonalAck(listOf(existing.copy(revision = 9, value = mark)), emptyList()),
        )
        assertEquals(8L, ledger.cursor)
        assertEquals(9L, ledger.batch().single().base)
        assertNull(ledger.batch().single().value)
        ledger.edit(key, "favorite" to mark)
        ledger.page(PersonalPage(listOf(existing.copy(revision = 11)), 11, false))
        val saved = PersonalLedger(personalEdits(ledger.encode()))
        assertEquals(9L, saved.batch().single().base)
        ledger.acknowledge(
            ledger.batch(),
            PersonalAck(emptyList(), listOf(existing.copy(revision = 11))),
        )
        assertTrue(ledger.batch().isEmpty())
        assertNull(ledger.get("favorite", key)!!.value)
        assertEquals(11L, ledger.get("favorite", key)!!.revision)
        ledger.close()
        ledger.edit(key, "favorite" to mark)
        assertTrue(ledger.batch().isEmpty())
        assertNull(ledger.get("favorite", key))
    }

    @Test
    fun conflictStopsAutomaticPlaybackResurrectionUntilExplicitPlay() {
        val data = PersonalLedger()
        data.videoProgress(key, 10000, 50000)
        val conflicts = data.batch().mapIndexed { i, row -> PersonalItem(row.id, i + 1L, null, 3) }
        data.acknowledge(data.batch(), PersonalAck(emptyList(), conflicts))
        data.videoProgress(key, 11000, 50000)
        assertTrue(data.batch().isEmpty())
        assertNull(data.recordFor(film, key))
        data.beginPlayback(key)
        data.videoProgress(key, 15000, 50000)
        assertEquals(listOf(1L, 2L), data.batch().map { it.base })
    }

    @Test
    fun backgroundPullDeletionAndLargeClearKeepOriginalRevisions() {
        var writes = 0
        val data = PersonalLedger { writes++ }
        data.beginPlayback(key)
        data.page(
            PersonalPage(
                listOf(PersonalItem(PersonalKey("playback", key), 9L, null, 100)),
                9,
                false,
            )
        )
        data.videoProgress(key, 16000, 30000)
        assertEquals(0, writes)
        val records = (0..100).map { n -> Record(film.copy(path = "$n.mp4"), 12000, false, 22) }
        data.clearVideoHistory(records)
        assertEquals(1, writes)
        assertEquals(202, personalEdits(data.encode()).size)
        assertEquals(100, data.batch().size)
        assertEquals(100, data.batch().distinctBy { it.id }.size)
    }

    @Test
    fun vodLiveAndPreferenceJoinOnlyAuthorizedBusinessIds() {
        val data = PersonalLedger()
        val h = vodKeyFor(uid)!!
        data.mark("vod", h, "follow", true)
        data.mark("vod", h, "favorite", true)
        data.episode(uid, 2, 34000L, 90000L, false)
        val saved = data.vodRecord(uid, "作品")!!
        assertTrue(saved.favorite && saved.following)
        assertEquals(2, saved.index)
        assertEquals(34000L, saved.position)
        assertNull(data.vodRecord("c".repeat(64), "同名作品"))
        data.episode(uid, 2, 90000L, 90000L, true)
        assertTrue(data.vodRecord(uid, "作品")!!.finished)
        assertEquals(0L, data.vodRecord(uid, "作品")!!.position)
        val channel = LiveChannel("a", "频道", 1, "分组", emptyList(), remoteId = "channelId")
        val id = "9efe3c0ae2a55f9e56adb1fb03ab7ca9aa59763905908bd9efb8879379ddadef"
        data.mark("live", id, "favorite", true)
        assertEquals(listOf("a"), data.liveMarks(listOf(channel), "favorite"))
        assertTrue(data.liveMarks(listOf(channel.copy(remoteId = null)), "favorite").isEmpty())
        data.preference(rate = 1.5)
        data.preference(autoNext = false)
        assertEquals(PersonalValue.Preference(1.5, false), data.preferences())
        assertEquals(data.batch(), personalEdits(data.encode()))
    }

    @Test
    fun personalRequestsCarryOnlyAllowedFieldsAndCurrentWorkspace() = runBlocking {
        MockWebServer().use { host ->
            val api = PersonalApi(session(host).server, "current-workspace")
            host.enqueue(me())
            assertEquals(identity, api.identity())
            val first = row("favorite", """{"media":"video"}""", 1)
            val deleted = row("favorite", "null", 3)
            val book = row("reading", """{"section":1,"sections":2,"fraction":0.2}""", 2)
            host.enqueue(page("$first,$book", 2, true))
            host.enqueue(page(deleted, 3))
            val one = api.pull(identity, 0)
            assertTrue(one.more)
            assertEquals(1, one.items.size)
            val two = api.pull(identity, one.cursor)
            assertNull(two.items.single().value)
            assertEquals(3L, two.cursor)
            host.enqueue(MockResponse().setBody("""{"applied":[],"conflicts":[$deleted]}"""))
            val changes =
                listOf(PersonalEdit(PersonalKey("favorite", key), 1, PersonalValue.Mark("video")))
            assertEquals(3L, api.push(identity, changes).conflicts.single().revision)
            val requests = List(4) { host.takeRequest() }
            assertEquals(
                listOf(
                    "/api/sync/me",
                    "/api/sync/me/pull",
                    "/api/sync/me/pull",
                    "/api/sync/me/push",
                ),
                requests.map { it.path },
            )
            for (request in requests) {
                assertEquals("Bearer device-only", request.getHeader("Authorization"))
                assertEquals("no-store", request.getHeader("Cache-Control"))
                assertNull(request.getHeader("Cookie"))
                if (request.method == "POST") {
                    assertEquals("current-workspace", request.getHeader("X-Meridian-Workspace"))
                    assertTrue(request.getHeader("Content-Type")!!.startsWith("application/json"))
                    val body = JSONObject(request.body.clone().readUtf8())
                    assertEquals(
                        setOf("bindingId", if (body.has("after")) "after" else "changes"),
                        body.keys().asSequence().toSet(),
                    )
                    assertEquals("binding", body.getString("bindingId"))
                } else assertNull(request.getHeader("X-Meridian-Workspace"))
            }
            assertEquals(2L, JSONObject(requests[2].body.readUtf8()).getLong("after"))
            val edit =
                JSONObject(requests.last().body.readUtf8()).getJSONArray("changes").getJSONObject(0)
            assertEquals(setOf("kind", "key", "base", "value"), edit.keys().asSequence().toSet())
            assertEquals(1L, edit.getLong("base"))
            assertTrue(runCatching { api.push(identity, changes + changes) }.isFailure)
            assertTrue(runCatching { api.push(identity, emptyList()) }.isFailure)
            assertEquals(4, host.requestCount)
        }
    }

    @Test
    fun rejectsRedirectWrongAckAndNonAdvancingPages() = runBlocking {
        MockWebServer().use { host ->
            MockWebServer().use { forbidden ->
                val api = PersonalApi(session(host).server, "workspace")
                host.enqueue(
                    MockResponse()
                        .setResponseCode(307)
                        .setHeader("Location", forbidden.url("/secret"))
                )
                assertTrue(runCatching { api.identity() }.exceptionOrNull() is HttpFailure)
                assertEquals(0, forbidden.requestCount)
                host.enqueue(page(cursor = 4, more = true))
                assertTrue(runCatching { api.pull(identity, 4) }.isFailure)
                host.enqueue(MockResponse().setBody("""{"applied":[],"conflicts":[]}"""))
                val edit =
                    PersonalEdit(PersonalKey("favorite", key), 0, PersonalValue.Mark("video"))
                assertTrue(runCatching { api.push(identity, listOf(edit)) }.isFailure)
            }
        }
    }
}
