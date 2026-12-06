package com.bike4mind.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class StartedSessionLatchTest {
    @Test
    fun aNewChatReportsItsSessionOnce() {
        val latch = StartedSessionLatch()
        assertNull(latch.take(requested = null, created = null))
        assertEquals("s1", latch.take(requested = null, created = "s1"))
        // The screen re-entering composition (rotation, a pane change) asks again with the same session.
        assertNull(latch.take(requested = null, created = "s1"))
    }

    @Test
    fun anExistingChatReportsNothing() {
        assertNull(StartedSessionLatch().take(requested = "s1", created = "s1"))
    }
}
