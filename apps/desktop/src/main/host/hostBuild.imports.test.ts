import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const SOURCE = join(__dirname, '..', '..');
// Its own examples below would match.
const THIS_FILE = 'main/host/hostBuild.imports.test.ts';

/** Host code: main's host connections and installs, the host program itself, and the renderer's host UI. */
const HOST_DIRECTORIES = ['main/host', 'host', 'renderer/src/host'];
const HOST_UI_FILE = /^renderer\/src\/chat\/(Host[A-Za-z]*|ConnectionsSettings)\.tsx$/;

function sourceFiles(directory: string): string[] {
  return readdirSync(join(SOURCE, directory), { recursive: true, encoding: 'utf8' })
    .filter(file => /\.tsx?$/.test(file))
    .map(file => join(directory, file).split(sep).join('/'));
}

const hostFiles = (): string[] => [
  ...HOST_DIRECTORIES.flatMap(sourceFiles),
  ...sourceFiles('renderer/src/chat').filter(file => HOST_UI_FILE.test(file)),
];

// The app updater's orderings (compareVersions, isNewerRelease, and the semver.ts parts they are
// built from) rank prerelease channels alphabetically, so a source run reads as newer than a
// canary of its release. Host code relates builds through relateHostBuild only, so main and the
// renderer cannot disagree about a host.
const UPDATER_IMPORT =
  /(?:from|import\(|require\()\s*['"](?:@shared|(?:\.\.?\/)+(?:[\w-]+\/)*shared)\/(?:update|semver)['"]/;

describe('host code relates builds through relateHostBuild only', () => {
  it('finds the host code it guards', () => {
    const files = hostFiles();
    expect(files).toContain('main/host/remote/install/HostProvisioner.ts');
    expect(files).toContain('renderer/src/host/hostPresentation.ts');
    expect(files).toContain('renderer/src/chat/HostActions.tsx');
  });

  it("never imports the app updater's version ordering", () => {
    const offenders = hostFiles()
      .filter(file => file !== THIS_FILE)
      .filter(file => UPDATER_IMPORT.test(readFileSync(join(SOURCE, file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('recognises an import of the updater module', () => {
    expect(UPDATER_IMPORT.test("import { compareVersions } from '@shared/update';")).toBe(true);
    expect(UPDATER_IMPORT.test("import { isNewerRelease } from '../../../shared/update';")).toBe(true);
    expect(UPDATER_IMPORT.test("const { compareVersions } = await import('@shared/update');")).toBe(true);
    expect(UPDATER_IMPORT.test("import { compareIdentifiers } from '@shared/semver';")).toBe(true);
    expect(UPDATER_IMPORT.test("import { relateHostBuild } from '@shared/hostBuild';")).toBe(false);
  });
});
