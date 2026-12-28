import type { NewsletterIssue, NewsletterProblem } from '@bike4mind/common';
import { campaignReadiness } from './campaignReadiness';
import { plainField } from './markdown';
import { briefHtml } from './layouts/brief';
import { dispatchHtml } from './layouts/dispatch';
import { letterHtml } from './layouts/letter';
import {
  createContext,
  extraItems,
  hasText,
  DEFAULT_LABELS,
  type NewsletterRenderOptions,
  type NormalizedIssue,
} from './layouts/shared';
import { renderNewsletterText } from './layouts/text';

export type { NewsletterImageSize, NewsletterRenderOptions } from './layouts/shared';

export interface RenderedNewsletter {
  subject: string;
  preheader: string;
  /** Campaign template htmlContent: no hidden preheader div, the campaign render adds that. */
  html: string;
  /** Campaign template textContent, built from the issue; it does not start with the preheader. */
  text: string;
  problems: NewsletterProblem[];
}

/** The authored offer-end slot becomes the campaign's computed send-time variable, never a literal date. */
export const OFFER_ENDS_SLOT = '[OFFER ENDS?]';
export const OFFER_ENDS_TOKEN = '{{offerEndsAt}}';
const fillOfferEnds = (s: string) => s.split(OFFER_ENDS_SLOT).join(OFFER_ENDS_TOKEN);

/** An authored issue subject as the campaign template carries it. */
export const renderNewsletterSubject = (subject: string) => fillOfferEnds(plainField(subject).trim());

const warn = (code: string, message: string, where?: string): NewsletterProblem => ({
  severity: 'warning',
  code,
  message,
  where,
});

/** Non-blocking copy-desk notes: inbox length limits and what a layout drops. */
function advise(n: NormalizedIssue): NewsletterProblem[] {
  const notes: NewsletterProblem[] = [];
  const subject = plainField(n.subject);
  if (subject.length > 60)
    notes.push(
      warn(
        'subject_length',
        `Subject is ${subject.length} characters; many inboxes cut it off after about 60`,
        'subject'
      )
    );
  if (hasText(n.preheader) && (n.preheader.length < 40 || n.preheader.length > 110))
    notes.push(
      warn(
        'preheader_length',
        `Preheader is ${n.preheader.length} characters; 40 to 110 fills the inbox preview without being cut`,
        'preheader'
      )
    );
  if (!n.hero.image && !n.hero.rejected)
    notes.push(
      warn('hero_placeholder', 'No hero image yet; the labelled placeholder box renders instead', 'hero.image')
    );
  if (n.layout === 'brief') {
    if (n.features.length)
      notes.push(
        warn(
          'layout_drops',
          'Brief layout: features render as one-line bullets (titles only, bodies dropped)',
          'features'
        )
      );
    const extras = extraItems(n, DEFAULT_LABELS).length;
    if (extras > 1)
      notes.push(
        warn(
          'layout_drops',
          `Brief layout: only the first extra renders as "one more thing"; ${extras - 1} more dropped`
        )
      );
    if (n.anchorSteps.length)
      notes.push(warn('layout_drops', 'Brief layout: anchorSteps are not rendered', 'anchorSteps'));
    if (n.hero.position !== 'top')
      notes.push(
        warn('layout_drops', 'Brief layout: hero.position is ignored; the hero stays at the top', 'hero.position')
      );
  }
  return notes;
}

/** Drops repeats (a dropped link is reported by both parts) and puts errors first, otherwise in order. */
function dedupe(problems: NewsletterProblem[]): NewsletterProblem[] {
  const seen = new Set<string>();
  const rank = (p: NewsletterProblem) => (p.severity === 'error' ? 0 : 1);
  return problems
    .filter(p => {
      const key = `${p.severity}|${p.code}|${p.where ?? ''}|${p.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => rank(a) - rank(b));
}

/**
 * Renders a validated issue into a campaign template (subject, preheader, htmlContent, textContent).
 * Pure string building: no I/O. `problems` lists campaign readiness errors first, then render warnings; any error means do not send.
 */
export function renderNewsletterIssue(issue: NewsletterIssue, options: NewsletterRenderOptions): RenderedNewsletter {
  const ctx = createContext(issue, options);
  const layoutHtml =
    ctx.issue.layout === 'letter' ? letterHtml : ctx.issue.layout === 'brief' ? briefHtml : dispatchHtml;
  const html = fillOfferEnds(layoutHtml(ctx));
  const text = fillOfferEnds(renderNewsletterText(ctx));
  const subject = renderNewsletterSubject(ctx.issue.subject);
  const preheader = fillOfferEnds(plainField(ctx.issue.preheader).trim());
  const readiness = campaignReadiness(
    { subject, preheader, html, text },
    { assetUrlPrefix: options.assetUrlPrefix, knownVariables: options.knownVariables }
  );
  return { subject, preheader, html, text, problems: dedupe([...readiness, ...ctx.problems, ...advise(ctx.issue)]) };
}
