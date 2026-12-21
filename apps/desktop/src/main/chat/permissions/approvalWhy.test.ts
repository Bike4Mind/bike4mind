import { describe, expect, it } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import type { ApprovalPrompt } from '../tools/types';
import type { ApprovalReasonCode } from './approvalReasons';
import { askedForOf, chipOf, effectSentence, loggedParts } from './approvalWhy';
import { decide, type DecisionPart, type Effect } from './decide';

const command = (index: number, effects: Effect[], rule?: DecisionPart['rule']): DecisionPart => ({
  id: `part-${index}`,
  kind: 'command',
  index,
  effects,
  ...(rule ? { rule } : {}),
});
const call = (effects: Effect[]): DecisionPart => ({ id: 'the call', kind: 'call', effects });
const folder: DecisionPart = { id: '/elsewhere', kind: 'folder', effects: ['write-outside'] };

const promptWith = (reasonCodes: ApprovalReasonCode[], stopCodes?: ApprovalPrompt['stopCodes']): ApprovalPrompt =>
  ({ reasonCodes, ...(stopCodes ? { stopCodes } : {}) }) as unknown as ApprovalPrompt;

const askedFor = (
  mode: ChatApprovalMode,
  parts: DecisionPart[],
  prompt?: ApprovalPrompt,
  extra: { looping?: boolean } = {}
) => askedForOf(decide({ mode, parts, ...extra }), mode, prompt);

describe('askedForOf, one row of the mapping each', () => {
  it('names an ask rule', () => {
    expect(askedFor('auto', [command(0, ['read'], { list: 'ask', text: 'Bash(touch:*)' })])).toEqual(['ask-rule']);
  });

  it('names a repeated call', () => {
    expect(askedFor('auto', [command(0, ['write'])], undefined, { looping: true })).toEqual(['loop']);
  });

  it('names a folder part', () => {
    expect(askedFor('ask', [folder])).toEqual(['outside-folders']);
  });

  it('names Ask mode for a part only the mode asks about', () => {
    expect(askedFor('ask', [command(0, ['read'])])).toEqual(['ask-mode']);
  });

  it('names an irreversible effect', () => {
    expect(askedFor('full', [call(['irreversible'])])).toEqual(['irreversible']);
  });

  it('uses the prompt code whose effect matches the part', () => {
    const prompt = promptWith(['signed-in-site', 'sandbox-escape'], {
      auto: ['signed-in-site', 'sandbox-escape'],
      full: ['sandbox-escape'],
    });
    expect(askedFor('auto', [call(['identity'])], prompt)).toEqual(['signed-in-site']);
    expect(askedFor('auto', [call(['escape'])], prompt)).toEqual(['sandbox-escape']);
  });

  it('uses the Full access stop code of a floor part', () => {
    const prompt = promptWith(['publish'], { auto: [], full: ['publish'] });
    expect(askedFor('full', [call(['protected'])], prompt)).toEqual(['publish']);
  });

  it('names a floor-held call by the always-ask code alone', () => {
    const decision = decide({ mode: 'full', parts: [call(['protected'])] });
    expect(askedForOf(decision, 'full', promptWith([]), ['publish'])).toEqual(['publish']);
    const inAsk = decide({ mode: 'ask', parts: [command(0, ['read']), call(['protected'])] });
    expect(askedForOf(inAsk, 'ask', promptWith([]), ['publish'])).toEqual(['publish']);
  });

  it('falls back to tool-asks-in-full when the effect asks in Full access and no code matches', () => {
    expect(askedFor('full', [call(['protected'])], promptWith([]))).toEqual(['tool-asks-in-full']);
  });

  it('falls back to tool-asks-in-auto when the effect asks in Approve for me only and no code matches', () => {
    expect(askedFor('auto', [call(['escape'])], promptWith([]))).toEqual(['tool-asks-in-auto']);
  });

  it('never yields part-undecided or unknown', () => {
    const effects: Effect[] = ['read', 'write', 'secret-read', 'consent', 'identity', 'escape', 'protected', 'guarded'];
    // Only a part the kernel asks about has a code.
    for (const mode of ['ask', 'auto', 'full'] as const) {
      for (const effect of effects) {
        const codes = askedFor(mode, [call([effect])], promptWith([]));
        expect(codes).not.toContain('part-undecided');
        expect(codes).not.toContain('unknown');
      }
    }
  });
});

describe('chipOf, one chip per deciding step', () => {
  const chip = (mode: ChatApprovalMode, parts: DecisionPart[], looping = false) =>
    chipOf(decide({ mode, parts, looping }), mode);

  it('chips the always-ask list and irreversible calls as floor', () => {
    expect(chip('auto', [call(['protected'])])).toBe('floor');
    expect(chip('full', [call(['irreversible'])])).toBe('floor');
  });

  it('chips an ask rule', () => {
    expect(chip('auto', [command(0, ['read'], { list: 'ask', text: 'Bash(x)' })])).toBe('ask-rule');
  });

  it('chips a repeated call', () => {
    expect(chip('auto', [command(0, ['write'])], true)).toBe('loop');
  });

  it('chips a run outside the sandbox in Approve for me', () => {
    expect(chip('auto', [call(['escape'])])).toBe('escape');
  });

  it('chips a signed-in site in Approve for me', () => {
    expect(chip('auto', [call(['identity'])])).toBe('identity');
  });

  it('draws no chip for a card the mode alone asks about in Ask mode', () => {
    expect(chip('ask', [command(0, ['read'])])).toBeNull();
    expect(chip('ask', [call(['escape'])])).toBeNull();
    expect(chip('ask', [call(['identity'])])).toBeNull();
  });
});

describe('effectSentence', () => {
  it.each([
    ['remote-write', 'Changes something on another service.'],
    ['discard', 'Discards work that is not saved elsewhere.'],
    ['foreign-code', 'Runs code the project does not pin.'],
    ['secret-read', 'Reads a file that usually holds secrets.'],
    ['unverifiable', 'Desktop cannot read what this does.'],
    ['protected', 'Asked in every mode.'],
    ['consent', 'Needs your own go-ahead each time it applies.'],
    ['escape', 'Runs outside the sandbox.'],
  ] as const)('says %s once', (effect, sentence) => {
    expect(effectSentence(effect)).toBe(sentence);
  });

  it.each(['read', 'write', 'write-outside', 'guarded', 'identity', 'irreversible'] as const)(
    'adds no sentence for %s',
    effect => {
      expect(effectSentence(effect)).toBeUndefined();
    }
  );
});

describe('loggedParts', () => {
  it('records every part in order with kind, step, effect and verdict and nothing else', () => {
    const decision = decide({
      mode: 'auto',
      parts: [command(0, ['read']), command(1, ['remote-write']), folder, call([])],
    });
    const parts = loggedParts(decision);
    expect(parts).toHaveLength(4);
    expect(parts[1]).toEqual({ kind: 'command', step: 'mode', effect: 'remote-write', verdict: 'allow' });
    expect(parts.map(part => Object.keys(part).sort())).toSatisfy((keys: string[][]) =>
      keys.every(each => each.every(key => ['kind', 'step', 'effect', 'verdict'].includes(key)))
    );
  });
});
