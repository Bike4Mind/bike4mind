import { describe, expect, it } from 'vitest';
import type { ApprovalPart, ApprovalPrompt } from '../tools/types';
import { APPROVAL_REASON_CODES, type ApprovalReasonCode } from './approvalReasons';
import { decide, type DecisionPart, type Effect, EFFECTS } from './decide';
import { effectOfCode, type GateFacts, partsFromEffects, partsFromPrompt } from './decideInputs';
import { isFloorCode } from './hardFloor';

const NO_FACTS: GateFacts = {
  verdict: null,
  partRules: null,
  ruleCoversFolder: () => false,
  standing: false,
  patternAllows: () => false,
  shapeAllowed: false,
  folderAllowed: () => false,
  refused: false,
};

const command = (text: string, extra: Partial<ApprovalPart> = {}): ApprovalPart => ({
  text,
  pattern: `${text.split(' ')[0]} *`,
  coverable: true,
  words: text,
  ...extra,
});

function shellPrompt(
  commands: ApprovalPart[],
  reasons: readonly [code: ApprovalReasonCode, stops: 'auto' | 'full' | 'none'][] = [],
  extra: Partial<ApprovalPrompt> = {}
): ApprovalPrompt {
  const codes = reasons.map(([code]) => code);
  const full = reasons.filter(([, stops]) => stops === 'full').map(([code]) => code);
  const auto = reasons.filter(([, stops]) => stops !== 'none').map(([code]) => code);
  return {
    detail: 'detail',
    key: 'key',
    ...(codes.length > 0 ? { reasons: codes, reasonCodes: codes, stopCodes: { auto, full } } : {}),
    ...(auto.length > 0 ? { askInAuto: true } : {}),
    ...(full.length > 0 ? { askInFull: true } : {}),
    always: { namespace: 'bash_execute', commands, directories: [] },
    ...extra,
  };
}

const effectsOf = (prompt: ApprovalPrompt | undefined, facts: Partial<GateFacts> = {}) =>
  partsFromPrompt(prompt, { ...NO_FACTS, ...facts }, 'tool').map(part => [part.kind, ...part.effects].join(' '));

describe('effectOfCode', () => {
  it('gives every reason code an effect when it stops a mode, and none when it is card context', () => {
    for (const code of APPROVAL_REASON_CODES) {
      expect(EFFECTS).toContain(effectOfCode(code, { auto: true, full: true }));
      expect(EFFECTS).toContain(effectOfCode(code, { auto: true, full: false }));
      if (code !== 'refused' && code !== 'irreversible') {
        expect(effectOfCode(code, { auto: false, full: false })).toBeNull();
      }
    }
  });

  it('keeps every hard-floor code on the floor when it stops Full access', () => {
    for (const code of APPROVAL_REASON_CODES.filter(isFloorCode)) {
      const effect = effectOfCode(code, { auto: true, full: true });
      expect(['protected', 'irreversible'], code).toContain(effect);
    }
    expect(effectOfCode('protected-location', { auto: true, full: false })).toBe('guarded');
  });

  it('reads the stops Full access and the judge share, and the ones only the user answers', () => {
    expect(effectOfCode('unfollowable', { auto: true, full: true })).toBe('unverifiable');
    expect(effectOfCode('sandbox-escape', { auto: true, full: true })).toBe('escape');
    expect(effectOfCode('git-signing', { auto: true, full: true })).toBe('consent');
    expect(effectOfCode('unreadable-wsl', { auto: true, full: true })).toBe('consent');
    expect(effectOfCode('outbound-write', { auto: true, full: false })).toBe('remote-write');
    expect(effectOfCode('env-file-read', { auto: true, full: false })).toBe('secret-read');
  });
});

describe('partsFromPrompt', () => {
  it('gives an ungated call one part with no effect, which still carries a rule', () => {
    expect(effectsOf(undefined)).toEqual(['call']);
    const [part] = partsFromPrompt(undefined, { ...NO_FACTS, verdict: { list: 'deny', text: 'Read(x)' } }, 'file_read');
    expect(part).toMatchObject({ id: 'file_read', rule: { list: 'deny' } });
    expect(effectsOf({ ...shellPrompt([command('cat SKILL.md')]), catalogSkillRead: true })).toEqual(['call']);
  });

  it('reads a plain script as writes, or as reads when the scan says it only observes', () => {
    const commands = [command('ls'), command('cat a')];
    expect(effectsOf(shellPrompt(commands))).toEqual(['command write', 'command write']);
    expect(effectsOf(shellPrompt(commands, [], { repeatSafe: true }))).toEqual(['command read', 'command read']);
  });

  it('places an effect on the sub-command whose words cause it', () => {
    const prompt = shellPrompt(
      [command('git status'), command('curl -X POST https://example.com/hook -d ok')],
      [
        ['outbound', 'none'],
        ['outbound-write', 'auto'],
      ]
    );
    expect(effectsOf({ ...prompt, byPartWithRules: true })).toEqual(['command write', 'command write remote-write']);
  });

  it('lets only a part the tool vouches for ride on the mode beside a part with an effect', () => {
    const post = command('curl -X POST https://example.com/hook -d ok');
    const reasons: [ApprovalReasonCode, 'auto'][] = [['outbound-write', 'auto']];
    // Decided whole today: every other part takes a rule or the same answer as the effect.
    expect(effectsOf(shellPrompt([command('tar czf a.tgz src'), post], reasons))).toEqual([
      'command write guarded',
      'command write remote-write',
    ]);
    const staged = command('tar czf a.tgz src', { needsRule: { codes: [] } });
    expect(effectsOf(shellPrompt([staged, command('git status'), post], reasons, { byPartWithRules: true }))).toEqual([
      'command write guarded',
      'command write',
      'command write remote-write',
    ]);
  });

  it('places a floor item on its sub-command and leaves the rest decidable', () => {
    const prompt = shellPrompt([command('pnpm test'), command('npm publish')], [['publish', 'full']]);
    expect(effectsOf(prompt)).toEqual(['command write', 'command write protected']);
  });

  it('keeps a reason no single sub-command accounts for on the whole call', () => {
    const prompt = shellPrompt(
      [command('ls'), command('cat a')],
      [
        ['unfollowable', 'full'],
        ['recursive-delete', 'none'],
      ]
    );
    expect(effectsOf(prompt)).toEqual(['command write', 'command write', 'call unverifiable']);
  });

  it('reads a secret from the part that names it', () => {
    const ask = { mode: 'auto', reason: 'Reads .env', kinds: ['env'] } as const;
    const prompt = shellPrompt([command('cat .env', { ask }), command('ls')], [['env-file-read', 'auto']], {
      byPart: true,
    });
    expect(effectsOf(prompt)).toEqual(['command write secret-read', 'command write']);
  });

  it('adds a part for each folder outside the granted ones, written or only read', () => {
    const prompt = shellPrompt([command('cp a /other/b')]);
    const always = { ...prompt.always!, directories: ['/other', '/seen'], writtenDirectories: ['/other'] };
    expect(effectsOf({ ...prompt, always })).toEqual(['command write', 'folder write-outside', 'folder read']);
  });

  it('falls back to the flag for a tool that asks without a coded reason', () => {
    const plain: ApprovalPrompt = { detail: 'd', key: 'k' };
    expect(effectsOf(plain)).toEqual(['call write']);
    expect(effectsOf({ ...plain, askInAuto: true })).toEqual(['call write guarded']);
    expect(effectsOf({ ...plain, askInAuto: true, askInFull: true })).toEqual(['call write consent']);
    expect(effectsOf({ ...plain, irreversible: true })).toEqual(['call write irreversible']);
    expect(effectsOf(plain, { refused: true })).toEqual(['call write refused']);
  });

  it('carries rules, allowances and once-only consent onto the parts', () => {
    const prompt = shellPrompt([command('ls'), command('make')], [], { allowOnce: true });
    const parts = partsFromPrompt(
      prompt,
      { ...NO_FACTS, partRules: ['Bash(ls:*)', null], patternAllows: part => part.text === 'make' },
      'bash_execute'
    );
    expect(parts).toMatchObject([
      { rule: { list: 'allow', text: 'Bash(ls:*)' }, once: true },
      { allowance: 'pattern', once: true },
    ]);
    const asked = partsFromPrompt(
      prompt,
      { ...NO_FACTS, verdict: { list: 'ask', text: 'Bash(make:*)' } },
      'bash_execute'
    );
    expect(asked.at(-1)).toMatchObject({ kind: 'call', effects: [], rule: { list: 'ask' } });
    expect(decide({ mode: 'full', judge: 'off', parts: asked }).verdict).toBe('ask');
  });

  it('treats a signing call no grant has cleared as once-only consent', () => {
    const prompt = shellPrompt([command('git commit -m x')], [], {
      signingConsent: { folders: [], stopCodes: { auto: [], full: [] } },
    });
    const parts = partsFromPrompt(prompt, { ...NO_FACTS, partRules: ['Bash(git commit:*)'] }, 'bash_execute');
    expect(parts).toMatchObject([{ once: true }]);
  });

  it('clears a folder by rule only when rules cover every sub-command', () => {
    const prompt = shellPrompt([command('cp a /other/b'), command('ls')]);
    const always = { ...prompt.always!, directories: ['/other'] };
    const folder = (partRules: (string | null)[]) =>
      partsFromPrompt(
        { ...prompt, always },
        { ...NO_FACTS, partRules, ruleCoversFolder: () => true },
        'bash_execute'
      ).find(part => part.kind === 'folder');
    expect(folder(['Bash(cp:*)', 'Bash(ls:*)'])?.rule?.list).toBe('allow');
    expect(folder(['Bash(cp:*)', null])?.rule).toBeUndefined();
  });
});

/** Both builders on one prompt: the codes read back, and the effects the tool reports in `reported`. */
function bothWays(
  prompt: ApprovalPrompt | undefined,
  reported: { commands?: readonly (readonly Effect[])[]; call?: readonly Effect[] } = {},
  facts: Partial<GateFacts> = {}
): DecisionPart[] {
  const withEffects = prompt && {
    ...prompt,
    ...(reported.call ? { effects: reported.call } : {}),
    ...(prompt.always
      ? {
          always: {
            ...prompt.always,
            commands: prompt.always.commands.map((command, index) => {
              const effects = reported.commands?.[index] ?? [];
              return effects.length > 0 ? { ...command, effects } : command;
            }),
          },
        }
      : {}),
  };
  const native = partsFromEffects(withEffects, { ...NO_FACTS, ...facts }, 'tool');
  expect(native).toEqual(partsFromPrompt(prompt, { ...NO_FACTS, ...facts }, 'tool'));
  return native;
}

const shown = (parts: readonly DecisionPart[]) => parts.map(part => [part.kind, ...part.effects].join(' '));

describe('partsFromEffects', () => {
  it('gives an ungated call one part with no effect, and a catalog skill read the same', () => {
    expect(shown(bothWays(undefined))).toEqual(['call']);
    expect(shown(bothWays({ ...shellPrompt([command('cat SKILL.md')]), catalogSkillRead: true }))).toEqual(['call']);
    const [part] = bothWays(undefined, {}, { verdict: { list: 'deny', text: 'Read(x)' } });
    expect(part).toMatchObject({ kind: 'call', rule: { list: 'deny' } });
  });

  it('numbers command parts by their place in the script, and decide keeps the number', () => {
    const parts = bothWays(shellPrompt([command('ls'), command('cat a')], [], { repeatSafe: true }));
    expect(parts.map(part => part.index)).toEqual([0, 1]);
    expect(decide({ mode: 'ask', judge: 'off', parts }).parts.map(part => part.index)).toEqual([0, 1]);
  });

  it('takes a sub-command effect from the part that reports it', () => {
    const prompt = shellPrompt(
      [command('git status'), command('curl -X POST https://example.com/hook -d ok')],
      [
        ['outbound', 'none'],
        ['outbound-write', 'auto'],
      ],
      { byPartWithRules: true }
    );
    expect(shown(bothWays(prompt, { commands: [[], ['remote-write']] }))).toEqual([
      'command write',
      'command write remote-write',
    ]);
  });

  it('takes guarded beside an effect from the tool, not from its own reading', () => {
    const reasons: [ApprovalReasonCode, 'auto'][] = [['outbound-write', 'auto']];
    const prompt = shellPrompt(
      [command('tar czf a.tgz src'), command('curl -X POST https://example.com/hook -d ok')],
      reasons
    );
    expect(shown(bothWays(prompt, { commands: [['guarded'], ['remote-write']] }))).toEqual([
      'command write guarded',
      'command write remote-write',
    ]);
    const unguarded = {
      ...prompt,
      always: {
        ...prompt.always!,
        commands: prompt.always!.commands.map((c, i) => (i === 1 ? { ...c, effects: ['remote-write' as const] } : c)),
      },
    };
    expect(shown(partsFromEffects(unguarded, NO_FACTS, 'tool'))).toEqual([
      'command write',
      'command write remote-write',
    ]);
  });

  it('places a floor item on its sub-command and keeps a call-wide reason on the call', () => {
    expect(
      shown(
        bothWays(shellPrompt([command('pnpm test'), command('npm publish')], [['publish', 'full']]), {
          commands: [[], ['protected']],
        })
      )
    ).toEqual(['command write', 'command write protected']);
    const unfollowable = shellPrompt(
      [command('ls'), command('cat a')],
      [
        ['unfollowable', 'full'],
        ['recursive-delete', 'none'],
      ]
    );
    expect(shown(bothWays(unfollowable, { call: ['unverifiable'] }))).toEqual([
      'command write',
      'command write',
      'call unverifiable',
    ]);
  });

  it('reads a secret from the part that reports it', () => {
    const ask = { mode: 'auto', reason: 'Reads .env', kinds: ['env'] } as const;
    const prompt = shellPrompt([command('cat .env', { ask }), command('ls')], [['env-file-read', 'auto']], {
      byPart: true,
    });
    expect(shown(bothWays(prompt, { commands: [['secret-read']] }))).toEqual([
      'command write secret-read',
      'command write',
    ]);
  });

  it('keeps folder parts, rules, allowances and once-only consent as the read-back has them', () => {
    const prompt = shellPrompt([command('cp a /other/b'), command('make')], [], { allowOnce: true });
    const always = { ...prompt.always!, directories: ['/other', '/seen'], writtenDirectories: ['/other'] };
    const parts = bothWays(
      { ...prompt, always },
      {},
      {
        partRules: ['Bash(cp:*)', null],
        patternAllows: part => part.text === 'make',
        folderAllowed: directory => directory === '/seen',
      }
    );
    expect(shown(parts)).toEqual(['command write', 'command write', 'folder write-outside', 'folder read']);
    expect(parts).toMatchObject([
      { rule: { list: 'allow' }, once: true },
      { allowance: 'pattern', once: true },
      { once: true },
      { allowance: 'folder', once: true },
    ]);
    bothWays(prompt, {}, { verdict: { list: 'ask', text: 'Bash(make:*)' } });
    bothWays(prompt, {}, { refused: true });
  });

  it('reads no flag: a tool that asks without reporting an effect asks nothing more', () => {
    const plain: ApprovalPrompt = { detail: 'd', key: 'k', askInAuto: true, askInFull: true };
    expect(shown(partsFromEffects(plain, NO_FACTS, 'tool'))).toEqual(['call write']);
  });

  // Hand-built prompts in the shape each flag-setting tool site returns, with the effect it reports beside the
  // flag; no tool runs here (shellTools.effects.test.ts, toolEffects.test.ts and appTools.test.ts run real ones).
  it.each([
    [
      'an MCP remote delete',
      {
        reasonCodes: ['remote-delete'],
        stopCodes: { auto: ['remote-delete'], full: ['remote-delete'] },
        askInAuto: true,
        askInFull: true,
      },
      ['protected'],
    ],
    [
      'an MCP tool that changes things',
      { reasonCodes: ['mcp-changes'], stopCodes: { auto: ['mcp-changes'], full: [] }, askInAuto: true },
      ['remote-write'],
    ],
    ['turning an MCP server on', { askInAuto: true }, ['guarded']],
    ['removing an MCP server or deleting a chat', { irreversible: true }, ['irreversible']],
    [
      'launching an app outside the sandbox',
      {
        reasonCodes: ['sandbox-escape'],
        stopCodes: { auto: ['sandbox-escape'], full: ['sandbox-escape'] },
        askInAuto: true,
        askInFull: true,
        allowOnce: true,
      },
      ['escape'],
    ],
    ['a permission click inside an app', { irreversible: true, askInFull: true }, ['irreversible']],
    ['a browser call as the user', { askInAuto: true, askInFull: true }, ['consent']],
    ['a .env file read', { askInAuto: true }, ['guarded']],
    ['a screen capture, a simulator call that reaches out, or a loop', { askInAuto: true }, ['guarded']],
    ['an unreadable command', { reasonCodes: ['unreadable'], askInAuto: true, askInFull: true }, ['unverifiable']],
    [
      'an unreadable command outside the sandbox',
      { reasonCodes: ['sandbox-escape', 'unreadable'], askInAuto: true, askInFull: true },
      ['escape', 'unverifiable'],
    ],
  ] as const)(
    'builds the same parts from a hand-built prompt for %s, from the effect or from the flags',
    (_, flags, effects) => {
      const parts = bothWays({ detail: 'd', key: 'k', ...flags } as ApprovalPrompt, { call: effects });
      expect(parts.at(-1)?.effects).toEqual(['write', ...effects]);
    }
  );
});
