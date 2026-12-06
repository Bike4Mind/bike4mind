import type { AdminAiFeature, AdminAiSpendFeature } from './adminAi';
import type { AdminAiMode } from './settings';

export type AdminAiAttempt = {
  feature: AdminAiSpendFeature;
  policyVersion: string;
  /** turn: one platform-paid admin assistant chat turn. */
  outcome: 'suggestion' | 'cached' | 'skip' | 'running' | 'turn';
  skipReason?: string;
  suggestionId?: string;
  calls: number;
  knownCostUsd: number;
  costUnknown: boolean;
  startedAt: Date;
  finishedAt?: Date;
  /** Set on admin assistant turns: the admin whose turn the platform paid for. */
  actorUserId?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  sessionId?: string;
  questId?: string;
};

export type AdminAiClassEvidence = {
  feature: AdminAiFeature;
  actionClass: string;
  policyVersion: string;
  mode: AdminAiMode;
  replayCases: number;
  replayAgreed: number;
  replayArtifact: string;
  onlineAccepted: number;
  onlineOverridden: number;
  onlineDays: number;
  costlyOverrides: number;
  unclassifiedOverrides: number;
};

export type AdminAiClassRegistration = {
  feature: AdminAiFeature;
  actionClass: string;
  policyVersion: string;
  reversible: true;
  handlerId: string;
  undoPath: string;
};

export function adminAiReadiness(evidence: AdminAiClassEvidence, registration?: AdminAiClassRegistration) {
  const recommend =
    evidence.replayCases >= 200 &&
    evidence.replayAgreed / evidence.replayCases >= 0.9 &&
    evidence.replayAgreed <= evidence.replayCases &&
    Boolean(evidence.replayArtifact);
  const decided = evidence.onlineAccepted + evidence.onlineOverridden;
  const registered =
    registration?.feature === evidence.feature &&
    registration.actionClass === evidence.actionClass &&
    registration.policyVersion === evidence.policyVersion &&
    registration.reversible === true &&
    Boolean(registration.handlerId) &&
    /^\/api\/admin\//.test(registration.undoPath);
  const act =
    recommend &&
    registered &&
    decided >= 100 &&
    evidence.onlineAccepted / decided >= 0.95 &&
    evidence.onlineDays >= 14 &&
    evidence.costlyOverrides === 0 &&
    evidence.unclassifiedOverrides === 0;
  return { recommend, act: Boolean(act), registered: Boolean(registered) };
}

export function adminAiDemotedMode(
  mode: AdminAiMode,
  accepted: number,
  overridden: number,
  latestDecision: Date | null,
  lastDemotedDecision: Date | null
): AdminAiMode {
  if (
    !latestDecision ||
    accepted + overridden === 0 ||
    (lastDemotedDecision && latestDecision <= lastDemotedDecision) ||
    overridden / (accepted + overridden) <= 0.1
  )
    return mode;
  return mode === 'act' ? 'recommend' : mode === 'recommend' ? 'shadow' : mode;
}

export const ADMIN_AI_LADDER_COPY =
  'Recommend: offline replay agreement at least 90% on at least 200 cases. Replay counts and artifact references are supplied by an administrator, not verified by this console. Act: registered reversible action with Undo, at least 95% online agreement on at least 100 decided suggestions over 14 days, with no costly-direction override. Demotion: one rung when 7-day overrides exceed 10%, using new decisions since the last demotion with no minimum sample. Online evidence is currently wired to feedback-label reviews; demotion is evaluated when readiness is refreshed.';
