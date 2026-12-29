import {
  REVERSIBLE_TIER_ENFORCE_BAR,
  SHADOW_DETECTION_ENFORCE_BAR,
  type ShadowDetectionVerdict,
} from '@bike4mind/common';
import { AnalyticsTermHelp } from './EventMetrics/components/AnalyticsTermHelp';

/**
 * The Detections page's term help: what each term and verdict means. The figures are in
 * DetectorAccuracyTable; how the page works is in DetectionsGuide.
 */

const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;

const TERM_HELP = {
  would: {
    term: 'Suggested response',
    description:
      'What the detector would have done on its own. Contain suspends the account, cancels subscriptions, removes credits and revokes keys and sessions. In shadow mode nothing is applied; None means it only logged the pattern.',
  },
  policy: {
    term: 'Rules version',
    description:
      "The version of the detector's rules. Accuracy is counted per version, so a rule change starts a fresh count.",
  },
  recorded: {
    term: 'Flagged',
    description: 'Every detection these rules logged, including the ones where the detector would not act.',
  },
  graded: {
    term: 'Reviewed',
    description:
      'Detections with a verdict that would have acted, or that come from a review-only detector. The ones waiting still need one.',
  },
  automated: {
    term: 'Closed automatically',
    description:
      'Old detections closed as insufficient evidence without a reviewer. They are counted apart from admin verdicts.',
  },
  precision: {
    term: 'Right when it flags',
    description:
      'Precision: confirmed abuse divided by clear verdicts. Clear means confirmed abuse or either legitimate verdict; insufficient evidence is left out because it says the reviewer could not tell.',
  },
  falsePositives: {
    term: 'Wrong flags',
    description:
      'Detections marked legitimate: a real person (human) or sanctioned scripts and integrations (automation). Each is a case the detector would have acted on wrongly.',
  },
  enforceBar: {
    term: 'Ready for automatic suspension?',
    description: `Guidance, not a switch: ${SHADOW_DETECTION_ENFORCE_BAR.minConclusive} clear verdicts, at least ${percent(
      SHADOW_DETECTION_ENFORCE_BAR.minPrecision
    )} right. Automatic containment moves from shadow to enforce only when an admin changes its mode in admin settings, and that mode covers eligible detectors. Review-only coordination detectors remain excluded.`,
  },
  reversibleTierBar: {
    term: 'Ready for temporary limits?',
    description: `Guidance, not a switch: ${REVERSIBLE_TIER_ENFORCE_BAR.minConclusive} clear verdicts, at least ${percent(
      REVERSIBLE_TIER_ENFORCE_BAR.minPrecision
    )} right, before a reversible response (such as limiting spend or holding the signup grant) moves from shadow to enforce. These responses expire on their own and an admin can release them, so the bar is lower than for full containment. Each one has its own mode in the automatic containment settings.`,
  },
} as const;

/** Help for the whole statistics table. */
export const PRECISION_NOTE =
  'Precision is confirmed abuse over conclusive verdicts; insufficient evidence is left out. Automation verdicts are counted apart from admin verdicts. Automation grades a stale signup burst or fast-key farming detection as insufficient evidence unless the named account was suspended, reinstated or flagged by another detector, or the latest AI advisory says abuse, or says legitimate automation when that account has spent credits. A fast-key farming detection also stays ungraded while a link to other accounts, its spend or sustained API-only use still backs it. Recall is estimated from the evaluation sets below, which label a sample of the accounts the detectors did not flag.';

export type DetectionTerm = keyof typeof TERM_HELP;

export function TermHelp({ term }: { term: DetectionTerm }) {
  const { term: name, description } = TERM_HELP[term];
  return <AnalyticsTermHelp term={name} description={description} testId={`shadow-detection-help-${term}`} />;
}

/** One line per verdict, with a concrete case, shown under each option in the verdict picker. */
export const VERDICT_GUIDES: Record<ShadowDetectionVerdict, string> = {
  confirmed_abuse: 'The account is part of abuse. For example, a signup-farm account that is already suspended.',
  legitimate_human:
    'A real person using the service as intended. For example, an OAuth signup who chatted and spent credits.',
  legitimate_automation:
    "Sanctioned automation on the owner's behalf. For example, a customer's API script running from a cloud host.",
  insufficient_evidence:
    'You cannot tell either way; it does not count toward precision. For example, two signups from one home IP with no spend yet.',
};
