package com.bike4mind.app.lakes

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
        val file = File(cache, "t.txt").apply { writeText("abcdef") }
        assertEquals("abc" to true, LakeTempFiles.readTextCapped(file, limit = 3))
        assertEquals("abcdef" to false, LakeTempFiles.readTextCapped(file, limit = 6))
        assertEquals("abcdef" to false, LakeTempFiles.readTextCapped(file, limit = 100))
    }
}
