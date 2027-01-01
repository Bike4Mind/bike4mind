import { describe, expect, it } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import { OUTBOUND_WRITE_RULE, SANDBOX_ESCAPE_RULE, OUTSIDE_SANDBOX_RULE } from '@shared/permissions';
import type { ApprovalPrompt } from '../tools/types';
import {
  askedParts,
  COVER,
  decide,
  type DecisionInput,
  type DecisionPart,
  type Effect,
  EFFECTS,
  MODE_TABLE,
} from './decide';
import { isOutsideSandboxShell } from './decideCall';

const MODES: readonly ChatApprovalMode[] = ['ask', 'auto', 'full'];

const part = (effects: readonly Effect[], extra: Partial<DecisionPart> = {}): DecisionPart => ({
  id: effects.join('+') || 'ungated',
  kind: 'command',
  effects,
  ...extra,
});

const run = (parts: DecisionPart[], extra: Partial<DecisionInput> = {}) => decide({ mode: 'auto', parts, ...extra });

const allow = { list: 'allow', text: 'Bash(x:*)' } as const;

describe('the mode table', () => {
  it('answers every effect in every mode', () => {
    for (const effect of EFFECTS) {
      for (const mode of MODES) {
        const decision = run([part([effect])], { mode });
        const answer = MODE_TABLE[effect][mode];
        expect(decision.verdict, `${effect} in ${mode}`).toBe(answer);
        expect(decision.parts[0].effect).toBe(effect);
      }
    }
  });

  it('never loosens from Ask to Approve for me to Full access for an effect a mode may decide', () => {
    const rank = { allow: 0, ask: 1, deny: 2 };
    for (const effect of EFFECTS) {
      const row = MODE_TABLE[effect];
      expect(rank[row.ask]).toBeGreaterThanOrEqual(rank[row.auto]);
      // Full access never asks where Approve for me does not.
      expect(rank[row.auto]).toBeGreaterThanOrEqual(rank[row.full]);
    }
  });

  it('runs inside the granted folders unasked in Approve for me and Full access, and asks in Ask', () => {
    expect(run([part(['read']), part(['write'])], { mode: 'auto' }).verdict).toBe('allow');
    expect(run([part(['read'])], { mode: 'full' }).parts[0].step).toBe('mode');
    expect(run([part(['read'])], { mode: 'ask' }).verdict).toBe('ask');
  });
});

describe('the decider order', () => {
  it('lets a saved outbound rule cover only the outbound effect', () => {
    const outbound = part(['remote-write']);
    expect(run([outbound], { mode: 'ask' }).verdict).toBe('ask');
    expect(run([outbound]).verdict).toBe('allow');
    expect(run([outbound], { mode: 'full' }).verdict).toBe('allow');
    const permission = { mode: 'ask' as const, outboundWriteRule: OUTBOUND_WRITE_RULE };
    expect(run([outbound], permission).verdict).toBe('allow');
    expect(run([outbound, part(['escape'])], permission).verdict).toBe('ask');
    expect(run([outbound, part(['protected'])], permission).verdict).toBe('ask');
    expect(run([part(['remote-write'], { rule: { list: 'ask', text: 'Bash(gh:*)' } })], permission).verdict).toBe(
      'ask'
    );
  });
  it('lets the sandbox rule settle a sandbox escape only, never code written in this session', () => {
    const permission = { sandboxEscapeRule: SANDBOX_ESCAPE_RULE };
    for (const mode of MODES) {
      expect(run([part(['escape'])], { ...permission, mode }).verdict).toBe('allow');
    }
    expect(run([part(['session-code-outside'])], permission).verdict).toBe('ask');
    expect(run([part(['escape', 'session-code-outside'])], permission).verdict).toBe('ask');
  });

  it('lets the outside-sandbox rule cover session code and the sandbox exit while enforcing other decisions', () => {
    const script = part(['session-code-outside', 'escape']);
    const permission = { outsideSandboxRule: OUTSIDE_SANDBOX_RULE };
    expect(run([script], permission).verdict).toBe('allow');
    expect(run([script, part(['protected'])], permission).verdict).toBe('ask');
    expect(run([script, part(['write'])], { ...permission, mode: 'ask' }).verdict).toBe('ask');
    expect(run([part(script.effects, { rule: { list: 'ask', text: 'Bash(bash:*)' } })], permission).verdict).toBe(
      'ask'
    );
  });

  it('offers the sandbox rule only on an escape whose script check did not fail', () => {
    const prompt = (effects: Effect[], reasonCodes: string[] = []) =>
      ({ effects, reasonCodes }) as unknown as ApprovalPrompt;
    expect(isOutsideSandboxShell('bash_execute', prompt(['escape']))).toBe(true);
    expect(isOutsideSandboxShell('bash_execute', prompt(['session-code-outside']))).toBe(true);
    expect(isOutsideSandboxShell('bash_execute', prompt(['session-code-outside'], ['script-unchecked']))).toBe(false);
    expect(isOutsideSandboxShell('bash_execute', prompt(['escape'], ['script-unchecked']))).toBe(false);
    for (const tool of ['bash_execute', 'bash_background']) {
      expect(isOutsideSandboxShell(tool, prompt(['session-code-outside'], ['session-code-unchecked']))).toBe(false);
      expect(isOutsideSandboxShell(tool, prompt(['escape'], ['session-code-unchecked']))).toBe(false);
    }
    expect(isOutsideSandboxShell('bash_execute', prompt(['session-code-outside'], ['session-code-sensitive']))).toBe(
      false
    );
  });

  it('offers the outside-sandbox rule on session code whenever the call did not run sandboxed', () => {
    const prompt = (sandboxed?: boolean) =>
      ({ effects: ['session-code-outside'], reasonCodes: [], sandboxed }) as unknown as ApprovalPrompt;
    expect(isOutsideSandboxShell('bash_execute', prompt(undefined))).toBe(true);
    expect(isOutsideSandboxShell('bash_execute', prompt(false))).toBe(true);
    expect(isOutsideSandboxShell('bash_execute', prompt(true))).toBe(false);
  });

  it('lets a deny rule beat everything, an ungated call included', () => {
    const deny = { list: 'deny', text: 'Bash(rm:*)' } as const;
    for (const effects of [[], ['read'], ['protected'], ['refused']] as Effect[][]) {
      const decision = run([part(effects, { rule: deny, allowance: 'exact' })], { mode: 'full' });
      expect(decision.parts[0]).toMatchObject({ verdict: 'deny', step: 'deny-rule', rule: deny.text });
    }
  });

  it('holds the floor against an allow rule, a pattern, a folder grant and Full access', () => {
    for (const effect of ['protected', 'irreversible'] as const) {
      for (const allowance of ['pattern', 'shape', 'folder'] as const) {
        const decision = run([part([effect], { rule: allow, allowance })], { mode: 'full' });
        expect(decision.parts[0]).toMatchObject({ verdict: 'ask', step: 'floor' });
      }
    }
    expect(run([part(['refused'], { rule: allow, allowance: 'exact' })]).parts[0]).toMatchObject({
      verdict: 'deny',
      step: 'floor',
    });
  });

  it('settles a protected part again only by an answer for the exact call, and an irreversible one never', () => {
    expect(run([part(['protected'], { allowance: 'exact' })]).parts[0]).toMatchObject({
      verdict: 'allow',
      step: 'chat-allowance',
    });
    expect(run([part(['irreversible'], { allowance: 'exact' })]).verdict).toBe('ask');
    expect(run([part(['protected'], { allowance: 'exact', once: true })]).verdict).toBe('ask');
  });

  it('puts an ask rule above allowances and the mode, and a floor part still names the floor', () => {
    const ask = { list: 'ask', text: 'Bash(git push:*)' } as const;
    expect(run([part(['write'], { rule: ask, allowance: 'exact' })], { mode: 'full' }).parts[0]).toMatchObject({
      verdict: 'ask',
      step: 'ask-rule',
    });
    expect(run([part(['protected'], { rule: ask, allowance: 'exact' })]).parts[0]).toMatchObject({
      verdict: 'ask',
      step: 'floor',
    });
    expect(run([part([], { rule: ask })]).parts[0]).toMatchObject({ verdict: 'ask', step: 'ask-rule' });
  });

  it('runs a part an allow rule covers in every mode, except where no rule may', () => {
    for (const effect of EFFECTS) {
      const decision = run([part([effect], { rule: allow })], { mode: 'ask' });
      expect(decision.verdict === 'allow', effect).toBe(COVER[effect].rule);
      if (COVER[effect].rule) expect(decision.parts[0].step).toBe('allow-rule');
    }
    expect(COVER.escape.rule).toBe(false);
  });

  it('honours a chat allowance only of a kind the effect accepts', () => {
    for (const effect of EFFECTS) {
      for (const allowance of ['exact', 'pattern', 'shape', 'folder'] as const) {
        const decision = run([part([effect], { allowance })], { mode: 'ask' });
        expect(decision.verdict === 'allow', `${effect} by ${allowance}`).toBe(
          COVER[effect].allowances.includes(allowance)
        );
      }
    }
    expect(COVER['remote-write'].allowances).toEqual(['exact']);
    expect(COVER.escape.allowances).toEqual([]);
  });

  it('never remembers consent for a part marked once', () => {
    expect(run([part(['guarded'], { allowance: 'exact', once: true })]).verdict).toBe('allow');
    expect(run([part(['protected'], { allowance: 'exact', once: true })]).verdict).toBe('ask');
  });

  it('reports an ungated call as such', () => {
    expect(run([part([])], { mode: 'ask' }).parts[0]).toMatchObject({ verdict: 'allow', step: 'ungated' });
    expect(decide({ mode: 'ask', parts: [] }).verdict).toBe('allow');
  });
});

describe('the repeat-call guard', () => {
  it('withdraws only the cover of Approve for me, and never for a read', () => {
    expect(run([part(['write'])], { looping: true }).parts[0]).toMatchObject({ verdict: 'ask', step: 'loop' });
    expect(run([part(['guarded'])], { looping: true }).parts[0]).toMatchObject({ verdict: 'ask', step: 'loop' });
    expect(run([part(['read'])], { looping: true }).verdict).toBe('allow');
    expect(run([part(['write'])], { looping: true, mode: 'full' }).verdict).toBe('allow');
    expect(run([part(['write'], { rule: allow })], { looping: true }).verdict).toBe('allow');
    expect(run([part(['write'], { allowance: 'pattern' })], { looping: true }).verdict).toBe('allow');
  });
});

describe('Approve for me and Full access', () => {
  it('runs every effect the floor and the sandbox do not hold, in both', () => {
    for (const effect of [
      'remote-write',
      'secret-read',
      'discard',
      'foreign-code',
      'guarded',
      'unverifiable',
      'consent',
    ] as const) {
      expect(run([part([effect])]).verdict).toBe('allow');
      expect(run([part([effect])], { mode: 'full' }).verdict).toBe('allow');
      expect(run([part([effect])], { mode: 'ask' }).verdict).toBe('ask');
    }
  });

  it('asks in every mode for a write it cannot read outside a containing profile, which an exact answer or rule settles', () => {
    for (const mode of ['ask', 'auto', 'full'] as const) {
      expect(run([part(['unread-write'])], { mode }).parts[0]).toMatchObject({ verdict: 'ask', step: 'mode' });
      expect(run([part(['unread-write'], { allowance: 'exact' })], { mode }).verdict).toBe('allow');
      expect(run([part(['unread-write'], { rule: allow })], { mode }).verdict).toBe('allow');
      for (const allowance of ['pattern', 'shape', 'folder'] as const) {
        expect(run([part(['unread-write'], { allowance })], { mode }).verdict, allowance).toBe('ask');
      }
      expect(run([part(['unread-write'], { allowance: 'exact', once: true })], { mode }).verdict).toBe('ask');
      expect(run([part(['unread-write'], { rule: { list: 'deny', text: 'Bash(x)' } })], { mode }).verdict).toBe('deny');
    }
    expect(MODE_TABLE['unread-write']).toEqual({ ask: 'ask', auto: 'ask', full: 'ask' });
    expect(COVER['unread-write']).toEqual({ rule: true, wholeTool: true, allowances: ['exact'] });
  });

  it('lets an allow rule for the whole tool settle a write it cannot read, and no other effect', () => {
    const toolRule = { list: 'allow' as const, text: 'Bash(*)' };
    for (const mode of ['ask', 'auto', 'full'] as const) {
      expect(run([part(['unread-write'], { toolRule })], { mode }).parts[0]).toMatchObject({
        verdict: 'allow',
        step: 'allow-rule',
        rule: 'Bash(*)',
      });
    }
    expect(run([part(['unread-write', 'escape'], { toolRule })], { mode: 'auto' }).verdict).toBe('ask');
    expect(run([part(['unread-write', 'protected'], { toolRule })], { mode: 'full' }).verdict).toBe('ask');
    expect(run([part(['unread-write'], { toolRule, rule: { list: 'ask', text: 'Bash(x)' } })]).verdict).toBe('ask');
  });

  it('asks for a run outside the sandbox in Approve for me and in Ask, and runs it in Full', () => {
    expect(run([part(['escape'])]).verdict).toBe('ask');
    expect(run([part(['escape'])], { mode: 'ask' }).verdict).toBe('ask');
    expect(run([part(['escape'])], { mode: 'full' }).verdict).toBe('allow');
  });

  it('is held by a protected or irreversible part in every mode', () => {
    for (const effect of ['protected', 'irreversible'] as const) {
      for (const mode of ['ask', 'auto', 'full'] as const) {
        expect(run([part(['remote-write']), part([effect])], { mode }).verdict).toBe('ask');
      }
    }
  });
});

describe('a signed-in site the user named', () => {
  it('runs acting on it in Approve for me only, and not past the repeat-call guard', () => {
    const named = [part(['identity'])];
    expect(run(named, { namedSite: true }).parts[0]).toMatchObject({ verdict: 'allow', step: 'named-site' });
    expect(run(named, { namedSite: true, mode: 'ask' }).verdict).toBe('ask');
    expect(run(named, { namedSite: true, looping: true }).parts[0]).toMatchObject({ verdict: 'ask', step: 'loop' });
    expect(run(named).verdict).toBe('ask');
  });

  it('waives nothing on a part that carries another guarded effect beside it', () => {
    for (const other of ['write-outside', 'guarded', 'remote-write', 'secret-read'] as const) {
      const decision = run([part(['identity', other])], { namedSite: true });
      expect(decision.verdict, other).toBe('ask');
      expect(decision.parts[0].step, other).not.toBe('named-site');
    }
  });

  it('still asks for another part of the same call that the waiver does not reach', () => {
    const decision = run([part(['identity']), part(['escape'], { kind: 'call' })], { namedSite: true });
    expect(decision.parts.map(item => [item.verdict, item.step])).toEqual([
      ['allow', 'named-site'],
      ['ask', 'mode'],
    ]);
  });
});

describe('combining parts', () => {
  it('decides a part by its least allowed effect', () => {
    expect(run([part(['write', 'escape'], { rule: allow })]).parts[0]).toMatchObject({
      verdict: 'ask',
      effect: 'escape',
    });
    expect(run([part(['write', 'remote-write'], { allowance: 'pattern' })]).parts[0]).toMatchObject({
      verdict: 'allow',
    });
  });

  it('runs a script whose parts are each covered a different way', () => {
    const decision = run(
      [
        part(['read']),
        part(['write', 'remote-write'], { rule: allow }),
        part(['write'], { allowance: 'pattern' }),
        part(['write-outside'], { kind: 'folder', allowance: 'folder' }),
      ],
      { mode: 'auto' }
    );
    expect(decision.verdict).toBe('allow');
    expect(decision.parts.map(each => each.step)).toEqual(['mode', 'allow-rule', 'chat-allowance', 'chat-allowance']);
  });

  it('asks about only the parts nothing covers, and refuses the call when any part is refused', () => {
    const asked = run([part(['read']), part(['protected']), part(['write'], { rule: allow })]);
    expect(asked.verdict).toBe('ask');
    expect(askedParts(asked).map(each => each.effect)).toEqual(['protected']);
    expect(run([part(['read']), part(['refused'])]).verdict).toBe('deny');
  });
});

describe('a floor cover (statedConsent.ts)', () => {
  const first = { commands: [0], call: false } as const;
  const merge = (effects: readonly Effect[], extra: Partial<DecisionPart> = {}) =>
    part(effects, { index: 0, ...extra });

  it('lets the protected floor effect through, named by what covered it', () => {
    expect(
      run([merge(['write', 'protected'])], { floorCover: { by: 'instructed', parts: first } }).parts[0]
    ).toMatchObject({
      verdict: 'allow',
      step: 'instructed',
    });
    const rule = { by: 'saved-rule', rule: 'Bash(gh pr merge:*)', parts: first } as const;
    expect(run([merge(['protected'])], { mode: 'ask', floorCover: rule }).parts[0]).toMatchObject({
      verdict: 'allow',
      step: 'floor-rule',
      rule: 'Bash(gh pr merge:*)',
    });
  });

  it('reaches only the parts it names', () => {
    const cover = { floorCover: { by: 'saved-rule', rule: 'Bash(gh pr merge:*)', parts: first } } as const;
    const other = part(['write', 'protected'], { index: 1 });
    const call = part(['protected'], { kind: 'call' });
    expect(run([merge(['write', 'protected']), other], cover).parts.map(each => each.verdict)).toEqual([
      'allow',
      'ask',
    ]);
    expect(run([merge(['write', 'protected']), call], cover).verdict).toBe('ask');
    const withCall = { floorCover: { ...cover.floorCover, parts: { commands: [], call: true } } } as const;
    expect(run([part(['write'], { index: 0 }), call], withCall).verdict).toBe('allow');
  });

  it('never settles irreversible or refused, an ask rule, a repeated call or another effect', () => {
    const cover = { floorCover: { by: 'instructed', parts: first } } as const;
    expect(run([merge(['protected', 'irreversible'])], cover).verdict).toBe('ask');
    expect(run([merge(['protected', 'refused'])], cover).verdict).toBe('deny');
    expect(run([merge(['protected'], { rule: { list: 'ask', text: 'Bash(gh:*)' } })], cover).verdict).toBe('ask');
    expect(run([merge(['protected'])], { ...cover, looping: true }).parts[0].step).toBe('loop');
    expect(run([merge(['protected', 'session-code-outside'])], cover).parts[0].effect).toBe('session-code-outside');
  });
});
