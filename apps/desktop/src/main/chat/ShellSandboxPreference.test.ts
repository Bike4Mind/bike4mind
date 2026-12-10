import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ShellSandboxPreference, effectiveShellSandbox } from './ShellSandboxPreference';

describe('ShellSandboxPreference', () => {
  let directory: string;
  let file: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'b4m-sandbox-pref-'));
    file = join(directory, 'shell-sandbox.json');
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const readWith = (contents: string) => writeFile(file, contents).then(() => new ShellSandboxPreference(file).read());

  it('is unset when there is no file', async () => {
    expect(await new ShellSandboxPreference(file).read()).toBeUndefined();
  });

  it('is an explicit off when the file cannot be read', async () => {
    await mkdir(file);
    expect(await new ShellSandboxPreference(file).read()).toBe(false);
  });

  it.each([
    ['unparseable text', 'not json', false],
    ['an empty file', '', false],
    ['null', 'null', undefined],
    ['an empty object', '{}', undefined],
    ['the string "true"', '{"enabled":"true"}', undefined],
    ['the number 1', '{"enabled":1}', undefined],
    ['false', '{"enabled":false}', false],
    ['true', '{"enabled":true}', true],
  ])('reads %s as %s', async (_label, contents, expected) => {
    expect(await readWith(contents)).toBe(expected);
  });

  it('reports whether the user has chosen', async () => {
    const preference = new ShellSandboxPreference(file, () => true);
    expect(await preference.setting()).toEqual({ enabled: false, explicit: false, available: true });
    await preference.record(false);
    expect(await preference.setting()).toEqual({ enabled: false, explicit: true, available: true });
  });

  it('clears the stored choice, so the default applies again', async () => {
    const preference = new ShellSandboxPreference(file, () => true);
    await preference.record(false);
    expect(await preference.record(null)).toEqual({ enabled: false, explicit: false, available: true });
    expect(await new ShellSandboxPreference(file).read()).toBeUndefined();
  });

  it('stores only a literal true, and reads it back from a new instance', async () => {
    const preference = new ShellSandboxPreference(file, () => true);

    expect(await preference.record('true')).toEqual({ enabled: false, explicit: true, available: true });
    expect(await preference.record(true)).toEqual({ enabled: true, explicit: true, available: true });
    expect(await new ShellSandboxPreference(file).read()).toBe(true);
  });
});

describe('effectiveShellSandbox', () => {
  it.each([
    [undefined, 'auto', true],
    [undefined, 'ask', false],
    [undefined, 'full', false],
    [undefined, undefined, false],
    [false, 'auto', false],
    [false, 'ask', false],
    [false, 'full', false],
    [true, 'auto', true],
    [true, 'ask', true],
    [true, 'full', true],
  ] as const)('choice %s in mode %s is %s', (choice, mode, expected) => {
    expect(effectiveShellSandbox(choice, mode)).toBe(expected);
  });
});
