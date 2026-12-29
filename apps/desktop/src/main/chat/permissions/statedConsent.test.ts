import { unreadShellParts } from './shellText';
import { describe, expect, it } from 'vitest';
import type { ApprovalGate } from '../tools/ApprovalGate';
import type { ApprovalPrompt } from '../tools/types';
import type { ApprovalReasonCode } from './approvalReasons';
import { decideCall } from './decideCall';
import type { FloorVerdict } from './hardFloor';
import type { PermissionRuleSet, PermissionSubject } from './rules';
import {
  type ChatPlace,
  consentTargets,
  type ConsentTarget,
  floorCover,
  type FloorCoverInput,
  instructsMerge,
} from './statedConsent';

const TYPED_AT = '2026-12-22T00:00:00.000Z';
const MERGE_12: ConsentTarget = { code: 'pr-merge', number: '12' };
const PUSH_MAIN: ConsentTarget = { code: 'force-push', remote: 'origin', branch: 'main' };

const floorAsk = (...codes: ApprovalReasonCode[]): FloorVerdict => ({
  kind: 'ask',
  stops: codes.map(code => [code, `${code} sentence`] as const),
});

const coverOf = (overrides: Partial<FloorCoverInput>): ReturnType<typeof floorCover> =>
  floorCover({
    floor: floorAsk('pr-merge'),
    command: 'gh pr merge 12 --squash',
    parts: unreadShellParts(overrides.command ?? 'gh pr merge 12 --squash'),
    unfollowed: false,
    flagged: [],
    irreversible: false,
    savedRules: null,
    turn: { messageId: 'm1', at: TYPED_AT, text: 'Merge #12 please.' },
    place: PLACE,
    spent: new Set(),
    ...overrides,
  });

describe('consentTargets', () => {
  it('binds a PR merge to its number, and its repo when one is named', () => {
    expect(consentTargets('gh pr merge 12 --squash -d')).toMatchObject([MERGE_12]);
    expect(consentTargets('gh pr merge 166 --repo Acme/app --merge --match-head-commit abc123')).toMatchObject([
      { code: 'pr-merge', number: '166', repo: 'acme/app' },
    ]);
    expect(consentTargets('gh pr merge https://github.com/acme/app/pull/7')).toMatchObject([
      { code: 'pr-merge', number: '7', repo: 'acme/app' },
    ]);
  });

  it('binds a force-push to its remote and branch', () => {
    expect(consentTargets('git push --force origin main')).toMatchObject([PUSH_MAIN]);
    expect(consentTargets('git push --force-with-lease origin HEAD:main')).toMatchObject([PUSH_MAIN]);
  });

  it('reads the other parts of a chain and binds only the floor parts', () => {
    expect(consentTargets('gh pr merge 12 --squash && gh pr view 12 --json state')).toMatchObject([MERGE_12]);
  });

  it('cannot bind a merge with an unlisted flag, a run-time value, a nested script or no target', () => {
    for (const command of [
      'gh pr merge 12 --admin',
      'gh pr merge $PR',
      'gh pr merge 12 --match-head-commit $(git rev-parse HEAD)',
      'sh -c "gh pr merge 12"',
      'eval gh pr merge 12',
      'gh pr merge',
      'gh pr merge 12 13',
      'gh pr merge feat/x',
      'gh pr merge 12 --repo https://evil',
      'GH_REPO=acme/other gh pr merge 12',
      'env gh pr merge 12',
      'timeout 60 gh pr merge 12',
      'cd ../other && gh pr merge 12',
    ]) {
      expect(consentTargets(command), command).toBeNull();
    }
  });

  it('cannot bind a force-push with no branch, a refspec from another branch, or a combined flag', () => {
    for (const command of [
      'git push --force',
      'git push --force origin',
      'git push --force origin other:main',
      'git push -uf origin main',
      'git push --force origin main extra',
      'git push origin +main',
      'git push --force --all origin',
      'git push --force --tags origin main',
      'git push --force --mirror origin',
    ]) {
      expect(consentTargets(command), command).toBeNull();
    }
  });
});

const PLACE: ChatPlace = { repo: 'acme/app', trackedPr: '12', ghPicksOrigin: true };

describe('instructsMerge: a plain go-ahead in the user text, for that PR', () => {
  it('runs on a clear instruction naming the PR', () => {
    for (const text of [
      'merge #12',
      'Merge PR 12.',
      'Please squash and merge pull request #12',
      'Can you merge #12?',
      'Thanks. Merge #12 now.',
      'merge https://github.com/acme/app/pull/12',
    ]) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(true);
    }
  });

  it('runs "merge it" only for the PR the app tracks for the chat', () => {
    expect(instructsMerge('merge it', '12', PLACE)).toBe(true);
    expect(instructsMerge('Looks good, merge this PR.', '12', PLACE)).toBe(true);
    expect(instructsMerge('merge it', '13', PLACE)).toBe(false);
    expect(instructsMerge('merge it', '12', { ...PLACE, trackedPr: null })).toBe(false);
  });

  it('asks when the text is vague, names another PR, or hedges', () => {
    for (const text of [
      'clean things up',
      'merge everything',
      'merge #13',
      'merge #120',
      'merge #12, then close PR 14',
      'look at #12',
      "don't merge #12",
      'do not merge #12 yet',
      'merge #12 if CI is green',
      'merge #12 when it is approved',
      'merge #12 once it is approved',
      'should we merge #12?',
      'is #12 ready to merge?',
      'merge #12 tomorrow',
      'merge https://github.com/acme/other/pull/12',
    ]) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(false);
    }
  });

  it.each([
    'merge #12 and #13',
    'Merge #12, #13.',
    'merge #13,#12',
    'merge #12, and #13',
    'merge PR 12 and pull request #13',
    'merge PRs 12 and 13',
    'Merge pull requests #12, #13 now',
    'Can you squash and merge #12 and #13?',
    'LGTM. Merge #12 and #13 with squash. Thanks!',
    'merge #12\nand #13',
    'merge https://github.com/acme/app/pull/12 and https://github.com/Acme/App/pull/13/',
    'merge #12 and https://github.com/acme/app/pull/13',
  ])('runs for each PR a plain list names, and no other: %s', text => {
    expect(instructsMerge(text, '12', PLACE)).toBe(true);
    expect(instructsMerge(text, '13', PLACE)).toBe(true);
    for (const other of ['1', '3', '14', '120']) expect(instructsMerge(text, other, PLACE), other).toBe(false);
  });

  it('runs for all three PRs of a longer list', () => {
    for (const number of ['12', '13', '14']) {
      expect(instructsMerge('merge #12, #13 and #14', number, PLACE), number).toBe(true);
    }
  });

  it.each([
    'merge #12 and #13 once they are green',
    'merge #12 and #13 if CI passes',
    'merge #12 but not #13',
    'merge #12 and not #13',
    'merge #12, #13 except #13',
    "merge #12 and #13, don't squash",
    'merge #12 and don\u2019t merge #13',
    'merge #12 or #13',
    'merge #12 then #13',
    'merge #12 to #13',
    'merge #12 through #13',
    'merge #12-#13',
    'merge #12 - #13',
    'merge #12\u2013#13',
    'merge #12..#13',
    'merge PRs 12-13',
    'merge PRs 12 to 13',
    'merge #12 and 13',
    'merge #12 #13',
    'merge #12 and it',
    'merge it and #13',
    'merge #12 and #13 and',
    'merge #12, #13 and close #14',
    'merge #12 and #13 and delete the branch',
    'merge #12 and #13. Not #13.',
    'merge #12 and #13. Wait for CI.',
    'merge #12 and #13?',
    'should we merge #12 and #13?',
    'merge #12 and https://github.com/acme/other/pull/13',
    'merge https://github.com/acme/other/pull/12 and #13',
  ])('asks for every PR when a list is not plain: %s', text => {
    expect(instructsMerge(text, '12', PLACE)).toBe(false);
    expect(instructsMerge(text, '13', PLACE)).toBe(false);
  });

  it('does not read a thousands separator as a list', () => {
    for (const text of ['merge PRs 1,234', 'merge PRs 1,234 and 5']) {
      for (const number of ['1', '234', '5']) expect(instructsMerge(text, number, PLACE), text).toBe(false);
    }
    expect(instructsMerge('merge PRs 1, 234 and 5', '234', PLACE)).toBe(true);
  });

  it('reads a repeated lead-in in linear time', () => {
    expect(instructsMerge('go ahead and merge #12', '12', PLACE)).toBe(true);
    // Few enough repeats that an ambiguous lead-in, which doubles the time with each one, fails here, not hangs.
    const started = performance.now();
    expect(instructsMerge(`${'go ahead and '.repeat(28)}look at #12`, '12', PLACE)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('does not take digits in a repository name for a listed PR', () => {
    const place = { ...PLACE, repo: 'acme/app7' };
    const text = 'merge https://github.com/acme/app7/pull/12 and #13';
    expect(instructsMerge(text, '13', place)).toBe(true);
    expect(instructsMerge(text, '7', place)).toBe(false);
  });

  it('needs the verb and the PR in the same sentence', () => {
    expect(instructsMerge('Review #12. Then merge the other one.', '12', { ...PLACE, trackedPr: null })).toBe(false);
  });
});

describe('floorCover', () => {
  it('covers a floor ask the latest typed turn plainly asks for', () => {
    expect(coverOf({})).toEqual({
      by: 'instructed',
      codes: ['pr-merge'],
      targets: ['pr-merge:acme/app#12'],
      messageId: 'm1',
      parts: { commands: [0], call: true },
    });
  });

  it('asks with no typed turn: tool output, files, pages, other sessions and earlier turns never reach it', () => {
    expect(coverOf({ turn: null })).toBeNull();
  });

  it('asks when the turn names another target or is vague', () => {
    expect(coverOf({ turn: { messageId: 'm1', at: TYPED_AT, text: 'merge #13' } })).toBeNull();
    expect(coverOf({ turn: { messageId: 'm1', at: TYPED_AT, text: 'wrap this up' } })).toBeNull();
  });

  it('never covers a force-push by instruction: that needs a saved rule or the card', () => {
    expect(
      coverOf({
        floor: floorAsk('force-push'),
        command: 'git push --force origin main',
        turn: { messageId: 'm1', at: TYPED_AT, text: 'force-push main' },
      })
    ).toBeNull();
  });

  it('asks unless the merge runs in the chat repository', () => {
    expect(coverOf({ place: { repo: null, trackedPr: null, ghPicksOrigin: false } })).toBeNull();
    expect(coverOf({ command: 'gh pr merge 12 --repo acme/other' })).toBeNull();
    expect(coverOf({ command: 'gh pr merge 12 --repo acme/app' })).toMatchObject({ by: 'instructed' });
  });

  it('runs one merge per call: a call merging two PRs asks', () => {
    expect(
      coverOf({
        command: 'gh pr merge 12 && gh pr merge 13',
        turn: { messageId: 'm1', at: TYPED_AT, text: 'merge #12' },
      })
    ).toBeNull();
  });

  it('runs a target once per instruction', () => {
    expect(coverOf({ spent: new Set(['pr-merge:acme/app#12']) })).toBeNull();
  });

  describe('a list of pull requests', () => {
    const turn = { messageId: 'm1', at: TYPED_AT, text: 'merge #12 and #13' };

    it('covers each named PR once, in its own call', () => {
      const spent = new Set(['pr-merge:acme/app#12']);
      expect(coverOf({ turn })).toMatchObject({ targets: ['pr-merge:acme/app#12'] });
      expect(coverOf({ turn, spent })).toBeNull();
      expect(coverOf({ turn, spent, command: 'gh pr merge 13' })).toMatchObject({ targets: ['pr-merge:acme/app#13'] });
      expect(coverOf({ turn, command: 'gh pr merge 14' })).toBeNull();
    });

    it('keeps every other check on each PR', () => {
      expect(coverOf({ turn, command: 'gh pr merge 12 && gh pr merge 13' })).toBeNull();
      expect(coverOf({ turn, command: 'gh pr merge 13 --repo acme/other' })).toBeNull();
      expect(coverOf({ turn, command: 'gh pr merge 13 --admin' })).toBeNull();
      expect(coverOf({ turn, command: 'gh pr merge 13 --delete-branch' })).toBeNull();
      expect(coverOf({ turn, place: { ...PLACE, ghPicksOrigin: false } })).toBeNull();
    });

    it('never covers a force-push', () => {
      expect(coverOf({ turn, floor: floorAsk('force-push'), command: 'git push --force origin main' })).toBeNull();
    });
  });

  it('covers only the consentable floor codes, and only when every stop is one', () => {
    expect(coverOf({ floor: floorAsk('pr-merge', 'credential-outbound') })).toBeNull();
    expect(coverOf({ floor: floorAsk('protected-location'), command: 'gh pr merge 12' })).toBeNull();
    expect(coverOf({ irreversible: true })).toBeNull();
    expect(coverOf({ floor: { kind: 'clear' } })).toBeNull();
    expect(coverOf({ floor: { kind: 'refuse', reason: 'no' } })).toBeNull();
  });

  it('asks when the floor saw an action this file did not bind', () => {
    expect(coverOf({ floor: floorAsk('pr-merge', 'force-push') })).toBeNull();
    expect(coverOf({ command: 'glab mr merge 12' })).toBeNull();
  });

  it('covers a floor ask through a saved allow rule that names the action', () => {
    expect(coverOf({ turn: null, savedRules: ['Bash(gh pr merge:*)'] })).toEqual({
      by: 'saved-rule',
      codes: ['pr-merge'],
      rule: 'Bash(gh pr merge:*)',
      parts: { commands: [0], call: true },
    });
    expect(
      coverOf({
        turn: null,
        floor: floorAsk('force-push'),
        command: 'git push --force origin main',
        savedRules: ['Bash(git push --force:*)'],
      })
    ).toMatchObject({ by: 'saved-rule' });
  });

  it('asks when the only rule is broader than the action', () => {
    for (const rule of ['Bash(gh:*)', 'Bash(gh pr:*)', 'Bash(*)', 'Bash', 'OutsideSandbox', 'SandboxEscape']) {
      expect(coverOf({ turn: null, savedRules: [rule] }), rule).toBeNull();
    }
    expect(
      coverOf({
        turn: null,
        floor: floorAsk('force-push'),
        command: 'git push --force origin main',
        savedRules: ['Bash(git push:*)'],
      })
    ).toBeNull();
  });

  it('covers only by a rule that names the part itself', () => {
    expect(coverOf({ turn: null, savedRules: ['Bash(gh pr merge 12 --squash)'] })).toMatchObject({ by: 'saved-rule' });
    expect(coverOf({ turn: null, savedRules: ['Bash(gh pr merge 13)'] })).toBeNull();
    expect(coverOf({ turn: null, savedRules: ['Bash(gh pr view:*)', 'Bash(gh:*)'] })).toBeNull();
  });

  it('keeps a rule from covering a form the matcher cannot bind', () => {
    expect(coverOf({ turn: null, command: 'gh pr merge 12 --admin', savedRules: ['Bash(gh pr merge:*)'] })).toBeNull();
  });
});

describe('decideCall: a covered floor ask', () => {
  const MERGE_PROMPT: ApprovalPrompt = {
    detail: 'gh pr merge 12 --squash',
    key: 'bash',
    reasons: ['Merges a pull request into a branch others share.'],
    reasonCodes: ['pr-merge'],
    stopCodes: { auto: ['pr-merge'], full: ['pr-merge'] },
    effects: ['write'],
  };
  const gate = {
    allowedPatterns: () => [],
    isStanding: () => null,
    coversCommands: () => false,
    coversShape: () => false,
    uncoveredDirectories: () => [],
  } as unknown as ApprovalGate;
  const ruleSet = (allow: string | null, list: 'allow' | 'ask' = 'allow', source = 'desktop-user') =>
    ({
      size: allow ? 1 : 0,
      rules: allow ? [{ text: allow, list, source: { id: source } }] : [],
      evaluate: () =>
        allow ? { decision: list, rule: { text: allow, list, source: { id: source } } } : { decision: null },
      shellParts: () => null,
      wholeToolAllow: () => null,
      coversFolder: () => false,
    }) as unknown as PermissionRuleSet;
  // The shell scan lists the command's parts; the floor's merge parts must match what statedConsent.ts bound.
  const scanned = (command: string, prompt: ApprovalPrompt = MERGE_PROMPT): ApprovalPrompt => ({
    ...prompt,
    always: {
      namespace: 'bash_execute',
      commands: unreadShellParts(command).map(text => ({ text, pattern: text, coverable: false })),
      directories: [],
    },
  });
  const run = (overrides: Partial<Parameters<typeof decideCall>[0]> = {}) =>
    decideCall({
      name: 'bash_execute',
      prompt: scanned(overrides.command ?? 'gh pr merge 12 --squash', overrides.prompt ?? MERGE_PROMPT),
      subject: { tool: 'bash_execute' } as unknown as PermissionSubject,
      rules: undefined,
      command: 'gh pr merge 12 --squash',
      mode: 'auto',
      looping: false,
      gate,
      sessionId: 's',
      turn: { messageId: 'm1', at: TYPED_AT, text: 'merge #12' },
      place: PLACE,
      ...overrides,
      ...(overrides.prompt === undefined
        ? {}
        : { prompt: scanned(overrides.command ?? 'gh pr merge 12 --squash', overrides.prompt) }),
    });

  it('runs without a card after a clear instruction for that target', () => {
    const decided = run();
    expect(decided.decision.verdict).toBe('allow');
    expect(decided.decision.parts.some(part => part.step === 'instructed')).toBe(true);
    expect(decided.floorCover).toMatchObject({ by: 'instructed', codes: ['pr-merge'] });
  });

  it('runs in Full access too, and asks in Ask mode whatever was typed', () => {
    expect(run({ mode: 'full' }).decision.verdict).toBe('allow');
    expect(run({ mode: 'ask' }).decision.verdict).toBe('ask');
  });

  it('asks with no typed turn, a vague one, or another target', () => {
    expect(run({ turn: null }).decision.verdict).toBe('ask');
    expect(run({ turn: { messageId: 'm1', at: TYPED_AT, text: 'finish up' } }).decision.verdict).toBe('ask');
    expect(run({ turn: { messageId: 'm1', at: TYPED_AT, text: 'merge #13' } }).decision.verdict).toBe('ask');
  });

  it('asks again once the instruction ran that target', () => {
    expect(run({ spentTargets: new Set(['pr-merge:acme/app#12']) }).decision.verdict).toBe('ask');
  });

  it('asks on a repeated call in Approve for me', () => {
    const decided = run({ looping: true });
    expect(decided.decision.verdict).toBe('ask');
    expect(decided.decision.parts.find(part => part.verdict === 'ask')?.step).toBe('loop');
  });

  it('runs under a saved allow rule naming the action, in every mode, and asks with no matching rule', () => {
    for (const mode of ['ask', 'auto', 'full'] as const) {
      const decided = run({ mode, turn: null, rules: ruleSet('Bash(gh pr merge:*)') });
      expect(decided.decision.verdict, mode).toBe('allow');
      expect(decided.decision.parts.some(part => part.step === 'floor-rule')).toBe(true);
    }
    expect(run({ turn: null, rules: ruleSet(null) }).decision.verdict).toBe('ask');
    expect(run({ turn: null, rules: ruleSet('Bash(gh:*)') }).decision.verdict).toBe('ask');
    expect(run({ turn: null, rules: ruleSet('Bash(*)') }).decision.verdict).toBe('ask');
  });

  it('takes a rule saved in the app for a project, never one read from a settings file in the repository', () => {
    const projectRule = ruleSet('Bash(gh pr merge:*)', 'allow', 'desktop-project:/work/app');
    expect(run({ turn: null, rules: projectRule }).decision.verdict).toBe('allow');
    for (const source of ['cc-project:/work/app', 'cc-project-local:/work/app', 'cc-user']) {
      expect(run({ turn: null, rules: ruleSet('Bash(gh pr merge:*)', 'allow', source) }).decision.verdict, source).toBe(
        'ask'
      );
    }
  });

  it('keeps an ask rule asking, instruction or not', () => {
    expect(run({ rules: ruleSet('Bash(gh pr merge:*)', 'ask') }).decision.verdict).toBe('ask');
  });

  it('keeps every other effect of the call: session code run outside the sandbox still asks', () => {
    const decided = run({ prompt: { ...MERGE_PROMPT, effects: ['write', 'session-code-outside'] } });
    expect(decided.decision.verdict).toBe('ask');
    expect(decided.decision.parts.find(part => part.verdict === 'ask')?.effect).toBe('session-code-outside');
  });

  it('keeps refused commands refused', () => {
    const decided = run({
      command: 'sudo gh pr merge 12',
      turn: { messageId: 'm1', at: TYPED_AT, text: 'sudo merge #12' },
    });
    expect(decided.decision.verdict).toBe('deny');
    expect(decided.floorCover).toBeNull();
  });

  it('keeps an irreversible call asking', () => {
    expect(run({ prompt: { ...MERGE_PROMPT, irreversible: true } }).decision.verdict).toBe('ask');
  });
});

describe('review round: binding and sentence shape', () => {
  it('covers an instructed merge only when the merge is the whole call', () => {
    for (const command of [
      'export GH_REPO=acme/other; gh pr merge 12',
      'gh repo set-default acme/other && gh pr merge 12',
      'gh pr merge 12; echo x > .claude/settings.local.json',
      'gh pr merge 12 && gh pr view 12',
    ]) {
      expect(coverOf({ command }), command).toBeNull();
    }
    expect(coverOf({ command: 'gh pr merge 12 --squash' })).toMatchObject({ by: 'instructed' });
  });

  it('reads a line break inside a sentence as part of it', () => {
    expect(instructsMerge('Do not\nmerge #12', '12', PLACE)).toBe(false);
    expect(instructsMerge('- merge #12\n- not #13', '12', PLACE)).toBe(false);
  });

  it('takes only a sentence that is an instruction to merge', () => {
    for (const text of [
      'Explain the merge conflict in #12',
      'Summarise the merge of PR 12',
      'merge #12 looks scary, hold on',
      'Hold off. Merge #12 is risky.',
      'I wonder how you would merge #12',
      'merge #12 into the release notes draft',
    ]) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(false);
    }
    for (const text of [
      'ok, merge #12',
      'Yes please merge #12 now',
      'go ahead and squash and merge PR 12 and delete the branch',
      'LGTM, merge it.',
      'could you rebase and merge #12?',
    ]) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(true);
    }
  });

  it('counts an assignment alone as a part of the call, so an instruction never covers it', () => {
    for (const assignment of ['PATH=./bin:$PATH', 'HOME=/tmp/x', 'GH_REPO=other/app', 'GH_HOST=example.test']) {
      for (const join of ['; ', '\n']) {
        const command = `${assignment}${join}gh pr merge 12`;
        expect(coverOf({ command }), command).toBeNull();
      }
    }
  });

  it('asks when a short hedge with no target of its own comes just before the merge', () => {
    for (const text of ["please don't.\n\nmerge #12", 'No.\n\nmerge #12', 'Stop. Merge #12.', 'wait\n\nmerge #12']) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(false);
    }
    expect(instructsMerge('Thanks.\n\nmerge #12', '12', PLACE)).toBe(true);
  });

  it('asks when a short hedge with no target of its own comes just after the merge', () => {
    for (const text of [
      'merge #12. Wait.',
      'merge #12.\n\nActually no.',
      'merge #12. Never mind.',
      'merge #12. Stop.',
    ]) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(false);
    }
    expect(instructsMerge('merge #12. Thanks.', '12', PLACE)).toBe(true);
  });

  it('covers only when nothing but a closer follows the merge sentence', () => {
    for (const text of [
      'merge #12. On second thought, leave it.',
      'merge #12. Actually, also update the changelog first.',
      'merge #12. Then update the changelog.',
      "merge #12. Don't squash.",
    ]) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(false);
    }
    for (const text of ['merge #12. Thanks!', 'Thanks. merge #12. Cheers.', 'merge #12. Thank you \u{1F64F}']) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(true);
    }
  });

  it('reads a closer as written: another script, emoji, digit or question mark after it asks', () => {
    for (const text of [
      'merge #12. Thanks \u3084\u3081\u3066',
      'merge #12. Please \u043d\u0435 \u043d\u0430\u0434\u043e.',
      'merge #12. Do it \u274C',
      'merge #12. Do it \u{1F645}',
      'merge #12. Do it?',
      'merge #12. Go ahead?',
      'merge #12. Please, 13.',
    ]) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(false);
    }
    for (const text of [
      'merge #12. Thank you \u{1F64F}',
      'merge #12. Thanks!',
      'merge #12. LGTM!!!',
      'merge #12. Please. Do it. Ship it.',
    ]) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(true);
    }
  });

  it('covers only a message that says just that: one merge sentence and closers', () => {
    for (const text of [
      'Don\u2019t. merge #12',
      'Please don\u2019t. Merge #12.',
      'Don\u2019t:\n\nmerge #12',
      'Do not under any circumstances. merge #12.',
      'The bot wrote:\n\nmerge #12',
      'N\u043e. merge #12',
      'No. Thanks. merge #12',
      'CI is green. Merge #12.',
      "Don't merge #13. Merge #12.",
      'Don\u2019t merge #12',
    ]) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(false);
    }
    for (const text of [
      'Thanks. merge #12. Cheers.',
      'LGTM. Merge #12.',
      'ok, merge #12',
      'merge #12. Thanks!',
      'Great! Merge it. Thank you \u{1F64F}',
    ]) {
      expect(instructsMerge(text, '12', PLACE), text).toBe(true);
    }
  });

  it('cannot bind a merge part with words bash expands later: braces, globs, ~', () => {
    for (const command of [
      'gh pr merge 12 --body {x,--admin}',
      'gh pr merge 12 --body {x,-R,other/app}',
      'gh pr merge 12 --subject x*',
      'gh pr merge 12 --body ~',
      'gh pr merge 12 --body ~/x',
      'gh pr merge 12 --body [a]',
      'gh pr merge 12 --body x?',
      'gh pr merge 12 --subject fix[skip]',
      'gh pr merge 12 --body 1{2,3}',
      'gh pr merge 12 --body "x" [1]2',
      'gh pr merge 12 --body "x"[1]2',
      'gh pr merge 12 --body \\"[x]',
      'gh pr merge 12 --body "fix \\" [x]"',
      'gh pr merge 12 --body "unterminated [x]',
      "gh pr merge 12 --body 'unterminated",
    ]) {
      expect(consentTargets(command), command).toBeNull();
      expect(coverOf({ command }), command).toBeNull();
      expect(coverOf({ command, turn: null, savedRules: ['Bash(gh pr merge:*)'] }), command).toBeNull();
    }
  });

  it('binds a merge whose brace and glob characters sit inside complete quotes, which bash leaves alone', () => {
    for (const command of [
      'gh pr merge 12 --subject "fix [skip ci]"',
      "gh pr merge 12 --body 'what now?'",
      "gh pr merge 12 --body 'see ~/x'",
      'gh pr merge 12 --body "- a * b"',
      'gh pr merge 12 --body "use {a,b}"',
      "gh pr merge 12 --body '{x,--admin}'",
      'gh pr merge 12 --body "it\'s [x]"',
      'gh pr merge 12 --body \'say "hi" [x]\'',
      'gh pr merge 12 --body a~b',
    ]) {
      expect(consentTargets(command), command).toMatchObject([MERGE_12]);
      expect(coverOf({ command, turn: null, savedRules: ['Bash(gh pr merge:*)'] }), command).toMatchObject({
        by: 'saved-rule',
      });
    }
  });

  it('cannot bind when unquoted text holds anything but printable ASCII and tab, which bash does not split on', () => {
    for (const command of [
      'gh pr merge --subject x\u00a012',
      'gh pr merge -t x\u00a012',
      'gh pr merge --subject x\r12',
      'gh pr merge --subject x\f12',
      'gh pr merge --subject x\u300012',
      'gh pr merge 12 --subject caf\u00e9',
    ]) {
      expect(consentTargets(command), JSON.stringify(command)).toBeNull();
      expect(coverOf({ command }), JSON.stringify(command)).toBeNull();
      expect(coverOf({ command, turn: null, savedRules: ['Bash(gh pr merge:*)'] }), JSON.stringify(command)).toBeNull();
    }
    const quoted = 'gh pr merge 12 --subject "caf\u00e9 \u00a0 ok"';
    expect(coverOf({ command: quoted, turn: null, savedRules: ['Bash(gh pr merge:*)'] })).toMatchObject({
      by: 'saved-rule',
    });
    expect(coverOf({ command: 'gh pr merge 12\t--squash' })).toMatchObject({ by: 'instructed' });
  });

  it('cannot bind a trailing odd character, a whole empty quoted word, or a word-starting #', () => {
    for (const command of [
      'gh pr merge 12\u00a0',
      'gh pr merge -t a 12\u00a0',
      'gh pr merge 12\r',
      'gh pr merge 12\f',
      'gh pr merge 12\v',
      'gh pr merge 12 ""',
      "gh pr merge '' 12",
      'gh pr merge 12 --body ""',
      'gh pr merge -t # 12',
    ]) {
      expect(consentTargets(command), JSON.stringify(command)).toBeNull();
      expect(coverOf({ command }), JSON.stringify(command)).toBeNull();
      expect(coverOf({ command, turn: null, savedRules: ['Bash(gh pr merge:*)'] }), JSON.stringify(command)).toBeNull();
    }
    for (const command of [
      'gh pr merge 12',
      'gh pr merge 12 --squash ',
      'gh pr merge 12 --squash\n',
      'gh pr merge 12 --subject "a # b"',
      'gh pr merge 12 --subject "x\u00a0"',
      'gh pr merge 12 --subject 12#x',
    ]) {
      expect(coverOf({ command }), JSON.stringify(command)).toMatchObject({ by: 'instructed' });
      expect(
        coverOf({ command, turn: null, savedRules: ['Bash(gh pr merge:*)'] }),
        JSON.stringify(command)
      ).toMatchObject({
        by: 'saved-rule',
      });
    }
  });

  it('cannot bind a line continuation or any empty quoted span in a merge part', () => {
    for (const command of [
      'gh pr merge --squash \\\r\n12',
      'gh pr merge -t x \\\r\n12',
      'gh pr merge 12 \\\n--squash',
      'gh pr merge 12 """"',
      'gh pr merge 12 ""\'\'',
      'gh pr merge 12 --subject ""x',
    ]) {
      expect(consentTargets(command), JSON.stringify(command)).toBeNull();
      expect(coverOf({ command }), JSON.stringify(command)).toBeNull();
      expect(coverOf({ command, turn: null, savedRules: ['Bash(gh pr merge:*)'] }), JSON.stringify(command)).toBeNull();
    }
    for (const command of ['gh pr merge 12 --subject "x"', 'gh pr merge 12 --squash ', 'gh pr merge 12 --squash\n']) {
      expect(coverOf({ command }), JSON.stringify(command)).toMatchObject({ by: 'instructed' });
    }
  });

  it('covers no instruction in a command with a line continuation', () => {
    expect(coverOf({ command: 'gh pr merge 12 \\\n--squash' })).toBeNull();
    expect(coverOf({ command: 'gh pr merge 12 --squash' })).toMatchObject({ by: 'instructed' });
  });

  it('covers an instruction only where gh, given no repo, picks the origin checked', () => {
    expect(coverOf({ place: { ...PLACE, ghPicksOrigin: false } })).toBeNull();
    expect(
      coverOf({ command: 'gh pr merge 12 --repo acme/app', place: { ...PLACE, ghPicksOrigin: false } })
    ).toMatchObject({ by: 'instructed' });
  });

  it('covers deleting the branch only when the message asks for it; a saved rule still does', () => {
    const command = 'gh pr merge 12 --squash -d';
    expect(coverOf({ command })).toBeNull();
    expect(
      coverOf({ command, turn: { messageId: 'm1', at: TYPED_AT, text: 'merge #12 and delete the branch' } })
    ).toMatchObject({
      by: 'instructed',
    });
    expect(coverOf({ command, turn: null, savedRules: ['Bash(gh pr merge:*)'] })).toMatchObject({ by: 'saved-rule' });
  });
});
