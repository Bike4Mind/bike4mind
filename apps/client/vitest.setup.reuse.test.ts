// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('vitest.setup.reuse RTK fallback timer match', () => {
  it('matches the fallback delay Redux Toolkit passes to createRafWithFallbackTimer', () => {
    // Redux Toolkit is a transitive dependency of recharts, so resolve it from there.
    const fromRecharts = createRequire(createRequire(import.meta.url).resolve('recharts/package.json'));
    const toolkitDir = path.dirname(fromRecharts.resolve('@reduxjs/toolkit/package.json'));
    const source = readFileSync(path.join(toolkitDir, 'dist/redux-toolkit.modern.mjs'), 'utf8');

    // The setup file cancels timers created with `delay === 100`; keep that in step with this call.
    expect(source).toContain('createRafWithFallbackTimer(window.requestAnimationFrame, 100)');
  });
});
