import { spawnSync } from 'node:child_process';
import { describe, it } from 'vitest';
import { findExecutable } from './sandboxBubblewrap';

// Temporary: prints what a CI runner does with bwrap and device nodes. Not meant to be merged.
const bwrap = findExecutable('bwrap', ['/usr/bin', '/usr/local/bin']);

describe.skipIf(process.platform !== 'linux' || bwrap === null)('DIAG bwrap on this runner', () => {
  it('prints diagnostics', () => {
    const out: string[] = [];
    const sh = (label: string, command: string): void => {
      const result = spawnSync('bash', ['-c', command], { encoding: 'utf8', timeout: 20_000 });
      out.push(`### ${label}\n${result.stdout}${result.stderr}`);
    };
    sh(
      'host',
      'uname -r; grep -E "^(PRETTY_NAME)=" /etc/os-release; bwrap --version; id; ' +
        'echo "apparmor label: $(cat /proc/self/attr/current 2>&1)"; ' +
        'echo "restrict_userns: $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>&1)"; ' +
        'grep -E " /dev " /proc/self/mountinfo; ls -ln /dev/zero /dev/null'
    );
    const flags: Record<string, string> = {
      basic: '--die-with-parent --ro-bind / / --unshare-pid --unshare-net --dev /dev --proc /proc',
      full: '--die-with-parent --ro-bind / / --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup-try --unshare-net --dev /dev --proc /proc --tmpfs /tmp',
      'no-proc': '--die-with-parent --ro-bind / / --unshare-net --dev /dev',
      'no-pid': '--die-with-parent --ro-bind / / --unshare-net --dev /dev --proc /proc',
      'dev-bind': '--die-with-parent --ro-bind / / --unshare-pid --unshare-net --dev-bind /dev /dev --proc /proc',
      'no-dev': '--die-with-parent --ro-bind / / --unshare-pid --unshare-net --proc /proc',
    };
    const commands: Record<string, string> = {
      'head zero': 'head -c 5 /dev/zero | od -An -c; echo exit=$?',
      'dd zero': 'dd if=/dev/zero bs=1 count=2 2>&1 | od -An -c',
      urandom: 'head -c 2 /dev/urandom | od -An -tx1',
      'null write': 'echo x > /dev/null; echo exit=$?',
      'dev mount lines': 'grep -E " /dev" /proc/self/mountinfo | head -12',
      'ls dev': 'ls -ln /dev | head -14',
      label: 'cat /proc/self/attr/current 2>&1',
    };
    for (const [flagName, flagSet] of Object.entries(flags)) {
      for (const [commandName, command] of Object.entries(commands)) {
        sh(`${flagName} / ${commandName}`, `bwrap ${flagSet} bash -c '${command}' 2>&1`);
      }
    }

    console.log(`\n=====DIAG-START=====\n${out.join('\n')}\n=====DIAG-END=====\n`);
  });
});
