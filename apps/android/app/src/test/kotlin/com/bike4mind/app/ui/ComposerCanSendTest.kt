package com.bike4mind.app.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ComposerCanSendTest {
    private fun canSend(
        sending: Boolean = false,
        agentRunWithFiles: Boolean = false,
        filesReady: Boolean = true,
        draft: String = "Hello",
        hasAttachments: Boolean = false,
    ) = composerCanSend(sending, agentRunWithFiles, filesReady, draft, hasAttachments)

    @Test
    fun aDraftWithWordsCanSend() = assertTrue(canSend())

    @Test
    fun aBlankOrWhitespaceDraftCannotSend() {
        assertFalse(canSend(draft = ""))
        assertFalse(canSend(draft = "  \n\t"))
    }

    @Test
    fun attachmentsAloneCanSend() = assertTrue(canSend(draft = " ", hasAttachments = true))

    @Test
    fun nothingSendsWhileATurnIsSendingOrFilesAreUploading() {
        assertFalse(canSend(sending = true))
        assertFalse(canSend(filesReady = false))
        assertFalse(canSend(sending = true, hasAttachments = true))
    }

    @Test
    fun anAgentRunWithFilesCannotSend() = assertFalse(canSend(agentRunWithFiles = true, hasAttachments = true))
}
