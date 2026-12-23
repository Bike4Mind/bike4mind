import React, { useState } from 'react';
import { Box, Button, Tooltip } from '@mui/joy';
import type { ExploreItem, ExploreReactionType } from '@bike4mind/common';
import { useToggleReaction } from '@client/app/hooks/data/explore';
import { formatCompactCount } from './exploreFormat';
import { useExploreVisitor } from './exploreVisitor';
import { ReactSignInDialog } from './ReactSignInDialog';
import { OWN_PAGE_REACTION_TOOLTIP, REACTION_ORDER, REACTIONS, reactionAriaLabel, topReactions } from './reactions';

type ReactionButtonProps = {
  type: ExploreReactionType;
  count: number;
  pressed: boolean;
  disabled: boolean;
  onToggle: () => void;
};

function ReactionButton({ type, count, pressed, disabled, onToggle }: ReactionButtonProps) {
  const meta = REACTIONS[type];
  const tooltip = disabled ? OWN_PAGE_REACTION_TOOLTIP : pressed ? meta.onTooltip : meta.offTooltip;
  return (
    <Tooltip title={tooltip} size="sm">
      {/* A disabled button gets no pointer events, so the span carries the tooltip. */}
      <Box component="span" sx={{ display: 'inline-flex' }}>
        <Button
          size="sm"
          variant="outlined"
          color={pressed ? 'primary' : 'neutral'}
          aria-pressed={pressed}
          aria-label={reactionAriaLabel(type, count)}
          disabled={disabled}
          onClick={onToggle}
          data-testid={`reaction-bar-${type}-btn`}
          startDecorator={<span aria-hidden>{meta.emoji}</span>}
          sx={{
            minHeight: '2.125rem',
            px: 1.25,
            borderRadius: '1.0625rem',
            fontWeight: 'md',
            fontVariantNumeric: 'tabular-nums',
            ...(pressed && { bgcolor: 'primary.softBg', borderColor: 'primary.outlinedBorder' }),
          }}
        >
          {formatCompactCount(count)}
        </Button>
      </Box>
    </Tooltip>
  );
}

/** All four reactions as toggles, in lens order. Disabled on the viewer's own page; signed out they ask to sign in. */
export function ReactionBar({ item }: { item: ExploreItem }) {
  const { mutate } = useToggleReaction(item.publicId);
  const visitor = useExploreVisitor();
  const [askingToSignIn, setAskingToSignIn] = useState(false);
  return (
    <Box role="group" aria-label="Reactions" sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
      {REACTION_ORDER.map(type => {
        const pressed = item.myReactions.includes(type);
        return (
          <ReactionButton
            key={type}
            type={type}
            count={item.reactionCounts[type]}
            pressed={pressed}
            disabled={item.isOwn}
            onToggle={() => (visitor ? setAskingToSignIn(true) : mutate({ type, on: !pressed }))}
          />
        );
      })}
      {visitor && <ReactSignInDialog open={askingToSignIn} onClose={() => setAskingToSignIn(false)} />}
    </Box>
  );
}

/** The most-given reactions as read-only pills, for cards and the spotlight. Nothing when none were given. */
export function ReactionPills({ item, limit }: { item: ExploreItem; limit: number }) {
  const types = topReactions(item.reactionCounts, limit);
  if (types.length === 0) return null;
  return (
    <Box sx={{ display: 'inline-flex', gap: 0.5, flex: 'none' }}>
      {types.map(type => (
        <Box
          key={type}
          component="span"
          role="img"
          aria-label={reactionAriaLabel(type, item.reactionCounts[type])}
          data-testid={`explore-reaction-pill-${type}`}
          sx={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.25,
            px: 0.75,
            borderRadius: 'xl',
            border: '1px solid',
            borderColor: item.myReactions.includes(type) ? 'primary.outlinedBorder' : 'divider',
            fontSize: 'xs',
            lineHeight: 1.6,
            color: 'text.secondary',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          <span aria-hidden>{REACTIONS[type].emoji}</span>
          {formatCompactCount(item.reactionCounts[type])}
        </Box>
      ))}
    </Box>
  );
}

export default ReactionBar;
