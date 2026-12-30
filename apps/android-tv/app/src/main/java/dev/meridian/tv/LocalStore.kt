package dev.meridian.tv

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** No password in application state, device backups, urls or generated toString. */
class Accounts(context: Context) {
    private val prefs = context.getSharedPreferences("tv.accounts", Context.MODE_PRIVATE)
    private val alias = "dev.meridian.tv.pairing"

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return store.getKey(alias, null) as? SecretKey
            ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(
                    KeyGenParameterSpec.Builder(
                            alias,
                            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                        )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .build()
                )
                generateKey()
            }
    }

    fun names() = prefs.all.keys.filter { it.startsWith("http://") }.sorted()

    fun last() = prefs.getString("last", null)

    fun select(address: String) = prefs.edit().putString("last", address).apply()

    fun remove(address: String) {
        prefs
            .edit()
            .apply {
                remove(address)
                if (last() == address) remove("last")
            }
            .apply()
    }

    @Synchronized
    fun save(origin: String, token: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(origin.toByteArray())
        val encrypted = cipher.iv + cipher.doFinal(token.toByteArray())
        check(
            prefs
                .edit()
                .putString(origin, Base64.encodeToString(encrypted, Base64.NO_WRAP))
                .commit()
        )
    }

    @Synchronized
    fun open(origin: String): Server {
        val encrypted = Base64.decode(requireNotNull(prefs.getString(origin, null)), Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, encrypted, 0, 12))
        cipher.updateAAD(origin.toByteArray())
        return Server.direct(origin, String(cipher.doFinal(encrypted, 12, encrypted.size - 12)))
    }
}

data class Record(val item: Media, val position: Long, val favorite: Boolean, val seen: Long)

fun resumePoint(record: Record?, file: Media): Long {
    if (
        record == null ||
            record.item.version != file.version ||
            record.item.path != file.path ||
            file.modified <= 0 ||
            file.bytes <= 0
    )
        return 0
    return record.position
}

fun savedPosition(position: Long, duration: Long): Long =
    if (position < 5_000 || (duration > 0 && position >= duration * 0.97)) 0 else position

/** A bounded local history. All calls are made off the UI thread. */
class WatchStore(context: Context) : SQLiteOpenHelper(context, "watch.db", null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """CREATE TABLE watch(
            space TEXT NOT NULL, path TEXT NOT NULL, title TEXT, kind TEXT, bytes INTEGER,
            modified INTEGER, duration INTEGER, poster INTEGER, author TEXT, position INTEGER,
            favorite INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(space,path))"""
        )
        db.execSQL("CREATE INDEX watch_time ON watch(space,seen DESC)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    @Synchronized
    fun put(space: String, item: Media, position: Long? = null, favorite: Boolean? = null) {
        val db = writableDatabase
        val data =
            ContentValues().apply {
                put("space", space)
                put("path", item.path)
                put("title", item.title)
                put("kind", item.kind)
                put("bytes", item.bytes)
                put("modified", item.modified)
                put("duration", item.duration)
                put("poster", item.poster)
                put("author", item.author)
                if (position != null) {
                    put("position", savedPosition(position, item.duration))
                    put("seen", System.currentTimeMillis())
                }
                if (favorite != null) put("favorite", favorite)
            }
        db.beginTransaction()
        try {
            if (db.update("watch", data, "space=? AND path=?", arrayOf(space, item.path)) == 0)
                db.insertOrThrow("watch", null, data)
            db.execSQL(
                """DELETE FROM watch WHERE rowid IN (SELECT rowid FROM watch
                WHERE space=? AND favorite=0 ORDER BY seen DESC LIMIT -1 OFFSET 150)""",
                arrayOf(space),
            )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    @Synchronized
    fun clear(space: String) {
        writableDatabase.delete("watch", "space=? AND favorite=0", arrayOf(space))
        writableDatabase.execSQL(
            "UPDATE watch SET seen=0, position=0 WHERE space=?",
            arrayOf(space),
        )
    }

    @Synchronized
    fun records(space: String): Map<String, Record> = buildMap {
        readableDatabase
            .rawQuery(
                """SELECT path,title,kind,bytes,modified,duration,poster,author,position,favorite,seen
            FROM watch WHERE space=? AND (seen>0 OR favorite=1) ORDER BY seen DESC""",
                arrayOf(space),
            )
            .use { c ->
                while (c.moveToNext()) {
                    val item =
                        Media(
                            c.getString(0),
                            c.getString(1),
                            c.getString(2),
                            c.getLong(3),
                            c.getLong(4),
                            c.getLong(5),
                            if (c.isNull(6)) null else c.getLong(6),
                            c.getString(7),
                        )
                    put(item.path, Record(item, c.getLong(8), c.getInt(9) != 0, c.getLong(10)))
                }
            }
    }
}
