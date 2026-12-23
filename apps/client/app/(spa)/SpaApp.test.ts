// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('SpaApp', () => {
  it('imports zodJitless before anything else, so Zod is configured before any schema is built', () => {
    const source = fs.readFileSync(path.join(__dirname, 'SpaApp.tsx'), 'utf8');
    const firstImport = source.match(/^import\s.*$/m)?.[0];
    expect(firstImport).toBe("import './zodJitless';");
  });
});
