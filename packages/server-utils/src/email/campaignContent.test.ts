import { describe, expect, it } from 'vitest';
import { campaignContentTexts, campaignSubjectSource } from './campaignContent';

const template = { subject: 'Template subject', preheader: 'Pre', htmlContent: '<p>{{offer}}</p>', textContent: null };

describe('campaignSubjectSource', () => {
  it('uses the job subject only when it has visible text', () => {
    expect(campaignSubjectSource('Job subject', 'T')).toBe('Job subject');
    expect(campaignSubjectSource('   ', 'T')).toBe('T');
    expect(campaignSubjectSource('', 'T')).toBe('T');
    expect(campaignSubjectSource(null, 'T')).toBe('T');
  });
});

describe('campaignContentTexts', () => {
  it('reads the template subject behind a whitespace-only job subject', () => {
    expect(campaignContentTexts({ subject: ' ' }, template)[0]).toBe('Template subject');
  });

  it('substitutes referenced job variables from a Map or a plain object', () => {
    const variables = { offer: 'Ends {{bonusEndsAt}}', unused: 'x' };
    expect(campaignContentTexts({ variables }, template)).toContain('<p>Ends {{bonusEndsAt}}</p>');
    expect(campaignContentTexts({ variables }, template)).not.toContain('x');
    expect(campaignContentTexts({ variables: new Map(Object.entries(variables)) }, template)).toContain(
      '<p>Ends {{bonusEndsAt}}</p>'
    );
  });
});
