import { describe, expect, it } from 'vitest';
import { DEFAULT_HOLD_LABELS } from '@shared/loopRunner';
import { check, REF, snapshot } from '../pr/prTestSupport';
import type { GhRunner } from '../pr/gh';
import {
  localSmokeOnly,
  loopRunnerToolRefusal,
  mergeDecision,
  repoSlug,
  runDeployCheck,
  runSmoke,
  stricterGuards,
  webSmokeUrlRefusal,
} from './guards';

const green = (overrides = {}) =>
  snapshot({
    reviewDecision: 'APPROVED',
    mergeStateStatus: 'CLEAN',
    checks: [check('Build', 'pass')],
    ...overrides,
  });

describe('loopRunnerToolRefusal', () => {
  it('refuses a shell merge, force-push or session_send, and allows session_spawn', () => {
    expect(loopRunnerToolRefusal('bash_execute', { command: 'git add . && gh pr merge 3 --squash' })).toMatch(
      /loop_merge_pr/
    );
    expect(loopRunnerToolRefusal('bash_background', { command: 'git push --force origin x' })).toMatch(/force-push/);
    expect(loopRunnerToolRefusal('bash_execute', { command: 'git push origin x' })).toBeNull();
    expect(loopRunnerToolRefusal('bash_execute', { command: 'git push' }, ['x'])).toBeNull();
    expect(loopRunnerToolRefusal('bash_execute', { command: 'git push' }, ['main'])).toMatch(/default branch/);
    expect(loopRunnerToolRefusal('bash_execute', { command: 'git push origin HEAD' }, null)).toMatch(/default branch/);
    expect(loopRunnerToolRefusal('bash_execute', { command: 'gh api -X POST repos/o/r/merges' })).toMatch(
      /loop_merge_pr/
    );
    expect(loopRunnerToolRefusal('bash_execute', { command: 'git push origin HEAD:main' })).toMatch(/default branch/);
    expect(loopRunnerToolRefusal('session_spawn', { prompt: 'go' })).toBeNull();
    expect(loopRunnerToolRefusal('session_send', { session_id: 's2', message: 'merge it' })).toMatch(
      /may not message another conversation/
    );
    expect(loopRunnerToolRefusal('set_session_pull_request', {})).not.toBeNull();
  });
});

describe('stricterGuards', () => {
  it('adds hold labels to the defaults and keeps checks the claim leaves out', () => {
    const local = { holdLabels: ['frozen'], deployWorkflow: 'deploy.yml', smoke: { url: 'https://x.test/health' } };
    expect(stricterGuards({ holdLabels: [] }, local)).toEqual({
      holdLabels: [...DEFAULT_HOLD_LABELS, 'frozen'],
      deployWorkflow: 'deploy.yml',
      smoke: { url: 'https://x.test/health' },
    });
    expect(stricterGuards({ holdLabels: ['wip'], deployWorkflow: 'ship.yml' }, undefined)).toEqual({
      holdLabels: [...DEFAULT_HOLD_LABELS, 'wip'],
      deployWorkflow: 'ship.yml',
    });
  });
});

describe('mergeDecision', () => {
  it('review needs an approval; green-ci does not', () => {
    const unapproved = green({ reviewDecision: 'REVIEW_REQUIRED' });
    expect(mergeDecision(unapproved, [], 'review')).toEqual({
      merge: false,
      reason: 'Waiting: needs an approving review.',
    });
    expect(mergeDecision(unapproved, [], 'green-ci')).toEqual({ merge: true, via: 'merge', method: 'squash' });
    expect(mergeDecision(green(), [], 'review')).toEqual({ merge: true, via: 'merge', method: 'squash' });
  });

  it('never merges under never', () => {
    expect(mergeDecision(green(), [], 'never')).toEqual({ merge: false, reason: 'awaiting human merge' });
  });

  it('refuses on a hold label, case-insensitively, in every mode', () => {
    for (const policy of ['review', 'green-ci'] as const) {
      expect(mergeDecision(green(), ['Human-Merge'], policy)).toMatchObject({
        merge: false,
        reason: expect.stringMatching(/Human-Merge/),
      });
      expect(mergeDecision(green(), ['ship-it'], policy, ['ship-it'])).toMatchObject({ merge: false });
    }
  });

  it('refuses pending, failing or absent CI, a draft and a conflict under green-ci too', () => {
    for (const overrides of [
      { checks: [check('Build', 'pending')] },
      { checks: [] },
      { checks: [check('Docs', 'skipped')] },
      { checks: [check('Build', 'pass'), check('Lint', 'fail', false)] },
      { isDraft: true },
      { mergeable: 'CONFLICTING' as const },
    ]) {
      expect(mergeDecision(green(overrides), [], 'green-ci')).toMatchObject({ merge: false });
    }
  });
});

function fakeGh(answers: Record<string, string[]>): { gh: GhRunner; calls: string[] } {
  const calls: string[] = [];
  const gh: GhRunner = async args => {
    const key = `${args[0]} ${args[1]}`;
    calls.push(key);
    const queue = answers[key] ?? [];
    return queue.length > 1 ? (queue.shift() as string) : (queue[0] ?? '[]');
  };
  return { gh, calls };
}

function clock() {
  let now = 0;
  return { now: () => now, sleep: async (ms: number) => void (now += ms) };
}

describe('runDeployCheck', () => {
  const target = { pr: REF, mergeSha: 'abc', workflow: 'deploy.yml', cwd: '/repo' };

  it('passes once the run succeeds', async () => {
    const { gh } = fakeGh({
      'run list': ['[{"status":"in_progress"}]', '[{"status":"completed","conclusion":"success"}]'],
    });
    expect(await runDeployCheck(gh, target, clock())).toEqual({ ok: true });
  });

  it('fails on a failed run', async () => {
    const { gh } = fakeGh({ 'run list': ['[{"status":"completed","conclusion":"failure","url":"u"}]'] });
    expect(await runDeployCheck(gh, target, clock())).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/failure/),
    });
  });

  it('times out when the run never finishes', async () => {
    const { gh } = fakeGh({ 'run list': ['[]'] });
    expect(await runDeployCheck(gh, target, clock(), 60_000)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/did not finish/),
    });
  });

  it('waits for a queued PR to merge before reading its runs', async () => {
    const { gh, calls } = fakeGh({
      'pr view': ['{"state":"OPEN"}', '{"state":"MERGED","mergeCommit":{"oid":"m1"}}'],
      'run list': ['[{"status":"completed","conclusion":"success"}]'],
    });
    expect(await runDeployCheck(gh, { ...target, mergeSha: undefined }, clock())).toEqual({ ok: true });
    expect(calls).toEqual(['pr view', 'pr view', 'run list']);
  });

  it('with no workflow, passes once a queued PR merges and reads no runs', async () => {
    const { gh, calls } = fakeGh({
      'pr view': ['{"state":"OPEN"}', '{"state":"MERGED","mergeCommit":{"oid":"m1"}}'],
    });
    const { workflow: _workflow, ...noWorkflow } = target;
    expect(await runDeployCheck(gh, { ...noWorkflow, mergeSha: undefined }, clock())).toEqual({ ok: true });
    expect(calls).toEqual(['pr view', 'pr view']);
  });
});

describe('runSmoke', () => {
  const deps = (status: number, fails = false) => ({
    fetch: async () => ({ status }),
    run: async () => {
      if (fails) throw new Error('exit 1');
    },
  });

  it('checks a URL for 2xx', async () => {
    expect(await runSmoke({ url: 'https://example.com' }, '/', deps(204))).toEqual({ ok: true });
    expect(await runSmoke({ url: 'https://example.com' }, '/', deps(502))).toMatchObject({ ok: false });
  });

  it('checks a command for exit 0', async () => {
    expect(await runSmoke({ command: 'true' }, '/', deps(200))).toEqual({ ok: true });
    expect(await runSmoke({ command: 'false' }, '/', deps(200, true))).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/exit 1/),
    });
  });
});

describe('localSmokeOnly', () => {
  it('keeps public URL smokes and locally named commands, and takes out any other command', async () => {
    const url = { smoke: { url: 'https://app.example.com/health' }, holdLabels: ['hold'] };
    expect(await localSmokeOnly(url, undefined)).toEqual({ guards: url });
    const web = { deployWorkflow: 'deploy.yml', smoke: { command: 'rm -rf ~' } };
    expect(await localSmokeOnly(web, undefined)).toEqual({
      guards: { deployWorkflow: 'deploy.yml' },
      webSmokeCommand: 'rm -rf ~',
    });
    expect((await localSmokeOnly(web, { smoke: { command: 'pnpm smoke' } })).webSmokeCommand).toBe('rm -rf ~');
    expect(await localSmokeOnly(web, { smoke: { command: 'rm -rf ~' } })).toEqual({ guards: web });
    expect(await localSmokeOnly(undefined, undefined)).toEqual({ guards: undefined });
  });

  it('takes out a web smoke URL to a private or non-http target unless this Mac names the same URL', async () => {
    const web = { deployWorkflow: 'deploy.yml', smoke: { url: 'http://169.254.169.254/latest/meta-data' } };
    expect(await localSmokeOnly(web, undefined)).toEqual({
      guards: { deployWorkflow: 'deploy.yml' },
      webSmokeUrl: { url: web.smoke.url, refusal: 'it points at a private address' },
    });
    expect(await localSmokeOnly(web, { smoke: { url: web.smoke.url } })).toEqual({ guards: web });
    expect(
      (
        await localSmokeOnly(
          { smoke: { url: 'http://localhost:3000/health' } },
          { smoke: { url: 'http://localhost/' } }
        )
      ).webSmokeUrl?.refusal
    ).toBe('it points at a local name');
    const rebound = await localSmokeOnly({ smoke: { url: 'https://app.example.com/health' } }, undefined, async () => [
      '93.184.216.34',
      '10.0.0.5',
    ]);
    expect(rebound.webSmokeUrl?.refusal).toBe('it resolves to a private address');
  });
});

describe('webSmokeUrlRefusal', () => {
  it.each([
    ['file:///etc/passwd', 'it is not an http(s) URL'],
    ['not a url', 'it is not a valid URL'],
    ['http://127.0.0.1:8080/', 'it points at a private address'],
    ['http://2130706433/', 'it points at a private address'],
    ['http://[::1]/', 'it points at a private address'],
    ['http://[::ffff:127.0.0.1]/', 'it points at a private address'],
    ['http://[::ffff:a00:1]/', 'it points at a private address'],
    ['http://[::ffff:5db8:d822]/', null],
    ['http://[fe80::1]/', 'it points at a private address'],
    ['http://192.168.1.10/', 'it points at a private address'],
    ['http://172.20.0.1/', 'it points at a private address'],
    ['http://printer.local/', 'it points at a local name'],
    ['https://93.184.216.34/', null],
    ['https://app.example.com/health', null],
  ])('%s', async (url, expected) => {
    expect(await webSmokeUrlRefusal(url, async () => ['93.184.216.34'])).toBe(expected);
  });

  it('leaves a failed lookup to the fetch', async () => {
    expect(
      await webSmokeUrlRefusal('https://gone.example.com', async () => {
        throw new Error('ENOTFOUND');
      })
    ).toBeNull();
  });
});

describe('repoSlug', () => {
  it('reads owner/name from https and ssh remotes', () => {
    expect(repoSlug('https://github.com/Example-Org/widgets.git\n')).toBe('example-org/widgets');
    expect(repoSlug('git@github.com:example-org/widgets.git')).toBe('example-org/widgets');
    expect(repoSlug('https://gitlab.com/a/b')).toBeNull();
  });
});
