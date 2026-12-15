import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { sandboxAvailable, sandboxCommand } from './sandbox';

// Temporary: bisects which mount of a real Linux sandbox launch breaks `/dev/zero`. Not meant to be merged.
const ARITY: Record<string, number> = { '--ro-bind': 2, '--bind': 2, '--tmpfs': 1, '--dev': 1, '--proc': 1 };
const PROBE = 'head -c 5 /dev/zero | od -An -c';

type Group = string[];

function groups(prefix: readonly string[]): Group[] {
  const out: Group[] = [];
  for (let i = 0; i < prefix.length;) {
    const take = 1 + (ARITY[prefix[i] as string] ?? 0);
    out.push(prefix.slice(i, i + take));
    i += take;
  }
  return out;
}

function run(executable: string, args: readonly string[]): { ok: boolean; text: string } {
  const result = spawnSync(executable, [...args], { encoding: 'utf8', timeout: 20_000 });
  return {
    ok: result.status === 0 && !/denied|cannot/i.test(result.stderr),
    text: `${result.stdout}${result.stderr}`.trim(),
  };
}

describe.skipIf(process.platform !== 'linux' || !sandboxAvailable())('DIAG real launch bisect', () => {
  it('prints which mount breaks /dev/zero', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-diag-')));
    const launch = await sandboxCommand(PROBE, [root], []);
    const prefix = launch.args.slice(0, -3);
    const tail = launch.args.slice(-3);
    const all = groups(prefix);
    const lines: string[] = [`args (${all.length} groups): ${launch.args.join(' ')}`];
    const baseline = run(launch.executable, launch.args);
    lines.push(`BASELINE ok=${baseline.ok} :: ${baseline.text.slice(0, 200)}`);
    all.forEach((group, index) => {
      const kept = all.filter((_, i) => i !== index).flat();
      const result = run(launch.executable, [...kept, ...tail]);
      lines.push(`drop[${index}] ${group.join(' ')} -> ok=${result.ok} :: ${result.text.slice(0, 120)}`);
    });
    const only = run(launch.executable, [
      ...all
        .filter(group => ['--die-with-parent', '--ro-bind', '--dev', '--proc', '--tmpfs'].includes(group[0] as string))
        .slice(0, 6)
        .flat(),
      ...tail,
    ]);
    lines.push(`FIRST-6-GROUPS ok=${only.ok} :: ${only.text.slice(0, 120)}`);
    throw new Error(`\n=====DIAG-START=====\n${lines.join('\n')}\n=====DIAG-END=====`);
  });
});
