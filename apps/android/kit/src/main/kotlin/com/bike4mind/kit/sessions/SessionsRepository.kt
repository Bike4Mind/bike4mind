package com.bike4mind.kit.sessions

import com.bike4mind.client.apis.AIApi
import com.bike4mind.client.apis.SessionsApi
import com.bike4mind.client.models.ListSessionQuestsResponse200DataInner
import com.bike4mind.client.models.ListSessionQuestsResponse200DataInnerPendingAction
import com.bike4mind.kit.networking.requireBody

/** Sessions ("notebooks" in the product UI) and their transcripts, mapped from the generated client. */
class SessionsRepository(private val sessions: SessionsApi, private val ai: AIApi) {
    suspend fun list(cursor: String? = null, limit: Int = 25): SessionPage {
        val page = sessions.listSessions(limit = limit, cursor = cursor).requireBody()
        return SessionPage(
            sessions = page.`data`.map {
                SessionSummary(it.id, it.name.ifBlank { "Untitled" }, it.lastUsedModel, it.lastUpdated)
            },
            nextCursor = page.nextCursor,
        )
    }

    /** The transcript, oldest first. */
    suspend fun quests(sessionId: String, limit: Int = 50): List<Quest> =
        sessions.listSessionQuests(sessionId, limit = limit).requireBody().`data`.sortedBy { it.createdAt }.map {
            it.toQuest(sessionId)
        }

    /** Every turn for Copy/Share transcript, past the 50 [quests] loads, up to [maxPages] pages of 100. */
    suspend fun transcriptExport(sessionId: String, maxPages: Int = 20): TranscriptExport {
        val title = sessions.getSession(sessionId).requireBody().name
        val pages = collectPages(maxPages) { cursor ->
            val page = sessions.listSessionQuests(sessionId, limit = 100, cursor = cursor).requireBody()
            page.`data` to page.nextCursor
        }
        val quests = pages.items.sortedBy { it.createdAt }.map { it.toQuest(sessionId) }
        return TranscriptExport(title, quests, pages.partial)
    }

    suspend fun quest(id: String): Quest {
        val quest = ai.getQuest(id).requireBody()
        return Quest(
            id = quest.id,
            sessionId = quest.sessionId,
            prompt = null,
            reply = Quest.replyText(quest.reply, quest.replies),
            status = QuestStatus.from(quest.status),
            type = quest.type,
            errorCode = quest.errorCode,
        )
    }
}

private fun ListSessionQuestsResponse200DataInner.toQuest(sessionId: String) = Quest(
    id = id,
    sessionId = sessionId,
    prompt = prompt,
    reply = reply?.takeIf(String::isNotEmpty),
    status = status?.let(QuestStatus::from) ?: QuestStatus.LEGACY,
    type = type,
    errorCode = errorCode,
    pendingAction = pendingAction?.toPendingAction(),
)

/** Null when a custom connector does not name itself and its host, matching the realtime frame parser. */
internal fun ListSessionQuestsResponse200DataInnerPendingAction.toPendingAction(): PendingAction? {
    val connector = customConnector?.let {
        if (it.displayName.isBlank() || it.urlHost.isBlank()) return null
        PendingActionConnector(it.displayName, it.urlHost)
    }
    return PendingAction(tool, PendingAction.display(params), ts.toLong(), connector)
}
