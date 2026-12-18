import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { IMPORT_HISTORY_STEPS } from './steps';
import transcript from './transcript.json';

const repoRoot = path.resolve(__dirname, '../../../../../..');

describe('the import-history tutorial copy', () => {
  // The cards name the importer button by its English label, so a relabel must update them too.
  it('names the importer button by its English label', () => {
    const en = JSON.parse(readFileSync(path.join(repoRoot, 'apps/client/app/locales/en.json'), 'utf8')) as {
      importLLMHistory: string;
    };
    const opener = IMPORT_HISTORY_STEPS.find(step => step.anchor === 'settings-import-history-btn')!;
    expect(opener.body).toContain(en.importLLMHistory);
    expect(transcript[0].reply).toContain(en.importLLMHistory);
  });
});
