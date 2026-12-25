import { describe, expect, it } from 'vitest';
import { renderLakeDigestEmail, type LakeDigestFile, type LakeDigestSection } from './renderLakeDigestEmail';

const files = (n: number): LakeDigestFile[] => Array.from({ length: n }, (_, i) => ({ fileName: `file-${i}.pdf` }));
const section = (over: Partial<LakeDigestSection> = {}): LakeDigestSection => ({
  lakeId: 'lake1',
  lakeName: 'Lake One',
  files: files(2),
  capped: false,
  researchFoundCount: 0,
  unsubscribeToken: 'tok-lake1',
  ...over,
});
const render = (sections: LakeDigestSection[]) =>
  renderLakeDigestEmail({ appUrl: 'https://app.example.test/', sections, unsubscribeAllToken: 'tok-all' });

describe('renderLakeDigestEmail', () => {
  it('escapes file names, lake names and hosts', () => {
    const { html } = render([
      section({
        lakeName: '<img src=x onerror=alert(1)>',
        files: [{ fileName: '<script>alert(1)</script>.pdf', host: '"><b>evil</b>' }],
      }),
    ]);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<b>evil</b>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('keeps names out of the subject', () => {
    const { subject } = render([section({ lakeName: 'Secret Name', files: [{ fileName: 'secret.pdf' }] })]);
    expect(subject).not.toMatch(/Secret|secret/);
  });

  it('lists ten files then links "and N more" to the new tab', () => {
    const { html } = render([section({ files: files(25) })]);
    expect(html).toContain('file-9.pdf');
    expect(html).not.toContain('file-10.pdf');
    expect(html).toContain('and 15 more');
    expect(html).toContain('/lakes/lake1?tab=new');
    expect(html).toContain('25 new files');
  });

  it('says N+ with the files found when the read was capped', () => {
    expect(render([section({ files: files(200), capped: true })]).html).toContain('200+ new files');
    expect(render([section({ files: files(3), capped: true })]).html).toContain('3+ new files');
  });

  it('says how many files research found, singular and plural, under the lake name', () => {
    const { html } = render([section({ researchFoundCount: 3 })]);
    expect(html).toContain('Research found 3 of these files.');
    expect(html.indexOf('Lake One')).toBeLessThan(html.indexOf('Research found'));
    expect(render([section({ researchFoundCount: 1 })]).html).toContain('Research found 1 of these files.');
    const single = render([section({ files: files(1), researchFoundCount: 1 })]).html;
    expect(single).toContain('Research found this file.');
    expect(single).not.toContain('of these files');
    expect(render([section({ files: files(1), researchFoundCount: 1, capped: true })]).html).toContain(
      'Research found at least 1 of these files.'
    );
  });

  it('says at least when the read was capped and shows no line for zero', () => {
    expect(render([section({ researchFoundCount: 3, capped: true })]).html).toContain(
      'Research found at least 3 of these files.'
    );
    expect(render([section()]).html).not.toContain('Research found');
  });

  it('names the start date in a weekly section heading and in no other', () => {
    const { html } = render([
      section({ since: new Date('2026-12-08T09:30:00.000Z') }),
      section({ lakeId: 'lake2', lakeName: 'Other' }),
    ]);
    expect(html).toContain('new files, since Tue 8 Dec</h3>');
    expect(html.match(/since /g)).toHaveLength(1);
  });

  it('shows the decisions line with no amounts only when set', () => {
    expect(render([section()]).html).not.toContain('waiting for a decision');
    const { html } = render([section({ decisionsWaiting: 3 })]);
    expect(html).toContain('3 items are waiting for a decision');
    expect(html).toContain('/lakes/lake1?tab=decisions');
    expect(html).not.toMatch(/\$/);
  });

  it('carries a per-lake and an all unsubscribe link with the token in the fragment', () => {
    const { html } = render([section()]);
    expect(html).toContain('https://app.example.test/email/lake-digest/unsubscribe#token=tok-lake1');
    expect(html).toContain('https://app.example.test/email/lake-digest/unsubscribe#token=tok-all');
  });

  it('sets one-click List-Unsubscribe headers that stop every digest, with the token in the query', () => {
    const { headers } = renderLakeDigestEmail({
      appUrl: 'https://app.example.test/',
      sections: [section()],
      unsubscribeAllToken: 'tok all/+',
    });
    expect(headers).toEqual({
      'List-Unsubscribe': '<https://app.example.test/api/email/lake-digest/one-click?token=tok%20all%2F%2B>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  });
});
