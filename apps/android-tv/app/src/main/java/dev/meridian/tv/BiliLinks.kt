package dev.meridian.tv

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * The web surface has no relationship to a Meridian server session. Validate top-level navigation
 * separately from static/media subresources.
 */
internal object BiliLinks {
    const val HOME = "https://www.bilibili.com/"
    const val POPULAR = "https://www.bilibili.com/v/popular/all/"
    const val ANIME = "https://www.bilibili.com/anime/"
    const val HISTORY = "https://www.bilibili.com/account/history"
    const val LATER = "https://www.bilibili.com/watchlater/"
    const val LOGIN = "https://passport.bilibili.com/login"
    private val videoId =
        Regex("""(?i)(BV[a-z0-9]{10}|av[0-9]{1,18})(?:[?&]p=([1-9][0-9]{0,4}))?""")
    private val shareLink = Regex("""(?i)https?://[^\s<>"'，。！【】]+""")
    private val authority = Regex("""https://[a-zA-Z0-9.-]+(?::443)?(?:[/?#].*)?""")
    private val resourceHosts =
        listOf(
            "hdslb.com",
            "bilivideo.com",
            "bilivideo.cn",
            "biliapi.com",
            "biliapi.net",
            "acgvideo.com",
            "biliimg.com",
            "biliintl.com",
            "geetest.com",
            "geevisit.com",
            "biligame.com",
            "bilicdn1.com",
            "bilicdn2.com",
            "bilicdn3.com",
        )

    private fun String.belongsTo(root: String) = this == root || endsWith("." + root)

    private fun checked(text: String): HttpUrl? {
        if (
            text.length > 8192 ||
                !authority.matches(text) ||
                text.any { it <= ' ' || it == '\\' || it == '\u007f' }
        )
            return null
        return text.toHttpUrlOrNull()?.takeIf {
            it.isHttps && it.port == 443 && it.username.isEmpty() && it.password.isEmpty()
        }
    }

    fun page(text: String): Boolean {
        val host = checked(text)?.host ?: return false
        return host.belongsTo("bilibili.com") || host == "b23.tv"
    }

    fun resource(text: String): Boolean {
        if (text.startsWith("data:") || text.startsWith("blob:")) return true
        val host = checked(text)?.host ?: return false
        return host.belongsTo("bilibili.com") ||
            host == "b23.tv" ||
            resourceHosts.any { host.belongsTo(it) }
    }

    // Both links remain on official Bilibili hosts. No media URL is extracted.
    fun counterpart(url: String): String? {
        val target = checked(url) ?: return null
        val fromPlayer =
            target.host == "player.bilibili.com" && target.encodedPath == "/player.html"
        val id =
            if (fromPlayer) {
                target.queryParameter("bvid") ?: target.queryParameter("aid")?.let { "av$it" }
            } else if (
                target.host in setOf("www.bilibili.com", "m.bilibili.com", "bilibili.com") &&
                    target.pathSegments.firstOrNull() == "video"
            )
                target.pathSegments.getOrNull(1)
            else null
        if (id == null || !videoId.matches(id)) return null
        val result =
            if (fromPlayer)
                HOME.toHttpUrlOrNull()!!.newBuilder()
                    .addPathSegment("video")
                    .addPathSegment(id)
                    .addPathSegment("")
            else
                "https://player.bilibili.com/player.html".toHttpUrlOrNull()!!.newBuilder().apply {
                    if (id.startsWith("av", true)) addQueryParameter("aid", id.drop(2))
                    else addQueryParameter("bvid", id)
                    addQueryParameter("autoplay", "0")
                }
        for (param in listOf("p", "t")) target
            .queryParameter(param)
            ?.toIntOrNull()
            ?.takeIf { it > 0 }
            ?.let { result.addQueryParameter(param, it.toString()) }
        return result.build().toString()
    }

    fun resolve(raw: String): String? {
        val input = raw.trim()
        if (input.isEmpty() || input.length > 1024) return null
        videoId.matchEntire(input)?.let {
            val id = it.groupValues[1]
            val canonical = if (id.startsWith("BV", true)) "BV" + id.drop(2) else id.lowercase()
            val p = it.groupValues[2]
            return HOME + "video/" + canonical + "/" + (if (p.isEmpty()) "" else "?p=" + p)
        }
        val shortForm =
            input.startsWith("b23.tv/") ||
                input.startsWith("www.bilibili.com/") ||
                input.startsWith("bilibili.com/") ||
                input.startsWith("m.bilibili.com/")
        val link = if (shortForm) "https://$input" else shareLink.find(input)?.value
        if (link != null) {
            val secure =
                link.replaceFirst(Regex("(?i)^https?://"), "https://").trimEnd(')', '）', ']', '»')
            if (!page(secure)) return null
            val url = checked(secure) ?: return null
            // Never open arbitrary account actions from pasted text or the remote.
            if (url.host == "b23.tv") {
                if (!url.encodedPath.matches(Regex("""/[A-Za-z0-9_-]{2,80}/?"""))) return null
                return url.newBuilder().query(null).fragment(null).build().toString()
            }
            if (url.host !in setOf("www.bilibili.com", "bilibili.com", "m.bilibili.com"))
                return null
            val segments = url.pathSegments
            val content = segments.getOrNull(1) ?: return null
            val builder = HOME.toHttpUrlOrNull()!!.newBuilder()
            when {
                segments.first() == "video" && videoId.matches(content) ->
                    builder.addPathSegment("video").addPathSegment(content).addPathSegment("")
                segments.first() == "bangumi" &&
                    content == "play" &&
                    segments.getOrNull(2)?.matches(Regex("""(?:ss|ep)\d{1,18}""")) == true ->
                    builder.addPathSegments("bangumi/play").addPathSegment(segments[2])
                else -> return null
            }
            for (key in listOf("p", "t")) url.queryParameter(key)
                ?.toIntOrNull()
                ?.takeIf { it >= 1 }
                ?.let { builder.addQueryParameter(key, it.toString()) }
            return builder.build().toString()
        }
        if (
            input.contains("://") ||
                Regex("""(?i)^[a-z][a-z0-9+.-]*:""").containsMatchIn(input) ||
                input.startsWith("//") ||
                input.length > 160
        )
            return null
        return "https://search.bilibili.com/all"
            .toHttpUrlOrNull()!!
            .newBuilder()
            .addQueryParameter("keyword", input)
            .build()
            .toString()
    }
}
