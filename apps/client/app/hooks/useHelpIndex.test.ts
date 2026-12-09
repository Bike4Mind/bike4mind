import { describe, it, expect } from 'vitest';
import type { HelpIndexEntry } from '@bike4mind/scripts/help/types';
import { searchEntries } from './useHelpIndex';

const entry = (overrides: Partial<HelpIndexEntry> & { slug: string; title: string }): HelpIndexEntry => ({
  description: '',
  category: 'features',
  sidebarPosition: 0,
  tags: [],
  headings: [],
  filePath: `${overrides.slug}.md`,
  accessLevel: 'public',
  ...overrides,
});

const upload = entry({
  slug: 'features/uploads',
  title: 'Upload your content',
  description: 'Add a document to a project',
  tags: ['file'],
});
const models = entry({
  slug: 'features/models',
  title: 'Choosing a model',
  description: 'Pick the right AI',
  headings: [{ level: 2, text: 'How to switch between providers', anchor: 'switch' }],
});
const exactPhrase = entry({
  slug: 'features/file-upload',
  title: 'Troubleshooting',
  description: 'If your upload file button does nothing',
});
const github = entry({ slug: 'integrations/github', title: 'GitHub', description: 'Connect repositories' });

const entries = [upload, models, exactPhrase, github];

describe('searchEntries', () => {
  it('returns [] for an empty query', () => {
    expect(searchEntries(entries, '   ')).toEqual([]);
  });

  it('still matches a single word and a punctuated word', () => {
    expect(searchEntries(entries, 'model')).toEqual([models]);
    expect(searchEntries(entries, 'github?')).toEqual([github]);
  });

  it('matches a multi-word query when the words sit in different fields', () => {
    expect(searchEntries([upload, models], 'upload file')).toEqual([upload]);
    expect(searchEntries([upload, models], 'switch model')).toEqual([models]);
  });

  it('ignores stop words in a natural-language question', () => {
    expect(searchEntries([upload, models], 'how do I upload a file')).toEqual([upload]);
  });

  it('returns [] when one word appears in no entry', () => {
    expect(searchEntries(entries, 'upload spreadsheet')).toEqual([]);
  });

  it('falls back to the phrase match when every word is a stop word', () => {
    const stopOnly = entry({ slug: 'a', title: 'How to', description: '' });
    expect(searchEntries([upload, stopOnly], 'how to')).toEqual([stopOnly]);
    expect(searchEntries([upload], 'how to')).toEqual([]);
  });

  it('does not match everything for a punctuation-only query', () => {
    expect(searchEntries(entries, '?')).toEqual([]);
    expect(searchEntries(entries, '?!.')).toEqual([]);
  });

  it('treats regex-special characters as plain text', () => {
    expect(searchEntries(entries, '(.*)+')).toEqual([]);
    expect(searchEntries(entries, '[a-z]{1,')).toEqual([]);
    expect(searchEntries(entries, '(a+)+$ spreadsheet')).toEqual([]);
    expect(searchEntries(entries, `${'a'.repeat(5000)}!`)).toEqual([]);
  });

  it('is case-insensitive and ignores extra whitespace between words', () => {
    expect(searchEntries([upload, models], '  UPLOAD    File  ')).toEqual([upload]);
  });

  it('ranks whole-phrase matches before word-only matches', () => {
    expect(searchEntries([upload, exactPhrase], 'upload file')).toEqual([exactPhrase, upload]);
  });
});
