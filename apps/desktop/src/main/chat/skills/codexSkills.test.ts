import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { codexHomeDirectory, codexSkillDirectories } from './codexSkills';

const HOME = resolve('/home/dev');

describe('codexHomeDirectory', () => {
  it('is ~/.codex when CODEX_HOME is unset', () => {
    expect(codexHomeDirectory({}, HOME)).toBe(join(HOME, '.codex'));
  });

  it('uses an absolute CODEX_HOME, resolved and trimmed', () => {
    const configured = resolve('/srv/codex');
    expect(codexHomeDirectory({ CODEX_HOME: `  ${configured}/sub/..  ` }, HOME)).toBe(configured);
  });

  it.each(['codex', '', '   '])('ignores a relative or blank CODEX_HOME (%j)', value => {
    expect(codexHomeDirectory({ CODEX_HOME: value }, HOME)).toBe(join(HOME, '.codex'));
  });
});

describe('codexSkillDirectories', () => {
  let codex: string;

  async function writeSkill(directory: string): Promise<string> {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'SKILL.md'), 'Body.', 'utf8');
    return directory;
  }

  beforeEach(async () => {
    codex = join(await realpath(await mkdtemp(join(tmpdir(), 'b4m-codex-skills-'))), 'codex');
  });

  it('finds top-level and grouped skills, not the skills folder or a folder with no SKILL.md', async () => {
    const review = await writeSkill(join(codex, 'skills', 'review-pr'));
    const system = await writeSkill(join(codex, 'skills', '.system', 'skill-creator'));
    await mkdir(join(codex, 'skills', 'empty'), { recursive: true });
    await writeFile(join(codex, 'skills', 'SKILL.md'), 'Not a skill folder.', 'utf8');

    await expect(codexSkillDirectories(codex)).resolves.toEqual([system, review].sort());
  });

  it('does not look deeper than a group', async () => {
    await writeSkill(join(codex, 'skills', 'a', 'b', 'too-deep'));
    await expect(codexSkillDirectories(codex)).resolves.toEqual([]);
  });

  it('follows a linked skill folder', async () => {
    const real = await writeSkill(join(codex, '..', 'store', 'linked'));
    await mkdir(join(codex, 'skills'), { recursive: true });
    await symlink(real, join(codex, 'skills', 'linked'));
    await expect(codexSkillDirectories(codex)).resolves.toEqual([join(codex, 'skills', 'linked')]);
  });

  it('is empty when the Codex home is missing', async () => {
    await expect(codexSkillDirectories(join(codex, 'missing'))).resolves.toEqual([]);
  });
});
