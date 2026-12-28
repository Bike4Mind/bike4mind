import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runsCheckedInAuto, runsCheckedInFull } from './shellApproval.testHelper';
import { scanNotFullyRead, scanShell } from './shellScan';
import { shellApproval } from './shellTools';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

describe('shell scan: values bash evaluates', () => {
  let project: string;

  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-evaluated-')));
  });

  afterAll(async () => {
    await rm(project, { recursive: true, force: true });
  });

  const notFullyRead = async (command: string) => scanNotFullyRead(await scanShell(command, project, [project]));

  const runsUnchecked = async (command: string): Promise<boolean> => {
    const approval = await shellApproval(
      'bash_execute',
      { command, cwd: project },
      {
        roots: [project],
        workingDirectory: project,
        signal: new AbortController().signal,
        protectedPaths: [],
        uncoverablePaths: [],
      }
    );
    return !runsCheckedInAuto(approval) && !runsCheckedInFull(approval);
  };

  const sources = ["x='$(k1)'", 'x=$(cat f)', 'read -r x < f'];

  const evaluating = [
    // A variable's name, given to a builtin.
    'unset "a[$x]"',
    'unset a[$x]',
    "unset 'a[x]'",
    'unset "$x"',
    'builtin unset "a[$x]"',
    'command unset "a[$x]"',
    '! unset "a[$x]"',
    'time unset "a[$x]"',
    '[[ -v "a[$x]" ]]',
    '[[ -v $x ]]',
    'test -v "a[$x]"',
    '[ -v "a[$x]" ]',
    "[ -v 'a[x]' ]",
    '[ ! -v "$x" ]',
    'o=-v; [ "$o" "$x" ]',
    'wait -n -p "$x"',
    'printf -v "a[$x]" %s 1',
    "printf -v 'a[x]' %s 1",
    'o=-v; printf "$o" "$x" 1',
    'read "a[$x]" <<< 1',
    "read 'a[x]' <<< 1",
    'declare "a[$x]=1"',
    "declare 'a[x]=1'",
    "f() { local 'a[x]=1'; }; f",
    // Words split out of an unquoted value or a list.
    '[ $x = y ]',
    'test $x',
    'set -- -v "$x"; [ "$@" ]',
    // A subscript, a slice, an indirect name.
    'echo ${a[$x]}',
    'echo "${a[x]}"',
    'echo ${#a[$x]}',
    'echo ${z:-${a[x]}}',
    'cat <<E\n${a[$x]}\nE',
    'echo ${y:$x}',
    'echo ${y:0:x}',
    'echo ${a[@]:x}',
    'echo ${!x}',
    'a[$x]=1',
    'a[x]+=1',
    'a=([$x]=1)',
    'a=([ x ]=1)',
    "declare -a 'a=([x]=1)'",
    'declare -A a; q=\'([x]=1)\'; declare a="$q"',
    // Arithmetic.
    '(( x ))',
    '((x))',
    '(( a[$x] ))',
    '! ((x))',
    'cat <(((x)))',
    'f() ((x)); f',
    'echo $((x))',
    'echo "$(( $x + 1 ))"',
    'echo $[x]',
    'let y=x',
    'let "a[$x]=1"',
    'for ((i=x;i<1;i++)); do :; done',
    '[[ $x -eq 1 ]]',
    '[[ a && (1 -lt x) ]]',
    'declare -i n=x',
    'declare -i n; n=x',
    'RANDOM=x',
    'OPTIND=$x',
    // Trace text.
    'PS4=$x; set -x; :',
    // By way of another variable.
    'y=$x; echo $((y))',
    'y=x; echo $((y))',
    'y=1; y+=$x; echo $((y))',
    'm=($x); echo $((m[0]))',
    'for i in $x; do echo $((i)); done',
    'set -- "$x"; echo $(($1))',
    'f() { echo $(($1)); }; f "$x"',
    'xy=$x; p=x; q=y; echo $(( $p$q ))',
    'xy=$x; n=; echo $((x${n}y))',
    'xy=$x; n=$(wc -l < g); echo $((x${n}y))',
    'k1=$(cat g); n=$(wc -l < g); m=k$n; echo $((m))',
    'k1=$(cat g); n=k; n+=1; echo $((n))',
  ];

  it.each(sources.flatMap(source => evaluating.map(use => `${source}; ${use}`)))(
    'does not call the script fully read: %j',
    async command => {
      expect(await notFullyRead(command)).toBe(true);
    }
  );

  it.each([
    'unset "a[$(cat f)]"',
    'echo ${a[$(cat f)]}',
    'echo $(( $(cat f) + 1 ))',
    '[[ $(cat f) -eq 1 ]]',
    "PS4='$(k1)'; set -x; :",
    'mapfile -t m < f; echo $((m[0]))',
    // A nested script does not show what its caller set.
    'x="$(cat f)" bash -c \'echo $((x))\'',
  ])('does not call a script that evaluates what it reads fully read: %j', async command => {
    expect(await notFullyRead(command)).toBe(true);
  });

  const unsure = [
    'echo $((x))',
    'echo $((x)); x=1',
    'false && x=1; echo $((x))',
    'if a; then x=1; fi; echo $((x))',
    'if a; then x=1; else echo $((x)); fi',
    'f() { x=1; }; echo $((x))',
    '(x=1); echo $((x))',
    'x=1 | :; echo $((x))',
    'x=1 & echo $((x))',
    'x=1 true; echo $((x))',
    '(( 0 && (x=1) )); echo $((x))',
    'x+=1; echo $((x))',
    'x[1]=1; echo $((x))',
    '[ $x = y ]',
  ];

  it.each(unsure)('reads what the shell inherits in a name the script may not have set: %j', async command => {
    vi.stubEnv('x', 'a[$(k1)]');
    try {
      expect(await notFullyRead(command)).toBe(true);
      vi.stubEnv('x', '1');
      expect(await notFullyRead(command)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('takes such a name as unproven in a nested script, which its caller may have exported', async () => {
    const followed = async (script: string): Promise<boolean> =>
      (await scanShell(`bash -c '${script}'`, project, [project]))?.commands[0]?.opaqueRead === true;
    expect(await followed('x=1; echo $((x))')).toBe(true);
    for (const script of unsure) expect(await followed(script)).toBe(false);
  });

  it.each([
    'x=1; x=$x; x=$y; echo $((x))',
    'x=y; y=x; echo $((x))',
    'x=1; f() { x=$(cat g); }; f; echo $((x))',
    'x=1; . ./g; echo $((x))',
    'x=1; read "$y" < g; echo $((x))',
    'x=1; time read x < g; echo $((x))',
    'x=1; time x=$(cat g); echo $((x))',
    'read < g; echo $((REPLY))',
    'mapfile < g; echo $((MAPFILE[0]))',
    '[[ $(cat g) =~ .* ]]; echo $((BASH_REMATCH))',
    'cd *; echo ${a[$PWD]}',
  ])('takes a name set to something it did not read as unproven: %j', async command => {
    expect(await notFullyRead(command)).toBe(true);
  });

  it.each([
    'n=$(wc -l f); echo $((n))',
    'n=$(wc -l < f; cat g); echo $((n))',
    'n=$(wc -l < f || cat g); echo $((n))',
    'n=$(wc -l < f 2>&1); echo $((n))',
    'n=$(wc -l < f | cat g); echo $((n))',
    'wc() { cat g; }; n=$(wc -l < f); echo $((n))',
    'PATH=./bin; n=$(wc -l < f); echo $((n))',
    'hash -p ./x wc; n=$(wc -l < f); echo $((n))',
    'n=$(grep -c a f g); echo $((n))',
    'n=$(grep -rc a f); echo $((n))',
    'n=$(grep -c a "$f"); echo $((n))',
    'n=$(git rev-list --count HEAD$x); echo $((n))',
    "n=$(seq -f '%.0fa' 1); echo $((n))",
    'n=$(grep -n a "$f" | cut -d: -f1); echo $((n))',
  ])('takes a program that may print more than a number as unproven: %j', async command => {
    expect(await notFullyRead(command)).toBe(true);
  });

  it.each([
    'x=$(cat f); unset "a[$x]"',
    'read -r x < f; [ -v "$x" ]',
    'x=$(cat f); echo ${a[$x]}',
    'x=$(cat f); echo $((x))',
    'x=$(cat f); [[ $x -eq 1 ]]',
    'x=$(cat f); let y=x',
    'x=$(cat f); declare -i n=x',
  ])('does not run as a checked command in Approve for me or Full access: %j', async command => {
    expect(await runsUnchecked(command)).toBe(true);
  });

  it.each([
    'n=$(wc -l < f); echo $((n + 1))',
    "n=$(ls | wc -l | tr -d ' '); [ $n -eq 0 ] && echo none",
    'n=$(ls | wc -l); if [[ $n -gt 3 ]]; then echo many; fi',
    'n=$(git rev-list --count origin/main..HEAD); echo $((n-1))',
    'c=$(grep -c foo f || true); echo $((c+1))',
    'n=$(grep -n foo f | head -1 | cut -d: -f1); echo $((n+1))',
    's=$(date +%s); e=$(date +%s); echo $((e - s))',
    's=$(date +%s) && true && e=$(date +%s) && echo $((e - s))',
    'echo $(( $(nproc) / 2 ))',
    'for i in 1 2 3; do echo $((i*2)); done',
    'for i in {1..5}; do echo $((i*2)); done',
    'for i in $(seq 1 5); do echo $((i*2)); done',
    'for ((i=0;i<3;i++)); do echo $i; done',
    'a=(x y z); for i in 0 1 2; do echo ${a[$i]}; done',
    'a=(x y z); for ((i=0;i<${#a[@]};i++)); do echo "${a[$i]}"; done',
    'i=0; while [ $i -lt 3 ]; do i=$((i+1)); done',
    'i=0; while read -r l; do ((i++)); done < f; echo $i',
    'i=0; until [ $i -ge 3 ]; do let i++; done',
    'p=0; for t in a b; do if true; then p=$((p+1)); fi; done; echo $p',
    'f() { local n=5; echo $((n)); }; f',
    'true; rc=$?; [[ $rc -eq 0 ]] && echo ok',
    '[ $# -gt 0 ]',
    'echo $((RANDOM % 10 + SECONDS))',
    'declare -i n=0; n+=1; echo $n',
    'declare -A m; m[foo]=1; for k in a b; do m[$k]=1; done; echo ${m[foo]}',
    'if a; then n=1; else n=2; fi; echo $((n))',
    'read -p "Go? " r; n=1; echo $((n))',
    'n=${N:-10}; echo $((n + COUNT))',
    'true | cat; [ ${PIPESTATUS[0]} -eq 0 ]',
    'x=foo; [ $x = foo ]',
    'x=abcdef; echo ${x:0:3} ${x: -2}',
    'sha=$(git rev-parse HEAD); echo ${sha:0:8}',
    'a=(x y); echo ${a[0]} ${a[-1]} "${a[@]}" ${#a[@]} ${!a[@]}',
    'unset FOO BAR',
    'unset "a[0]"',
    'for v in FOO BAR; do unset $v; done',
    '[[ -v FOO ]]',
    '[ -n "$x" ] && [ "$x" = "$y" ]',
    '[[ -f $x && $y == a* ]]',
    'sleep 1 & pid=$!; wait $pid',
    'printf "$x"; printf "%s\\n" "$x"; printf "${G}ok${N}\\n" "$x"',
    "PS4='+ '; set -x; ls",
    "echo '$((x))' '${a[$x]}' # $((x))",
    "cat <<'E'\n$((x)) ${a[$x]}\nE",
    'echo "\\$((x)) \\${a[x]}"',
    "awk '{ a[$1]++ } END { for (k in a) print k, a[k] }' f",
    'grep "x[a-z]" f',
    '[[ a =~ ((a|b)) ]]',
  ])('still reads an ordinary command: %j', async command => {
    expect(await notFullyRead(command)).toBe(false);
  });

  it('answers for a long script of nested or repeated values without a long wait', async () => {
    const repeated = (text: string): string => text.repeat(Math.floor(16000 / text.length));
    const doubling = Array.from({ length: 200 }, (_, index) => `v${index}=v${index + 1}+v${index + 1}`).join('; ');
    for (const script of [
      `${doubling}; echo $((v0))`,
      `${repeated('x=$x; ')}echo $((x))`,
      `x=1; ${repeated('echo $((x)); ')}`,
      `echo ${'$(('.repeat(2000)}1${'))'.repeat(2000)}`,
    ]) {
      const started = Date.now();
      await scanShell(script, project, [project]);
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });
});
