import { describe, expect, it } from 'vitest';
import { HOST_EXIT_CODES } from '../../../../host/headless/exitCodes';
import { installBlocker, parseHostProbe, RUNTIME_INSTALL_MIN_FREE_KB, type RemoteHostProbe } from './hostProbe';

const PINNED = '24.11.1';
const answer = (...lines: string[]) => ['b4m-probe format 2', ...lines, 'b4m-probe end 1'];
const BASE = [
  'b4m-probe os Linux',
  'b4m-probe arch x86_64',
  'b4m-probe tar yes',
  'b4m-probe gzip yes',
  'b4m-probe sha sha256sum',
  'b4m-probe libc glibc',
  'b4m-probe freeKb 1048576',
  'b4m-probe launcherNode absent',
];

const probe = (overrides: Partial<RemoteHostProbe> = {}): RemoteHostProbe => ({
  os: 'Linux',
  arch: 'aarch64',
  tools: { tar: true, gzip: true, sha: 'sha256sum' },
  libc: 'glibc',
  freeKb: 1024 * 1024,
  runtimes: [],
  launcherNode: { kind: 'absent' },
  installedVersions: [],
  launcher: { state: 'absent' },
  daemon: { state: 'none' },
  ...overrides,
});

describe('parseHostProbe', () => {
  it('reads a full answer and ignores what a login shell printed around it', () => {
    const parsed = parseHostProbe([
      'Welcome to the machine',
      ...answer(
        ...BASE.filter(line => !line.includes('launcherNode')),
        'b4m-probe runtime 24.10.0',
        `b4m-probe runtime ${PINNED}`,
        'b4m-probe installed 1.2.0',
        'b4m-probe installed 1.3.0',
        'b4m-probe installed 1.3.0.tmp',
        `b4m-probe launcherNode pinned:${PINNED}`,
        'b4m-probe launcherExit 0',
        'b4m-probe active 1.3.0',
        'b4m-probe daemon 1.2.0'
      ),
    ]);
    expect(parsed).toEqual({
      os: 'Linux',
      arch: 'x86_64',
      tools: { tar: true, gzip: true, sha: 'sha256sum' },
      libc: 'glibc',
      freeKb: 1048576,
      runtimes: ['24.10.0', PINNED],
      installedVersions: ['1.2.0', '1.3.0'],
      launcherNode: { kind: 'pinned', nodeVersion: PINNED },
      launcher: { state: 'works', version: '1.3.0' },
      daemon: { state: 'running', version: '1.2.0' },
    });
  });

  it('reads a bare macOS machine with no SHA-256 tool and no df answer', () => {
    expect(
      parseHostProbe(
        answer(
          'b4m-probe os Darwin',
          'b4m-probe arch arm64',
          'b4m-probe tar yes',
          'b4m-probe gzip no',
          'b4m-probe sha none',
          'b4m-probe libc na',
          'b4m-probe freeKb unknown',
          'b4m-probe launcherNode absent'
        )
      )
    ).toMatchObject({
      tools: { tar: true, gzip: false, sha: null },
      libc: null,
      freeKb: null,
      runtimes: [],
      installedVersions: [],
      launcherNode: { kind: 'absent' },
      launcher: { state: 'absent' },
      daemon: { state: 'none' },
    });
  });

  it('reads a launcher an older Desktop wrote, failing, and a daemon it could not check', () => {
    expect(
      parseHostProbe(
        answer(
          ...BASE.filter(line => !line.includes('launcherNode')),
          'b4m-probe launcherNode system',
          `b4m-probe launcherExit ${HOST_EXIT_CODES.nodeMissing}`,
          'b4m-probe active ',
          'b4m-probe daemon unknown'
        )
      )
    ).toMatchObject({
      launcherNode: { kind: 'system' },
      launcher: { state: 'fails', exitCode: HOST_EXIT_CODES.nodeMissing },
      daemon: { state: 'unknown' },
    });
  });

  it('drops runtime names that are not versions', () => {
    expect(parseHostProbe(answer(...BASE, 'b4m-probe runtime 24.1', 'b4m-probe runtime ../x'))?.runtimes).toEqual([]);
  });

  it('counts a launcher that exits 0 without a version as failing', () => {
    expect(parseHostProbe(answer(...BASE, 'b4m-probe launcherExit 0', 'b4m-probe active hello'))?.launcher).toEqual({
      state: 'fails',
      exitCode: HOST_EXIT_CODES.failure,
    });
  });

  it.each([
    ['no end line', ['b4m-probe format 2', ...BASE]],
    ['the format an older Desktop sent', ['b4m-probe format 1', ...BASE, 'b4m-probe end 1']],
    ['a missing key', answer(...BASE.filter(line => !line.includes('gzip')))],
    ['a repeated key', answer(...BASE, 'b4m-probe os Darwin')],
    ['a bad sha answer', answer(...BASE.filter(line => !line.includes('sha')), 'b4m-probe sha md5')],
    ['a bad libc answer', answer(...BASE.filter(line => !line.includes('libc')), 'b4m-probe libc uclibc')],
    ['a bad free space answer', answer(...BASE.filter(line => !line.includes('freeKb')), 'b4m-probe freeKb -1')],
    ['a non-numeric exit code', answer(...BASE, 'b4m-probe launcherExit x')],
    ['nothing at all', []],
  ])('returns null for %s', (_name, lines) => {
    expect(parseHostProbe(lines)).toBeNull();
  });
});

describe('installBlocker', () => {
  it('accepts a supported machine with no Node.js of its own', () => {
    expect(installBlocker(probe(), 'box', PINNED)).toBeNull();
    expect(installBlocker(probe({ os: 'Darwin', arch: 'arm64', libc: null }), 'box', PINNED)).toBeNull();
    expect(installBlocker(probe({ libc: 'unknown', freeKb: null }), 'box', PINNED)).toBeNull();
  });

  it.each([
    ['another system', probe({ os: 'FreeBSD' }), 'unsupportedPlatform'],
    ['another machine', probe({ arch: 'riscv64' }), 'unsupportedPlatform'],
    ['no tar', probe({ tools: { tar: false, gzip: true, sha: 'shasum' } }), 'unsupportedPlatform'],
    ['no gzip', probe({ tools: { tar: true, gzip: false, sha: 'shasum' } }), 'unsupportedPlatform'],
    ['no SHA-256 tool', probe({ tools: { tar: true, gzip: true, sha: null } }), 'unsupportedPlatform'],
    ['musl', probe({ libc: 'musl' }), 'unsupportedLibc'],
    ['too little free space', probe({ freeKb: RUNTIME_INSTALL_MIN_FREE_KB - 1 }), 'diskFull'],
  ])('refuses %s', (_name, machine, kind) => {
    expect(installBlocker(machine, 'box', PINNED)?.kind).toBe(kind);
  });

  it('names what is missing in its detail', () => {
    expect(installBlocker(probe({ tools: { tar: true, gzip: true, sha: null } }), 'box', PINNED)?.detail).toContain(
      'sha256sum, shasum or openssl'
    );
    expect(installBlocker(probe({ freeKb: 100 * 1024 }), 'box', PINNED)?.detail).toBe(
      'box has 100 MB free in its home directory; installing the host program and its Node runtime needs 400 MB'
    );
  });

  it('tells a musl machine that already runs the host program that it keeps running but cannot be updated', () => {
    const working = probe({ libc: 'musl', launcher: { state: 'works', version: '1.0.0' } });
    expect(installBlocker(working, 'box', PINNED)?.detail).toContain('keeps running as it is, but cannot be updated');
    expect(installBlocker(probe({ libc: 'musl', launcher: { state: 'absent' } }), 'box', PINNED)?.detail).not.toContain(
      'keeps running'
    );
  });

  it('asks only for tar once the pinned runtime is there, so updates keep working', () => {
    const installed = probe({
      runtimes: [PINNED],
      libc: 'musl',
      freeKb: 1,
      tools: { tar: true, gzip: false, sha: null },
    });
    expect(installBlocker(installed, 'box', PINNED)).toBeNull();
    expect(installBlocker({ ...installed, runtimes: ['24.10.0'] }, 'box', PINNED)?.kind).toBe('unsupportedLibc');
    expect(
      installBlocker({ ...installed, tools: { tar: false, gzip: true, sha: 'openssl' } }, 'box', PINNED)?.kind
    ).toBe('unsupportedPlatform');
  });
});
