import { Alert, Box, Chip, chipClasses, Stack, Typography } from '@mui/joy';
import type { Theme } from '@mui/joy/styles';
import CardGiftcardOutlined from '@mui/icons-material/CardGiftcardOutlined';
import CheckIcon from '@mui/icons-material/Check';
import type { GearStatus } from '@client/app/hooks/useGearsStatus';
import type { GearPromotionState, GearPromotionView } from '@client/lib/gears/promotion';
import { neutralFrame, rewardGreen } from '@client/app/components/common/gearRewardStyles';
import { formatCredits } from './gearReward';

/**
 * Campaign bonuses ("gear promotions") on the Gears page: the block on a card for each bonus,
 * and the banner a campaign link lands on. States and their rules: lib/gears/promotion.ts.
 */

/** States the user cannot act on: drawn in the neutral frame rather than the reward green. */
const INACTIVE_STATES: ReadonlySet<GearPromotionState> = new Set([
  'not_started',
  'paused',
  'ended',
  'exhausted',
  'limit_reached',
  'not_available',
]);

export const isInactivePromotion = (promotion: GearPromotionView) => INACTIVE_STATES.has(promotion.state);

/** "Mon, Dec 28, 12:00 PM CST", in the reader's own time zone, so a deadline is never ambiguous. */
export const formatPromotionDate = (iso: string) =>
  new Date(iso).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });

/** The admin's card text, or a plain fallback when the promotion has none. */
const cardText = (promotion: GearPromotionView, gearTitle: string) =>
  promotion.blurb?.trim() || `Use ${gearTitle} by ${formatPromotionDate(promotion.endsAt)}.`;

const windowClosed = (promotion: GearPromotionView, now: Date) => now >= new Date(promotion.endsAt);
const pastClaimBy = (promotion: GearPromotionView, now: Date) => now >= new Date(promotion.claimBy);

export const readyPromotions = (gear: GearStatus) => (gear.promotions ?? []).filter(p => p.state === 'ready');

/** What one claim on the card pays: the gear's own reward when claimable, plus every ready bonus. */
export const claimCredits = (gear: GearStatus) =>
  (gear.claimable ? gear.credits : 0) + readyPromotions(gear).reduce((sum, p) => sum + p.credits, 0);

/** The promotion a campaign link named, with its gear, if the status reports it. */
export const findPromotion = (gears: readonly GearStatus[], promotionKey: string | undefined) => {
  if (!promotionKey) return undefined;
  for (const gear of gears) {
    const promotion = gear.promotions?.find(p => p.key === promotionKey);
    if (promotion) return { gear, promotion };
  }
  return undefined;
};

type ChipTone = 'green' | 'neutral' | 'warning' | 'check';

const chipFor = (
  promotion: GearPromotionView,
  now: Date
): { tone: ChipTone; label: string; ariaLabel: string; line: (gearTitle: string) => string } => {
  const date = formatPromotionDate(promotion.endsAt);
  const claimBy = formatPromotionDate(promotion.claimBy);
  switch (promotion.state) {
    case 'not_started': {
      const starts = formatPromotionDate(promotion.startsAt);
      return {
        tone: 'neutral',
        label: 'Not started',
        ariaLabel: `Bonus starts ${starts}`,
        line: () => `Starts ${starts}. Calls before then don't count.`,
      };
    }
    case 'paused':
      return {
        tone: 'neutral',
        label: 'Paused',
        ariaLabel: 'Bonus paused',
        line: () => "This bonus is paused, so it can't be claimed right now.",
      };
    case 'not_done':
      return {
        tone: 'neutral',
        label: `Ends ${date}`,
        ariaLabel: `Bonus ends ${date}`,
        line: gearTitle => cardText(promotion, gearTitle),
      };
    case 'ready':
      return {
        tone: 'green',
        label: 'Ready',
        ariaLabel: 'Bonus ready to claim',
        line: () => (windowClosed(promotion, now) ? `Done. Claim it below by ${claimBy}.` : 'Done. Claim it below.'),
      };
    case 'claimed':
      return { tone: 'check', label: '', ariaLabel: 'Bonus claimed', line: () => 'Added to your balance.' };
    case 'queued':
      return {
        tone: 'warning',
        label: 'Queued',
        ariaLabel: 'Bonus queued',
        line: () => 'Pays out as soon as the daily reward budget allows.',
      };
    case 'exhausted':
      return {
        tone: 'neutral',
        label: 'Fully claimed',
        ariaLabel: 'Bonus fully claimed',
        line: () => 'Everyone this bonus could pay has claimed it, so there is none left.',
      };
    case 'limit_reached':
      return {
        tone: 'neutral',
        label: 'Limit reached',
        ariaLabel: 'Bonus limit reached',
        line: () => "You've earned the most this newsletter offers, so this bonus can't be added.",
      };
    case 'ended':
      return {
        tone: 'neutral',
        label: 'Ended',
        ariaLabel: 'Bonus ended',
        line: () =>
          pastClaimBy(promotion, now) ? `The time to claim this bonus ended ${claimBy}.` : `This bonus ended ${date}.`,
      };
    case 'not_available':
      return {
        tone: 'neutral',
        label: 'Not available',
        ariaLabel: 'Bonus not available',
        line: () => 'This bonus is only for the account the newsletter was sent to.',
      };
  }
};

/** Chip styles matching RewardChip's: 24px tall, 13px, stroked in its own ink. */
const chipSx = (tone: ChipTone) => (theme: Theme) => {
  const base = { '--Chip-minHeight': '24px', fontSize: '13px', flexShrink: 0 };
  if (tone === 'green') {
    const green = rewardGreen(theme);
    return { ...base, color: green.ink, backgroundColor: green.fill, border: `1px solid ${green.stroke}` };
  }
  if (tone === 'warning') return { ...base, border: `1px solid ${theme.palette.warning.softColor}` };
  if (tone === 'check') {
    return {
      ...base,
      ...neutralFrame(theme),
      '--Chip-paddingInline': '0px',
      width: '24px',
      minWidth: '24px',
      maxWidth: '24px',
      borderRadius: '50%',
      justifyContent: 'center',
      color: theme.palette.text.tertiary,
      [`& .${chipClasses.label}`]: { display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1 },
    };
  }
  return { ...base, ...neutralFrame(theme), color: theme.palette.text.secondary };
};

/** One campaign bonus on a gear card: its amount, a state chip and a line saying what it needs. */
export const GearPromotionNote = ({
  gear,
  promotion,
  now = new Date(),
}: {
  gear: Pick<GearStatus, 'key' | 'title'>;
  promotion: GearPromotionView;
  now?: Date;
}) => {
  const chip = chipFor(promotion, now);
  const inactive = isInactivePromotion(promotion);
  return (
    <Box
      data-testid={`gear-promotion-${gear.key}-${promotion.key}`}
      data-state={promotion.state}
      sx={theme => {
        const frame = inactive
          ? neutralFrame(theme)
          : { backgroundColor: rewardGreen(theme).fill, border: `1px solid ${rewardGreen(theme).stroke}` };
        return { ...frame, borderRadius: '6px', px: '12px', py: '10px' };
      }}
    >
      {/* Wraps rather than squeezes: a three-column grid leaves the chip too little room beside the title. */}
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="space-between"
        flexWrap="wrap"
        columnGap={1}
        rowGap={0.5}
      >
        <Typography
          level="body-sm"
          startDecorator={<CardGiftcardOutlined sx={{ fontSize: '16px' }} />}
          sx={theme => ({
            whiteSpace: 'nowrap',
            fontWeight: 600,
            fontSize: '13px',
            color: inactive ? theme.palette.text.secondary : rewardGreen(theme).ink,
          })}
        >
          Bonus +{formatCredits(promotion.credits)}
        </Typography>
        <Chip
          size="sm"
          variant="soft"
          color={chip.tone === 'warning' ? 'warning' : 'neutral'}
          aria-label={chip.ariaLabel}
          data-testid={`gear-promotion-chip-${promotion.key}`}
          sx={chipSx(chip.tone)}
        >
          {chip.tone === 'check' ? <CheckIcon sx={{ fontSize: '16px', display: 'block' }} /> : chip.label}
        </Chip>
      </Stack>
      <Typography level="body-xs" sx={{ mt: '4px', fontSize: '13px', color: 'text.primary', opacity: 0.85 }}>
        {chip.line(gear.title)}
      </Typography>
    </Box>
  );
};

/** Every bonus on a gear, stacked in the order the status returns them (most actionable first). */
export const GearPromotionNotes = ({ gear, mt = '16px' }: { gear: GearStatus; mt?: string }) =>
  gear.promotions?.length ? (
    <Stack spacing={1} sx={{ mt }} data-testid={`gear-promotions-${gear.key}`}>
      {gear.promotions.map(promotion => (
        <GearPromotionNote key={promotion.key} gear={gear} promotion={promotion} />
      ))}
    </Stack>
  ) : null;

const bannerBody = (promotion: GearPromotionView, gearTitle: string) => {
  switch (promotion.state) {
    case 'not_started':
      return `This bonus starts ${formatPromotionDate(promotion.startsAt)}. Calls before then don't count.`;
    case 'paused':
      return "This bonus is paused, so it can't be claimed right now.";
    case 'ended':
      return pastClaimBy(promotion, new Date())
        ? `The time to claim this bonus ended ${formatPromotionDate(promotion.claimBy)}.`
        : `This bonus ended ${formatPromotionDate(promotion.endsAt)}.`;
    case 'exhausted':
      return 'Everyone this bonus could pay has claimed it, so there is none left.';
    case 'limit_reached':
      return "You've earned the most this newsletter offers. Thanks for trying it.";
    case 'not_available':
      return `This bonus is only for the account the newsletter was sent to. The ${gearTitle} gear's own reward is still yours to earn.`;
    default:
      return `${cardText(promotion, gearTitle).replace(/[.\s]+$/, '')}, then claim it on the ${gearTitle} card.`;
  }
};

/**
 * The banner a campaign link (`/gears?gear=<promotionKey>`) lands on. Tied to the URL, so it has
 * no close button; it names the linked bonus only, even when its gear carries others.
 */
export const GearPromotionBanner = ({ gear, promotion }: { gear: GearStatus; promotion: GearPromotionView }) => (
  <Alert
    data-testid="gears-promotion-banner"
    data-state={promotion.state}
    role="status"
    variant="soft"
    size="sm"
    color={isInactivePromotion(promotion) ? 'neutral' : 'success'}
    startDecorator={<CardGiftcardOutlined sx={{ fontSize: '20px' }} />}
    sx={{ mt: '20px', alignItems: 'flex-start' }}
  >
    <Box>
      <Typography level="title-sm" sx={{ color: 'inherit' }}>
        Newsletter bonus: +{formatCredits(promotion.credits)} for {gear.title}
      </Typography>
      <Typography level="body-sm" sx={{ color: 'inherit' }}>
        {bannerBody(promotion, gear.title)}
      </Typography>
    </Box>
  </Alert>
);
