import { subscriberRepository, userRepository } from '@bike4mind/database';
import type { EmailComputedVariable, IEmailTemplate } from '@bike4mind/common';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { escapeHtml } from '../utils/mailer/emailHelpers';
import { htmlToText } from '../utils/mailer/htmlToText';
import { wrapLinksForTracking } from '../utils/mailer/trackedLinks';
import { campaignUnsubscribePageUrl } from './campaignUnsubscribe';
import { resolveUnknownGearLinks } from '../gearPromotions/campaignPools';
import { campaignSubjectSource } from './campaignContent';

// The campaign render shared by the send worker (apps/workers emailBatch) and the admin preview route
// (apps/client pages/api/admin/email/jobs/[id]/preview-for-user), so a preview shows what is sent.

/** Stands in for the per-attempt token when nothing is being sent; a real send always has its own. */
export const PREVIEW_TRACKING_TOKEN = 'preview-token';

type CampaignTemplate = Pick<IEmailTemplate, 'subject' | 'htmlContent' | 'textContent' | 'preheader'>;

export interface CampaignRecipient {
  email: string;
  name?: string;
  firstName?: string;
}

export interface RenderedCampaign {
  subject: string;
  /** The substituted preheader as plain text, '' when the template has none. */
  preheader: string;
  html: string;
  text: string;
}

/** A job's stored variables are a Mongoose Map on a document and a plain object once serialized. */
export function jobVariablesToRecord(
  variables: Map<string, string> | Record<string, string> | null | undefined
): Record<string, string> {
  if (!variables) return {};
  return Object.fromEntries(variables instanceof Map ? variables : Object.entries(variables));
}

type CampaignJob = {
  variables?: Map<string, string> | Record<string, string> | null;
  computedVariables?: EmailComputedVariable[] | null;
};

/** 'YYYY-MM-DD HH:mm UTC', with no locale, so every recipient and the preview read the same value. */
export function formatCampaignUtc(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function computeJobVariables(rules: EmailComputedVariable[] | null | undefined, anchor: Date): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rule of rules ?? []) {
    if (rule.kind === 'offerEndsAt') {
      values[rule.key] = formatCampaignUtc(new Date(anchor.getTime() + rule.offsetHours * 3_600_000));
    }
  }
  return values;
}

/**
 * Job and computed variables first, so the recipient and system variables win over either of the same
 * name. Computed rules count from `sendStartedAt` (one value for the whole send) or, unsent, from `now`.
 */
export function buildCampaignVariables(params: {
  job: CampaignJob;
  recipient: CampaignRecipient;
  now: Date;
  sendStartedAt?: Date | null;
  /** The campaign's bonus links (campaignBonusVariables in server-utils gearPromotions/campaignPools); job variables win. */
  gearLinks?: Record<string, string>;
  /** The campaign's bonus deadlines (same source); they win over job and computed variables. */
  bonusDeadlines?: Record<string, string>;
}): Record<string, string> {
  const { job, recipient, now } = params;
  const localPart = recipient.email.split('@')[0];
  return {
    ...params.gearLinks,
    ...jobVariablesToRecord(job.variables),
    ...computeJobVariables(job.computedVariables, params.sendStartedAt ?? now),
    ...params.bonusDeadlines,
    recipientEmail: recipient.email,
    userEmail: recipient.email,
    userName: recipient.name || localPart,
    userFirstName: recipient.firstName || localPart,
    appName: process.env.APP_NAME || '', // no brand fallback
    date: now.toLocaleDateString(),
  };
}

/**
 * Substitutes variables into the subject, HTML and text, with no tracking. {{unsubscribeUrl}} and
 * {{preferencesUrl}} go in first, so a variable of either name (or a value containing one) cannot replace them.
 */
export function personalizeCampaignContent(params: {
  template: CampaignTemplate;
  subjectOverride?: string;
  variables: Record<string, string>;
  unsubscribeUrl: string;
  /** When set, a {{gearLink:<key>}} naming no bonus on the campaign points at this app's Gears page. */
  baseUrl?: string;
}): RenderedCampaign {
  const { template, variables, unsubscribeUrl, baseUrl } = params;

  // Function replacers, not string replacements: a string replacement expands `$&`, `$1`, etc. in the
  // value, splicing raw template text into the output (and, in HTML, past escapeHtml).
  const substitute = (source: string, encode: (value: string) => string) => {
    const encodedUrl = encode(unsubscribeUrl);
    let out = source.replace(/{{unsubscribeUrl}}|{{preferencesUrl}}/g, () => encodedUrl);
    for (const [key, value] of Object.entries(variables)) {
      const encoded = encode(value);
      out = out.replace(new RegExp(`{{${escapeRegex(key)}}}`, 'g'), () => encoded);
    }
    return baseUrl === undefined ? out : resolveUnknownGearLinks(out, baseUrl, encode);
  };
  const asIs = (value: string) => value;

  const subject = substitute(campaignSubjectSource(params.subjectOverride, template.subject), asIs);
  const body = substitute(template.htmlContent, escapeHtml);
  // The text part links to the real URLs, not the click-tracking redirects, so it stays readable.
  // Derived before the preheader goes in, so htmlToText cannot repeat it.
  const bodyText = template.textContent?.trim() ? substitute(template.textContent, asIs) : htmlToText(body);

  if (!template.preheader?.trim()) return { subject, preheader: '', html: body, text: bodyText };

  // The preheader is plain text, so the author's own text is escaped too, not just the variable values.
  const preheader = substitute(template.preheader.trim(), asIs);
  const preheaderDiv = `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all" aria-hidden="true">${escapeHtml(preheader)}</div>`;
  const bodyTag = /<body[^>]*>/i;
  const html = bodyTag.test(body) ? body.replace(bodyTag, tag => tag + preheaderDiv) : preheaderDiv + body;
  const text = `${preheader}\n\n${bodyText}`;

  return { subject, preheader, html, text };
}

/** Personalizes the content, then adds the open pixel and click tracking for `trackingToken` (none for the preview token). */
export function renderCampaignEmail(params: {
  template: CampaignTemplate;
  subjectOverride?: string;
  variables: Record<string, string>;
  trackingToken: string;
  baseUrl: string;
}): RenderedCampaign {
  const { trackingToken, baseUrl } = params;
  const personalized = personalizeCampaignContent({
    ...params,
    // The page is also the preferences page.
    unsubscribeUrl: campaignUnsubscribePageUrl(baseUrl, trackingToken),
  });

  if (trackingToken === PREVIEW_TRACKING_TOKEN) return personalized;

  const trackingPixel = `<img src="${baseUrl}/api/email/track/open/${trackingToken}" width="1" height="1" style="display:none;" alt="" />`;
  const withPixel = personalized.html.includes('</body>')
    ? personalized.html.replace('</body>', () => `${trackingPixel}</body>`)
    : personalized.html + trackingPixel;

  return { ...personalized, html: wrapLinksForTracking(withPixel, trackingToken, baseUrl) };
}

/** Name fields used for personalization; a failed lookup falls back to the email-based defaults. */
export async function getCampaignRecipientData(
  recipientId: string,
  recipientType: string
): Promise<{ name?: string; firstName?: string }> {
  try {
    if (recipientType === 'user') {
      const user = await userRepository.findById(recipientId);
      if (user) return { name: user.name, firstName: user.name?.split(' ')[0] };
    } else if (recipientType === 'subscriber') {
      const subscriber = await subscriberRepository.findById(recipientId);
      if (subscriber) {
        const fullName = [subscriber.firstName, subscriber.lastName].filter(Boolean).join(' ');
        return { name: fullName || undefined, firstName: subscriber.firstName };
      }
    }
  } catch {
    // Fall back to the email-based defaults.
  }
  return {};
}

/** The one render both the send worker and the preview route call for a recipient. */
export async function renderCampaignForRecipient(params: {
  job: CampaignJob & { subject?: string | null };
  template: CampaignTemplate;
  recipientId: string;
  recipientType: string;
  email: string;
  trackingToken: string;
  baseUrl: string;
  now?: Date;
  /** The send's claim time (job.startedAt, set by every send, start and scheduler claim); the preview leaves it unset. */
  sendStartedAt?: Date | null;
  gearLinks?: Record<string, string>;
  bonusDeadlines?: Record<string, string>;
}): Promise<RenderedCampaign> {
  const { job, template, email, trackingToken, baseUrl } = params;
  const recipientData = await getCampaignRecipientData(params.recipientId, params.recipientType);
  const variables = buildCampaignVariables({
    job,
    recipient: { email, ...recipientData },
    now: params.now ?? new Date(),
    sendStartedAt: params.sendStartedAt,
    gearLinks: params.gearLinks,
    bonusDeadlines: params.bonusDeadlines,
  });
  return renderCampaignEmail({
    template,
    subjectOverride: job.subject ?? undefined,
    variables,
    trackingToken,
    baseUrl,
  });
}
