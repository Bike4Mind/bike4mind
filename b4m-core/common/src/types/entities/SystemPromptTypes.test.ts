import { afterEach, describe, expect, it } from 'vitest';
import {
  AdminSystemPromptCategory,
  contributedSystemPromptCategories,
  registerSystemPromptCategories,
  resetContributedSystemPromptCategories,
  type SystemPromptCategoryContribution,
} from './SystemPromptTypes';

afterEach(() => resetContributedSystemPromptCategories());

describe('registerSystemPromptCategories', () => {
  it('registers a contributed category and lists it', () => {
    const acme = { value: 'acme_ops', label: 'Acme Ops' };
    expect(registerSystemPromptCategories([acme])).toEqual({
      registered: ['acme_ops'],
      coreCollisions: [],
      duplicates: [],
      rejected: [],
    });
    expect(contributedSystemPromptCategories()).toEqual([acme]);
  });

  it('keeps the core category when a contribution reuses its value', () => {
    const result = registerSystemPromptCategories([{ value: AdminSystemPromptCategory.ADMIN, label: 'Not Admin' }]);
    expect(result.coreCollisions).toEqual([AdminSystemPromptCategory.ADMIN]);
    expect(contributedSystemPromptCategories()).toEqual([]);
  });

  it('keeps the first contribution for a value and ignores re-registering the same entry', () => {
    const first = { value: 'acme_ops', label: 'Acme Ops' };
    registerSystemPromptCategories([first]);
    expect(registerSystemPromptCategories([first]).duplicates).toEqual([]);
    expect(registerSystemPromptCategories([{ value: 'acme_ops', label: 'Other' }]).duplicates).toEqual(['acme_ops']);
    expect(contributedSystemPromptCategories()).toEqual([first]);
  });

  it.each([
    ['empty value', { value: '', label: 'Acme' }],
    ['blank value', { value: ' ', label: 'Acme' }],
    ['uppercase value', { value: 'Acme', label: 'Acme' }],
    ['reserved value', { value: 'constructor', label: 'Acme' }],
    ['value over 64 characters', { value: `a${'b'.repeat(64)}`, label: 'Acme' }],
    ['label with a newline', { value: 'acme_ops', label: 'Acme\nOps' }],
    ['label with edge whitespace', { value: 'acme_ops', label: ' Acme' }],
    ['empty label', { value: 'acme_ops', label: '' }],
    ['label over 60 characters', { value: 'acme_ops', label: 'a'.repeat(61) }],
    ['non-object entry', 'acme_ops'],
    ['null entry', null],
  ])('rejects a %s', (_, entry) => {
    const result = registerSystemPromptCategories([entry as unknown as SystemPromptCategoryContribution]);
    expect(result.rejected).toHaveLength(1);
    expect(result.registered).toEqual([]);
    expect(contributedSystemPromptCategories()).toEqual([]);
  });

  it('is a no-op for an empty list', () => {
    expect(registerSystemPromptCategories([]).registered).toEqual([]);
    expect(contributedSystemPromptCategories()).toEqual([]);
  });
});
