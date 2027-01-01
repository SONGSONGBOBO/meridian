package dev.meridian.tv

import org.junit.Assert.*
import org.junit.Test

class ModelTest {
    @Test
    fun artworkBudgetScalesWithMemoryClass() {
        assertEquals(12, artBudgetMiB(128, true))
        assertEquals(8, artBudgetMiB(48, true))
        assertEquals(28, artBudgetMiB(256, false))
        assertEquals(16, artBudgetMiB(96, false))
    }

    @Test
    fun explicitLanOnly() {
        assertEquals("http://192.168.0.4:9001", lanOrigin("192.168.0.4"))
        assertEquals("http://10.0.0.9:3000", lanOrigin("http://10.0.0.9:3000/"))
        for (bad in
            listOf(
                "https://foo.example",
                "10.0.0.2/a",
                "user@10.0.0.2",
                "8.8.8.8",
                "192.168.1.04",
                "169.254.169.254",
                "10.0.0.5:99999",
                "172.32.0.2",
            )) assertTrue(bad, runCatching { lanOrigin(bad) }.isFailure)
    }

    @Test
    fun versionAndEndAreRespected() {
        val film = Media("电影.mp4", "电影", "video", 990L, 10L, 190_000)
        val record = Record(film, 30_000, false, 1000)
        assertEquals(30_000L, resumePoint(record, film))
        assertEquals(0L, resumePoint(record, film.copy(modified = 20)))
        assertEquals(0L, resumePoint(record, film.copy(bytes = 200)))
        assertEquals(0L, resumePoint(record, film.copy(path = "other.mp4")))
        assertEquals(0L, savedPosition(189_000, film.duration))
        assertEquals(30_000L, savedPosition(30_000, film.duration))
    }
}
