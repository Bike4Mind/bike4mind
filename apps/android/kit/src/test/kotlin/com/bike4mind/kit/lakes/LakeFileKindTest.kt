package com.bike4mind.kit.lakes

import kotlin.test.Test
import kotlin.test.assertEquals

class LakeFileKindTest {
    @Test
    fun mimeTypeDecidesFirst() {
        assertEquals(LakeFileKind.MARKDOWN, LakeFileKind.of("text/markdown; charset=utf-8", "a.txt"))
        assertEquals(LakeFileKind.PDF, LakeFileKind.of("application/pdf", "scan"))
        assertEquals(LakeFileKind.IMAGE, LakeFileKind.of("IMAGE/PNG", "a"))
        assertEquals(LakeFileKind.TEXT, LakeFileKind.of("text/csv", "a"))
        assertEquals(LakeFileKind.TEXT, LakeFileKind.of("application/json", "a"))
        assertEquals(LakeFileKind.OTHER, LakeFileKind.of("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "a.docx"))
    }

    @Test
    fun theExtensionCoversAnEmptyOrGenericMimeType() {
        assertEquals(LakeFileKind.MARKDOWN, LakeFileKind.of("", "README.MD"))
        assertEquals(LakeFileKind.MARKDOWN, LakeFileKind.of("application/octet-stream", "notes.markdown"))
        assertEquals(LakeFileKind.PDF, LakeFileKind.of("", "Report.PDF"))
        assertEquals(LakeFileKind.TEXT, LakeFileKind.of("", "server.log"))
        assertEquals(LakeFileKind.OTHER, LakeFileKind.of("", ""))
        assertEquals(LakeFileKind.OTHER, LakeFileKind.of("", "no-extension"))
    }

    @Test
    fun svgIsNeverDrawnAsAnImage() {
        assertEquals(LakeFileKind.OTHER, LakeFileKind.of("image/svg+xml", "logo.svg"))
    }
}
