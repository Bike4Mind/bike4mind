package com.bike4mind.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class LakeFileViewerHelpersTest {
    @Test
    fun anExtremePageStaysWithinTheBitmapCapOnBothSides() {
        assertEquals(1 to 2048, pageBitmapSize(1, 14400, 1080))
        assertEquals(2048 to 1, pageBitmapSize(14400, 1, 4096))
        assertEquals(1080 to 1398, pageBitmapSize(612, 792, 1080))
        assertEquals(1 to 1, pageBitmapSize(612, 792, 0))
    }

    @Test
    fun aPageWithNoAreaThrowsInsteadOfDividingByZero() {
        assertThrows(IllegalArgumentException::class.java) { pageBitmapSize(0, 792, 1080) }
        assertThrows(IllegalArgumentException::class.java) { pageBitmapSize(612, 0, 1080) }
    }

    @Test
    fun installerAndBrowserTypesAreDowngradedForOtherApps() {
        assertEquals("application/octet-stream", externalMimeType("application/vnd.android.package-archive"))
        assertEquals("application/octet-stream", externalMimeType(" "))
        assertEquals("text/plain", externalMimeType("text/html; charset=utf-8"))
        assertEquals("text/plain", externalMimeType("application/xhtml+xml"))
        assertEquals("application/pdf", externalMimeType("Application/PDF"))
    }
}
