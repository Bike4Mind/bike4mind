/**
 * Webhook Delivery Queue Handler
 *
 * Handles async HTTP delivery of webhooks to subscriber endpoints.
 * Implements retry logic, signature validation, and circuit breaker patterns.
 *
 * Features:
 * - Exponential backoff with full jitter (1s -> 2s -> 4s -> 8s -> 16s)
 * - Timestamp-based HMAC-SHA256 signatures
 * - Dual ID tracking (eventId stable, deliveryId per attempt)
 * - Idempotency via cache-based deduplication (1hr TTL)
 * - HTTP status code handling (permanent failures don't retry)
 * - Respect for Retry-After headers on 429 responses
 * - 10-second timeout per delivery attempt
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { dispatchWithLogger } from '@bike4mind/server-utils/queueHandlers/utils';
import {
  cacheRepository,
  webhookDeliveryRepository,
  webhookSubscriptionRepository,
  orgWebhookConfigRepository,
} from '@bike4mind/database';
import { WebhookDeliveryStatus } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { decryptStoredSecret } from '@bike4mind/server-utils/security/tokenEncryption';
import { fetchPinned, SsrfError, validateTargetUrl } from '@bike4mind/server-utils/utils/ssrfProtection';
import { Config } from '@bike4mind/server-utils/utils/config';
import { ConflictError } from '@bike4mind/server-utils/utils/errors';
import {
  buildSignedWebhookHeaders,
  PERMANENT_FAILURE_CODES,
  RetryableError,
  WEBHOOK_HTTP_TIMEOUT_MS,
} from '@workers/webhooks/signedWebhook';
import {
  recordWebhookDeliverySuccess,
  recordWebhookDeliveryFailure,
  recordWebhookDeliverySkipped,
} from '@bike4mind/server-utils/utils/cloudwatch';

/**
 * Schema for webhook delivery messages
 */
const WebhookDeliveryPayloadSchema = z.object({
  /** Stable ID across retries (for consumer deduplication) */
  eventId: z.string(),
  /** Unique ID per attempt (for logging/debugging) */
  deliveryId: z.string(),
  /** Subscription ID for tracking */
  subscriptionId: z.string(),
  /** User who owns the subscription */
  userId: z.string(),
  /** Organization ID */
  orgId: z.string(),
  /** Target URL to deliver webhook to */
  targetUrl: z.url(),
  /** GitHub webhook payload */
  payload: z.record(z.string(), z.unknown()),
  /** Event type (push, pull_request, etc.) */
  eventType: z.string(),
  /** Repository full name */
  repository: z.string(),
  /** Current attempt number (1-indexed) */
  attempt: z.number().prefault(1),
  /** Correlation ID for request tracing */
  correlationId: z.string(),
});

type WebhookDeliveryPayload = z.infer<typeof WebhookDeliveryPayloadSchema>;

/**
 * Deduplication key prefix for tracking processed deliveries
 */
const DEDUP_KEY_PREFIX = 'webhook-delivery-';

/**
 * Deduplication TTL (1 hour)
 */
const DEDUP_TTL_MS = 60 * 60 * 1000;

// Must stay above the handler's 30s Lambda timeout and below the queue's 2-minute visibility timeout
// (infra/queues.ts): a redelivery then finds a dead receive's claim stale, an overlapping duplicate does not.
const STALE_CLAIM_MS = 60 * 1000;

/**
 * Maximum retries before giving up
 */
export const MAX_RETRIES = 5;

/**
 * Circuit breaker threshold (consecutive failures)
 */
const CIRCUIT_BREAKER_THRESHOLD = 10;

type DeliveryAttempt = { outcome: 'retryable' | 'accepted' | 'terminal' };

export const dispatch = dispatchWithLogger(async (event, context, logger) => {
  const body = JSON.parse(event.Records[0].body);
  const parsed = WebhookDeliveryPayloadSchema.parse(body);
  // SQS redelivers the same body, so the attempt number advances with the receive count.
  const receiveCount = Number(event.Records[0].attributes?.ApproximateReceiveCount) || 1;
  const payload: WebhookDeliveryPayload = { ...parsed, attempt: parsed.attempt + receiveCount - 1 };
  const startTime = Date.now();

  logger.updateMetadata({
    handler: 'webhookDelivery',
    correlationId: payload.correlationId,
    subscriptionId: payload.subscriptionId,
    eventId: payload.eventId,
    deliveryId: payload.deliveryId,
    attempt: payload.attempt,
    targetUrl: payload.targetUrl,
    eventType: payload.eventType,
  });

  logger.info('Processing delivery attempt', {
    attempt: payload.attempt,
    maxRetries: MAX_RETRIES,
  });

  // 2. Idempotency check with atomic claim
  // Uses findOneAndUpdate with $setOnInsert to prevent race conditions
  // Only the first Lambda to reach this point will successfully claim the key
  const dedupKey = `${DEDUP_KEY_PREFIX}${payload.eventId}-${payload.subscriptionId}`;
  const claimOwner = randomUUID();
  const pendingClaim = {
    status: 'pending',
    owner: claimOwner,
    deliveryId: payload.deliveryId,
    startedAt: new Date().toISOString(),
    eventType: payload.eventType,
  };
  const claimResult = await cacheRepository.claimDedup(dedupKey, pendingClaim, DEDUP_TTL_MS);

  if (!claimResult.claimed) {
    logger.info('Delivery already claimed by another worker', {
      eventId: payload.eventId,
      subscriptionId: payload.subscriptionId,
      existingStatus: claimResult.existingData?.status,
    });
    const receipt = claimResult.existingData;
    if (receipt?.status === 'terminal') return;
    if (receipt?.status === 'completed') {
      if (receipt.deliveryId === payload.deliveryId) {
        const history = await webhookDeliveryRepository.findByDeliveryAndSubscription(
          payload.deliveryId,
          payload.subscriptionId
        );
        if (history?.status !== WebhookDeliveryStatus.Success) {
          const httpStatus = typeof receipt.httpStatus === 'number' ? receipt.httpStatus : 0;
          await recordDelivery(payload, startTime, WebhookDeliveryStatus.Success, httpStatus);
        }
      }
      return;
    }
    const history = await webhookDeliveryRepository.findByDeliveryAndSubscription(
      payload.deliveryId,
      payload.subscriptionId
    );
    if (history?.status === WebhookDeliveryStatus.Success && typeof receipt?.owner === 'string') {
      await finishClaim(dedupKey, receipt.owner, payload, 'completed');
      return;
    }
    if (!(await takeOverStaleClaim(dedupKey, receipt, pendingClaim))) {
      throw new ConflictError('Delivery claim is pending; defer without sending another POST');
    }
    logger.warn('Took over a stale webhook delivery claim', {
      staleOwner: receipt?.owner,
      staleStartedAt: receipt?.startedAt,
    });
  }

  const attempt: DeliveryAttempt = { outcome: 'retryable' };
  try {
    await deliverClaimed(payload, startTime, dedupKey, claimOwner, logger, attempt);
    if (attempt.outcome !== 'accepted') {
      attempt.outcome = 'terminal';
      await finishClaim(dedupKey, claimOwner, payload, 'terminal');
    }
  } catch (error) {
    // A known remote outcome must not be repeated because its bookkeeping failed.
    if (attempt.outcome === 'retryable') {
      await releaseClaim(dedupKey, claimOwner, logger);
    }
    throw error;
  }
});

async function deliverClaimed(
  payload: WebhookDeliveryPayload,
  startTime: number,
  dedupKey: string,
  claimOwner: string,
  logger: Logger,
  attempt: DeliveryAttempt
): Promise<void> {
  // 1. SSRF Protection - validate target URL with DNS resolution; the send in step 7 re-checks the dialed address
  const urlValidation = await validateTargetUrl(payload.targetUrl);
  if (!urlValidation.valid) {
    logger.error('SECURITY: SSRF attempt blocked', {
      targetUrl: payload.targetUrl,
      error: urlValidation.error,
      subscriptionId: payload.subscriptionId,
      userId: payload.userId,
    });
    await recordDelivery(payload, startTime, WebhookDeliveryStatus.Failed, 0, `Security error: ${urlValidation.error}`);
    return; // Don't retry - this is a security violation
  }

  // 3. Check if subscription is auto-disabled (circuit breaker)
  const subscription = await webhookSubscriptionRepository.findById(payload.subscriptionId);
  if (!subscription) {
    logger.warn('Subscription not found, skipping', {
      subscriptionId: payload.subscriptionId,
    });
    await recordDelivery(payload, startTime, WebhookDeliveryStatus.Skipped, 0, 'Subscription not found');
    return;
  }

  if (!subscription.enabled) {
    logger.warn('Subscription is disabled, skipping', {
      subscriptionId: payload.subscriptionId,
    });
    await recordDelivery(payload, startTime, WebhookDeliveryStatus.Skipped, 0, 'Subscription is disabled');
    return;
  }

  // 4. Get org webhook config for secret (to sign the request)
  const orgConfig = await orgWebhookConfigRepository.findByOrganizationId(payload.orgId);
  if (!orgConfig) {
    logger.warn('Org webhook config not found, skipping', {
      orgId: payload.orgId,
    });
    await recordDelivery(payload, startTime, WebhookDeliveryStatus.Skipped, 0, 'Org webhook config not found');
    return;
  }

  // 5. Decrypt the webhook secret for signing
  let secret: string;
  try {
    const encryptionKey = Config.SECRET_ENCRYPTION_KEY;
    if (!encryptionKey) {
      // Configuration error - log as error but don't alert as security issue
      logger.error('SECRET_ENCRYPTION_KEY not configured');
      await recordDelivery(
        payload,
        startTime,
        WebhookDeliveryStatus.Failed,
        0,
        'Configuration error: SECRET_ENCRYPTION_KEY not set'
      );
      return; // Don't retry - configuration must be fixed first
    }
    secret = decryptStoredSecret(orgConfig.secret);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';

    // An authentication failure means no configured key opens the value. The cipher cannot tell
    // a key that was rotated out too early from altered ciphertext, so the message names both.
    const isAuthenticationFailure =
      errorMessage.includes('authentication tag') ||
      errorMessage.includes('Unsupported state') ||
      errorMessage.includes('bad decrypt');

    if (isAuthenticationFailure) {
      logger.error('SECURITY: Webhook secret failed authentication under every configured key', {
        error: errorMessage,
        orgId: payload.orgId,
        subscriptionId: payload.subscriptionId,
        hint: 'key rotated out before stored values were re-encrypted, or altered ciphertext',
      });
      await recordDelivery(
        payload,
        startTime,
        WebhookDeliveryStatus.Failed,
        0,
        'Security error: Secret verification failed - key mismatch or altered ciphertext'
      );
      // TODO: Send security alert to ops team
    } else {
      // Generic decryption error (malformed data, wrong key, etc.)
      logger.error('Failed to decrypt webhook secret', {
        error: errorMessage,
        orgId: payload.orgId,
      });
      await recordDelivery(payload, startTime, WebhookDeliveryStatus.Failed, 0, 'Failed to decrypt webhook secret');
    }
    return; // Don't retry - this is a configuration/security issue
  }

  // 6. Build request with timestamp-based signature
  const payloadString = JSON.stringify(payload.payload);
  const headers = buildSignedWebhookHeaders({
    secret,
    body: payloadString,
    eventId: payload.eventId,
    deliveryId: payload.deliveryId,
    eventType: payload.eventType,
  });

  // 7. Execute HTTP with timeout (10s)
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), WEBHOOK_HTTP_TIMEOUT_MS);

  try {
    const response = await fetchPinned(
      payload.targetUrl,
      {
        method: 'POST',
        headers,
        body: payloadString,
        signal: controller.signal,
        // Step 1 vetted targetUrl only; following a redirect would let a public host bounce this signed
        // POST to an address it never checked.
        redirect: 'manual',
      },
      { allowHttp: true, discardBody: true }
    );
    if (response.ok) attempt.outcome = 'accepted';
    clearTimeout(timeoutId);
    await response.body?.cancel().catch(() => undefined);

    const processingDurationMs = Date.now() - startTime;

    // 8. Handle response codes
    if (response.ok) {
      logger.info('Delivery successful', {
        statusCode: response.status,
        processingDurationMs,
      });

      // Either durable fact can reconcile the other on redelivery without another POST.
      const bookkeeping = await Promise.allSettled([
        finishClaim(dedupKey, claimOwner, payload, 'completed', response.status),
        recordDelivery(payload, startTime, WebhookDeliveryStatus.Success, response.status),
      ]);
      await resetConsecutiveFailures(payload.subscriptionId, logger);
      const failed = bookkeeping.find(result => result.status === 'rejected');
      if (failed?.status === 'rejected') {
        const error: unknown = failed.reason;
        throw error;
      }
      return;
    }

    // A redirect is never followed (see above), and retrying would get the same answer.
    if (response.status >= 300 && response.status < 400) {
      attempt.outcome = 'terminal';
      const errorMessage = `HTTP ${response.status}: Redirects are not followed - point the webhook at its final URL`;
      logger.warn('Redirect response, not following or retrying', {
        statusCode: response.status,
        processingDurationMs,
      });

      await recordDelivery(payload, startTime, WebhookDeliveryStatus.Failed, response.status, errorMessage);
      await incrementConsecutiveFailures(payload.subscriptionId, logger);

      return;
    }

    // Permanent failures - don't retry
    if (PERMANENT_FAILURE_CODES.includes(response.status)) {
      attempt.outcome = 'terminal';
      const errorMessage = `HTTP ${response.status}: Permanent failure - not retrying`;
      logger.warn('Permanent failure, not retrying', {
        statusCode: response.status,
        processingDurationMs,
      });

      await recordDelivery(payload, startTime, WebhookDeliveryStatus.Failed, response.status, errorMessage);
      await incrementConsecutiveFailures(payload.subscriptionId, logger);

      return; // Don't throw, don't retry
    }

    // Rate limited - check Retry-After
    if (response.status === 429) {
      const retryAfterHeader = response.headers.get('Retry-After');
      const retryAfter = retryAfterHeader ? parseInt(retryAfterHeader, 10) : 60;

      logger.warn('Rate limited', {
        statusCode: response.status,
        retryAfter,
        processingDurationMs,
      });

      await recordDelivery(
        payload,
        startTime,
        WebhookDeliveryStatus.Failed,
        response.status,
        `Rate limited, retry after ${retryAfter}s`
      );
      await incrementConsecutiveFailures(payload.subscriptionId, logger);

      throw new RetryableError(`Rate limited, retry after ${retryAfter}s`, retryAfter);
    }

    // Server errors - retry with backoff
    const errorMessage = `HTTP ${response.status}: Server error`;
    logger.warn('Server error, will retry', {
      statusCode: response.status,
      processingDurationMs,
    });

    await recordDelivery(payload, startTime, WebhookDeliveryStatus.Failed, response.status, errorMessage);
    await incrementConsecutiveFailures(payload.subscriptionId, logger);

    throw new RetryableError(errorMessage);
  } catch (error) {
    clearTimeout(timeoutId);
    if (attempt.outcome !== 'retryable') throw error;

    const processingDurationMs = Date.now() - startTime;

    if (error instanceof SsrfError) {
      logger.error('SECURITY: SSRF attempt blocked', {
        targetUrl: payload.targetUrl,
        error: error.message,
        subscriptionId: payload.subscriptionId,
        userId: payload.userId,
      });
      await recordDelivery(payload, startTime, WebhookDeliveryStatus.Failed, 0, `Security error: ${error.message}`);
      return;
    }

    // Handle abort (timeout)
    if (error instanceof Error && error.name === 'AbortError') {
      const errorMessage = `Request timeout after ${WEBHOOK_HTTP_TIMEOUT_MS / 1000}s`;
      logger.warn('Request timeout, will retry', {
        processingDurationMs,
      });

      await recordDelivery(payload, startTime, WebhookDeliveryStatus.Failed, 0, errorMessage);
      await incrementConsecutiveFailures(payload.subscriptionId, logger);

      throw new RetryableError(errorMessage);
    }

    // Re-throw RetryableError
    if (error instanceof RetryableError) {
      throw error;
    }

    // Handle other errors (network errors, etc.)
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Delivery failed', {
      error: errorMessage,
      processingDurationMs,
    });

    await recordDelivery(payload, startTime, WebhookDeliveryStatus.Failed, 0, errorMessage);
    await incrementConsecutiveFailures(payload.subscriptionId, logger);

    throw new RetryableError(errorMessage);
  }
}

async function finishClaim(
  dedupKey: string,
  owner: string,
  payload: WebhookDeliveryPayload,
  status: 'completed' | 'terminal',
  httpStatus?: number
): Promise<void> {
  const updated = await cacheRepository.casUpdateDedup(
    dedupKey,
    'owner',
    owner,
    {
      status,
      owner,
      deliveryId: payload.deliveryId,
      eventType: payload.eventType,
      processedAt: new Date().toISOString(),
      ...(httpStatus === undefined ? {} : { httpStatus }),
    },
    DEDUP_TTL_MS
  );
  if (!updated) throw new RetryableError('Delivery claim changed before bookkeeping completed');
}

/**
 * Replace a pending claim older than STALE_CLAIM_MS with this receive's claim, guarded on its old owner so
 * only one redelivery wins. Returns false when the claim is fresh, malformed, or changed hands.
 */
async function takeOverStaleClaim(
  dedupKey: string,
  receipt: Record<string, unknown> | undefined,
  claim: Record<string, unknown>
): Promise<boolean> {
  const startedAt = typeof receipt?.startedAt === 'string' ? Date.parse(receipt.startedAt) : NaN;
  if (typeof receipt?.owner !== 'string' || !Number.isFinite(startedAt) || Date.now() - startedAt <= STALE_CLAIM_MS) {
    return false;
  }
  return cacheRepository.casUpdateDedup(dedupKey, 'owner', receipt.owner, claim, DEDUP_TTL_MS);
}

/**
 * Drop this receive's `pending` claim so the SQS redelivery can claim it and retry. The owner guard
 * leaves any newer claim alone. A claim that survives a failed release defers redelivery until it is
 * stale, then a redelivery takes it over.
 */
async function releaseClaim(dedupKey: string, owner: string, logger: Logger): Promise<void> {
  try {
    await cacheRepository.casDeleteDedup(dedupKey, 'owner', owner);
  } catch (error) {
    logger.warn('Failed to release webhook delivery claim; redelivery will defer while it is pending', { error });
  }
}

/**
 * Record delivery attempt in database and emit CloudWatch metrics
 */
async function recordDelivery(
  payload: WebhookDeliveryPayload,
  startTime: number,
  status: WebhookDeliveryStatus,
  httpStatus: number,
  errorMessage?: string
): Promise<void> {
  const processingDurationMs = Date.now() - startTime;

  // Record in database
  // Store payload and targetUrl only for failed deliveries (for DLQ replay)
  const shouldStorePayload = status === WebhookDeliveryStatus.Failed;

  await webhookDeliveryRepository.recordAttempt({
    deliveryId: payload.deliveryId,
    organizationId: payload.orgId,
    subscriptionId: payload.subscriptionId,
    userId: payload.userId,
    eventType: payload.eventType,
    repository: payload.repository,
    status,
    processingDurationMs,
    errorMessage,
    correlationId: payload.correlationId,
    retryCount: payload.attempt - 1,
    // Store for DLQ replay - only for failed deliveries to save storage
    ...(shouldStorePayload && {
      payload: payload.payload,
      targetUrl: payload.targetUrl,
    }),
  });

  // Emit CloudWatch metrics
  if (status === WebhookDeliveryStatus.Success) {
    await recordWebhookDeliverySuccess(
      payload.orgId,
      payload.eventType,
      processingDurationMs,
      httpStatus,
      payload.attempt - 1
    );
  } else if (status === WebhookDeliveryStatus.Skipped) {
    await recordWebhookDeliverySkipped(payload.orgId, payload.eventType, errorMessage || 'Unknown reason');
  } else if (status === WebhookDeliveryStatus.Failed) {
    const errorType =
      httpStatus >= 400 && httpStatus < 500 ? 'ClientError' : httpStatus >= 500 ? 'ServerError' : 'NetworkError';
    await recordWebhookDeliveryFailure(payload.orgId, payload.eventType, processingDurationMs, httpStatus, errorType);
  }
}

/**
 * Increment consecutive failure count for circuit breaker using atomic operation.
 * This prevents race conditions where multiple Lambda executions could trigger
 * auto-disable simultaneously.
 */
async function incrementConsecutiveFailures(subscriptionId: string, logger: Logger): Promise<void> {
  try {
    // Use atomic increment + threshold check to prevent TOCTOU race conditions
    const result = await webhookSubscriptionRepository.incrementConsecutiveFailuresAtomic(
      subscriptionId,
      CIRCUIT_BREAKER_THRESHOLD,
      `Exceeded ${CIRCUIT_BREAKER_THRESHOLD} consecutive failures`
    );

    if (result.wasAutoDisabled) {
      logger.error('Circuit breaker triggered, subscription auto-disabled', {
        subscriptionId,
        consecutiveFailures: result.newFailureCount,
        threshold: CIRCUIT_BREAKER_THRESHOLD,
      });

      // TODO: Send notification email to org admin about auto-disable
    } else if (result.newFailureCount > 0) {
      logger.warn('Consecutive failure recorded', {
        subscriptionId,
        consecutiveFailures: result.newFailureCount,
        threshold: CIRCUIT_BREAKER_THRESHOLD,
      });
    }
  } catch (error) {
    // Log but don't throw - circuit breaker is not critical path
    logger.warn('Failed to update consecutive failures', { error });
  }
}

/**
 * Reset consecutive failure count on successful delivery
 */
async function resetConsecutiveFailures(subscriptionId: string, logger: Logger): Promise<void> {
  try {
    await webhookSubscriptionRepository.resetConsecutiveFailures(subscriptionId);
  } catch (error) {
    // Log but don't throw - circuit breaker is not critical path
    logger.warn('Failed to reset consecutive failures', { error });
  }
}
