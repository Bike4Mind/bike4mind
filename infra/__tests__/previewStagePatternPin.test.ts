import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PREVIEW_STAGE_PATTERN } from '../../b4m-core/infra/src/stageGating';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('sst.config.ts preview stage pattern', () => {
  it('carries an inline copy of the shared preview stage pattern', () => {
    const source = readFileSync(path.join(REPO_ROOT, 'sst.config.ts'), 'utf8');
    expect(source).toContain(PREVIEW_STAGE_PATTERN.source);
  });
});
