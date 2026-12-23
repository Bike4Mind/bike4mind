import { RESERVED_EMAIL_VARIABLE_KEYS, type NewsletterProblem } from '@bike4mind/common';

/** Gmail hides everything past about 102 KB of HTML, footer and unsubscribe link included. */
export const NEWSLETTER_SIZE_WARN_BYTES = 100 * 1024;

/** Variables every campaign send fills: the per-recipient ones. */
export const DEFAULT_NEWSLETTER_VARIABLES: readonly string[] = RESERVED_EMAIL_VARIABLE_KEYS;

/**
 * Filled only when the sending job has an offer-end computed variable under this key (renderCampaign
 * computedVariables), so it is a warning unless the caller lists it in knownVariables.
 */
export const OFFER_ENDS_VARIABLE = 'offerEndsAt';

// Copy still to be written: `[POSTAL ADDRESS: owner to supply]`, `[TBD]`. Every repeat is bounded,
// and the classes exclude `]` and newline, so each `[` costs at most ~550 steps.
const SLOT_RE = /\[(?:[A-Z][A-Z0-9 '\u2019/&#;.-]{0,40}:[^\]\n]{0,500}|[A-Z][A-Z0-9 _-]{2,40})\]/g;
const TOKEN_RE = /\{\{[^{}\n]{0,200}\}\}/g;
const URL_ATTR_RE = /\b(src|href|background|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

export interface CampaignReadinessInput {
  subject: string;
  /** Inbox preview text; the campaign send substitutes variables in it like the subject. */
  preheader?: string;
  html: string;
  text: string;
}

export interface CampaignReadinessOptions {
  /** Public URL of the email-assets prefix; every image must sit under it. */
  assetUrlPrefix: string;
  knownVariables?: readonly string[];
}

const error = (code: string, message: string, where: string): NewsletterProblem => ({
  severity: 'error',
  code,
  message,
  where,
});

function urlProblem(
  attr: string,
  raw: string,
  known: Set<string>,
  prefix: string,
  where: string
): NewsletterProblem | null {
  const url = raw.trim().replace(/&amp;/g, '&');
  if (attr === 'href') {
    if (/^(?:https?:\/\/|mailto:|tel:)/i.test(url) || known.has(url)) return null;
    return error('relative_link', `Link "${url}" is relative or unsupported; links must be absolute https URLs`, where);
  }
  if (/^http:\/\//i.test(url)) return error('insecure_image', `Image "${url}" is plain http; use https`, where);
  if (!/^https:\/\//i.test(url))
    return error(
      'relative_image',
      `Image "${url}" is relative or unsupported; images must be absolute public URLs`,
      where
    );
  if (!url.startsWith(prefix))
    return error('off_cdn_image', `Image "${url}" is not under the email assets location (${prefix})`, where);
  return null;
}

/**
 * Everything in a rendered campaign that would reach a reader as typed or broken: unfilled copy
 * slots, unknown `{{tokens}}`, relative or off-CDN URLs, a missing unsubscribe link, an empty subject.
 * Any `error` means do not send; `warning`s are for the author to judge.
 */
export function campaignReadiness(
  input: CampaignReadinessInput,
  options: CampaignReadinessOptions
): NewsletterProblem[] {
  const problems: NewsletterProblem[] = [];
  const prefix = `${options.assetUrlPrefix.replace(/\/+$/, '')}/`;
  const known = new Set((options.knownVariables ?? DEFAULT_NEWSLETTER_VARIABLES).map(name => `{{${name}}}`));
  const parts: Array<[keyof CampaignReadinessInput, string]> = [
    ['subject', input.subject],
    ['preheader', input.preheader ?? ''],
    ['html', input.html],
    ['text', input.text],
  ];

  if (!input.subject.trim()) problems.push(error('empty_subject', 'The subject is empty', 'subject'));
  for (const [where, body] of parts) {
    for (const m of body.matchAll(SLOT_RE))
      problems.push(error('unfilled_slot', `Unfilled slot ${m[0].replace(/\s+/g, ' ')}`, where));
    // Matches renderCampaign, which fills only an exact `{{name}}`: `{{ name }}` is sent as typed.
    for (const m of body.matchAll(TOKEN_RE)) {
      if (known.has(m[0])) continue;
      if (m[0] === `{{${OFFER_ENDS_VARIABLE}}}`)
        problems.push({
          severity: 'warning',
          code: 'conditional_token',
          message: `${m[0]} is filled only when the sending job has an offer end rule named ${OFFER_ENDS_VARIABLE}; without one it is sent as typed`,
          where,
        });
      else
        problems.push(error('unknown_token', `${m[0]} is not a campaign variable and would be sent as typed`, where));
    }
  }

  for (const m of input.html.matchAll(URL_ATTR_RE)) {
    const attr = m[1].toLowerCase();
    const value = m[2] ?? m[3] ?? '';
    const urls =
      attr === 'srcset'
        ? value
            .split(',')
            .map(c => c.trim().split(/\s+/)[0])
            .filter(Boolean)
        : [value];
    for (const url of urls) {
      const problem = urlProblem(attr === 'href' ? 'href' : 'src', url, known, prefix, 'html');
      if (problem) problems.push(problem);
    }
  }

  for (const [where, body] of parts.slice(2))
    if (!body.includes('{{unsubscribeUrl}}'))
      problems.push(
        error(
          'missing_unsubscribe',
          `No {{unsubscribeUrl}} in the ${where} part; the campaign send does not add one`,
          where
        )
      );

  const bytes = Buffer.byteLength(input.html);
  if (bytes > NEWSLETTER_SIZE_WARN_BYTES)
    problems.push({
      severity: 'warning',
      code: 'size',
      message: `HTML is ${Math.round(bytes / 1024)} KB; Gmail clips past about 102 KB, hiding the footer`,
      where: 'html',
    });
  const firstNames = input.html.split('{{userFirstName}}').length - 1;
  if (firstNames)
    problems.push({
      severity: 'warning',
      code: 'first_name',
      message: `{{userFirstName}} is used ${firstNames} time(s); check what a recipient with no first name sees`,
      where: 'html',
    });
  return problems;
}
