// Dependency-free so the send routes, the send worker and the renderer (renderCampaign) can all share it.

type CampaignJobVariables = Map<string, string> | Record<string, string> | null | undefined;

/** The subject a campaign renders: the job's own when it has visible text, else the template's. */
export function campaignSubjectSource(subjectOverride: string | null | undefined, templateSubject: string): string {
  return subjectOverride?.trim() ? subjectOverride : templateSubject;
}

/**
 * Every text a campaign render substitutes into: the subject, the template's preheader, HTML and text,
 * and the value of each job variable the content references (job values go in before the bonus
 * deadlines, so a deadline token inside one renders like one written in the template).
 */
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
  const entries = job.variables instanceof Map ? [...job.variables] : Object.entries(job.variables ?? {});
  const referenced = entries.filter(([key]) => texts.some(text => text.includes(`{{${key}}}`))).map(([, v]) => v);
  return [...texts, ...referenced];
}
