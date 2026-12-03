import type { PrAttention, PrIconStatus } from '@shared/prAttention';
import type { PrDisplayState } from '@shared/pullRequest';

/*
 * The PR icon's state spelled out for someone who has not learned the glyphs yet. It reads only the
 * PrIconStatus that prAttention already computed, so these words can never disagree with the icon.
 */

export interface PrHeadline {
  title: string;
  /** What, if anything, it takes to move the PR along. */
  hint?: string;
}

const ATTENTION_WORDS: Record<PrAttention, PrHeadline> = {
  conflict: { title: 'Merge conflict', hint: 'Needs a rebase onto the base branch.' },
  ciFailed: { title: 'CI failed', hint: 'A check is failing; see the failing checks on GitHub.' },
  changesRequested: { title: 'Changes requested', hint: 'A reviewer asked for changes before it can merge.' },
  ciRunning: { title: 'CI running', hint: 'Waiting for checks to finish.' },
  awaitingReview: { title: 'Awaiting review', hint: 'Needs an approving review.' },
  approvedBlocked: {
    title: 'Approved but blocked',
    hint: 'A branch rule or required check is holding the merge.',
  },
  ready: { title: 'Ready to merge', hint: 'Approved and passing; nothing is blocking it.' },
};

const STATE_WORDS: Record<PrDisplayState, PrHeadline> = {
  open: { title: 'Open' },
  draft: { title: 'Draft', hint: 'Not marked ready for review yet.' },
  queued: { title: 'Queued to merge', hint: 'Will merge once the queue reaches it.' },
  merged: { title: 'Merged' },
  closed: { title: 'Closed', hint: 'Closed without merging.' },
};

export function prHeadline(status: PrIconStatus): PrHeadline {
  if (status.state === 'open' && status.attention) return ATTENTION_WORDS[status.attention];
  return STATE_WORDS[status.state];
}

/** The PR page, from the `owner/repo` the summary carries; undefined when it has none. */
export function prPageUrl(repo: string | undefined, number: number): string | undefined {
  return repo && /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}/pull/${number}` : undefined;
}
