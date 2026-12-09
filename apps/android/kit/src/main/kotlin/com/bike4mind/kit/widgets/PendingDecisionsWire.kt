package com.bike4mind.kit.widgets

import com.bike4mind.client.B4MClientJson
import com.bike4mind.kit.environment.ServerEnvironment
import com.bike4mind.kit.networking.ApiException
import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.isSuccess
import kotlinx.serialization.Serializable

/**
 * How many decisions wait on the user, as the server counts them: open agent approvals in their notebooks plus the
 * other decisions of their latest ready brief, each counted once.
 */
@Serializable
data class PendingDecisionCount(val count: Int, val approvals: Int, val briefDecisions: Int)

fun interface PendingDecisionsApi {
    suspend fun count(): PendingDecisionCount
}

/** Hand-written client for `GET /api/v1/pending-decisions` (JWT bearer via [http]). Twin of apps/ios PendingDecisionClient. */
class PendingDecisionsWire(private val environment: ServerEnvironment, private val http: HttpClient) : PendingDecisionsApi {
    override suspend fun count(): PendingDecisionCount {
        val response = http.get(environment.baseUrl + PATH)
        if (!response.status.isSuccess()) throw ApiException(response.status.value)
        return B4MClientJson.decodeFromString(PendingDecisionCount.serializer(), response.bodyAsText())
    }

    companion object {
        const val PATH = "/api/v1/pending-decisions"
    }
}
