import { describe, expect, it } from 'vitest';
import type { ApprovalGate } from '../tools/ApprovalGate';
import type { ApprovalPart, ApprovalPrompt } from '../tools/types';
import { decideCall } from './decideCall';
import type { CompiledRule, PermissionRuleSet, PermissionSubject } from './rules';

const part = (text: string): ApprovalPart => ({ text, pattern: `${text.split(' ')[0]} *`, coverable: true });

const PROMPT: ApprovalPrompt = {
  detail: 'export A=1 && printf ok',
  key: 'bash',
  always: { namespace: 'bash', commands: [part('export A=1'), part('printf ok')], directories: ['/outside'] },
};

/** A rule for `printf` only, and a chat that allowed `export *` and the folder before. */
const rules = {
  size: 1,
  evaluate: () => ({ decision: null }),
  shellParts: () => [null, { text: 'Bash(printf:*)' } as CompiledRule],
  wholeToolAllow: () => null,
  coversFolder: () => false,
} as unknown as PermissionRuleSet;

const gate = {
  allowedPatterns: () => [{ pattern: 'export *', askedOver: new Set<string>() }],
  isStanding: () => null,
  coversCommands: () => false,
  coversShape: () => false,
  uncoveredDirectories: () => [],
} as unknown as ApprovalGate;

const decideAsk = (prompt: ApprovalPrompt) =>
  decideCall({
    name: 'bash_execute',
    prompt,
    subject: { tool: 'bash_execute' } as unknown as PermissionSubject,
    rules,
    command: 'export A=1 && printf ok',
    mode: 'ask',
    looping: false,
    gate,
    sessionId: 's',
  });

describe('decideCall: cover for single sub-commands', () => {
  it('settles a call the scan does not decide part by part as a whole, so part rules and patterns do not cover it', () => {
    const decided = decideAsk(PROMPT);
    expect(decided.perPart).toBe(false);
    expect(decided.partRules).toBeNull();
    expect(decided.decision.verdict).toBe('ask');
  });

  it('runs the same call when the scan decides it part by part', () => {
    const decided = decideAsk({ ...PROMPT, byPart: true });
    expect(decided.perPart).toBe(true);
    expect(decided.decision.parts.map(item => item.step)).toEqual(['chat-allowance', 'allow-rule', 'chat-allowance']);
    expect(decided.decision.verdict).toBe('allow');
  });

  it('covers a call settled whole by patterns only when every sub-command is covered and the scan found no reason to ask', () => {
    const everyCommand = { ...gate, coversCommands: () => true } as unknown as ApprovalGate;
    const decide = (prompt: ApprovalPrompt) =>
      decideCall({
        name: 'bash_execute',
        prompt,
        subject: { tool: 'bash_execute' } as unknown as PermissionSubject,
        rules: undefined,
        command: 'export A=1 && printf ok',
        mode: 'ask',
        looping: false,
        gate: everyCommand,
        sessionId: 's',
      });
    expect(decide(PROMPT).decision.verdict).toBe('allow');
    expect(decide({ ...PROMPT, askInAuto: true }).decision.verdict).toBe('ask');
  });
});

describe('decideCall: a signed-in site the user named', () => {
  const browse = (reasonCodes: ApprovalPrompt['reasonCodes'], mode: 'ask' | 'auto' | 'full' = 'auto') =>
    decideCall({
      name: 'browser_click',
      prompt: { detail: 'click', key: 'click', namedSite: 'example.com', reasonCodes, effects: ['identity'] },
      subject: { tool: 'browser_click' } as unknown as PermissionSubject,
      rules: undefined,
      command: undefined,
      mode,
      looping: false,
      gate,
      sessionId: 's',
    });

  it('waives the card when the signed-in site is its only reason, and says so for the approval record', () => {
    const decided = browse(['signed-in-site']);
    expect(decided.decision.verdict).toBe('allow');
    expect(decided.namedSite).toBe(true);
  });

  it('keeps the card when the prompt carries another reason beside it, and names no waiver in any mode', () => {
    expect(browse(['signed-in-site', 'sandbox-escape']).decision.verdict).toBe('ask');
    for (const mode of ['ask', 'auto', 'full'] as const) {
      // ChatService's allowedBy names the waiver only under this flag (the same condition the kernel used).
      expect(browse(['signed-in-site', 'sandbox-escape'], mode).namedSite, mode).toBe(false);
    }
  });
});
