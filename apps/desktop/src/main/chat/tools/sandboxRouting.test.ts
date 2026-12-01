import { describe, expect, it } from 'vitest';
import {
  commandNetworkReason,
  gitUnread,
  networkReason,
  rememberSandboxPlan,
  sandboxFailureNote,
  takeSandboxPlan,
} from './sandboxRouting';
import type { ShellScan } from './shellScan';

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
    ['yarn', 'yarn'],
    ['env FOO=1 npx tsx x.ts', 'npx'],
    ['FOO=1 pip install requests', 'pip install'],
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
    rememberSandboxPlan(key, false);
    expect(takeSandboxPlan(key, true, false)).toBe(false);
    // Consumed: an unrouted repeat falls back to the sandbox.
    expect(takeSandboxPlan(key, true, false)).toBe(true);
  });

  it('keeps each call of a batch to its own routing when the same command appears twice', () => {
    const first = { ...key, command: 'gh run view 1', callId: 'call-1' };
    const second = { ...first, callId: 'call-2' };
    rememberSandboxPlan(first, false);
    rememberSandboxPlan(second, false);
    expect(takeSandboxPlan(first, true, false)).toBe(false);
    expect(takeSandboxPlan(second, true, false)).toBe(false);
  });

  it('never sandboxes when the sandbox is not offered or the model asked to leave it', () => {
    rememberSandboxPlan(key, true);
    expect(takeSandboxPlan(key, false, false)).toBe(false);
    rememberSandboxPlan(key, true);
    expect(takeSandboxPlan(key, true, true)).toBe(false);
  });
});

describe('sandboxFailureNote', () => {
  it('explains a failure that looks like the sandbox', () => {
    const note = sandboxFailureNote({ exitCode: 6, stdout: '', stderr: 'curl: (6) Could not resolve host: x' });
    expect(note).toContain('unsandboxed: true');
    expect(sandboxFailureNote({ exitCode: 1, stdout: '', stderr: 'bash: x: Operation not permitted' })).not.toBeNull();
  });

  it('stays out of a success or an unrelated failure', () => {
    expect(sandboxFailureNote({ exitCode: 0, stdout: 'Operation not permitted', stderr: '' })).toBeNull();
    expect(sandboxFailureNote({ exitCode: 1, stdout: '', stderr: 'FAIL src/a.test.ts' })).toBeNull();
  });
});
