import { describe, expect, it } from 'vitest';
import { ReleaseNoteCategorySchema } from '@bike4mind/common';
import { WHATS_NEW_CATEGORIES, WhatsNewCategorySchema } from './whatsNew';

describe('whatsNew categories', () => {
  it('matches the shared release-note categories', () => {
    expect([...WHATS_NEW_CATEGORIES]).toEqual([...ReleaseNoteCategorySchema.options]);
    expect(WhatsNewCategorySchema).toBe(ReleaseNoteCategorySchema);
  });
});
