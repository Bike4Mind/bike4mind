/**
 * POST /api/v1/voice/sessions/{id}/end - reconcile the up-front voice credit reservation down to
 * the call's connected time and refund the difference. Called when the call ends (user hangs up
 * or ElevenLabs disconnects). Idempotent: a duplicate call after the hold is cleared is a no-op.
 * Also served at the legacy `/api/voice/v2/sessions/{id}/end` (re-exported there), which the SPA
 * calls. Auth mode, the `ai:generate` scope and the path param come from `endVoiceSessionContract`.
 */
import { cacheRepository, sessionRepository } from '@bike4mind/database';
import { endVoiceSessionContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { settleVoiceHold } from '@bike4mind/server-utils/voice/settleVoiceHold';
import { releaseVoiceCallSlot } from '@bike4mind/server-utils/voice/voiceCallCapacity';

const handler = nextRouteForContract(endVoiceSessionContract).post(async (req, res) => {
  const sessionId = req.validatedParams.id;
  // A malformed id is a 404, not a CastError from deep in the query (CONVENTIONS.md status table).
  if (!isValidObjectId(sessionId)) throw new NotFoundError('Session not found');

  // Owner-scoped fetch: only the session owner ends the call and receives the
  // refund. A shared-read user must never be able to touch another user's credits.
  const session = await sessionRepository.findByIdAndUserId(sessionId, req.user.id);
  if (!session) {
    throw new NotFoundError('Session not found');
  }

  const reserved = session.voiceReservedCredits ?? 0;
  const startedAt = session.voiceSessionStartedAt ? new Date(session.voiceSessionStartedAt) : null;
  // The call is over, so its platform call slot (voiceCallCapacity.ts) goes back now rather than
  // when its lease lapses. The hold names its own lease, so no other call's slot is touched.
  if (session.voiceCallSlotId) await releaseVoiceCallSlot(cacheRepository, session.voiceCallSlotId, req.logger);

  // Already reconciled (no hold left) or nothing was reserved (enforceCredits off):
  // clear any stale marker so the session stops counting as an active voice call. The realtime
  // billed-credits marker goes too, or the sweep would price a later ElevenLabs hold as realtime.
  // Claimed on the start read above, so a hold a concurrent bootstrap opened since is left alone.
  if (reserved <= 0 || !startedAt) {
    if (startedAt) await sessionRepository.claimVoiceHold(session.id, startedAt);
    return res.status(200).json({ refunded: 0, alreadyReconciled: true });
  }

  const settlement = await settleVoiceHold(
    {
      id: session.id,
      userId: req.user.id,
      voiceReservedCredits: reserved,
      voiceSessionStartedAt: startedAt,
      voiceConnectedAt: session.voiceConnectedAt ?? null,
      voiceLastActivityAt: session.voiceLastActivityAt ?? null,
      voiceHoldApiKeyId: session.voiceHoldApiKeyId ?? null,
      voiceProviderConversationId: session.voiceProviderConversationId ?? null,
    },
    // Ending the call is itself the call's last activity.
    new Date(),
    'end'
  );
  // A concurrent end or the stale-hold sweep settled it first.
  if (!settlement.settled) {
    return res.status(200).json({ refunded: 0, alreadyReconciled: true });
  }

  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - startedAt.getTime()) / 1000));
  return res.status(200).json({ refunded: settlement.refundedCredits, elapsedSeconds });
});

export default handler;
