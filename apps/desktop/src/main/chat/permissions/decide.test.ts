import { describe, expect, it } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import {
  askedParts,
  COVER,
  decide,
  type DecisionInput,
  type DecisionPart,
  type Effect,
  EFFECTS,
  MODE_TABLE,
  settleJudge,
} from './decide';

const MODES: readonly ChatApprovalMode[] = ['ask', 'auto', 'full'];

const part = (effects: readonly Effect[], extra: Partial<DecisionPart> = {}): DecisionPart => ({
  id: effects.join('+') || 'ungated',
  kind: 'command',
  effects,
  ...extra,
});

const run = (parts: DecisionPart[], extra: Partial<DecisionInput> = {}) =>
  decide({ mode: 'auto', judge: 'ready', parts, ...extra });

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
    const rank = { allow: 0, judge: 1, ask: 2, deny: 3 };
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
    expect(run([part(['guarded'], { allowance: 'exact', once: true })]).verdict).toBe('judge');
    expect(run([part(['protected'], { allowance: 'exact', once: true })]).verdict).toBe('ask');
  });

  it('reports an ungated call as such', () => {
    expect(run([part([])], { mode: 'ask' }).parts[0]).toMatchObject({ verdict: 'allow', step: 'ungated' });
    expect(decide({ mode: 'ask', judge: 'off', parts: [] }).verdict).toBe('allow');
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

describe('the judge', () => {
  it('is asked only when nothing else already asks, and only in Approve for me', () => {
    expect(run([part(['remote-write'])]).verdict).toBe('judge');
    expect(run([part(['remote-write']), part(['protected'])]).verdict).toBe('ask');
    expect(run([part(['remote-write'])], { mode: 'ask' }).verdict).toBe('ask');
    expect(run([part(['unverifiable'])], { mode: 'full' }).verdict).toBe('allow');
    expect(run([part(['consent']), part(['escape'])], { mode: 'full' }).verdict).toBe('allow');
  });

  it('fails closed when it is off, has no model, or its breaker is open', () => {
    for (const judge of ['off', 'unavailable', 'tripped'] as const) {
      expect(run([part(['remote-write'])], { judge }).parts[0]).toMatchObject({ verdict: 'ask', step: 'judge', judge });
    }
  });

  it('runs the call on an allow and asks on anything else', () => {
    const pending = run([part(['write']), part(['secret-read']), part(['discard'])]);
    expect(pending.verdict).toBe('judge');
    const allowed = settleJudge(pending, 'allow');
    expect(allowed.verdict).toBe('allow');
    expect(allowed.parts.map(each => each.step)).toEqual(['mode', 'judge', 'judge']);
    for (const outcome of ['ask', 'failed'] as const) {
      const asked = settleJudge(pending, outcome);
      expect(asked.verdict).toBe('ask');
      expect(askedParts(asked).map(each => each.effect)).toEqual(['secret-read', 'discard']);
    }
    expect(settleJudge(pending, 'failed').parts[1].judge).toBe('failed');
  });

  it('cannot turn an ask or a refusal into an allow', () => {
    for (const effect of ['protected', 'irreversible', 'refused'] as const) {
      const decision = run([part(['remote-write']), part([effect])]);
      expect(settleJudge(decision, 'allow')).toBe(decision);
    }
  });
});

describe('combining parts', () => {
  it('decides a part by its least allowed effect', () => {
    expect(run([part(['write', 'escape'], { rule: allow })]).parts[0]).toMatchObject({
      verdict: 'judge',
      effect: 'escape',
    });
    expect(run([part(['write', 'remote-write'], { allowance: 'pattern' })]).parts[0]).toMatchObject({
      verdict: 'judge',
      effect: 'remote-write',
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
