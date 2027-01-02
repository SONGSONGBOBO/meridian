package dev.meridian.tv

import android.content.Context
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONArray
import org.json.JSONObject

private const val MAX_CACHE_BYTES = 6 * 1024 * 1024
internal const val MAX_LIVE_SOURCES = 32

// The only persisted payload contains user imports and approved direct URLs. Use a key
// distinct from device pairing. No fallback to cleartext, system backups or cached tickets.
internal class LiveStore(
    context: Context,
    private val key: () -> SecretKey = { tvSecretKey("dev.meridian.tv.live.v1") },
) {
    private val file = File(context.noBackupFilesDir, "tv-live-v1")
    private val pending = File(context.noBackupFilesDir, "tv-live-v1.pending")
    private val aad = "Meridian TV live list v1".toByteArray()

    @Synchronized
    fun save(sources: List<LiveSource>) {
        if (sources.isEmpty()) {
            Files.deleteIfExists(file.toPath())
            Files.deleteIfExists(pending.toPath())
            return
        }
        val json = JSONArray()
        for (source in sources) {
            val channels = JSONArray()
            for (channel in source.channels) {
                check(channel.remoteId == null && channel.logo == null)
                val lines = JSONArray()
                for (line in channel.lines) {
                    val address = requireNotNull(line.url)
                    check(directLiveUrl(address) == address)
                    lines.put(
                        JSONArray().put(line.id).put(line.name).put(line.protocol).put(address)
                    )
                }
                channels.put(
                    JSONArray()
                        .put(channel.key)
                        .put(channel.name)
                        .put(channel.number)
                        .put(channel.group)
                        .put(channel.tvgId)
                        .put(lines)
                )
            }
            source.subscription?.let { check(directLiveUrl(it, true) == it) }
            json.put(
                JSONObject()
                    .put("id", source.id)
                    .put("name", source.name)
                    .put("subscription", source.subscription)
                    .put("owner", source.owner)
                    .put("origin", source.origin)
                    .put("channels", channels)
            )
        }
        val bytes = json.toString().toByteArray()
        if (bytes.size > MAX_CACHE_BYTES) throw LiveFailure("频道缓存超过 6 MiB，新增内容仅本次可用")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(aad)
        val ciphertext = cipher.doFinal(bytes)
        check(cipher.iv.size == 12)
        try {
            pending.outputStream().use { output ->
                output.write(cipher.iv)
                output.write(ciphertext)
                output.fd.sync()
            }
            Files.move(
                pending.toPath(),
                file.toPath(),
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING,
            )
        } finally {
            Files.deleteIfExists(pending.toPath())
        }
    }

    @Synchronized
    fun read(): List<LiveSource> {
        if (!file.exists()) return emptyList()
        val bytes =
            file.inputStream().use {
                if (it.channel.size() !in 28L..(MAX_CACHE_BYTES + 28L))
                    throw IOException("invalid list size")
                it.readBytes()
            }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
        cipher.updateAAD(aad)
        val json = JSONArray(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
        return json.liveObjects(MAX_LIVE_SOURCES + 1).map { source ->
            val entries = source.getJSONArray("channels")
            val channels =
                List(minOf(entries.length(), MAX_LIVE_CHANNELS)) { index ->
                    val c = entries.getJSONArray(index)
                    val lines = c.getJSONArray(5)
                    val direct =
                        List(minOf(lines.length(), MAX_LIVE_LINES)) {
                            val line = lines.getJSONArray(it)
                            LiveLine(
                                line.getString(0),
                                line.getString(1),
                                line.getString(2),
                                requireNotNull(directLiveUrl(line.getString(3))),
                            )
                        }
                    check(direct.isNotEmpty())
                    LiveChannel(
                        c.getString(0),
                        c.getString(1),
                        c.getInt(2),
                        c.getString(3),
                        direct,
                        c.getString(4),
                    )
                }
            LiveSource(
                source.getString("id"),
                source.getString("name"),
                channels,
                directLiveUrl(source.liveString("subscription"), subscription = true),
                source.liveString("owner").ifBlank { null },
                source.liveString("origin").ifBlank { null },
            )
        }
    }
}
