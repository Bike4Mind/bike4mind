import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ShellSandboxPreference } from './ShellSandboxPreference';

describe('ShellSandboxPreference', () => {
  let directory: string;
  let file: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'b4m-sandbox-pref-'));
    file = join(directory, 'shell-sandbox.json');
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const readWith = (contents: string) => writeFile(file, contents).then(() => new ShellSandboxPreference(file).read());

  it('is off when there is no file', async () => {
    expect(await new ShellSandboxPreference(file).read()).toBe(false);
  });

  it('is off when the file cannot be read', async () => {
    await mkdir(file);
    expect(await new ShellSandboxPreference(file).read()).toBe(false);
  });

  it.each([
    ['unparseable text', 'not json'],
    ['an empty file', ''],
    ['null', 'null'],
    ['an empty object', '{}'],
    ['the string "true"', '{"enabled":"true"}'],
    ['the number 1', '{"enabled":1}'],
    ['false', '{"enabled":false}'],
  ])('is off for %s', async (_label, contents) => {
    expect(await readWith(contents)).toBe(false);
  });

  it('is on only for a literal true', async () => {
    expect(await readWith('{"enabled":true}')).toBe(true);
  });

  it('stores only a literal true, and reads it back from a new instance', async () => {
    const preference = new ShellSandboxPreference(file, () => true);

    expect(await preference.record('true')).toEqual({ enabled: false, available: true });
    expect(await preference.record(true)).toEqual({ enabled: true, available: true });
    expect(await new ShellSandboxPreference(file).read()).toBe(true);
  });
});
