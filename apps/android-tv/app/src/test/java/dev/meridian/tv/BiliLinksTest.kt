package dev.meridian.tv

import org.junit.Assert.*
import org.junit.Test

class BiliLinksTest {
    @Test
    fun routesAndParts() {
        val base = "https://www.bilibili.com/video/BV1B7411m7LV/"
        assertEquals(base, BiliLinks.resolve(" BV1B7411m7LV "))
        assertEquals(base + "?p=2", BiliLinks.resolve("BV1B7411m7LV?p=2"))
        assertEquals(
            base + "?p=3&t=15",
            BiliLinks.resolve(
                "【视频】 https://m.bilibili.com/video/BV1B7411m7LV?p=3&spm_id_from=123&t=15"
            ),
        )
        assertEquals("https://www.bilibili.com/video/av1234/", BiliLinks.resolve("av1234"))
        assertEquals(
            "https://www.bilibili.com/bangumi/play/ep123",
            BiliLinks.resolve("https://www.bilibili.com/bangumi/play/ep123?share_source=copy"),
        )
        assertEquals(
            "https://b23.tv/test",
            BiliLinks.resolve("分享 https://b23.tv/test?share_session_id=foo"),
        )
        assertTrue(BiliLinks.resolve("海风 & 风景 + #1")!!.contains("keyword=%E6%B5%B7"))
        val part = base + "?p=4&t=123"
        assertEquals(part, BiliLinks.counterpart(BiliLinks.counterpart(part)!!))
        assertNull(BiliLinks.counterpart("https://evil.test/video/BV1B7411m7LV/"))
        assertNull(BiliLinks.counterpart("https://www.bilibili.com/bangumi/play/ep123"))
        assertTrue(BiliLinks.page(BiliLinks.LOGIN))
        assertTrue(BiliLinks.resource("https://i0.hdslb.com/bfs/cover/photo.png"))
        assertFalse(BiliLinks.page("https://i0.hdslb.com/bfs/cover/photo.png"))
    }

    @Test
    fun noForeignNavigation() {
        for (url in
            listOf(
                "about:blank",
                "intent://video",
                "javascript:alert(1)",
                "file:///private",
                "https://bilibili.com.evil.test/video/av1",
                "https://127.0.0.1:9001",
                "https://notbilibili.com/",
                "https://user@bilibili.com/",
                "https://www.bilibili.com:8234",
                "https://bilibili.com@localhost/",
                "https://evil.test\\@www.bilibili.com/video/av123",
                "https://b23.tv@evil.test/xyz",
            )) {
            assertFalse(url, BiliLinks.page(url))
            assertNull(url, BiliLinks.resolve(url))
        }
        assertFalse(BiliLinks.resource("http://127.0.0.1:9001/api/system"))
        assertFalse(BiliLinks.resource("https://192.168.2.3/sensitive"))
        assertNull(
            BiliLinks.resolve("https://passport.bilibili.com/login?url=https://external.test")
        )
        assertNull(BiliLinks.resolve("https://www.bilibili.com/blackboard/x"))
    }
}
