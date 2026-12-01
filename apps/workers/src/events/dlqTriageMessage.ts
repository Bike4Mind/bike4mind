import { dlqTriageEvidenceSchema, type AdminAiSuggestionItem, type DlqTriageEvidence } from '@bike4mind/common';

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const messageIdOf = (queueLabel: string, entityId: string) => entityId.slice(queueLabel.length + 1);

const consoleLink = (queueLabel: string, messageId: string, appUrl?: string) =>
  appUrl
    ? ` <${appUrl}/admin?tab=dlq-replay&dlqQueue=${encodeURIComponent(queueLabel)}&dlqMessage=${encodeURIComponent(messageId)}|Review in console>`
    : '';

function signatureOf(suggestion: AdminAiSuggestionItem): string | undefined {
  const action = suggestion.proposedAction;
  if (!action || typeof action !== 'object' || !('facts' in action)) return undefined;
  const facts = dlqTriageEvidenceSchema.safeParse(action.facts);
  return facts.success ? facts.data.failureSignature : undefined;
}

function suggestionLine(queueLabel: string, suggestion: AdminAiSuggestionItem, appUrl?: string) {
  const messageId = messageIdOf(queueLabel, suggestion.entityId);
  const basis = suggestion.reasons[0]?.text ?? 'Inspect consumer logs before acting.';
  return `Dead letter ${escape(messageId.slice(0, 8))}: ${escape(suggestion.actionClass ?? 'review-required')} - ${escape(suggestion.verdict)}. ${escape(basis)}${consoleLink(queueLabel, messageId, appUrl)}`;
}

/**
 * One line per recommendation, grouped by recorded failure signature (queue plus error) when more
 * than one dead letter shares one, so one bug reads as one entry.
 */
export function buildDlqTriageSection(
  queueLabel: string,
  suggestions: AdminAiSuggestionItem[],
  appUrl?: string
): string {
  const groups = new Map<string, AdminAiSuggestionItem[]>();
  for (const suggestion of suggestions) {
    const key = signatureOf(suggestion) ?? '';
    groups.set(key, [...(groups.get(key) ?? []), suggestion]);
  }
  return [...groups.entries()]
    .flatMap(([signature, members]) => {
      const lines = members.map(suggestion => suggestionLine(queueLabel, suggestion, appUrl));
      if (!signature || members.length < 2) return lines;
      return [
        `Failure signature ${signature.slice(0, 8)} (${members.length} dead letters):`,
        ...lines.map(line => `- ${line}`),
      ];
    })
    .join('\n');
}

export type DlqFixExpiry = { messageId: string; evidence: DlqTriageEvidence };

/**
 * Tells the registered owner that dead letters with a verified, running fix are about to expire.
 * `total` counts every such sampled dead letter, so a size-capped notice still says how many are at stake.
 */
export function buildDlqFixExpirySection(
  queueLabel: string,
  expiring: DlqFixExpiry[],
  appUrl?: string,
  total = expiring.length
): string {
  const owner = expiring.find(item => item.evidence.owner)?.evidence.owner ?? 'unregistered';
  const shown = total > expiring.length ? ` Showing ${expiring.length} of ${total}; the rest are in the console.` : '';
  return [
    `Owner ${escape(owner)}: ${total} dead letter${total === 1 ? ' has' : 's have'} a verified fix running on ${escape(queueLabel)} and ${total === 1 ? 'expires' : 'expire'} within 24 hours. Decide whether to replay before they expire; nothing is replayed automatically.${shown}`,
    ...expiring.map(({ messageId, evidence }) => {
      const pr = evidence.fixPr ? ` Fix: ${escape(evidence.fixPr.repository)}#${evidence.fixPr.pullNumber}.` : '';
      const expires = evidence.expiry.estimatedExpiresAt
        ? ` Estimated expiry ${evidence.expiry.estimatedExpiresAt}.`
        : '';
      return `- Dead letter ${escape(messageId.slice(0, 8))}:${pr}${expires}${consoleLink(queueLabel, messageId, appUrl)}`;
    }),
  ].join('\n');
}
