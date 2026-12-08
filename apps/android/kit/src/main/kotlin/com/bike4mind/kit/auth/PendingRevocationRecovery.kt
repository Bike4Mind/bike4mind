package com.bike4mind.kit.auth

import java.io.IOException
import kotlinx.coroutines.flow.StateFlow

/** No token or account details belong in this observable recovery state. */
enum class PendingRevocationRecovery { None, Quarantined, RetryRequired }

class PendingRevocationPersistenceException(cause: Throwable) :
    IOException("Sign-out data could not be saved. Local data has been kept; retry when storage is available.", cause)

/** Optional capability: existing TokenStore implementations retain their required interface unchanged. */
interface TransactionalPendingRevocationStore {
    val pendingRevocationRecovery: StateFlow<PendingRevocationRecovery>
    suspend fun updatePendingRevocations(
        transform: (List<PendingRevocation>) -> List<PendingRevocation>,
    ): List<PendingRevocation>
}
