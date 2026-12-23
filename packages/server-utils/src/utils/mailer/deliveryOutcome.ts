import { emailSendAttemptRepository, imageModerationIncidentRepository } from '@bike4mind/database';
import type { EmailDeliveryOutcome } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { reconcileEmailJob } from '../../email/reconcileEmailJob';
import type { EmailDeliveryRef } from '../eventBus';

/**
 * Writes a send's outcome back to what it was sent for. When the transport may have accepted mail,
 * persistence is best effort because an EventBridge retry can send it twice. Before calling the
 * transport, callers can require the outcome to be durable. Recounts remain best effort.
 */
export async function recordEmailDeliveryOutcome(
  ref: EmailDeliveryRef,
  outcome: EmailDeliveryOutcome,
  options?: { requirePersistence: true }
): Promise<void> {
  const id = ref.kind === 'emailAttempt' ? ref.attemptId : ref.incidentId;
  let jobId: string | null = null;
  try {
    if (ref.kind === 'emailAttempt') {
      jobId = await emailSendAttemptRepository.recordDeliveryOutcome(ref.attemptId, outcome);
    } else {
      await imageModerationIncidentRepository.recordAlertDelivery(ref.incidentId, ref.alert, outcome);
    }
  } catch (error) {
    Logger.error(
      `Delivery outcome not recorded for ${ref.kind} ${id}: ${error instanceof Error ? error.message : String(error)}`
    );
    if (options?.requirePersistence) throw error;
  }
  if (!jobId) return;
  try {
    await reconcileEmailJob(jobId);
  } catch (error) {
    Logger.error(
      `Delivery outcome saved but recount failed for email job ${jobId}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** Voids an incident alert round that could not be queued for every reviewer. Never throws. */
export async function voidIncidentAlertRound(ref: EmailDeliveryRef, roundStart: Date): Promise<void> {
  if (ref.kind !== 'incidentAlert') return;
  try {
    await imageModerationIncidentRepository.voidAlertRound(ref.incidentId, ref.alert, roundStart);
  } catch (e: unknown) {
    Logger.error(
      `Alert round not voided for incident ${ref.incidentId}: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}
