import { describe, expect, it } from 'vitest';
import {
  commandNetworkReason,
  gitUnread,
  networkReason,
  rememberSandboxPlan,
  sandboxExitedZeroNote,
  sandboxFailureNote,
  isHarmlessDenial,
  nestingReason,
  nixDaemonCall,
  rememberNixDaemonCall,
  takeNixDaemonCall,
  sandboxPlanFor,
  takeSandboxPlan,
} from './sandboxRouting';
import { scanShell, type ShellScan } from './shellScan';

const scanOf = (texts: string[], extra: Partial<ShellScan> = {}): ShellScan =>
  ({
    commands: texts.map(text => ({ text, always: text, coverable: true, words: text })),
    directories: [],
    ungranted: [],
    envFiles: [],
    outbound: [],
    potentialOutbound: false,
    sends: [],
    readOnly: false,
    writes: [],
    writtenTrees: [],
    ...extra,
  }) as ShellScan;

describe('commandNetworkReason', () => {
  it.each([
    ['curl https://example.com', 'curl'],
    ['/usr/bin/curl -s https://example.com', 'curl'],
    ['gh pr view 12', 'gh'],
    ['git fetch origin', 'git fetch'],
    ['git push', 'git push'],
    ['pnpm install', 'pnpm install'],
    ['npm i left-pad', 'npm i'],
    ['npm pack @tanstack/query-core@5.108.3', 'npm pack'],
    ['yarn', 'yarn'],
    ['env FOO=1 npx tsx x.ts', 'npx'],
    ['FOO=1 pip install requests', 'pip install'],
    ['python3 -m pip install --target /tmp/packages PyYAML==6.0.3', 'pip install'],
    ['cargo add serde', 'cargo add'],
    ['git -C ../other push', 'git push'],
    ['git -c core.pager=cat fetch origin', 'git fetch'],
    ['pnpm --filter @scope/pkg add zod', 'pnpm add'],
    ['pnpm -C apps/web install', 'pnpm install'],
    ['npm --prefix web install', 'npm install'],
    ['env -i curl https://example.com', 'curl'],
    ['env -u HOME FOO=1 npx tsx x.ts', 'npx'],
    ['nice -n 10 npm install', 'npm install'],
  ])('routes %s outside the sandbox', (text, reason) => {
    expect(commandNetworkReason(text)).toBe(reason);
  });

  it.each([
    'git status',
    'git commit -m x',
    'pnpm test',
    'npm run build',
    'npm pack',
    'npm pack ./local-package',
    'cargo build',
    'git -C ../other status',
    'pnpm --filter @scope/pkg test',
    'nice -n 10 pnpm test',
    'ls -la',
    'node script.js',
    '',
  ])('keeps %s inside the sandbox', text => {
    expect(commandNetworkReason(text)).toBeNull();
  });
});

describe('networkReason', () => {
  it('routes an outbound send or a remote clone outside, whatever the program', () => {
    expect(networkReason(scanOf(['mytool'], { outbound: ['curl --data'] }))).toBe('curl --data');
    expect(networkReason(scanOf(['mytool'], { remoteTree: true }))).toBe('a clone from another computer');
    expect(networkReason(scanOf(['rsync -a x host:y'], { outbound: ['rsync to a remote host'] }))).toBe(
      'rsync to a remote host'
    );
  });

  it.each(['eval', 'bash -c', 'python3 -c', 'node reading a script from stdin', 'env -S'])(
    'keeps code the scan cannot read (%s) inside, where the sandbox contains it',
    reason => {
      expect(networkReason(scanOf(['mytool'], { outbound: [reason] }))).toBeNull();
    }
  );

  it('routes a script outside when any part needs the network', () => {
    expect(networkReason(scanOf(['git status', 'git pull']))).toBe('git pull');
    expect(networkReason(scanOf(['git status', 'pnpm test']))).toBeNull();
  });
});

describe('gitUnread', () => {
  it('names git among the parts the scan could not read', () => {
    expect(gitUnread(scanOf(['git reset --hard HEAD~1'], { unread: true }))).toBe(true);
    const scan = scanOf(['git diff --name-only', 'xargs wc -l'], { unread: true });
    scan.commands[1] = { ...scan.commands[1], unread: true } as ShellScan['commands'][number];
    expect(gitUnread(scan)).toBe(false);
    scan.commands[0] = { ...scan.commands[0], unread: true } as ShellScan['commands'][number];
    expect(gitUnread(scan)).toBe(true);
  });
});

describe('sandbox plans', () => {
  const key = { sessionId: 's1', tool: 'bash_execute', cwd: '', command: 'ls' };

  it('carries the approval routing to the run, once', () => {
    rememberSandboxPlan(key, 'none');
    expect(takeSandboxPlan(key)).toBe('none');
    // Consumed: a repeat has no approval on record and is not run.
    expect(() => takeSandboxPlan(key)).toThrow(/no approval on record for this run, so it was not run/);
  });

  it('refuses a call whose approval recorded no plan', () => {
    expect(() => takeSandboxPlan({ ...key, callId: 'never-approved' })).toThrow(/Call the tool again/);
  });

  it('keeps each call of a batch to its own routing when the same command appears twice', () => {
    const first = { ...key, command: 'gh run view 1', callId: 'call-1' };
    const second = { ...first, callId: 'call-2' };
    rememberSandboxPlan(first, 'guard');
    rememberSandboxPlan(second, 'none');
    expect(takeSandboxPlan(first)).toBe('guard');
    expect(takeSandboxPlan(second)).toBe('none');
  });

  it('ignores the unsandboxed flag at the run: only the plan approval recorded decides', () => {
    rememberSandboxPlan(key, 'full');
    expect(takeSandboxPlan(key)).toBe('full');
  });
});

describe('sandboxPlanFor', () => {
  const base = { offered: true, guardable: true, leaves: false, routedOut: false, nesting: false };

  it.each([
    ['the full sandbox', base, 'full'],
    ['a network call, which keeps only the guard', { ...base, routedOut: true }, 'guard'],
    ['a call with the sandbox off', { ...base, offered: false }, 'guard'],
    ['a call on a machine with no profile support', { ...base, offered: false, guardable: false }, 'none'],
    ['an escape or a protected-location approval', { ...base, leaves: true }, 'none'],
    ['a program that starts its own sandbox', { ...base, nesting: true }, 'none'],
    ['the same with the sandbox off', { ...base, offered: false, nesting: true }, 'none'],
  ] as const)('plans %s', (_label, options, expected) => {
    expect(sandboxPlanFor(options)).toBe(expected);
  });
});

describe('nestingReason', () => {
  const scanOf = (...texts: string[]) => ({ commands: texts.map(text => ({ text })) }) as unknown as ShellScan;

  it.each([
    'swift build',
    'xcodebuild -scheme App',
    'nix build .#x',
    'nix flake check',
    'nix eval .#x',
    'nix store gc',
    'nix profile list',
    'nix-build',
    'nix-env -i x',
    'nix-store --gc',
    'darwin-rebuild switch',
    'home-manager switch',
    'bazel build //...',
    'bazelisk test //...',
    'FOO=1 /usr/bin/swift package resolve',
  ])('routes %s out of both profiles', text => {
    expect(nestingReason(scanOf(text))).not.toBeNull();
    expect(nestingReason(scanOf('cd app', text))).not.toBeNull();
  });

  it.each([
    'xcrun simctl list',
    'sandbox-exec -n no-network true',
    'nix-shell -p git',
    'nix run .#x',
    'nix develop',
    'swift main.swift',
    'swiftc main.swift',
  ])('leaves %s under the guard', text => {
    expect(nestingReason(scanOf(text))).toBeNull();
  });

  it('keeps the guard for the whole call when any part is something else', () => {
    expect(nestingReason(scanOf('swift build', 'touch built'))).toBeNull();
    expect(nestingReason(scanOf('echo hi', 'swift build'))).toBeNull();
  });

  it('does not match an ordinary or unreadable program', () => {
    expect(nestingReason(scanOf('ls', 'git status'))).toBeNull();
    expect(nestingReason(scanOf('$PROGRAM build', '"$X" run'))).toBeNull();
    expect(nestingReason(scanOf())).toBeNull();
  });

  it('keeps the guard when the scan is incomplete', () => {
    const scan = scanOf('swift build');
    expect(nestingReason({ ...scan, unread: true })).toBeNull();
    expect(nestingReason({ ...scan, unreadCode: true })).toBeNull();
  });

  it.each([
    ['[ -f x || ./other ]; swift build', null],
    ['[ a > f ]; swift build', null],
    ['unset X; swift build', null],
    ['[ -f a ] && swift build', 'swift'],
    ['case a in a) swift build;; esac', 'swift'],
  ])('reads the other shell forms in %s', async (command, expected) => {
    const scan = await scanShell(command, process.cwd(), [process.cwd()]);
    expect(scan?.commands.map(entry => entry.text)).toEqual(['swift build']);
    expect(scan && nestingReason(scan)).toBe(expected);
  });
});

describe('nixDaemonCall', () => {
  it.each([
    'nix shell nixpkgs#hello -c hello',
    "nix shell nixpkgs#hello -c sh -c 'echo sandbox=$B4M_DESKTOP_SANDBOX; hello'",
    'nix develop -c true',
    'nix run nixpkgs#hello',
    'env FOO=1 nix shell nixpkgs#hello -c hello',
  ])('finds the daemon call in %s', command => {
    expect(nixDaemonCall(scanOf([command]))).toBe(true);
  });

  it('never marks a call with any other part beside the nix call', () => {
    expect(nixDaemonCall(scanOf(['cd flake-project', 'nix develop -c make']))).toBe(false);
    expect(nixDaemonCall(scanOf(['nix shell nixpkgs#hello -c hello', 'cat']))).toBe(false);
    expect(nixDaemonCall(scanOf(['nix run nixpkgs#a', 'nix run nixpkgs#b']))).toBe(false);
  });

  it.each([
    'bash ./scripts/build.sh',
    "echo 'nix shell nixpkgs#hello'",
    'nix build .#default',
    'nix flake check',
    'nix store ping',
    'nix-shell -p hello',
    'ls',
  ])('leaves %s without the daemon', command => {
    expect(nixDaemonCall(scanOf([command]))).toBe(false);
  });

  it('never grants a call the scan could not read in full', () => {
    expect(nixDaemonCall(scanOf(['nix shell nixpkgs#hello -c hello'], { unread: true }))).toBe(false);
    expect(nixDaemonCall(scanOf(['nix shell nixpkgs#hello -c hello'], { unreadCode: true }))).toBe(false);
  });

  it.each([
    'unset PATH; nix run nixpkgs#hello',
    '[ -f a ] && nix run nixpkgs#hello',
    'case a in a) nix run nixpkgs#hello;; esac',
  ])('never marks a call with another shell form beside the nix call: %s', async command => {
    const scan = await scanShell(command, process.cwd(), [process.cwd()]);
    expect(scan?.commands).toHaveLength(1);
    expect(scan && nixDaemonCall(scan)).toBe(false);
  });

  it('is read once for the run its approval marked, and cleared when the plan is recorded again', () => {
    const key = { tool: 'bash_execute', cwd: '/work', command: 'nix develop -c true', callId: 'nix-1' };
    expect(takeNixDaemonCall(key)).toBe(false);
    rememberNixDaemonCall(key);
    expect(takeNixDaemonCall(key)).toBe(true);
    expect(takeNixDaemonCall(key)).toBe(false);

    rememberNixDaemonCall(key);
    rememberSandboxPlan(key, 'none');
    expect(takeNixDaemonCall(key)).toBe(false);
  });
});

describe('sandboxFailureNote', () => {
  const home = '/Users/someone';
  const failed = { exitCode: 1, stdout: '', stderr: 'bash: x: Operation not permitted' };
  const wrapperState = { operation: 'file-write-create', target: `${home}/.local/state/wrapper/slot` };

  describe("when the run's denials are unknown", () => {
    it('explains a failure that looks like the sandbox', () => {
      const note = sandboxFailureNote({ exitCode: 6, stdout: '', stderr: 'curl: (6) Could not resolve host: x' }, null);
      expect(note).toContain('unsandboxed: true');
      expect(sandboxFailureNote(failed, null)).not.toBeNull();
    });

    it('stays out of a success or an unrelated failure', () => {
      expect(sandboxFailureNote({ exitCode: 0, stdout: 'Operation not permitted', stderr: '' }, null)).toBeNull();
      expect(sandboxFailureNote({ exitCode: 1, stdout: '', stderr: 'FAIL src/a.test.ts' }, null)).toBeNull();
    });
  });

  it('adds nothing to a run the sandbox denied nothing, whatever its output says', () => {
    expect(sandboxFailureNote(failed, [], home)).toBeNull();
  });

  it('adds nothing to a success, even one with denials', () => {
    expect(
      sandboxFailureNote({ ...failed, exitCode: 0 }, [{ operation: 'file-write-create', target: '/x' }], home)
    ).toBeNull();
  });

  it('names each blocking denial and offers leaving the sandbox', () => {
    const note = sandboxFailureNote(
      failed,
      [
        { operation: 'file-write-create', target: '/Users/someone/elsewhere/out.txt' },
        { operation: 'network-outbound', target: '/private/var/run/mDNSResponder' },
        wrapperState,
      ],
      home
    );
    expect(note).toContain('- file-write-create /Users/someone/elsewhere/out.txt');
    expect(note).toContain('- network-outbound /private/var/run/mDNSResponder');
    expect(note).toContain('unsandboxed: true');
    expect(note).toMatch(/also denied writes to tool state or cache files[^]*\.local\/state\/wrapper\/slot/);
  });

  it('reports denials only on tool state and cache folders without suggesting leaving the sandbox', () => {
    const note = sandboxFailureNote(
      failed,
      [wrapperState, { operation: 'file-write-create', target: `${home}/.cache/turbo/abc.tar.zst` }],
      home
    );
    expect(note).toContain(`- file-write-create ${home}/.local/state/wrapper/slot`);
    expect(note).toContain('another cause');
    expect(note).not.toContain('unsandboxed');
  });

  it('counts a denial on a tool state folder itself as harmless, but not on a look-alike sibling', () => {
    expect(isHarmlessDenial({ operation: 'file-write-create', target: `${home}/.local/state` }, home)).toBe(true);
    expect(isHarmlessDenial({ operation: 'file-write-create', target: `${home}/.local/stateful` }, home)).toBe(false);
  });

  it('treats a read of a tool state folder as blocking, since only writes there are harmless', () => {
    const note = sandboxFailureNote(failed, [{ operation: 'file-read-data', target: `${home}/.local/state/x` }], home);
    expect(note).toContain('unsandboxed: true');
  });

  it('caps a long list', () => {
    const denials = Array.from({ length: 12 }, (_, index) => ({
      operation: 'file-write-create',
      target: `/out/${index}`,
    }));
    const note = sandboxFailureNote(failed, denials, home) ?? '';
    expect(note).toContain('- file-write-create /out/7');
    expect(note).not.toContain('/out/8');
    expect(note).toContain('- and 4 more');
  });
});

describe('sandboxExitedZeroNote', () => {
  const home = '/Users/someone';
  const write = (path: string) => ({ operation: 'file-write-create', target: `${home}/${path}` });

  it('says plainly that a refusal did not stop a command that exited 0', () => {
    expect(sandboxExitedZeroNote({ exitCode: 0 }, [write('.local/state/x/slot')], home)).toBe(
      'Exited 0. The sandbox refused 1 write (~/.local/state/x/slot), which did not stop the command.'
    );
  });

  it('counts each kind and names at most three distinct paths', () => {
    const denials = [
      write('.a'),
      write('.a'),
      write('.b'),
      write('.c'),
      write('.d'),
      { operation: 'file-read-data', target: `${home}/.ssh/id` },
      { operation: 'network-outbound', target: '/private/var/run/mDNSResponder' },
      { operation: 'process-exec', target: '' },
    ];
    expect(sandboxExitedZeroNote({ exitCode: 0 }, denials, home)).toBe(
      'Exited 0. The sandbox refused 5 writes, 1 read, 1 network connection, 1 other operation ' +
        '(~/.a, ~/.b, ~/.c, and 3 more), which did not stop the command. ' +
        'If what it refused matters, you may call again with `unsandboxed: true`.'
    );
  });

  it('writes home as ~ and leaves other paths alone', () => {
    const note = sandboxExitedZeroNote({ exitCode: 0 }, [{ operation: 'file-write-data', target: '/var/x' }], home);
    expect(note).toContain('(/var/x)');
    expect(note).not.toContain(home);
  });

  it('does not suggest leaving the sandbox when only tool state writes were refused', () => {
    const note = sandboxExitedZeroNote({ exitCode: 0 }, [write('.local/state/x/slot')], home) ?? '';
    expect(note).toContain('which did not stop the command.');
    expect(note).not.toContain('unsandboxed');
  });

  it('is silent for a failure, unknown denials or none', () => {
    expect(sandboxExitedZeroNote({ exitCode: 1 }, [write('.a')], home)).toBeNull();
    expect(sandboxExitedZeroNote({ exitCode: null }, [write('.a')], home)).toBeNull();
    expect(sandboxExitedZeroNote({ exitCode: 0 }, null, home)).toBeNull();
    expect(sandboxExitedZeroNote({ exitCode: 0 }, [], home)).toBeNull();
  });
});
