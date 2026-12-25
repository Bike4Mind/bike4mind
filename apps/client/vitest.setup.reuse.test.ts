// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Writable } from 'node:stream';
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

describe('vitest.setup.reuse console mute', () => {
  it('finds the streams under the vitest console, writable again for this file', () => {
    // The setup file drops output between files by overriding `write` on these. If a vitest or node
    // upgrade renames them, the mute goes quiet and late logs start failing passing runs again.
    const { _stdout, _stderr } = console as unknown as Record<'_stdout' | '_stderr', Writable>;
    for (const stream of [_stdout, _stderr]) {
      expect(stream).toBeInstanceOf(Writable);
      expect(Object.hasOwn(stream, 'write')).toBe(false);
    }
    expect(_stdout).not.toBe(process.stdout);
    expect(_stderr).not.toBe(process.stderr);
  });
});
