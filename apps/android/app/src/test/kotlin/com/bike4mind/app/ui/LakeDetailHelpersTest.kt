package com.bike4mind.app.ui

import com.bike4mind.kit.lakes.LakeFile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LakeDetailHelpersTest {
    private fun file(id: String) = LakeFile(id, "$id.md", "text/markdown", 1, null, null, null)

    @Test
    fun aRestoredFileIdSurvivesOnlyWhenTheFirstPageHoldsIt() {
        assertEquals("f1", openFileAfterFirstPage("f1", listOf(file("f0"), file("f1"))))
        assertNull(openFileAfterFirstPage("f9", listOf(file("f0"), file("f1"))))
        assertNull(openFileAfterFirstPage("f1", emptyList()))
        assertNull(openFileAfterFirstPage(null, listOf(file("f0"))))
    }
}
