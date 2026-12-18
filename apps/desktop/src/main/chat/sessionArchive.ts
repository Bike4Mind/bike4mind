import type { ChatSessionSummary } from '@shared/chat';
import { archiveConfirmationSchema } from '@shared/hostProtocol';
import type { ArchiveAnswer, ArchiveQuestion } from '@shared/ipc';
import { deriveReviewStatus, type ReviewRecord } from '@shared/reviewStatus';
import type { ChatService } from './ChatService';
import type { SessionStore } from './SessionStore';

/** A review sub-session that stopped without its review on GitHub; see shared/reviewStatus. */
export type ArchiveReviewFact = { number: number; repo: string; state: 'unposted' | 'failed'; reason?: string };

type ArchiveChild = { id: string; title: string; review?: ArchiveReviewFact };

/**
 * What a client needs to ask before a parent with sub-sessions is archived, or a review sub-session
 * whose review never reached GitHub (`review`, with no children listed).
 */
export type ArchiveConfirmationFacts = {
  parentTitle: string;
  /** The archived session's own unposted or failed review. */
  review?: ArchiveReviewFact;
  /** Offered for archiving with the parent, default on. */
  finished: ArchiveChild[];
  /** Always kept: they are still doing something or waiting on the user. */
  kept: Array<ArchiveChild & { status: 'running' | 'waiting' }>;
};

/**
 * How a client answered the question. `archiveChildIds` are the finished sub-sessions it showed
 * and the user chose to archive too; each is rechecked as it is archived, so one that resumed
 * while the question was open is kept.
 */
export type ArchiveDecision = { confirmed?: boolean; archiveChildIds?: readonly string[] };

/**
 * `summary` is null when nothing changed: the session is unknown to the current account, or it
 * is a parent that needs the client's confirmation first, which `confirmationRequired` carries.
 */
export type SessionArchiveResult =
  | { summary: ChatSessionSummary | null; confirmationRequired?: undefined }
  | { summary: null; confirmationRequired: ArchiveConfirmationFacts };

/** The question as Electron's message box takes it. */
export type ArchiveConfirmation = {
  type: 'question';
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  checkboxLabel?: string;
  checkboxChecked?: boolean;
  noLink: boolean;
};

export type ArchiveConfirmationAnswer = { response: number; checkboxChecked: boolean };

type ArchiveService = Pick<
  ChatService,
  'listSessions' | 'childArchiveStatus' | 'setSessionArchived' | 'archiveFinishedChildren'
>;

/** A review sub-session's record from the PR monitor's ReviewTracker; null for any other session. */
export type ArchiveReviewLookup = (sessionId: string) => Promise<ReviewRecord | null>;

/**
 * The sidebar's archive rule. Restoring and archiving a session without live sub-sessions happen
 * at once; archiving a parent that has some, or a review sub-session whose review was never
 * posted, changes nothing until the decision says `confirmed`.
 */
export async function archiveFromSidebar(
  service: ArchiveService,
  store: Pick<SessionStore, 'scopeKey'>,
  sessionId: string,
  archived: boolean,
  decision: ArchiveDecision = {},
  reviewOf?: ArchiveReviewLookup
): Promise<SessionArchiveResult> {
  if (!archived) return { summary: await service.setSessionArchived(sessionId, false) };
  const scope = store.scopeKey();
  const sessions = await service.listSessions();
  if (store.scopeKey() !== scope) return { summary: null };
  const parent = sessions.find(session => session.id === sessionId);
  if (!parent) return { summary: null };
  const children = sessions.filter(session => session.origin?.parentSessionId === sessionId && !session.archived);
  if (decision.confirmed !== true) {
    const review = await reviewFact(service, reviewOf, parent);
    if (children.length > 0 || review) {
      return {
        summary: null,
        confirmationRequired: await confirmationFacts(service, reviewOf, parent, children, review),
      };
    }
  }
  const updated = await service.setSessionArchived(sessionId, true);
  const childIds = children.length > 0 ? (decision.archiveChildIds ?? []) : [];
  if (updated && childIds.length > 0) await service.archiveFinishedChildren(sessionId, childIds, scope);
  return { summary: updated };
}

/** The session's review when it stopped with nothing on GitHub: unposted, or a post that failed. */
async function reviewFact(
  service: Pick<ChatService, 'childArchiveStatus'>,
  reviewOf: ArchiveReviewLookup | undefined,
  session: ChatSessionSummary
): Promise<ArchiveReviewFact | undefined> {
  const record = reviewOf ? await reviewOf(session.id).catch(() => null) : null;
  if (!record) return undefined;
  const status = deriveReviewStatus(record, service.childArchiveStatus(session) !== 'finished');
  const base = { number: status.pr.number, repo: `${status.pr.owner}/${status.pr.repo}` };
  if (status.kind === 'unposted') return { ...base, state: 'unposted' };
  if (status.kind === 'failed') return { ...base, state: 'failed', reason: status.reason };
  return undefined;
}

async function confirmationFacts(
  service: Pick<ChatService, 'childArchiveStatus'>,
  reviewOf: ArchiveReviewLookup | undefined,
  parent: ChatSessionSummary,
  children: ChatSessionSummary[],
  review: ArchiveReviewFact | undefined
): Promise<ArchiveConfirmationFacts> {
  const facts: ArchiveConfirmationFacts = {
    parentTitle: parent.title,
    ...(review && { review }),
    finished: [],
    kept: [],
  };
  for (const child of children) {
    const status = service.childArchiveStatus(child);
    const childReview = await reviewFact(service, reviewOf, child);
    const entry = { id: child.id, title: child.title, ...(childReview && { review: childReview }) };
    if (status === 'finished') facts.finished.push(entry);
    else facts.kept.push({ ...entry, status });
  }
  return facts;
}

type ReviewFactText = { number: number; state: string; reason?: string };

/** Why archiving loses something: the review the agent drafted never reached GitHub. */
export function unpostedReviewSentence(review: ReviewFactText): string {
  const none = `GitHub has no review from you on #${review.number} since this agent started.`;
  return review.state === 'failed' && review.reason
    ? `Posting its review failed: ${review.reason} ${none}`
    : `Its review was never posted. ${none}`;
}

const childLine = (label: string, child: { title: string; review?: ReviewFactText }) =>
  `${label}: ${child.title}${child.review ? ` - review not posted (#${child.review.number})` : ''}`;

/** `facts` may come from any host, so a kept child's status is any string it reports. */
export function archiveConfirmationDialog(facts: ArchiveQuestion): ArchiveConfirmation {
  if (facts.review && facts.finished.length === 0 && facts.kept.length === 0) {
    return {
      type: 'question',
      message: `Archive "${facts.parentTitle}"?`,
      detail: [
        unpostedReviewSentence(facts.review),
        'Nothing is deleted. Archived conversations can be restored from the sidebar.',
      ].join('\n'),
      buttons: ['Archive anyway', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
  }
  return {
    type: 'question',
    message: `Archive "${facts.parentTitle}"?`,
    detail: [
      'Nothing is deleted. Archived conversations can be restored from the sidebar.',
      ...(facts.review ? [unpostedReviewSentence(facts.review)] : []),
      ...facts.finished.map(child => childLine('Finished', child)),
      ...facts.kept.map(child => childLine(`Kept (${child.status})`, child)),
      'Running sessions and sessions waiting on you will be kept, even if their status changes before you confirm.',
    ].join('\n'),
    buttons: ['Archive', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    ...(facts.finished.length > 0
      ? { checkboxLabel: `Also archive finished sub-sessions (${facts.finished.length})`, checkboxChecked: true }
      : {}),
    noLink: true,
  };
}

/** Parses an untrusted question, shows the dialog, and returns the user's decision; null when the question is invalid or the user cancelled. */
export async function confirmArchiveFromIpc(
  raw: unknown,
  showMessageBox: (options: ArchiveConfirmation) => Promise<ArchiveConfirmationAnswer>
): Promise<ArchiveAnswer | null> {
  const question = archiveConfirmationSchema.safeParse(raw);
  if (!question.success) {
    console.warn('Ignoring an invalid archive confirmation question', question.error);
    return null;
  }
  return archiveDecisionFrom(question.data, await showMessageBox(archiveConfirmationDialog(question.data)));
}

/** The decision a message box answer stands for; null when the user cancelled. */
export function archiveDecisionFrom(facts: ArchiveQuestion, answer: ArchiveConfirmationAnswer): ArchiveAnswer | null {
  if (answer.response !== 0) return null;
  return {
    confirmed: true,
    archiveChildIds: answer.checkboxChecked ? facts.finished.map(child => child.id) : [],
  };
}
