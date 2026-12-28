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
    'for x in $y; do :; done; echo $((x))',
    'false && x=1 || echo $((x))',
    'false && x=1 && ls || echo $((x))',
    'true || x=1 && echo $((x))',
    'if a; then x=1; elif echo $((x)); then :; fi',
    'for ((i=0;i<1;x=1)); do echo $((x)); done',
    'x=$x; echo $((x))',
    'x=${x:-1}; echo $((x))',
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
    const unproven = async (script: string): Promise<boolean> =>
      (await scanShell(`bash -c '${script}'`, project, [project]))?.unprovenValue === true;
    expect(await unproven('x=1; echo $((x))')).toBe(false);
    for (const script of [...unsure, '[ $UID -eq 0 ]']) expect(await unproven(script)).toBe(true);
  });

  it.each([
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
    'n=$(date +%Y); echo $((n))',
    'n=$(id -un); echo $((n))',
    'n=$(nproc --help); echo $((n))',
    'n=$(echo abc); echo $((n))',
    'n=$(git rev-list --count --format=%B HEAD); echo $((n))',
    'n=$(grep -c -H a); echo $((n))',
    'n=$(cat g |& wc -l); echo $((n))',
    'n=$(LC_ALL=C wc -l < f); echo $((n))',
    "n=$(cat g | tr -d ' '); echo $((n))",
    'n=$(wc -l < f | tr -d a b); echo $((n))',
    'enable -f ./x wc; n=$(wc -l < f); echo $((n))',
    'builtin hash -p ./x wc; n=$(wc -l < f); echo $((n))',
    'export GREP_OPTIONS=-H; n=$(grep -c a f); echo $((n))',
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
    "x=$(cat f); echo '$((x))' '${a[$x]}'",
    'x=$(cat f); echo a # $((x))',
    "x=$(cat f); cat <<'E'\n$((x)) ${a[$x]}\nE",
    'x=$(cat f); echo "\\$((x)) \\${a[x]}"',
    "awk '{ a[$1]++ } END { for (k in a) print k, a[k] }' f",
    'grep "x[a-z]" f',
    '[[ a =~ ((a|b)) ]]',
  ])('still reads an ordinary command: %j', async command => {
    expect(await notFullyRead(command)).toBe(false);
  });

  it.each([
    // A pattern in an unquoted value becomes file names.
    "p='*'; for i in $p; do echo $((i)); done",
    "p='?'; a=($p); echo $((a[0]))",
    "p='[!x]'; for i in $p; do echo $((i)); done",
    "shopt -s extglob\np='!(x)'; for i in $p; do echo $((i)); done",
    'for i in ${p:-*}; do echo $((i)); done',
    "a=('*'); for i in ${a[@]}; do echo $((i)); done",
    "p='*'; let $p",
    'unset *',
    'let *',
    // Bash fills these in, whatever the script set before.
    'REPLY=; read -r < g; echo $((REPLY))',
    'OPTARG=; while getopts a: o -a "$(cat g)"; do echo $((OPTARG)); done',
    'MAPFILE=(1); mapfile < g; echo $((MAPFILE[0]))',
    'BASH_REMATCH=1; [[ $(cat g) =~ .* ]]; echo $((BASH_REMATCH))',
    'dumb=$(cat g); echo $((TERM))',
    'echo $((HOSTNAME + SHELLOPTS))',
    // Names the text gives only in part, or as a glued option.
    'read -ax < g; echo $((x))',
    'read -rax < g; echo $((x))',
    'read -a"x" < g; echo $((x))',
    'Y=x; read -a$Y < g; echo $((x))',
    'read -{r,ax} < g; echo $((x))',
    'x=1; printf -{v,v}x %s "$(cat g)"; echo $((x))',
    'y01=$(cat g); for n in $(seq 2); do v=y0$n; echo $((v)); done',
    'v11=$(cat g); n=$(seq 1); [[ v1$n -eq 1 ]]',
    'v11=$(cat g); n=$(seq 1); unset "a[v1$n]"',
    'c=$(cat g); a=(q c); for i in "x${a[@]}"; do echo $((i)); done',
    // A redirect before or between a builtin's words.
    'x=$(cat g); >/dev/null let x',
    'x=$(cat g); 2>/dev/null test -v "$x"',
    'x=$(cat g); unset <<< a "$x"',
    // The name a positional parameter gives.
    'f() { [ -n "${!1}" ]; }; f "$(cat g)"',
    'f() { echo ${!@}; }; f "$(cat g)"',
    'f() { echo ${!*}; }; f "$(cat g)"',
    // A quote in a comment opens no string.
    "x=$(cat g); a=(\n# it's one\n[1]=a\n[x]=1\n)",
    'x=$(cat g); a=(\n# it\'s\n-v\n); test ${a[0]} "$x"',
    "x=$(cat g); a=(`: # it's\n` [x]=1)",
    'x=$(cat g); test "`: # it\'s\n`" -o -v "$x"',
    'x=$(cat g); echo \\ #$((x))',
    'x=$(cat g); echo \\\t#$((x))',
    // A changed IFS splits and joins values elsewhere.
    'y=$(cat g); v=y_z; IFS=_; for i in $v; do echo $((i)); done',
    'y=$(cat g); v=y_z; IFS=_; let $v',
    'y=$(cat g); v=1_y; IFS=_; let n=$v',
    'yz=$(cat g); a=(y z); IFS=; v="${a[*]}"; echo $((v))',
    'y=$(cat g); a=("" ""); IFS=y; v="${a[*]}"; echo $((v))',
    // Text run as a script of its own.
    "builtin eval 'read x < g'; echo $((x))",
    "command eval 'x=2'; x=1; echo $((x))",
    'builtin source <(cat h); echo $((x))',
    // An operator after the subscript reads the value as a name.
    'x=$(cat g); a=("$x"); echo ${!a[@]:0:1}',
    'x=$(cat g); a=("$x"); echo ${!a[@]@Q}',
    'declare -A a; a[$(cat g)]=1; for i in "${!a[@]}"; do echo $((i)); done',
    'declare -A a; a[y]=1; y0=$(cat g); for i in "${!a[@]}"; do v=${i}0; echo $((v)); done',
    // Trace text is expanded in full.
    "PS4='`k1`'; set -x; :",
    "x=$(cat g); PS4='${!x}'; set -x; :",
    "x=$(cat g); PS4='${y:x}'; set -x; :",
    "x=$(cat f); PS4='${x@P}'; set -x; :",
    "x=$(cat g); PS4='$'; PS4+='{!x}'; set -x; :",
    // What a declaration makes of a value.
    'x=$(cat g); declare -{i,x} y; y=$x',
    'declare -{n,x} r=y; r=$(cat g); echo $((y))',
    'y="($(cat f))"; export -{a,x} a="$y"',
    'y="($(cat f))"; read -a a < j; declare "a=$y"',
    'y="($(cat f))"; mapfile a < j; declare "a=$y"',
    'y="($(cat f))"; a[0]=1; declare "a=$y"',
    'y="($(cat f))"; coproc a { :; }; declare "a=$y"',
    'y="($(cat f))"; mapfile < j; declare "MAPFILE=$y"',
    'a=(1); declare a=$(cat f)',
    'declare -a a; declare a=$(cat f)',
    "x=$(cat f); time declare -a 'a=([x]=1)'",
    "x=$(cat f); >q declare -a 'a=([x]=1)'",
    'declare -u x; x=abc; ABC=$(cat g); echo $((x))',
    'declare -l x; x=ABC; abc=$(cat g); echo $((x))',
    'declare -c x; x=abc; Abc=$(cat g); echo $((x))',
    'x=$(cat f); SRANDOM=x',
    'x=$(cat f); HISTCMD=x',
    // Other builtins and redirects that evaluate a word.
    'x=$(cat g); echo {a[x]}>q',
    'x=$(cat g); echo {a["x"]}>q',
    'compgen -W "$(cat f)"',
    "compgen -W '$x'",
    'compgen -aW"$(cat f)"',
    'x=$(cat f); o=-W; compgen $o "$x"',
    'x="-W$(cat f)"; compgen -f "$x"',
    'compgen -C ls',
    'x=$(cat f); wait -n -p"$x"',
    // Fallbacks, parts and escapes.
    'n=${q:-$(cat f)}; echo $((n))',
    'n=${q:=$(cat f)}; echo $((n))',
    'n=abk; k=$(cat f); m=${n:2}; echo $((m))',
    'x=$(cat f); echo "\\\\$((x))"',
    'x=$(cat f); echo `echo \\${a[x]}`',
    // A quote that ends a name, before a character that would extend it.
    'read -r x < g; let "total=$base"x',
    'x=$(cat g); [[ "$pre"x -gt 0 ]]',
    "z=$(cat g); let y=$q'z'",
    'x=$(cat g); a=([0]="$pre"x [1]=2); echo $((a[0] + 1))',
    'z=$(cat g); a=(["$q"z]=1)',
    'z=$(cat g); let "y=$q"""z',
    // An escaped character after a quote or an expansion is still part of the value.
    'read -r height < g; export SIZE="10"\\*height; echo $((SIZE * 2))',
    'read -r height < g; SIZE=$w\\ height; echo $((SIZE))',
    'z=$(cat g); declare "m=1"\\ +z; echo $((m))',
    'z=$(cat g); declare -i m="1"\\+z',
    'x1=$(cat g); for i in "x"\\1; do echo $((i)); done',
    // An integer variable that bash fills in itself.
    'declare -i REPLY; read -r < g',
    'declare -i OPTARG; while getopts n: o -n "$(cat g)"; do :; done',
    'declare -i MAPFILE; mapfile < g',
    'builtin -- read -r x < g; echo $((x))',
    'builtin -- export "x=$(cat g)"; echo $((x))',
    // A brace or a pattern may give an option, or another word than the one written.
    'x=1; printf {-v,x} "$(cat g)"; echo $((x))',
    'x=$(cat g); ls & wait -n {-p,"$x"}',
    'x=$(cat g); compgen {-W,"$x"}',
    'x=$(cat g); let y=[w-z]',
    'xz=$(cat g); let y=x[w-z]',
    'ax=$(cat g); let b=a[x]',
    'x=$(cat g); test [-]v "$x"',
    'x=$(cat g); test $e[-]v "$x"',
    'x=$(cat g); o=-; test "$o"? "$x"',
    'x=$(cat g); o=-; test "$o"v* "$x"',
    'x=$(cat g); printf -? "$x" 1',
    'x=$(cat g); ls & wait -n -[p] "$x"',
    'x=$(cat g); compgen -[W] "$x"',
    // What an element or a name already held is part of its new value.
    'x1=$(cat g); a=(x [0]+=1); echo $((a[0]))',
    'x=$(cat g); x=${x:-1}; echo $((x))',
    'x=1; y=$(cat g); x=${x:-y}; echo $((x))',
    'x=1; x=${x}y; echo $((x))',
    'y=$(cat g); x=1; export x="$x"\\+y; echo $((x))',
    'HOME=$(cat g); n=${q:-~}; echo $((n))',
    'HOME=$(cat g); x=${x:-~}; echo $((x))',
    'read -r COMP_LINE < g; echo $((COMP_LINE))',
    // Of a binary file grep prints words.
    'file=$(cat g); for i in $(grep -n a z | cut -d: -f1); do echo $((i)); done',
    'z=$(cat g); for i in $(grep -n a z | cut -d: -f1); do echo $((i)); done',
    // An option, a name or a value that the words give only once bash has split or joined them.
    'log() { printf "$@"; }; log -v x "$(cat g)"; echo $((x))',
    'o=\'-v x \'; printf $o%s "$(cat g)"; echo $((x))',
    'o="v"; printf "-$o"x "$(cat g)"; echo $((x))',
    'printf $q $q-v x "$(cat g)"; echo $((x))',
    'o="-v $(cat g) 1"; printf $o',
    'export "x="$(sed \'s/^/1 z=/\' g); echo $((z))',
    'y="1 z=$(cat g)"; command export x=$y; echo $((z))',
    'set -- 1 z="$(cat g)"; export "x=$@"; echo $((z))',
    "A=1 export x=$(sed 's/^/1 z=/' g); echo $((z))",
    'read -r "x"\\y < g; echo $((xy))',
    'printf -v "x"\\y %s "$(cat g)"; echo $((xy))',
    'mapfile -t "x"\\y < g; echo $((xy))',
    'c=read; builtin -- $c x < g; echo $((x))',
    'f() { builtin command "$@"; }; f let "$(cat g)"',
    'builtin -- ${q}let "$(cat g)"',
    'dev=$(cat g); declare x=1<(:); echo $((x))',
    'SECONDS=("$(cat g)")',
    'declare SECONDS; SECONDS=$(cat g)',
    'BASHPID[0]=$(cat g)',
    'LINENO[0]=$(cat g)',
    'set -- -v "$(cat g)"; test "${x:-${y}$@}"',
    'dev=$(cat g); export x="1"<(:); echo $((x))',
    'dev=$(cat g); for i in "1"<(:); do echo $((i)); done',
    'dev=$(cat g); a=(1<(:)); echo $((a[0]))',
    'dev=$(cat g); let y=1<(:)',
    'x=$(cat g); o=-; touch -- -v; test \'\'"$o"v* "$x"',
    'x=$(cat g); o=-; touch -- -v; printf \'\'"$o"v* "$x" 1',
    'set -- -v x ""; printf "$@"%s "$(cat g)"; echo $((x))',
    'y="1 z=$(cat g)"; builtin declare x=$y; echo $((z))',
    'export "x"=$(sed \'s/^/1 z=/\' g); echo $((z))',
    'printf "-"\\v x %s "$(cat g)"; echo $((x))',
    'SECONDS[0]=$(cat g)',
    'dev=$(cat g); declare -i x="1"<(:)',
    'touch -- -v; o=\'?v\'; printf $o x "$(cat g)"; echo $((x))',
    'y="1 z=$(cat g)"; command -- export x=$y; echo $((z))',
    'c=read; builtin builtin $c x < g; echo $((x))',
    "y=$(cat g); o='?v x y'; printf $o; echo $((x))",
    "y=$(cat g); o=' -v x y'; printf $o; echo $((x))",
    'y="1 z=$(cat g)"; export "x="$y`: # it\'s\n`; echo $((z))',
    "q=$(cat g); y='1 z=q'; command export x=$y; echo $((z))",
    'q=$(cat g); y=1:z=q; IFS=:; export "x="$y; echo $((z))',
    'x=$(cat g); y=a:-a:-v; IFS=:; test $y "$x"',
    'x=$(cat g); y=-n:-p; IFS=:; ls & wait $y "$x"',
    'x=$(cat g); o=-; test "$o"[v] "$x"',
    'x=$(cat g); o=-; test "$o"v*"" "$x"',
    'touch x1; read x* < g; echo $((x1))',
    'touch x; printf -v x* %s "$(cat g)"; echo $((x))',
    'touch x; mapfile -t x* < g; echo $((x))',
    'x=$(cat g); touch y; declare -i y*; y=x',
    'x=$(cat g); touch -- -i; declare -? y; y=x',
    'printf -v y -v x %s "$(cat g)"; echo $((x))',
    'printf -vy -vx %s "$(cat g)"; echo $((x))',
    'a=$(cat g); getopts -- a x -a; echo $((x))',
    'b=$(cat g); set -- -b; while getopts -- ab x; do echo $((x)); done',
    'b=$(cat g); set -- -b; getopts $e ab x; echo $((x))',
    'e=--; b=$(cat g); set -- -b; getopts "$e" ab x; echo $((x))',
    'printf -v y $o x "$(cat g)"; echo $((x))',
  ])('does not call the script fully read by way of what bash makes of its words: %j', async command => {
    expect(await notFullyRead(command)).toBe(true);
  });

  // Each row holds a rule that refuses a value: without the rule the script reads as fully read.
  it.each([
    'x=$(cat g); A=1 let y=x',
    'x=$(cat g); _a=1 let y=x',
    'x=$(cat g); a[1]=2 let y=x',
    'x=$(cat g); builtin -- let y=x',
    'x=$(cat g); coproc let y=x',
    'x=$(cat g); builtin [ -v "$x" ]',
    'x=$(cat g); let y=1 z=x',
    'builtin . ./g; echo $((y))',
    'n=$(grep b g); echo $((n))',
    'n=$(wc -l < f | cat g g); echo $((n))',
    'x=$(cat g); n=$(wc -l < j | tr 0-9 x); echo $((n))',
    'x=$(cat g); n=$(echo x+1); echo $((n))',
    'x=$(cat g); n=$(echo 1+x); echo $((n))',
    'x=$(cat g); for i in $(wc x -l); do echo $((i)); done',
    'x=$(cat g); n=$(false || echo x,true); echo $((n))',
    'x=$(cat g); q=x; n=${q:-1}; echo $((n))',
    'x=$(cat g); : ${y=x}; echo $((y))',
    'x=$(cat g); a=(1 2); q=${a[5]:-x}; echo $((q))',
    'x=$(cat g); n=1; y=${n:+x}; echo $((y))',
    'x=$(cat g); n=1; y=${n/1/x-1}; echo $((y))',
    'x=$(cat g); n=1; y=${n/1/x%5}; echo $((y))',
    'set -- "$(cat g)"; echo ${a[$@]}',
    'x=$(cat g); echo $((x==1))',
    '_x=$(cat g); echo $((_x))',
    "x=$(cat g); let 'y=a[${a[x]}]'",
    'Y1=$(cat g); n=$(echo 1); v=Y$n; echo $((v))',
    'x=$(cat g); for i in *; do echo $((i)); done',
    'x=$(cat g); for i in ?; do echo $((i)); done',
    'HOME=$(cat g); for i in ~; do echo $((i)); done',
    'HOME=$(cat g); y=~; echo $((y))',
    'y1=$(cat g); for i in y{1..3}; do echo $((i)); done',
    'x=$(cat g); for i in {1..3}+x; do echo $((i)); done',
    'x=$(cat g); set -- $x; for i; do echo $((i)); done',
    'y0=$(cat g); v=y$SECONDS; echo $((v))',
    'y1=$(cat g); v=y$LINENO; echo $((v))',
    'y501=$(cat g); v=y$UID; echo $((v))',
    'y501=$(cat g); v=y$EUID; echo $((v))',
    'y0=$(cat g); v=y$PIPESTATUS; echo $((v))',
    ': "$(cat g)"; echo $((_))',
    'x=$(cat g); x() { echo $((FUNCNAME)); }; x',
    'declare DIRSTACK="($(cat f))"',
    'echo $((HOSTNAME))',
    'echo $((SHELLOPTS))',
    'echo $((HOSTTYPE))',
    'echo $((OSTYPE))',
    'echo $((MACHTYPE))',
    'x=$(cat g); [[ (-v $x) ]]',
    'x=$(cat g); [[ a||-v $x ]]',
    'x=$(cat g); [[ a&&-v $x ]]',
    'x=$(cat g); a=(1); y=\'a[x]\'; unset "$y"',
    'ab=(1); unset "a`cat g`"',
    "y='*'; unset $y",
    "x=$(cat g); a=(1); unset -v 'a[x]'",
    'unset a???????',
    "y='-v a[1]'; [ $y ]",
    "y='-v a?'; [ $y ]",
    "x=$(cat g); y='-v a[x]'; [ $y ]",
    'x=$(cat g); a=(-v "$x"); test "${a[@]}"',
    'x=$(cat g); test {-v,"$x"}',
    'x=$(cat g); test -* "$x"',
    'x=$(cat g); test ?v "$x"',
    'x=$(cat g); test *v "$x"',
    'x=$(cat g); test [-]* "$x"',
    'x=$(cat g); let y=?',
    "x=$(cat g); y='-n -p a[x]'; wait $y",
    'x=$(cat g); o=-; printf "${o}v" "$x" 1',
    'x=$(cat g); o=-v; printf "${o}a[x]" 1',
    'x=$(cat g); o=v; printf "-$o" "$x" 1',
    "compgen -W '`k1`'",
    'y=\'$(k1)\'; compgen -W "$y" -- a',
    'y="($(cat f))"; typeset -a a="$y"',
    'y="($(cat f))"; readonly -a a="$y"',
    'y="($(cat f))"; f() { local -a a="$y"; }; f',
    'y="($(cat f))"; declare -A a="$y"',
    'y="($(cat f))"; readarray a < j; declare "a=$y"',
    'declare -u X; X=abc; ABC=$(cat g); echo $((X))',
    'declare -u _x; _x=abc; ABC=$(cat g); echo $((_x))',
    'x=$(cat g); declare -`echo i` y; y=$x',
    'read -`echo ax` < g; echo $((x))',
    'x=1; printf -{v..v}x %s "$(cat g)"; echo $((x))',
    "x=$(cat g); PS4='$[x]'; set -x; :",
    "PS4='`'; PS4+='k1`'; set -x; :",
    "PS4='$'; PS4+='(k1)'; set -x; :",
    "PS4='\\044(k1)'; set -x; :",
    "PS4='\\'; PS4+='044(k1)'; set -x; :",
    'x=$(cat g); echo {a[x]}<g',
    'x=$(cat g); y=\'$x\'; q=(1); compgen -W "$y" a',
    'o=-C; compgen "$o" k1',
    'a0=$(cat g); touch a0+=1; let a[0]+=1',
    'a0=$(cat g); touch a0==1; let a[0]==1',
    'xa=$(cat g); touch a0=xa; let a[0]=x[a]',
    "xa=$(cat g); touch 'xa,a0=1'; let x[a],a[0]=1",
    "ax=$(cat g); touch 'ax,y]=1'; let a[x],y]=1",
    'x=$(cat f); touch -- -W; compgen -[W] a"$x"',
    'x=$(cat f); touch -- -W; compgen -* a"$x"',
    'x=$(cat f); touch -- -W; compgen -? a"$x"',
    'x=$(cat g); touch -- -p; ls & wait -n -* "$x"',
    'x=$(cat g); touch -- -p; ls & wait -n -? "$x"',
    "Binary=$(cat g); printf 'a\\0b\\n' > z; for i in $(grep -n a z | cut -d: -f1); do echo $((i)); done",
    "matches=$(cat g); printf 'a\\0b\\n' > z; for i in $(grep -n a z | cut -d: -f1); do echo $((i)); done",
    'x=$(cat g); a=([x]+=1)',
    'y="($(cat f))"; declare "PIPESTATUS=$y"',
    'y="($(cat f))"; [[ a =~ a ]]; declare "BASH_REMATCH=$y"',
    'y="($(cat f))"; coproc cat; declare "COPROC=$y"',
    'dev=$(cat g); a=(1>(:)); echo $((a[0]))',
    'dev=$(cat g); declare x=1>(:); echo $((x))',
    'dev=$(cat g); let y=1>(:)',
    'x=$(cat g); o=v; touch -- -v; test *-"$o" "$x"',
    'd=-; o=\']\'; printf "${d}va[$(cat g)$o" x',
    "x=$(cat g); builtin eval 'echo $((x))'",
    'IFS= read -r x < g; echo $((x))',
  ])('does not call a script fully read that evaluates a value the scan cannot prove: %j', async command => {
    expect(await notFullyRead(command)).toBe(true);
  });

  it.each([
    'p=abc; for i in $p; do echo $((i)); done',
    "p='*.ts'; for i in $p; do echo $i; done",
    'read -ra x <<< "$v"; echo "${x[0]}"',
    'read -p"ax" -t5 y; x=1; echo $((x))',
    'x=1; >/dev/null let x',
    'x=1; 2>/dev/null test -v x',
    'echo ${!#}',
    "a=(\n# it's one\n[1]=a\n)",
    'a=(\n# see [docs here\na b)',
    'echo `ls # its\n`',
    "echo `ls # it's\n`",
    'x=$(cat f); echo a #$((x))',
    'x=$(cat f); echo \\\\ #$((x))',
    'IFS=,; for i in $(seq 1 3); do echo $((i)); done',
    'IFS=,; a=(b c); echo "${a[*]}"',
    'a=(1 2); v="${a[*]}"; echo $((v))',
    'a=(a b); for i in "${!a[@]}"; do echo "${a[$i]}"; done',
    'N=5; for i in $(seq 1 $N); do echo $((i)); done',
    'port=${PORT:=3000}; echo $((port+1))',
    'port=${PORT=3000}; echo $((port+1))',
    "PS4='+ ${BASH_SOURCE}:${LINENO} '; set -x; ls",
    'declare -x y; y=$x',
    'declare -u x; x=abc; echo $x',
    'declare -u x; x=1; echo $((x))',
    'a[0]=1; declare a=2',
    'export V="$(cat f)"',
    'declare -A m; export V=$(cat VERSION); ls',
    'echo "declare -a x"; export V=$(cat VERSION); ls',
    'n=$(ls | wc -l); echo "hash it"; [ $n -gt 0 ]',
    'echo {a[0]}>q',
    'compgen -W "a b c" -- "$cur"',
    'compgen -f -- "$cur"',
    'for constructor in 1 2; do echo $((constructor)); done; echo $((__proto__)) $((toString))',
    'ls && valueOf=1; echo $((valueOf))',
    'x=1; let "total=$base"x',
    'printf \'{"a":1,"b":2}\\n\'',
    'let a[0]=1',
    '[ "$dir"/*.txt = x ]',
    'echo $((~5 + 1))',
    'COMPLETED=0; for i in 1 2; do COMPLETED=$((COMPLETED+1)); done; echo $COMPLETED',
    'EPOCHS=10; [ $EPOCHS -gt 1 ] && echo y',
    'COMPOSE=docker-compose.yml; [ -f $COMPOSE ] && echo y',
    'export COMPOSE_PROJECT_NAME="$(basename "$PWD")"; docker compose up -d',
    'join_by() { local IFS="$1"; shift; echo "$*"; }; join_by , a b',
    'export TERM=${TERM:-xterm}; pnpm test',
    'PORT=${PORT:-3000}; [ $PORT -gt 1024 ] && echo ok',
    'DEBUG=${DEBUG:-0}; if [ $DEBUG -eq 1 ]; then ls; fi',
    'x=5; x="$x"; echo $((x))',
    'x=5; x+=$x; echo $((x))',
    'x=1; x=$x; x=$y; echo $((x))',
    'a=(1 2 3); unset "a[${#a[@]}-1]"',
    'BASHRC=x; [ -f $BASHRC ] && echo y',
    'x=$(cat f); printf "$x"',
    "[ -f ''*.ts ] && echo y",
    'COPROCS=2; echo $((COPROCS+1))',
    'x=5; x=${x}; echo $((x))',
    'R=${R-3}; echo $((R))',
    'R=${R:=3}; echo $((R))',
    '[ -e src/*.ts ] && echo y',
    'test -e "$dir"*.ts && echo y',
    '[ -e "$dir"*.ts ] && echo y',
    'test -e "$dir"_*.log && echo y',
    '[ -f *.ts ] && echo y',
    'printf "$1\\n"',
    'printf "%s\\n" "$@"',
    'printf "${RED}error${NC}"',
    'printf "$n items"',
    'export FOO=$(cat j)',
    'f() { local a=$1 b=$2; }; f 1 2',
    'export "FOO=$(cat j)"',
    'SECONDS=0; ls; echo $((SECONDS/60))',
    'diff <(ls) <(ls)',
    'while read -r l; do echo "$l"; done < <(ls)',
    'mapfile -t a < <(ls)',
    'export x=5>/dev/null; echo $((x))',
    'IFS=,; n=5; [ $n -gt 3 ] && echo y',
    'p=/usr; export "A="$p',
    'printf "$1: %s\\n" "$2"',
    'fmt=\'%s\\n\'; printf "$fmt" x',
    'read -rp \'Sure?\' x; echo "$x"',
    'while getopts "ab:" o; do echo "$o"; done',
    'letters=ab:; while getopts "$letters" o; do echo "$o"; done',
    'while getopts ":h?" o; do echo "$o"; done',
    'declare -a files=(*.ts); echo "${files[0]}"',
    'export FILES=*.ts',
    'printf -v out %s hi; echo "$out"',
  ])('still reads a command whose words hold only known values: %j', async command => {
    expect(await notFullyRead(command)).toBe(false);
  });

  it('answers for a long script of nested or repeated values without a long wait', async () => {
    const repeated = (text: string): string => text.repeat(Math.floor(16000 / text.length));
    const chain = (links: number, end: string): string =>
      `${end}; ${Array.from({ length: links }, (_, index) => `v${index}=v${index + 1}+v${index + 1}`).join('; ')}`;
    for (const script of [
      `${chain(200, 'v200=1')}; echo $((v0))`,
      // Within the nesting limit, so only the limit on values read ends it.
      `${chain(20, 'v20=1')}; echo $((v0))`,
      `x=1; ${repeated('echo $((x)); ')}`,
      `echo ${'$(('.repeat(2000)}1${'))'.repeat(2000)}`,
      `echo $((${'('.repeat(8000)}1${')'.repeat(8000)}))`,
      // Many sets of a name, each of which has to be placed before each use.
      `ls || ${'{ '.repeat(30)}${'x=1; '.repeat(300)}${'}; '.repeat(30)}${'echo $((x)); '.repeat(200)}`,
      `((${'x++,'.repeat(1000)}x++)); ${'echo $((x)); '.repeat(200)}`,
    ]) {
      // Past its own deadline a scan answers null, which also counts as not fully read.
      const started = Date.now();
      expect(await notFullyRead(script)).toBe(true);
      expect(Date.now() - started).toBeLessThan(10_000);
    }
  }, 90_000);

  it('still reads a script that sets and tests a counter many times', async () => {
    expect(await notFullyRead(`i=0; ${'i=$((i+1)); [ $i -gt 3 ] && echo $i; '.repeat(40)}`)).toBe(false);
  });
});
