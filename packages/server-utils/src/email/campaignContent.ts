// Dependency-free so the send routes, the send worker and the renderer (renderCampaign) can all share it.

type CampaignJobVariables = Map<string, string> | Record<string, string> | null | undefined;

/** The subject a campaign renders: the job's own when it has visible text, else the template's. */
export function campaignSubjectSource(subjectOverride: string | null | undefined, templateSubject: string): string {
  return subjectOverride?.trim() ? subjectOverride : templateSubject;
}

const BONUS_DEADLINE_NAME = /bonus(?:EndsAt|ClaimBy)(?::[^{}]*)?/;
const BONUS_DEADLINE_KEY = new RegExp(`^(?:${BONUS_DEADLINE_NAME.source})$`);
const BONUS_DEADLINE_TOKEN = new RegExp(`{{${BONUS_DEADLINE_NAME.source}}}`, 'g');

export const isBonusDeadlineKey = (key: string): boolean => BONUS_DEADLINE_KEY.test(key);

export function findBonusTokens(...texts: ReadonlyArray<string | null | undefined>): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    for (const match of text?.matchAll(BONUS_DEADLINE_TOKEN) ?? []) found.add(match[0]);
  }
  return [...found];
}

export function campaignLiteralVariableEntries(variables: CampaignJobVariables): [string, string][] {
  const entries = variables instanceof Map ? [...variables] : Object.entries(variables ?? {});
  return entries.filter(([key]) => !isBonusDeadlineKey(key));
}

export function substituteCampaignVariables(
  text: string,
  variables: Iterable<readonly [string, string]>,
  encode: (value: string) => string = value => value
): string {
  let result = text;
  for (const [key, value] of variables) {
    const encoded = encode(value);
    result = result.replaceAll(`{{${key}}}`, () => encoded);
  }
  return result;
}

/** Campaign text after ordered job variable substitution, before filling bonus deadlines. */
export function campaignContentTexts(
  job: { subject?: string | null; variables?: CampaignJobVariables },
  template: { subject: string; preheader?: string | null; htmlContent: string; textContent?: string | null }
): string[] {
  const texts = [
    campaignSubjectSource(job.subject, template.subject),
    template.preheader ?? '',
    template.htmlContent,
    template.textContent ?? '',
  ];
  const entries = campaignLiteralVariableEntries(job.variables);
  return texts.map(text => substituteCampaignVariables(text, entries));
}
