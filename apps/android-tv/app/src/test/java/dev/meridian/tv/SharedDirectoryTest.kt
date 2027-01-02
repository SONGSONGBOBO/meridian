package dev.meridian.tv

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SharedDirectoryTest {
    private val home = MockWebServer()
    private val other = MockWebServer()
    private val origin
        get() = "http://127.0.0.1:${home.port}"

    private val peerOrigin
        get() = "http://127.0.0.1:${other.port}"

    private val api by lazy { Server.direct(origin, "primary-device") }
    private val vod = "7".repeat(32)
    private val music = "8920d720-d3cf-4465-a065-1d17e1873186"

    private fun response(body: String) =
        MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun directory(
        kind: String = "live",
        id: String = "first",
        peer: String = "null",
        available: Boolean = true,
    ) =
        """{"groups":[{"id":"family","name":"家","host":"客厅","entries":[
        {"id":"publication","name":"儿童","kind":"$kind","localId":"$id","peer":$peer,
        "owner":"电脑","available":$available,"count":3,"alternates":[
        {"peer":"spare","owner":"书房","localId":"second"}]}]}]}"""

    private fun peers(group: String = "family", address: String = peerOrigin) =
        response(
            """{"groups":[{"id":"$group","name":"家","servers":[
        {"id":"spare","origin":"$address","name":"书房"}]}]}"""
        )

    private fun MockWebServer.info() {
        enqueue(response("""{"shareRootName":"电脑","workspaceId":"api-workspace"}"""))
        enqueue(
            response(
                """{"rootId":"folder","serverId":"abc","music":true,"liveTv":true,"vod":true}"""
            )
        )
    }

    private val live =
        response(
            """{"workspaceId":"active","channels":[
        {"id":"only","name":"少儿","lines":[{"id":"a","sourceId":"first"},{"id":"b","sourceId":"second"}]},
        {"id":"excluded","name":"另一个台","lines":[{"id":"c","sourceId":"hidden"}]}]}"""
        )

    @After
    fun finish() {
        home.shutdown()
        other.shutdown()
    }

    @Test
    fun legacyAndInvalidNodesFailClosed() = runBlocking {
        assertTrue(runCatching { Server.direct(origin, "mg1.spare.transient") }.isFailure)
        home.enqueue(MockResponse().setResponseCode(404))
        assertTrue(api.sharedGroups().isEmpty())
        val request = home.takeRequest()
        assertEquals("GET", request.method)
        assertEquals("/api/sync/directory", request.path)
        assertEquals("Bearer primary-device", request.getHeader("Authorization"))
        val malformed =
            JSONObject(
                """{"groups":[{"id":"group","name":"http://bad/secret","host":"C:\\secret","entries":[
            {"id":"a","kind":"live","available":true,"owner":"host","health":"Authorization: abc","name":"token=secret"},
            {"id":"b","kind":"music","available":true,"peer":"","name":"N"},
            {"id":"c","kind":"live","available":true,"peer":"http://8.8.8.8","name":"N"},
            {"id":"d","kind":"vod","available":true,"peer":null,"localId":"../../source"},
            {"id":"e","kind":"book","available":true,"peer":null},
            {"id":"f","kind":"vod","available":false,"peer":null}
            ]}]}"""
            )
        val group = parseSharedGroups(malformed).single()
        assertEquals(6, group.entries.size)
        assertTrue(group.entries.none { it.canOpen })
        assertFalse(group.toString().contains("secret"))
        assertFalse(group.toString().contains("Authorization"))
        assertEquals(SharedKind.BOOK, group.entries[4].kind)
    }

    @Test
    fun directVisitUsesOnlyPublishedLiveLinesAndGuideUsesExistingChannelList() = runBlocking {
        for (kind in listOf("live", "guide")) {
            val raw = directory(kind)
            val entry = parseSharedGroups(JSONObject(raw)).single().entries.single()
            home.enqueue(response(raw))
            home.info()
            home.enqueue(live)
            val visit = api.openShared("family", entry, entry.nodes.first()) as SharedVisit.Live
            assertSame(api, visit.session.server)
            assertEquals("api-workspace", visit.session.info.workspace)
            if (kind == "live") {
                val only = visit.catalog.channels.single()
                assertEquals("only", only.remoteId)
                assertEquals("a", only.lines.single().id)
            } else assertEquals(2, visit.catalog.channels.size)
            repeat(4) {
                assertEquals("Bearer primary-device", home.takeRequest().getHeader("Authorization"))
            }
        }
        assertEquals(0, other.requestCount)
    }

    @Test
    fun backupUsesCurrentGroupOnlyAndNeverForwardsPairingOrPersonalRequests() = runBlocking {
        val raw = directory()
        val entry = parseSharedGroups(JSONObject(raw)).single().entries.single()
        home.enqueue(response(raw))
        home.enqueue(peers())
        home.enqueue(response("""{"origin":"$peerOrigin","token":"mg1.spare.delegated"}"""))
        other.info()
        other.enqueue(live)
        val visit = api.openShared("family", entry, entry.nodes.last()) as SharedVisit.Live
        assertSame(api, visit.session.home)
        assertEquals("spare", visit.session.server.peer?.id)
        assertEquals("b", visit.catalog.channels.single().lines.single().id)
        assertEquals("/api/sync/directory", home.takeRequest().path)
        assertEquals("/api/share-groups", home.takeRequest().path)
        val launch = home.takeRequest()
        assertEquals("POST", launch.method)
        assertEquals("/api/share-groups/launch", launch.path)
        assertEquals("Bearer primary-device", launch.getHeader("Authorization"))
        assertEquals("""{"peer":"spare"}""", launch.body.readUtf8())
        repeat(3) {
            val request = other.takeRequest()
            assertEquals("Bearer mg1.spare.delegated", request.getHeader("Authorization"))
            assertTrue(
                request.path in setOf("/api/system", "/api/capabilities", "/api/live/catalog")
            )
        }
        assertTrue(runCatching { visit.session.server.sharedGroups() }.isFailure)
        assertEquals(3, other.requestCount)
    }

    @Test
    fun withdrawnForeignAndUnsafePeersNeverReachLaunch() = runBlocking {
        val raw = directory()
        val item = parseSharedGroups(JSONObject(raw)).single().entries.single()
        val node = item.nodes.last()
        suspend fun blocked() =
            assertTrue(runCatching { api.openShared("family", item, node) }.isFailure)
        home.enqueue(response(directory(available = false)))
        blocked()
        home.enqueue(response(raw))
        home.enqueue(peers(group = "other-family"))
        blocked()
        home.enqueue(response(raw))
        home.enqueue(peers(address = "http://1.1.1.1:9001"))
        blocked()
        assertEquals(5, home.requestCount)
        repeat(5) { assertEquals("GET", home.takeRequest().method) }
        assertEquals(0, other.requestCount)
        home.enqueue(response(raw))
        home.enqueue(peers())
        home.enqueue(response("""{"origin":"$origin","token":"mg1.spare.wrong-target"}"""))
        blocked()
        home.enqueue(response(raw))
        home.enqueue(peers())
        home.enqueue(response("""{"origin":"$peerOrigin","token":"mg1.spare.bad\nheader"}"""))
        blocked()
        assertEquals(0, other.requestCount)
    }

    @Test
    fun vodAndMusicVerifySourceAccessAndDoNotFallBackToUnrelatedRows() = runBlocking {
        for (kind in listOf("vod", "music")) {
            val id = if (kind == "vod") vod else music
            val raw = directory(kind, id)
            val item = parseSharedGroups(JSONObject(raw)).single().entries.single()
            val version = "8".repeat(32)
            for (enabled in listOf(true, false)) {
                home.enqueue(response(raw))
                home.info()
                home.enqueue(
                    response(
                        """{"workspaceId":"scope","sources":[
                        {"id":"$id","enabled":$enabled,"shared":true,"version":"$version","name":"片库"},
                        {"id":"$version","enabled":true,"shared":false,"version":"$version","name":"其他"}]}"""
                    )
                )
                val result = runCatching { api.openShared("family", item, item.nodes.first()) }
                if (enabled) {
                    if (kind == "vod")
                        assertEquals(
                            id,
                            (result.getOrThrow() as SharedVisit.Vod).gateway.sources.single().id,
                        )
                    else assertEquals(id, (result.getOrThrow() as SharedVisit.Music).source)
                } else assertTrue(result.exceptionOrNull() is SourceUnavailable)
            }
        }
        assertEquals(0, other.requestCount)
    }
}
