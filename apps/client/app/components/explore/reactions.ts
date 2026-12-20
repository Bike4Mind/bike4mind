import type { ExploreReactionCounts, ExploreReactionType } from '@bike4mind/common';

export type ReactionMeta = {
  emoji: string;
  label: string;
  /** Tooltip before the viewer reacts. */
  offTooltip: string;
  /** Tooltip once the viewer has reacted. */
  onTooltip: string;
  /** The lens chip that ranks by this reaction. */
  lensLabel: string;
};

/** The order reactions appear in everywhere: the lens order. */
export const REACTION_ORDER: readonly ExploreReactionType[] = ['useful', 'beautiful', 'mindblown', 'hot'];

export const REACTIONS: Record<ExploreReactionType, ReactionMeta> = {
  useful: {
    emoji: '\u{1F4A1}',
    label: 'Useful',
    offTooltip: 'Useful',
    onTooltip: 'You found this useful',
    lensLabel: 'Most useful',
  },
  beautiful: {
    emoji: '\u{1F3A8}',
    label: 'Beautiful',
    offTooltip: 'Beautiful',
    onTooltip: 'You think this is beautiful',
    lensLabel: 'Most beautiful',
  },
  mindblown: {
    emoji: '\u{1F92F}',
    label: 'Mind-blowing',
    offTooltip: 'Mind-blowing',
    onTooltip: 'This blew your mind',
    lensLabel: 'Mind-blowing',
  },
  hot: { emoji: '\u{1F525}', label: 'Hot', offTooltip: 'Hot', onTooltip: 'You think this is hot', lensLabel: 'Hot' },
};

export const OWN_PAGE_REACTION_TOOLTIP = "You can't react to your own page";

/** `Useful, 302 reactions` / `Useful, 1 reaction`: the exact count, where the visible text is compact. */
export function reactionAriaLabel(type: ExploreReactionType, count: number): string {
  const noun = count === 1 ? 'reaction' : 'reactions';
  return `${REACTIONS[type].label}, ${count.toLocaleString()} ${noun}`;
}

/** The `limit` most-given reactions, ties in lens order, zeros left out. */
export function topReactions(counts: ExploreReactionCounts, limit: number): ExploreReactionType[] {
  return REACTION_ORDER.filter(type => counts[type] > 0)
    .sort((a, b) => counts[b] - counts[a])
    .slice(0, limit);
}
