package com.bike4mind.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class StartedChatTest {
    @Test
    fun startedChatCountsWhileTheNewChatIsOpen() {
        assertEquals("s1", startedChatShown(openChat = NEW_CHAT, startedChat = "s1"))
    }

    @Test
    fun startedChatIsIgnoredOnceTheNewChatIsClosed() {
        assertNull(startedChatShown(openChat = null, startedChat = "s1"))
        assertNull(startedChatShown(openChat = "s2", startedChat = "s1"))
    }
}
