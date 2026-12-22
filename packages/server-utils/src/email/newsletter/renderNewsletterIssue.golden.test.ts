import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { NewsletterIssueSchema } from '@bike4mind/common';
import { renderNewsletterIssue } from './renderNewsletterIssue';
import { SAMPLE_ISSUE, SAMPLE_RENDER_OPTIONS } from './__fixtures__/sampleIssue';

// Goldens are the original newsletter tool's campaign export of SAMPLE_ISSUE, with its hidden
// preheader div removed (the campaign render adds that) and non-ASCII written as named entities.
const golden = (layout: string) =>
  readFileSync(new URL(`./__fixtures__/sample.${layout}.golden.html`, import.meta.url), 'utf8');
const normalize = (html: string) => html.replace(/\s+/g, ' ').replace(/>\s+</g, '><').trim();

describe('renderNewsletterIssue golden output', () => {
  it.each(['dispatch', 'letter', 'brief'] as const)(
    '%s matches the original tool byte for byte, whitespace aside',
    layout => {
      const out = renderNewsletterIssue(
        NewsletterIssueSchema.parse({ ...SAMPLE_ISSUE, layout }),
        SAMPLE_RENDER_OPTIONS
      );
      expect(normalize(out.html)).toBe(normalize(golden(layout)));
      expect(out.preheader).toBe(SAMPLE_ISSUE.preheader);
      expect(out.problems.filter(p => p.severity === 'error')).toEqual([]);
    }
  );
});
