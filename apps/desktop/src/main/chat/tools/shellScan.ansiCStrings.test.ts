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

describe('shell scan: ANSI-C strings inside expansions', () => {
  let project: string;

  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-ansi-c-')));
  });

  afterAll(async () => {
    await rm(project, { recursive: true, force: true });
  });

  const scan = (command: string) => scanShell(command, project, [project]);

  const asks = async (command: string): Promise<boolean> => {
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

  const hex = `y=ab; k0 "\${y#$'\\x24'(k1)}"`;
  const nested = `y=ab; k0 "\${y#\${z:-$'\\x24'(k1)}}"`;

  const refused = [
    hex,
    nested,
    // Octal, control and unknown escapes.
    `y=ab; k0 "\${y#$'\\044'(k1)}"`,
    `y=ab; k0 "\${y#$'\\cA'}"`,
    `y=ab; k0 "\${y#$'\\q$'(k1)}"`,
    `y=ab; k0 "\${y#$'\\q'}"`,
    `y=ab; k0 "\${y#$'\\e'}"`,
    `y=ab; k0 "\${y#$'\\u0024'(k1)}"`,
    // An escaped backslash.
    `y=ab; k0 "\${y#$'\\\\'\\$(k1)}"`,
    // Plain characters off the list.
    `y=ab; k0 "\${y#$'$'(k1)}"`,
    `y=ab; k0 "\${y#<$'('k1)}"`,
    `y=ab; k0 "\${y#$'<'(k1)}"`,
    `y=ab; k0 "\${y#$'>'(k1)}"`,
    `y=ab; k0 "\${y#$'a$'''(k1)}"`,
    `y=ab; k0 "\${y#$'a$b'}"`,
    `y=ab; k0 "\${y#$'='}"`,
    `y=ab; k0 "\${y#$'"'}"`,
    // A plain quoted string that ends in a dollar sign, inside a quoted expansion.
    `y=ab; k0 "\${y#'a$'}"`,
    // An empty string.
    `y=ab; k0 "\${y#$$''(k1)}"`,
    `y=ab; k0 "\${y#<$''(k1)}"`,
    `y=ab; k0 "\${y#>$''(k1)}"`,
    // After an escaped brace, where the expansion goes on.
    `y=ab; k0 "\${y#\\}$'\\x24'(k1)}"`,
    `y=ab; k0 "\${y%\\}$'\\x24'(k1)}"`,
    `y=ab; k0 "\${y#\${z#\\}}$'\\x24'(k1)}"`,
    `y=ab; k0 "\${y#\\}"'"$'\\x24'(k1)}" #'`,
    `y=ab; k0 "\${y#\\\\\\}$'\\x24'(k1)}"`,
    `y=ab; k0 "\${y#\\\\\\\\\\}$'\\x24'(k1)}"`,
    // After a quoted brace, or a quote left open.
    `y=ab; k0 "\${y#\${y:-'}'}$'\\x24'(k1)}"`,
    `y=ab; k0 "\${y#\${y#"}"}$'\\x24'(k1)}"`,
    `y=ab; k0 "\${y/'a}b'$'\\x24'(k1)}"`,
    `y=ab; k0 <<E\n\${y#\${y:-'}}'}$'\\x24'(k1)}\nE`,
    // After an escaped quote and a quoted brace.
    `y=ab; k0 "\${y#\\'x'}'$'\\x24'(k1)}"`,
    `y=ab; k0 "\${y#it\\'s '}'$'\\x24'(k1)}"`,
    `y=ab; k0 "\${y#'a'\\''}'$'\\x24'(k1)}"`,
    // After a function substitution.
    `y=ab; k0 $"\${y=\${y^\${|REPLY=};}}$'\\x24'(k1)}"`,
    `y=ab; k0 "\${y:+\${ k2 #}\n}$'\\x24'(k1)}"`,
    // Where the parse has no expansion node: after `$$`, and in an indented here-doc body.
    `y=ab; k0 "$\${y#$'\\x24'(k1)}"`,
    `y=ab; z="$\${y#$'\\x24'(k1)}"; k0`,
    `y=ab; z=$\${y# #$'\\x24'(k1)}; k0`,
    `y=ab; k0 <<E\n \${y:$'\\x60'k1$'\\x60'}\nE\n`,
    `y=ab; k0 <<E\ntext\n \${y:$'\\x60'k1$'\\x60'}\nE\n`,
    `y=ab; k0 <<-E\n\t\${y:$'\\x24(k1)'}\n\tE\n`,
    `y=ab; k0 <<E\n \${y#$'\\x24'(k1)}\nE\n`,
    // After an expansion that opens another it does not close.
    `y=ab; case ab in "\${y:+$\${#y}\${y#'a'}$'$'(k1)$(k2 '}')"}"}"|x) k0;; esac #' }'`,
    // After a brace inside `$[ ]`.
    `y=ab; k0 "\${y:-$[}]$'\\x24'(k1)}"`,
    // Between two inner expansions.
    `y=ab; k0 "\${y#\${z}$'\\x24'(k1)\${z}}"`,
    // A string that holds the closing brace.
    `y=ab; k0 \${y#$'}'(k1)}`,
    // Inside backticks that hold a backslash.
    `y=ab; k0 \`k2 "\\\${y#$'\\x24'(k1)}"\``,
    `y=ab; k0 \`k2 "\${y#\\\\}$'\\x24'(k1)}"\``,
    `y=ab; k0 "$(k2 \`k2 "\\\${y#$'\\x24'(k1)}"\`)"`,
    `y=ab; k0 \`k2 "$(k2 "\\\${y#$'\\x24'(k1)}")"\``,
    // A listed string before an unlisted one.
    `y=ab; k0 "\${y#$'\\n'$'\\x24'(k1)}"`,
    // Wherever the expansion sits.
    `y=ab; k0 "\${y}\${y#$'\\x24'(k1)}"`,
    `y=ab; x="\${y#$'\\x24'(k1)}"`,
    `y=ab; case "\${y#$'\\x24'(k1)}" in a) k0 ;; esac`,
    `y=ab; k0 <<< "\${y#$'\\x24'(k1)}"`,
    `y=ab; k0 "$(k2 "\${y#$'\\x24'(k1)}")"`,
    `y=ab; [[ a == "\${y#$'\\x24'(k1)}" ]]`,
    `y=ab; [[ a =~ x"\${y#$'\\x24'(k1)}"y ]]`,
  ];

  it.each(refused)('does not call the script fully read: %j', async command => {
    expect(scanNotFullyRead(await scan(command))).toBe(true);
  });

  it.each([hex, nested])('asks in Approve for me and Full access: %j', async command => {
    expect(await asks(command)).toBe(true);
  });

  const readable = [
    // Listed escapes and plain characters.
    `y=ab; k0 "\${y//$'\\n'/ }"`,
    `y=ab; k0 "\${y%%$'\\t'*}"`,
    `y=ab; k0 "\${y%$'\\r'}"`,
    `y=ab; k0 "\${y//[$'\\t\\r\\n ']/}"`,
    `y=ab; k0 "\${y%%$'a b'*}"`,
    `y=ab; k0 "\${y%$'Az_09 .,:/+%-'}"`,
    // Outside an expansion.
    `y=ab; k0 "\${y#\\\\}$'\\x24'(k1)}"`,
    `y=ab; k0 "\${y}$'\\x24'"`,
    `y=ab; [[ $y =~ \${y}$'\\x1b' ]]`,
    `y=ab; [[ $y =~ $'\\x1b'\${y} ]]`,
    `[[ $y =~ ^$'\\x24' ]]`,
    // A plain quoted string that ends in a dollar sign.
    `V=\${V:-$(git tag | grep -E '^v[0-9]+$')}; echo "$V"`,
    `y=ab; [[ $y =~ ^"\${y}"'$' ]]`,
    `grep -E 'x$' f`,
    `y=ab; k0 "\${y#'a'}"; grep -E 'x$' f`,
    `y=ab; k0 "\${y:-\${z}}"; grep -E 'x$' f`,
    `y=ab; k0 \`k2 "\${y}"\`; grep -E 'x$' f`,
    `y=ab; k0 \`k2 "\\$y"\` "\${y}"; grep -E 'x$' f`,
    // After a `${` bash does not expand.
    `k0 # \${y}\ngrep -E 'x$' f`,
    `k0 '\${y}'; grep -E 'x$' f`,
    `k0 <<'E'\n \${y}\nE\ngrep -E 'x$' f`,
  ];

  it.each(readable)('still reads the script fully: %j', async command => {
    expect(scanNotFullyRead(await scan(command))).toBe(false);
  });
});
