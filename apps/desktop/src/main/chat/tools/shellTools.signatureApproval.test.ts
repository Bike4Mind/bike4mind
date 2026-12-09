import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { shellApproval } from './shellTools';
import { onceOnly } from '../permissions/onceOnly';

/** Real Git reaches only a disposable marker program: no keys, network or real verifier. */
describe('configured signature verifier approval', () => {
  let root: string;
  let verifier: string;
  let marker: string;
  const git = (args: string[], input?: string): string =>
    execFileSync('git', ['-C', root, ...args], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-verifier-gate-')));
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    git(['init', '-q']);
    verifier = join(root, 'marker-verifier');
    marker = `${verifier}.marker`;
    writeFileSync(verifier, '#!/bin/sh\nprintf called >> "$0.marker"\ncat >/dev/null\nexit 1\n', { mode: 0o755 });
    git(['config', 'gpg.program', verifier]);
    const tree = git(['mktree'], '');
    const commit = git(
      ['hash-object', '-t', 'commit', '-w', '--stdin'],
      [
        `tree ${tree}`,
        'author Test <test@example.invalid> 1700000000 +0000',
        'committer Test <test@example.invalid> 1700000000 +0000',
        'gpgsig -----BEGIN PGP SIGNATURE-----',
        ' ',
        ' dGVzdA==',
        ' -----END PGP SIGNATURE-----',
        '',
        'Synthetic signed object for a harmless verifier control.',
        '',
      ].join('\n')
    );
    git(['update-ref', 'HEAD', commit]);
    git(['update-ref', '--create-reflog', '-m', 'fixture', 'refs/stash', commit]);
    const tag = git(
      ['hash-object', '-t', 'tag', '-w', '--stdin'],
      `object ${commit}\ntype commit\ntag fixture\ntagger Test <test@example.invalid> 1700000000 +0000\n\nfixture\n`
    );
    git(['update-ref', 'refs/tags/fixture', tag]);
    git(['config', 'pretty.SIG.foo', 'format:%G?']);
    git(['config', 'pretty.sig.foo', 'format:%h']);
  });

  afterEach(() => rmSync(marker, { force: true }));
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["git log --format='%G?'", ['log', '--format=%G?'], false],
    ["git log --format='%+G?'", ['log', '--format=%+G?'], false],
    ["git log --format='%-GS'", ['log', '--format=%-GS'], false],
    ["git log --format='% G?'", ['log', '--format=% G?'], false],
    ['git log --pretty=SIG.foo', ['log', '--pretty=SIG.foo'], false],
    [
      "git for-each-ref --format='%(*signature:grade)' refs/tags",
      ['for-each-ref', '--format=%(*signature:grade)', 'refs/tags'],
      false,
    ],
    ['git stash list', ['stash', 'list'], true],
  ] as const)(
    'asks in Auto and Full before %s can invoke the configured verifier',
    async (command, args, showsSignature) => {
      git(['config', 'log.showSignature', String(showsSignature)]);
      git([...args]);
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);
      const prompt = await shellApproval(
        'bash_execute',
        { command, cwd: root },
        {
          roots: [root],
          workingDirectory: root,
          signal: new AbortController().signal,
        }
      );
      expect(prompt.askInAuto).toBe(true);
      expect(prompt.askInFull).toBe(true);
      expect(prompt.byPart).not.toBe(true);
      expect(onceOnly(prompt)).toBe(true);
      expect(prompt.allowOnce).not.toBe(true);
      expect(existsSync(marker)).toBe(false);
    }
  );

  it.each(['%%G?', '%%%%G?', '%x25G?', '%h'])('does not mistake literal format %s for verification', async format => {
    git(['config', 'log.showSignature', 'false']);
    git(['log', `--format=${format}`]);
    expect(existsSync(marker)).toBe(false);
    const prompt = await shellApproval(
      'bash_execute',
      { command: `git log --format='${format}'`, cwd: root },
      {
        roots: [root],
        workingDirectory: root,
        signal: new AbortController().signal,
      }
    );
    expect(prompt.askInFull).not.toBe(true);
  });
});

describe('signing consent a grant may clear', () => {
  let root: string;
  const git = (args: string[]): string =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const approval = (command: string) =>
    shellApproval(
      'bash_execute',
      { command, cwd: root },
      { roots: [root], workingDirectory: root, signal: new AbortController().signal }
    );

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-signing-consent-')));
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    git(['init', '-q']);
    git(['config', 'commit.gpgsign', 'true']);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('carries signingConsent instead of allowOnce for signing found in config the scan read', async () => {
    const prompt = await approval('git commit --allow-empty -m test');
    expect(prompt.reasonCodes).toContain('git-signing');
    expect(prompt.allowOnce).not.toBe(true);
    expect(prompt.signingConsent).toBeDefined();
    expect(onceOnly(prompt)).toBe(true);
    expect(prompt.askInFull).toBe(true);
    expect(prompt.stopCodes?.full).toContain('git-signing');
    expect(prompt.signingConsent?.askInFull).toBeUndefined();
    expect(prompt.signingConsent?.stopCodes.auto).not.toContain('git-signing');
    expect(prompt.signingConsent?.stopCodes.full).not.toContain('git-signing');
    expect(prompt.signingConsent?.stopCodes.auto).not.toContain('git-unlisted');
    expect(prompt.signingConsent?.askInAuto).toBeUndefined();
    expect(prompt.signingConsent?.folders).toEqual([root]);
  });

  it('carries signingConsent for signing the command asks for itself', async () => {
    git(['config', 'commit.gpgsign', 'false']);
    try {
      const prompt = await approval('git commit -S --allow-empty -m test');
      expect(prompt.signingConsent).toBeDefined();
      expect(prompt.allowOnce).not.toBe(true);
    } finally {
      git(['config', 'commit.gpgsign', 'true']);
    }
  });

  it('keeps the other reasons a signing call stops for', async () => {
    const prompt = await approval('cat .env && git commit --allow-empty -m test');
    expect(prompt.signingConsent?.askInAuto).toBe(true);
    expect(prompt.signingConsent?.stopCodes.auto.length).toBeGreaterThan(0);
  });

  it('keeps the stops of an unlisted part that does not sign', async () => {
    const prompt = await approval('git frobnicate && git commit --allow-empty -m test');
    expect(prompt.signingConsent?.askInAuto).toBe(true);
    expect(prompt.signingConsent?.askInFull).toBe(true);
  });

  it('a grant clears signing only, not a remote that reaches through a helper', async () => {
    git(['remote', 'add', 'origin', 'foo::https://example.com/repo']);
    try {
      const prompt = await approval('git pull origin main');
      expect(prompt.signingConsent).toBeDefined();
      expect(prompt.signingConsent?.stopCodes.auto).toContain('git-unlisted');
      expect(prompt.signingConsent?.stopCodes.full).toContain('git-unlisted');
      expect(prompt.signingConsent?.askInFull).toBe(true);
    } finally {
      git(['remote', 'remove', 'origin']);
    }
  });

  it.each([
    "git pull 'foo::https://example.com/repo' main",
    'git config remote.origin.url foo::https://example.com/repo; git pull',
    'git pull',
  ])('no grant runs a signing pull past a remote the scan cannot check: %s', async command => {
    const prompt = await approval(command);
    expect(prompt.reasonCodes).toContain('git-signing');
    expect(prompt.reasonCodes).toContain('git-unlisted');
    const cleared =
      prompt.signingConsent !== undefined && !prompt.signingConsent.stopCodes.auto.includes('git-unlisted');
    expect(cleared).toBe(false);
  });

  it('a grant does not clear another git call in the same part, run by a second find -exec', async () => {
    git(['config', 'commit.gpgsign', 'false']);
    git(['remote', 'add', 'origin', 'foo::https://example.com/repo']);
    try {
      const prompt = await approval(
        'find . -maxdepth 0 -exec git pull origin main \\; -exec git commit -S --allow-empty -m test \\;'
      );
      expect(prompt.reasonCodes).toContain('git-signing');
      const cleared =
        prompt.signingConsent !== undefined && !prompt.signingConsent.stopCodes.auto.includes('git-unlisted');
      expect(cleared).toBe(false);
    } finally {
      git(['remote', 'remove', 'origin']);
      git(['config', 'commit.gpgsign', 'true']);
    }
  });

  it('a second find -exec that signs past the grant keeps the call allowOnce', async () => {
    const prompt = await approval(
      'find . -maxdepth 0 -exec git commit --allow-empty -m a \\; -exec git --git-dir=/tmp/elsewhere/.git commit -S --allow-empty -m b \\;'
    );
    expect(prompt.reasonCodes).toContain('git-signing');
    expect(prompt.signingConsent).toBeUndefined();
    expect(prompt.allowOnce).toBe(true);
  });

  it('still names a remote check when the part also signs in another repository', async () => {
    git(['remote', 'add', 'origin', 'foo::https://example.com/repo']);
    try {
      const prompt = await approval(
        'find . -maxdepth 0 -exec git pull origin main \\; -exec git --git-dir=/tmp/elsewhere/.git commit -S --allow-empty -m b \\;'
      );
      expect(prompt.allowOnce).toBe(true);
      expect(prompt.detail).toContain('git pull with a remote in config the scan cannot read');
    } finally {
      git(['remote', 'remove', 'origin']);
    }
  });

  it('a grant does not clear a later loop value in the same repository that has a stop of its own', async () => {
    git(['remote', 'add', 'upstream', 'https://example.com/repo']);
    git(['remote', 'add', 'origin', 'foo::https://example.com/repo']);
    try {
      const prompt = await approval('for r in upstream origin; do git pull "$r" main; done');
      expect(prompt.reasonCodes).toContain('git-signing');
      expect(prompt.reasonCodes).toContain('git-unlisted');
      expect(prompt.detail).toContain('git pull with a remote in config the scan cannot read');
      const cleared =
        prompt.signingConsent !== undefined && !prompt.signingConsent.stopCodes.auto.includes('git-unlisted');
      expect(cleared).toBe(false);
    } finally {
      git(['remote', 'remove', 'origin']);
      git(['remote', 'remove', 'upstream']);
    }
  });

  it('a loop that signs in two repositories is not granted for the first one alone', async () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-signing-loop-')));
    try {
      execFileSync('git', ['-C', other, 'init', '-q']);
      execFileSync('git', ['-C', other, 'config', 'commit.gpgsign', 'true']);
      const prompt = await approval(`for d in . ${other}; do git -C "$d" commit --allow-empty -m test; done`);
      expect(prompt.reasonCodes).toContain('git-signing');
      expect(prompt.signingConsent?.folders ?? []).not.toEqual([root]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('a loop whose later value reaches a remote the scan cannot check keeps that stop past a grant', async () => {
    git(['remote', 'add', 'origin', 'https://example.com/repo']);
    git(['remote', 'add', 'helper', 'foo::https://example.com/repo']);
    try {
      const unblocked = (prompt: Awaited<ReturnType<typeof approval>>): boolean =>
        prompt.signingConsent !== undefined && !prompt.signingConsent.stopCodes.auto.includes('git-unlisted');
      expect(unblocked(await approval('for r in origin origin; do git pull "$r" main; done'))).toBe(true);
      const prompt = await approval('for r in origin helper; do git pull "$r" main; done');
      expect(prompt.reasonCodes).toContain('git-signing');
      expect(unblocked(prompt)).toBe(false);
    } finally {
      git(['remote', 'remove', 'helper']);
      git(['remote', 'remove', 'origin']);
    }
  });

  it('names the repository a -C call signs in, apart from the chat folder', async () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-signing-other-')));
    try {
      execFileSync('git', ['-C', other, 'init', '-q']);
      execFileSync('git', ['-C', other, 'config', 'commit.gpgsign', 'true']);
      const prompt = await approval(`git -C ${other} commit --allow-empty -m test`);
      expect(prompt.signingConsent?.folders).toEqual([other]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it.each([
    'git config commit.gpgsign true && git commit --allow-empty -m test',
    'git -c commit.gpgsign=$(cat flag) commit --allow-empty -m test',
    // Unlisted for a reason of its own: a program override, an interactive or --exec rebase.
    'git -c gpg.program=/tmp/x commit -S --allow-empty -m test',
    'git -c gpg.ssh.program=/tmp/x commit --allow-empty -m test',
    'git rebase -i -S HEAD',
    "git rebase --exec 'touch pwned' HEAD",
    // A -S taken as another option's value: dropping it would let that option swallow the unlisted word after it.
    "git rebase -S -X -S -x 'touch pwned' HEAD",
    'git commit -S -m -S -e --allow-empty',
    // Signing config changed earlier in the same script, for a call that signs by its own words.
    'git config gpg.program /tmp/x && git commit -S --allow-empty -m test',
    'git config gpg.format ssh; git commit -S --allow-empty -m test',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=gpg.program GIT_CONFIG_VALUE_0=/tmp/x git commit -S --allow-empty -m test',
    'git --git-dir=/tmp/elsewhere/.git commit -S --allow-empty -m test',
  ])('stays allowOnce with no signingConsent when the script may change signing: %s', async command => {
    const prompt = await approval(command);
    expect(prompt.reasonCodes).toContain('git-signing');
    expect(prompt.allowOnce).toBe(true);
    expect(prompt.signingConsent).toBeUndefined();
  });
});
