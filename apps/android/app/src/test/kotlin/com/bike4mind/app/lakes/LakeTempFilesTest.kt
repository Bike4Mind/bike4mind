package com.bike4mind.app.lakes

import com.bike4mind.app.media.readStorageStream
import com.bike4mind.kit.media.StorageHttpException
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import java.io.File
import java.nio.file.Files
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class LakeTempFilesTest {
    private val cache: File = Files.createTempDirectory("lake-temp").toFile()
    private val files = LakeTempFiles(cache)

    @Test
    fun theNameComesFromTheIdAndASanitizedExtension() {
        val file = files.newFile("abc123", "Quarterly Report.PDF")
        assertEquals(files.directory, file.parentFile)
        assertTrue(file.name.startsWith("abc123-"))
        assertTrue(file.name.endsWith(".pdf"))
        assertEquals("bin", LakeTempFiles.extension("archive.tar.gz/../x"))
        assertEquals("bin", LakeTempFiles.extension("no-extension"))
        assertEquals("bin", LakeTempFiles.extension("weird.toolongextension"))
    }

    @Test
    fun aTraversalIdStaysInsideTheDirectory() {
        val file = files.newFile("../../etc/passwd", "../../x.docx")
        assertEquals(files.directory.canonicalFile, file.canonicalFile.parentFile)
        assertTrue(file.name.endsWith(".docx"))
        assertTrue(files.newFile("../..", "a.md").name.startsWith("file-"))
    }

    @Test
    fun twoOpensOfOneFileGetDifferentPaths() {
        assertFalse(files.newFile("f1", "a.pdf") == files.newFile("f1", "a.pdf"))
    }

    @Test
    fun clearDeletesEverythingItHolds() {
        files.newFile("f1", "a.pdf").writeText("x")
        files.newFile("f2", "b.docx").writeText("y")
        files.clear()
        assertEquals(0, files.directory.listFiles()?.size ?: 0)
    }

    @Test
    fun textIsCappedAndReportsTheCut() {
        fun read(limit: Int) = LakeTempFiles.readTextCapped("abcdef".byteInputStream(), limit)
        assertEquals("abc" to true, read(3))
        assertEquals("abcdef" to false, read(6))
        assertEquals("abcdef" to false, read(100))
    }

    @Test
    fun aStoredTextIsCutWithoutReadingTheRestAndARefusalSurfacesItsStatus() = runBlocking {
        var served = "abcdef"
        var status = HttpStatusCode.OK
        val http = HttpClient(MockEngine { respond(served, status) })
        assertEquals("abc" to true, readStorageStream(http, "https://storage.test/t") { _, input -> LakeTempFiles.readTextCapped(input, 3) })
        served = "ab"
        assertEquals("ab" to false, readStorageStream(http, "https://storage.test/t") { _, input -> LakeTempFiles.readTextCapped(input, 3) })
        status = HttpStatusCode.Forbidden
        val refused = assertThrows(StorageHttpException::class.java) {
            runBlocking { readStorageStream(http, "https://storage.test/t") { _, input -> LakeTempFiles.readTextCapped(input, 3) } }
        }
        assertEquals(403, refused.status)
    }

    @Test
    fun theLeftoverSweepRunsOnceAndNeverTakesAFileThisProcessMade() {
        val leftover = File(files.directory.apply { mkdirs() }, "old-1234.pdf").apply { writeText("x") }
        val mine = files.newFile("abc", "a.pdf").apply { writeText("y") }
        assertFalse(leftover.exists())
        files.sweepLeftovers()
        assertTrue(mine.exists())
    }
}
