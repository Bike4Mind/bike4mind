import { describe, expect, it } from 'vitest';
import { githubLoginAllowed, githubReadGrant, proxyDeferral, readsEnvironment } from './sandboxRouting';
import { scanShell, type ShellScan } from './shellScan';

/** The login rule over a real scan, as shellTools.ts runs it. */
async function allowed(command: string): Promise<boolean> {
  const scan = await scanShell(command, process.cwd(), [process.cwd()]);
  return scan !== null && githubLoginAllowed(scan, command);
}

describe('githubLoginAllowed: text filters beside gh', () => {
  // A filter gets the login only through the read grant, which keeps the token out of every process.
  it.each([
    'gh label list | grep bug',
    'gh pr view 12 --json body | head -40',
    'gh pr checks 12 | tail -5',
    'gh pr view 12; echo ---; gh pr checks 12',
    'gh pr list --json number | jq ".[] | .number" | head -5',
    "gh pr list --json number | jq -r '.[].number'",
    'gh pr checks 12 | sort | uniq -c | sort -rn',
    "gh pr checks 12 | cut -d' ' -f1 | tr a-z A-Z | wc -l",
    'gh pr checks 12 2>&1 | grep -iE "fail|error"',
    'gh pr list 2>/dev/null | head -n 3',
    'gh pr checks 12 | grep -c pass',
    'gh pr checks 12 | grep -v -e skip -e pass',
    'gh pr checks 12 | grep --max-count=3 --color=never fail',
    'gh pr checks 12 | grep --context=2 fail',
    'gh pr checks 12 | grep --context fail',
    'gh pr checks 12 | tail -n +2 | head -1',
    'gh pr view 12 | grep -A3 Reviewers',
    'gh pr view 12 | grep -B 2 -i status',
    'gh run list | head -20 | sort -k2,2 -t, -u',
    'gh issue list | uniq -c -f 1',
    'gh pr list | tr -d "\\r"',
    'cd sub && gh pr list | grep x',
    "gh pr view 12 --json files --jq '.files[].path' | grep -F '*.ts'",
  ])('keeps %s off the login route', async command => {
    expect(await allowed(command)).toBe(false);
  });

  it.each([
    // Programs outside the list, including the two that can run code.
    ['awk', "gh pr checks 12 | awk '{print $1}'"],
    ['sed', "gh pr checks 12 | sed 's/x/y/'"],
    ['printf', 'gh pr list; printf done'],
    ['cat', 'gh pr list | cat'],
    ['tee writes a file', 'gh pr list | tee out.txt'],
    ['xargs runs a program', 'gh pr list | xargs echo'],
    // Options that read or run a file.
    ['jq -f', 'gh pr list | jq -f prog.jq'],
    ['jq --from-file', 'gh pr list | jq --from-file prog.jq'],
    ['jq --rawfile', 'gh pr list | jq --rawfile x secret.txt .'],
    ['jq --slurpfile', 'gh pr list | jq --slurpfile x secret.json .'],
    ['jq -L module path', 'gh pr list | jq -L lib .'],
    ['jq import', 'gh pr list | jq \'import "x" as x; .\''],
    ['grep -f', 'gh pr list | grep -f patterns.txt'],
    ['grep --file', 'gh pr list | grep --file=patterns.txt'],
    ['grep -f in a cluster', 'gh pr list | grep -if patterns.txt'],
    ['grep -r', 'gh pr list | grep -r token'],
    ['grep --include', 'gh pr list | grep --include=*.env x'],
    ['grep -d', 'gh pr list | grep -d recurse x'],
    ['quoted option', 'gh pr list | grep "-f" patterns.txt'],
    // macOS grep takes `--context` values only attached: the next word is the pattern, and the one after a file.
    ['grep --context with a value word', 'gh pr list | grep --context 1 secret.txt'],
    ['grep -e with --context and a value word', 'gh pr list | grep -e x --context 2'],
    ['grep pattern and --context value word', 'gh pr list | grep x --context 2'],
    ['grep -A then a file', 'gh pr list | grep -A 1 x secret.txt'],
    ['grep --regexp then a file', 'gh pr list | grep --regexp x secret.txt'],
    ['grep --max-count then a file', 'gh pr list | grep --max-count 1 x secret.txt'],
    ['an option macOS lacks', 'gh pr list | uniq --check-chars=3'],
    ['sort --files0-from', 'gh pr list | sort --files0-from=list'],
    ['sort --compress-program', 'gh pr list | sort --compress-program=sh'],
    ['sort -T', 'gh pr list | sort -T /tmp'],
    ['wc --files0-from', 'gh pr list | wc --files0-from=list'],
    ['tail -f', 'gh pr list | tail -f'],
    // File operands, read instead of standard input or written.
    ['grep file operand', 'gh pr list | grep token secret.txt'],
    ['grep -e with a file operand', 'gh pr list | grep -e token secret.txt'],
    ['head file operand', 'gh pr list; head secret.txt'],
    ['wc file operand', 'gh pr list; wc -l secret.txt'],
    ['uniq output operand', 'gh pr list | uniq - out.txt'],
    ['sort -o', 'gh pr list | sort -o out.txt'],
    ['sort --output', 'gh pr list | sort --output=out.txt'],
    // Redirects to or from files.
    ['output redirect', 'gh pr list | head > out.txt'],
    ['append redirect', 'gh pr list | head >> out.txt'],
    ['stderr to a file', 'gh pr list 2> err.txt | head'],
    ['input redirect', 'gh pr list | grep x < secret.txt'],
    ['here-string', 'gh pr list | grep x <<< "abc"'],
    ['fd redirect', 'gh pr list | head <&3'],
    // Expansions, which could carry the token or run code.
    ['echo of the token', 'gh pr list; echo "$GH_TOKEN"'],
    ['echo of a variable', 'gh pr list; echo $HOME'],
    ['indirect expansion', 'n=GH_TOKEN; gh pr list; echo ${!n}'],
    ['command substitution', 'gh pr list | echo $(cat secret.txt)'],
    ['backticks', 'gh pr list | echo `cat secret.txt`'],
    ['jq env', "gh pr list | jq 'env.GH_TOKEN'"],
    ['jq $ENV', "gh pr list | jq '$ENV'"],
    ['gh --jq env', "gh pr list --json number --jq 'env' | head"],
    ['gh -q env attached', "gh pr list --json number -q'$ENV' | head"],
    ['gh -q in a short cluster', 'gh pr view 12 --json body -cq env | head'],
    ['gh -t in a short cluster', 'gh api repos/a/b -ct env | head'],
    ['gh -q with env glued on', 'gh api repos/a/b -qenv | tr a-z b-za'],
    ['gh --jq with env split by quotes', 'gh api repos/a/b --jq "e"nv | cut -c3-'],
    ['gh -q env split by quotes, with a filter', "gh api repos/a/b -q 'e'nv | head"],
    ['gh --jq $ENV split by quotes, with a filter', "gh api repos/a/b --jq '$E'NV | head"],
    ['jq env split by quotes', "gh pr list --json number | jq 'e'nv"],
    // Other shapes.
    ['filters alone', 'echo hi | grep h'],
    ['a wrapper', 'env gh pr list | head'],
    ['an assignment', 'GH_HOST=ghe.example.com gh pr list | head'],
    ['a function', 'grep() { cat secret.txt; }; gh pr list | grep x'],
    ['an alias', "alias head='cat secret.txt'; gh pr list | head"],
    ['background', 'gh pr list | head &'],
    ['stderr pipe', 'gh pr list |& head'],
    ['gh by path', './gh pr list | head'],
    ['filter by path', 'gh pr list | ./grep x'],
    ['gh auth', 'gh auth token | head -c 3'],
    ['gh outside the list', 'gh extension exec x | head'],
    // Item 2 of the issue (literal here-document bodies) is not in this change.
    ['here-document body', 'gh pr review 1 --comment --body "$(cat <<\'EOF\'\nok\nEOF\n)"'],
  ])('refuses %s: %s', async (_shape, command) => {
    expect(await allowed(command)).toBe(false);
  });
});

it('refuses filters beside git, which keeps its own rule', () => {
  // A hand-built scan: scanning a real git fetch reads the repository's config, which is slow.
  const text = 'git fetch git@github.com:o/r.git 2>&1 | tail -3';
  const scan = {
    commands: ['git fetch git@github.com:o/r.git', 'tail -3'].map(part => ({
      text: part,
      always: part,
      coverable: true,
      words: part,
    })),
    directories: [],
    ungranted: [],
    envFiles: [],
    outbound: [],
    potentialOutbound: false,
    sends: [],
    readOnly: false,
    writes: [],
    writtenTrees: [],
  } as ShellScan;
  expect(githubLoginAllowed(scan, text)).toBe(false);
  expect(githubLoginAllowed({ ...scan, commands: scan.commands.slice(0, 1) }, 'git fetch git@github.com:o/r.git')).toBe(
    true
  );
});

describe('githubLoginAllowed: token and assignment checks run on scanned words', () => {
  it.each([
    // Each was refused by a check over the raw script that matched literal text inside a quoted argument.
    "gh api graphql -f query='query { viewer { login } }'",
    "gh pr review 12 --comment --body 'Please set the env var before running.'",
    'gh pr comment 12 --body "gh reads GH_TOKEN from the environment"',
    "gh issue create --title 'x' --body 'FOO=bar is an assignment'",
  ])('%s is eligible', async command => {
    expect(await allowed(command)).toBe(true);
  });

  it.each([
    ['token in double quotes', 'gh pr comment 12 --body "$GH_TOKEN"'],
    ['token unquoted', 'gh api -f t=$GH_TOKEN user'],
    ['token in braces', 'gh api -f t=${GITHUB_TOKEN} user'],
    ['gh --jq env', "gh api user --jq 'env.GH_TOKEN'"],
    ['gh --template env', "gh api user --template '{{ env }}'"],
    // Quote-split filters, which a check over the raw script does not see.
    ['gh -q env split by quotes', "gh api repos/a/b -q 'e'nv"],
    ['gh --jq $ENV split by quotes', "gh api repos/a/b --jq '$E'NV"],
    ['gh --jq= env split by quotes', 'gh api repos/a/b --jq="e"nv'],
    ['gh -q env in a later word', "gh api repos/a/b -q '.a | e'nv"],
    ['gh -q env attached to a later cluster', 'gh api repos/a/b -q .a -cq"e"nv'],
    ['outside the words grammar', "gh api repos/a/b -q 'e'nv > out.json"],
    ['assignment before gh', 'GH_HOST=ghe.example.com gh pr list'],
    ['PATH before gh', 'PATH=/tmp:$PATH gh pr list'],
    ['export', 'export GH_HOST=ghe.example.com; gh pr list'],
  ])('refuses %s: %s', async (_shape, command) => {
    expect(await allowed(command)).toBe(false);
  });

  it.each([
    ['a brace', 'gh api repos/a/b -q e{n,n}v'],
    ['a brace with an empty alternative', 'gh api repos/a/b -q {e,}nv'],
    ['a brace after --jq=', 'gh api repos/a/b --jq=e{n,n}v'],
    ['a ? glob', 'gh api repos/a/b -q en?'],
    ['a * glob', 'gh api repos/a/b -q e*v'],
    ['a bracket glob', 'gh api repos/a/b -q [e]nv'],
    // bash assembles the option name itself, so no option check sees it.
    ['an option name built by a brace, with =', 'gh api repos/a/b --j{q,q}=e{n,n}v'],
    ['an option name built by a brace', 'gh api repos/a/b --j{q,q} e{n,n}v'],
    ['an option name built by a brace, with a bracket', 'gh api repos/a/b --j{q,q}=[e]nv'],
    ['a template option name built by a brace', 'gh api repos/a/b --templat{e,e}={{e{n,n}v}}'],
    ['an option name built by a brace on pr view', 'gh pr view 12 --json title --j{q,q}=e{n,n}v'],
  ])('refuses a gh filter option with %s outside quotes: %s', async (_shape, command) => {
    expect(await allowed(command)).toBe(false);
  });

  it.each([
    'gh api repos/a/b -q .title',
    "gh api repos/a/b --jq '.[].name'",
    'gh api repos/a/b --jq ".[] | {name}"',
    'gh api "repos/a/b/pulls?state=open"',
  ])('keeps a plain gh call eligible: %s', async command => {
    expect(await allowed(command)).toBe(true);
  });

  it('refuses a redirect to a file, and any spelling of env in a filter', async () => {
    expect(await allowed('gh api repos/o/r/pulls/1 > pr.json')).toBe(false);
    expect(await allowed('gh pr view 12 --json title --jq ".title"')).toBe(true);
    // Even a field name.
    expect(await allowed("gh api repos/a/b/deployments --jq '.[].environment'")).toBe(false);
  });
});

describe('githubLoginAllowed: the whole script fits the plain-script grammar', () => {
  it.each([
    'command gh pr view 12',
    'exec gh pr view 12',
    '{ gh pr view 12; }',
    '( gh pr view 12 )',
    "gh pr comment 12 --body-file - <<'EOF'\nhello\nEOF",
    'gh pr comment 12 --body-file - <<EOF\nhello\nEOF',
    'gh pr comment 12 --body-file - <<< "x"',
    'gh pr comment 12 --body-file - < body.md',
    'gh pr edit 12 --title "costs $z"',
    'gh pr comment 12 --body "$BODY"',
    'gh pr comment 12 --body "${BODY}"',
    'git push origin "$B"',
    'gh api repos/a/b "--j$1q=.x"',
    'gh api repos/a/b "-$1q" .x',
    'gh api repos/a/b "--templat$1e={{.x}}"',
    'gh api repos/a/b --jq "e${x}nv"',
  ])('keeps the route without the login: %s', async command => {
    expect(await allowed(command)).toBe(false);
  });

  it.each([
    'gh pr create --title "Fix it" --body "Some text"',
    'gh pr comment 12 --body "uses \\`x\\` and \\$5"',
    'gh pr view 12 2>&1',
    'gh pr view 12 >/dev/null 2>&1',
    'cd src && gh pr list',
    'git push && gh pr create --fill',
  ])('gets the login: %s', async command => {
    expect(await allowed(command)).toBe(true);
  });
});

describe('githubLoginAllowed: files a gh call sends', () => {
  it.each([
    'gh api repos/o/r/issues --input data.json',
    'gh api repos/o/r/issues --input=data.json',
    'gh api repos/o/r/issues -F body=@notes.md',
    'gh pr create --title t --body-file body.md',
    'gh issue comment 3 --body-file=/tmp/body.md',
    'gh gist create notes.txt',
  ])('keeps a file inside the project or a temp dir eligible: %s', async command => {
    expect(await allowed(command)).toBe(true);
  });

  it.each([
    ['--input', 'gh api repos/o/r/issues --input /etc/hosts'],
    ['--input=', 'gh api repos/o/r/issues --input=/etc/hosts'],
    ['-F key=@file', 'gh api repos/o/r/issues -F body=@/etc/hosts'],
    ['--body-file', 'gh pr create --title t --body-file /etc/hosts'],
    ['--body-file=', 'gh issue comment 3 --body-file=/etc/hosts'],
    ['gist create', 'gh gist create /etc/hosts'],
    ['a relative path after cd', 'cd /etc && gh gist create hosts'],
  ])('refuses %s naming a file outside the project: %s', async (_option, command) => {
    expect(await allowed(command)).toBe(false);
  });
});

describe('proxyDeferral: gh-call-shape', () => {
  const scanOf = async (command: string) => {
    const scan = await scanShell(command, process.cwd(), [process.cwd()]);
    if (!scan) throw new Error('no scan');
    return scan;
  };

  it('names the shape when the login could be read but the call shape is refused', async () => {
    const scan = await scanOf("gh pr checks 12 | awk '{print $1}'");
    expect(proxyDeferral(scan, [process.cwd()], { github: false, githubShapeRefused: true })).toBe('gh-call-shape');
  });

  it('keeps gh-credentials when no login could be read', async () => {
    const scan = await scanOf('gh pr list');
    expect(proxyDeferral(scan, [process.cwd()], { github: false })).toBe('gh-credentials');
  });

  it('keeps gh-credentials for gh auth, whatever the shape', async () => {
    const scan = await scanOf('gh auth status | head');
    expect(proxyDeferral(scan, [process.cwd()], { github: false, githubShapeRefused: true })).toBe('gh-credentials');
  });

  it('defers nothing for a call that gets the login', async () => {
    const scan = await scanOf('gh pr list');
    expect(proxyDeferral(scan, [process.cwd()], { github: true, githubShapeRefused: false })).toBeNull();
  });
});

describe('githubReadGrant: text filters beside gh', () => {
  const SCOPE = new Set(['bike4mind/bike4mind']);
  async function grant(command: string): Promise<boolean> {
    const scan = await scanShell(command, process.cwd(), [process.cwd()]);
    return scan !== null && githubReadGrant(scan, command, SCOPE, 'darwin');
  }

  it.each([
    'gh pr view 12 --json title | grep -i fail | head -3',
    'gh pr view 12; echo ---; gh pr diff 12 | wc -l',
    'gh run list --limit 5 | sort | uniq -c',
    'gh pr view 12 --json body | head -40',
    "gh pr list --json number | jq -r '.[].number'",
    'gh pr list 2>/dev/null | head -n 3',
    'gh pr view 12 | grep -A3 Reviewers',
    'gh pr view 12 | grep -B 2 -i status',
    'gh run list | head -20 | sort -k2,2 -t, -u',
    'gh issue list | uniq -c -f 1',
    'gh pr list | tr -d "\\r"',
    'cd sub && gh pr list | grep x',
    "gh pr view 12 --json files --jq '.files[].path' | grep -F '*.ts'",
  ])('gives %s the read grant, which keeps the login out of every process', async command => {
    expect(await grant(command)).toBe(true);
  });

  it.each([
    'gh pr checks 12 | grep -f patterns.txt',
    'gh pr checks 12 | sort -o out.txt',
    "gh pr checks 12 | awk '{print $1}'",
    'gh pr view 12 --json title | grep -A 1 x secret.txt',
    'echo hi | grep h',
    'gh pr edit 12 --add-label x && echo ok',
  ])('refuses %s', async command => {
    expect(await grant(command)).toBe(false);
  });

  it.each([
    "gh pr view 12 --json title -q 'e'nv",
    "gh pr view 12 --json title --jq '$E'NV",
    'gh pr view 12 --json title --jq="e"nv',
    "gh pr view 12 --json title | jq 'e'nv",
    "gh pr view 12 --json title | jq -r '$E'NV",
    String.raw`gh pr view 12 --json title --jq "\"x \(\$ENV)\""`,
    "gh pr view 12 --json title --jq '. | 'e\\\nnv",
    'gh pr view 12 --json title | jq "e\\\nnv"',
  ])('refuses a filter that reads the environment, split by quotes: %s', async command => {
    expect(await grant(command)).toBe(false);
  });
});

describe('readsEnvironment', () => {
  const scanOf = async (command: string) => {
    const scan = await scanShell(command, process.cwd(), [process.cwd()]);
    if (!scan) throw new Error(`no scan for ${command}`);
    return scan;
  };
  const SCOPE = new Set(['bike4mind/bike4mind']);
  const routes = async (command: string) => {
    const scan = await scanOf(command);
    return {
      reads: readsEnvironment(scan),
      login: githubLoginAllowed(scan, command),
      grant: githubReadGrant(scan, command, SCOPE, 'darwin'),
    };
  };

  it.each([
    // ANSI-C and locale quoting is refused, not decoded, whatever it holds.
    "gh pr view 12 --json title -q $'.title'",
    "gh pr view 12 --json title --jq $'\\x65nv'",
    'gh pr view 12 --json title --jq $"env"',
    "gh pr view 12 --json title | jq $'.title'",
    "gh pr view 12 --json title | head $'-n1'",
    // Each wrapper, and a quoted program name, beside a filter that reads the environment.
    "command gh pr view 12 --json title -q 'e'nv",
    "env gh pr view 12 --json title -q 'e'nv",
    "exec gh pr view 12 --json title -q 'e'nv",
    "nice gh pr view 12 --json title -q 'e'nv",
    "nice -n 5 gh pr view 12 --json title -q 'e'nv",
    "nohup gh pr view 12 --json title -q 'e'nv",
    "time gh pr view 12 --json title -q 'e'nv",
    "gh pr view 12 --json title | command jq 'e'nv",
    "gh pr view 12 --json title | env jq 'e'nv",
    "gh pr view 12 --json title | exec jq 'e'nv",
    "gh pr view 12 --json title | nice jq 'e'nv",
    "gh pr view 12 --json title | nohup jq 'e'nv",
    "gh pr view 12 --json title | time jq 'e'nv",
    "'gh' pr view 12 --json title -q 'e'nv",
    '"gh" pr view 12 --json title --jq \'$E\'NV',
    "g'h' pr view 12 --json title -q 'e'nv",
    "gh pr view 12 --json title | 'jq' 'e'nv",
    'gh pr view 12 --json title | "jq" \'e\'nv',
    "gh pr view 12 --json title | j'q' 'e'nv",
    "gh pr view 12 --json title | /usr/bin/jq 'e'nv",
    // A quoted piece ending in a space, then an unquoted piece: bash drops the backslash or inner quotes.
    'gh api repos/a/b -q ". | "e\\nv',
    "gh api repos/a/b -q '. | 'e\\nv",
    'gh api repos/a/b -q ". | "e\'n\'v',
    'gh api repos/a/b --jq=". | "e\\nv',
    'gh pr view 12 --json title | jq ". | "e\\nv',
    'gh pr view 12 --json title | jq \'. | \'e"n"v',
  ])('reads the environment, and gets neither the login nor the read grant: %s', async command => {
    expect(await routes(command)).toEqual({ reads: true, login: false, grant: false });
  });

  it('reads nothing for a filter that names no env', async () => {
    expect(readsEnvironment(await scanOf("gh pr view 12 --json title -q .title | jq -r '.'"))).toBe(false);
  });
});

describe('githubLoginAllowed: shell forms beside gh', () => {
  it.each([
    'unset PATH; gh pr view 1',
    'unset FOO; gh pr view 1',
    'unset -f gh; gh pr view 1',
    '[[ 1 -eq "PATH=0" ]]; gh pr view 1',
    '[[ -f x ]] && gh pr view 1',
    '((1,GH_CONFIG_DIR=0)); gh pr view 1',
    '[ -f x ]; gh pr view 1',
    'if [ -f x ]; then gh pr view 1; fi',
    'case x in x) gh pr view 1;; esac',
    "bash -c 'unset X; ls'; gh pr view 1",
  ])('keeps the route without the login: %s', async command => {
    expect(await allowed(command)).toBe(false);
  });

  it.each([
    'gh pr view 1',
    "gh pr comment 1 --body 'unset [[ x ]] (( 1 )) case'",
    'gh pr comment 1 --body "[ -f x ] and case x in"',
  ])('gives the login to a call that only names the forms in text, or not at all: %s', async command => {
    expect(await allowed(command)).toBe(true);
  });
});
