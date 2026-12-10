package com.bike4mind.app.media

import android.content.ClipData
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.activity.result.contract.ActivityResultContract
import androidx.annotation.RequiresApi
import androidx.core.content.FileProvider
import com.bike4mind.kit.media.ExportedFile
import com.bike4mind.kit.media.MediaKind
import com.bike4mind.kit.media.StorageHttpException
import com.bike4mind.kit.media.WriteException
import io.ktor.client.statement.HttpResponse
import io.ktor.client.HttpClient
import io.ktor.client.request.prepareGet
import io.ktor.client.statement.bodyAsChannel
import io.ktor.http.contentLength
import io.ktor.http.isSuccess
import io.ktor.utils.io.jvm.javaio.toInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Streams a presigned storage URL into [target]; [http] must carry no auth (the URL is its own signature). */
suspend fun downloadStorageFile(http: HttpClient, url: String, target: File) {
    http.prepareGet(url).execute { response ->
        if (!response.status.isSuccess()) throw StorageHttpException(response.status.value)
        withContext(Dispatchers.IO) {
            response.bodyAsChannel().toInputStream().use { input -> target.outputStream().use { input.copyTo(it) } }
        }
    }
}

/**
 * Streams a presigned storage URL into [read] without buffering the body first, so [read] decides how much of it
 * is ever pulled off the network; [http] must carry no auth.
 */
suspend fun <T> readStorageStream(http: HttpClient, url: String, read: (HttpResponse, InputStream) -> T): T =
    http.prepareGet(url).execute { response ->
        if (!response.status.isSuccess()) throw StorageHttpException(response.status.value)
        withContext(Dispatchers.IO) { response.bodyAsChannel().toInputStream().use { read(response, it) } }
    }

/** At most [maxBytes] of [input]; throws [ImageTooLargeException] when the body declares or holds more. */
fun readCapped(response: HttpResponse, input: InputStream, maxBytes: Int): ByteArray {
    val declared = response.contentLength()
    if (declared != null && declared > maxBytes) throw ImageTooLargeException()
    val out = ByteArrayOutputStream()
    val buffer = ByteArray(64 * 1024)
    while (true) {
        val read = input.read(buffer)
        if (read < 0) return out.toByteArray()
        if (out.size() + read > maxBytes) throw ImageTooLargeException()
        out.write(buffer, 0, read)
    }
}

/**
 * Saves exported files into the shared Pictures, Movies or Music collection under "Bike4Mind". MediaStore's
 * RELATIVE_PATH needs Android 10; older devices get Share and Save to folder instead, so the app asks for no
 * storage permission.
 */
class MediaGallerySaver(private val context: Context) {
    val isAvailable: Boolean get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q

    suspend fun save(file: ExportedFile) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) throw WriteException()
        insert(file)
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private suspend fun insert(file: ExportedFile) = withContext(Dispatchers.IO) {
        val (collection, folder) = when (file.kind) {
            MediaKind.IMAGE -> MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to Environment.DIRECTORY_PICTURES
            MediaKind.VIDEO -> MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to Environment.DIRECTORY_MOVIES
            MediaKind.AUDIO -> MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to Environment.DIRECTORY_MUSIC
        }
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, file.name)
            put(MediaStore.MediaColumns.MIME_TYPE, file.mimeType)
            put(MediaStore.MediaColumns.RELATIVE_PATH, "$folder/$GALLERY_FOLDER")
            // Hidden from other apps until the bytes are written.
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(collection, values) ?: throw WriteException()
        try {
            copy(file.file, context, uri)
            resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        } catch (failure: Exception) {
            resolver.delete(uri, null, null)
            throw failure
        }
    }

    private companion object {
        const val GALLERY_FOLDER = "Bike4Mind"
    }
}

/** Copies [file] into a document the user picked (or a MediaStore row); any failure is a [WriteException]. */
suspend fun copy(file: File, context: Context, target: Uri) = withContext(Dispatchers.IO) {
    try {
        val output = context.contentResolver.openOutputStream(target) ?: throw IOException("No stream for $target")
        output.use { out -> file.inputStream().use { it.copyTo(out) } }
    } catch (failure: IOException) {
        throw failure as? WriteException ?: WriteException(failure)
    } catch (denied: SecurityException) {
        throw WriteException(denied)
    }
}

/** The system share sheet for an exported file, read through the app's FileProvider (xml/capture_paths.xml). */
fun shareIntent(context: Context, file: ExportedFile, title: String): Intent {
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file.file)
    val send = Intent(Intent.ACTION_SEND)
        .setType(file.mimeType)
        .putExtra(Intent.EXTRA_STREAM, uri)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    // The chooser passes the read grant on only through ClipData.
    send.clipData = ClipData.newRawUri(null, uri)
    return Intent.createChooser(send, title)
}

/** "Save to folder": the system file picker, opened on a new document with the file's name and type. */
class CreateExportDocument : ActivityResultContract<ExportedFile, Uri?>() {
    override fun createIntent(context: Context, input: ExportedFile): Intent =
        Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(input.mimeType)
            .putExtra(Intent.EXTRA_TITLE, input.name)

    override fun parseResult(resultCode: Int, intent: Intent?): Uri? = intent?.data
}
