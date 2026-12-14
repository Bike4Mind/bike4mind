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

  it('accepts a label holding the zero-width joiners some scripts need', () => {
    const entry = { value: 'acme_ops', label: 'Acme\u200cOps\u200dx' };
    expect(registerSystemPromptCategories([entry]).registered).toEqual(['acme_ops']);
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
    ['empty value', { value: '', label: 'Acme' }, '""'],
    ['blank value', { value: ' ', label: 'Acme' }, '" "'],
    ['uppercase value', { value: 'Acme', label: 'Acme' }, '"Acme"'],
    ['reserved value', { value: 'constructor', label: 'Acme' }, '"constructor"'],
    ['value over 64 characters', { value: `a${'b'.repeat(64)}`, label: 'Acme' }, `"a${'b'.repeat(63)}"`],
    ['label with a newline', { value: 'acme_ops', label: 'Acme\nOps' }, '"acme_ops"'],
    ['label with edge whitespace', { value: 'acme_ops', label: ' Acme' }, '"acme_ops"'],
    ['label with a bidi override', { value: 'acme_ops', label: 'Acme \u202eOps' }, '"acme_ops"'],
    ['label with a zero-width space', { value: 'acme_ops', label: 'Acme\u200bOps' }, '"acme_ops"'],
    ['label that is one control character', { value: 'acme_ops', label: '\u0001' }, '"acme_ops"'],
    ['empty label', { value: 'acme_ops', label: '' }, '"acme_ops"'],
    ['label over 60 characters', { value: 'acme_ops', label: 'a'.repeat(61) }, '"acme_ops"'],
    ['missing value', { label: 'Acme' }, 'undefined value'],
    ['non-string value', { value: 7, label: 'Acme' }, 'number value'],
    ['non-object entry', 'acme_ops', 'string entry'],
    ['null entry', null, 'null entry'],
  ])('rejects a %s', (_, entry, described) => {
    const result = registerSystemPromptCategories([entry as unknown as SystemPromptCategoryContribution]);
    expect(result.rejected).toEqual([described]);
    expect(result.registered).toEqual([]);
    expect(contributedSystemPromptCategories()).toEqual([]);
  });

  it('is a no-op for an empty list', () => {
    expect(registerSystemPromptCategories([]).registered).toEqual([]);
    expect(contributedSystemPromptCategories()).toEqual([]);
  });
});
