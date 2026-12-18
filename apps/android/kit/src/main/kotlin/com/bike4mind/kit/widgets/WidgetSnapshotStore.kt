package com.bike4mind.kit.widgets

import java.io.File
import java.io.IOException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json

/** Where the snapshot lives: the app writes it, the widgets read it. */
interface WidgetSnapshotStore {
    /** Null when nothing was written yet or the file is unreadable or from another schema. */
    fun load(): WidgetSnapshot?

    fun save(snapshot: WidgetSnapshot)

    /** Stores the latest generation's thumbnail and returns its file name, replacing any previous one. */
    fun saveThumbnail(bytes: ByteArray, mediaId: String): String

    /** The saved thumbnail, or null when [fileName] is not one this store wrote. */
    fun thumbnail(fileName: String): File?

    /** Deletes the snapshot and every thumbnail. */
    fun reset()
}

/** The snapshot as a JSON file in [directory], with the thumbnail beside it. Writes replace the file atomically. */
class FileWidgetSnapshotStore(private val directory: File) : WidgetSnapshotStore {
    private val snapshotFile get() = File(directory, "snapshot.json")
    private val thumbnails get() = File(directory, "thumbnails")

    override fun load(): WidgetSnapshot? {
        val text = try {
            snapshotFile.takeIf { it.isFile }?.readText() ?: return null
        } catch (unreadable: IOException) {
            return null
        }
        val snapshot = try {
            JSON.decodeFromString(WidgetSnapshot.serializer(), text)
        } catch (malformed: SerializationException) {
            return null
        } catch (malformed: IllegalArgumentException) {
            return null
        }
        return snapshot.takeIf { it.schemaVersion == WidgetSnapshot.CURRENT_SCHEMA_VERSION }
    }

    override fun save(snapshot: WidgetSnapshot) {
        directory.mkdirs()
        writeAtomically(snapshotFile, JSON.encodeToString(WidgetSnapshot.serializer(), snapshot).toByteArray())
    }

    override fun saveThumbnail(bytes: ByteArray, mediaId: String): String {
        thumbnails.mkdirs()
        // Only the latest generation is shown, so older thumbnails are dead weight.
        thumbnails.listFiles()?.forEach { it.delete() }
        val name = "${safeFileName(mediaId)}.img"
        writeAtomically(File(thumbnails, name), bytes)
        return name
    }

    override fun thumbnail(fileName: String): File? {
        if (fileName != safeFileName(fileName)) return null
        return File(thumbnails, fileName).takeIf { it.isFile }
    }

    override fun reset() {
        directory.deleteRecursively()
    }

    private fun writeAtomically(target: File, bytes: ByteArray) {
        val temporary = File(target.parentFile, "${target.name}.tmp")
        temporary.writeBytes(bytes)
        if (!temporary.renameTo(target)) {
            temporary.delete()
            throw IOException("Could not replace ${target.name}")
        }
    }

    private companion object {
        val JSON = Json { ignoreUnknownKeys = true }

        /** Ids come from the server; keep path punctuation out of file names. */
        fun safeFileName(value: String): String = value.map { if ((it.isLetterOrDigit() && it.code < 128) || it in "-_.") it else '_' }.joinToString("")
    }
}

/** In memory, for tests and previews. */
class MemoryWidgetSnapshotStore(private var snapshot: WidgetSnapshot? = null) : WidgetSnapshotStore {
    val thumbnails = mutableMapOf<String, ByteArray>()

    @Synchronized override fun load(): WidgetSnapshot? = snapshot

    @Synchronized override fun save(snapshot: WidgetSnapshot) {
        this.snapshot = snapshot
    }

    @Synchronized override fun saveThumbnail(bytes: ByteArray, mediaId: String): String {
        thumbnails.clear()
        thumbnails[mediaId] = bytes
        return mediaId
    }

    override fun thumbnail(fileName: String): File? = null

    @Synchronized override fun reset() {
        snapshot = null
        thumbnails.clear()
    }
}
