import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { protocol } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { registerPrivilegedSchemes } from './privilegedSchemes';

vi.mock('electron', () => ({ protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() } }));

const mainDirectory = __dirname;

describe('registerPrivilegedSchemes', () => {
  it('declares every custom scheme in a single call', () => {
    registerPrivilegedSchemes();

    expect(protocol.registerSchemesAsPrivileged).toHaveBeenCalledTimes(1);
    const [schemes] = vi.mocked(protocol.registerSchemesAsPrivileged).mock.calls[0];
    expect(schemes.map(entry => entry.scheme).sort()).toEqual(
      ['b4m-app', 'b4m-artifact', 'b4m-media', 'b4m-model', 'b4m-production-media', 'b4m-skin', 'b4m-town'].sort()
    );
    const fetchable = schemes.filter(entry => entry.privileges?.supportFetchAPI).map(entry => entry.scheme);
    expect(fetchable.sort()).toEqual(['b4m-app', 'b4m-media', 'b4m-model', 'b4m-production-media', 'b4m-town']);
    expect(schemes.every(entry => entry.privileges?.secure)).toBe(true);
  });

  it('is the only place main declares scheme privileges', async () => {
    const entries = await readdir(mainDirectory, { withFileTypes: true, recursive: true });
    const callers: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/\.ts$/.test(entry.name) || /\.test\.ts$/.test(entry.name)) continue;
      const file = join(entry.parentPath, entry.name);
      if (/registerSchemesAsPrivileged\(/.test(await readFile(file, 'utf8')))
        callers.push(relative(mainDirectory, file));
    }
    expect(callers).toEqual(['privilegedSchemes.ts']);
  });
});
