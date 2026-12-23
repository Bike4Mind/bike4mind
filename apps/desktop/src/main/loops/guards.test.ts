import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOLD_LABELS } from '@shared/loopRunner';
import { check, REF, snapshot } from '../pr/prTestSupport';
import type { GhRunner } from '../pr/gh';
import {
  localSmokeOnly,
  loopRunnerToolRefusal,
  mergeDecision,
  publicOnlyLookup,
  realSmokeDeps,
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
    expect(await runSmoke({ url: 'https://example.com' }, '/', true, deps(204))).toEqual({ ok: true });
    expect(await runSmoke({ url: 'https://example.com' }, '/', true, deps(502))).toMatchObject({ ok: false });
  });

  it('follows a redirect only while every hop stays on a public address', async () => {
    const hops = (chain: Record<string, string>) => ({
      fetch: vi.fn(async (url: string) => ({
        status: chain[url] ? 302 : 200,
        headers: { get: () => chain[url] ?? null },
      })),
      run: async () => undefined,
      lookup: async (host: string) => (host === 'rebind.example.com' ? ['127.0.0.1'] : ['93.184.216.34']),
    });
    const ok = hops({ 'https://example.com/': '/health' });
    expect(await runSmoke({ url: 'https://example.com/' }, '/', true, ok)).toEqual({ ok: true });
    expect(ok.fetch).toHaveBeenLastCalledWith(
      'https://example.com/health',
      expect.objectContaining({ redirect: 'manual' })
    );

    for (const target of ['http://127.0.0.1:8080/admin', 'http://rebind.example.com/']) {
      const blocked = hops({ 'https://example.com/': target });
      const result = await runSmoke({ url: 'https://example.com/' }, '/', true, blocked);
      expect(result).toEqual({
        ok: false,
        reason: 'smoke check failed: https://example.com/ redirected to an address this Mac does not fetch',
      });
      expect(blocked.fetch).toHaveBeenCalledTimes(1);
    }

    const local = hops({ 'http://localhost:3000/': 'http://localhost:3000/health' });
    expect(await runSmoke({ url: 'http://localhost:3000/' }, '/', false, local)).toEqual({ ok: true });

    const loop = hops({ 'https://example.com/a': '/b', 'https://example.com/b': '/a' });
    expect(await runSmoke({ url: 'https://example.com/a' }, '/', true, loop)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/redirected more than/),
    });
  });

  it('asks for a public address on every hop, except for a URL this Mac named itself', async () => {
    const fetch = vi.fn(async () => ({ status: 200 }));
    const smoke = { fetch, run: async () => undefined, lookup: async () => ['93.184.216.34'] };
    await runSmoke({ url: 'https://example.com/' }, '/', true, smoke);
    expect(fetch).toHaveBeenLastCalledWith('https://example.com/', expect.objectContaining({ publicOnly: true }));
    await runSmoke({ url: 'http://localhost:3000/' }, '/', false, smoke);
    expect(fetch).toHaveBeenLastCalledWith('http://localhost:3000/', expect.objectContaining({ publicOnly: false }));
  });

  it('refuses a web URL whose host turned private after the claim was checked', async () => {
    const fetch = vi.fn(async () => ({ status: 200 }));
    const smoke = { fetch, run: async () => undefined, lookup: async () => ['127.0.0.1'] };
    expect(await runSmoke({ url: 'https://example.com/' }, '/', true, smoke)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/not fetched from this Mac/),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requests an https URL over https however its scheme is written', async () => {
    const init = { signal: AbortSignal.timeout(5_000), redirect: 'manual' as const, publicOnly: true };
    await expect(realSmokeDeps.fetch('HTTPS://localhost:1/', init)).rejects.toThrow('public address');
  });

  it('requests a web smoke URL from the address it checked', async () => {
    const server = createServer((_req, res) => res.writeHead(200).end('ok')).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const init = { signal: AbortSignal.timeout(5_000), redirect: 'manual' as const };
    try {
      const url = `http://localhost:${port}/`;
      expect((await realSmokeDeps.fetch(url, { ...init, publicOnly: false })).status).toBe(200);
      await expect(realSmokeDeps.fetch(url, { ...init, publicOnly: true })).rejects.toThrow(
        'localhost does not resolve to a public address'
      );
      // A literal address needs no lookup; webSmokeUrlRefusal judges it as written.
      expect((await realSmokeDeps.fetch(`http://127.0.0.1:${port}/`, { ...init, publicOnly: true })).status).toBe(200);
    } finally {
      server.close();
    }
  });

  it('hands the socket only public addresses, in the shape it asked for', () => {
    const answer = [{ address: '93.184.216.34', family: 4 }];
    const resolve = ((_host: string, _options: unknown, done: (err: null, addresses: typeof answer) => void) =>
      done(null, answer)) as unknown as Parameters<typeof publicOnlyLookup>[0];
    const callback = vi.fn();
    publicOnlyLookup(resolve)('example.com', { all: true }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, answer);
    publicOnlyLookup(resolve)('example.com', {}, callback);
    expect(callback).toHaveBeenLastCalledWith(null, '93.184.216.34', 4);

    answer.push({ address: '10.0.0.1', family: 4 });
    publicOnlyLookup(resolve)('example.com', { all: true }, callback);
    expect(callback).toHaveBeenLastCalledWith(expect.any(Error), []);
  });

  it('checks a command for exit 0', async () => {
    expect(await runSmoke({ command: 'true' }, '/', true, deps(200))).toEqual({ ok: true });
    expect(await runSmoke({ command: 'false' }, '/', true, deps(200, true))).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/exit 1/),
    });
  });
});

describe('localSmokeOnly', () => {
  it('keeps public URL smokes and locally named commands, and takes out any other command', async () => {
    const url = { smoke: { url: 'https://app.example.com/health' }, holdLabels: ['hold'] };
    expect(await localSmokeOnly(url, undefined)).toEqual({ guards: url, smokeFromWeb: true });
    expect(await localSmokeOnly(url, { smoke: url.smoke })).toEqual({ guards: url });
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
    ['http://198.19.0.1/', 'it points at a private address'],
    ['http://224.0.0.251/', 'it points at a private address'],
    ['http://255.255.255.255/', 'it points at a private address'],
    ['http://[::127.0.0.1]/', 'it points at a private address'],
    ['http://[::a00:1]/', 'it points at a private address'],
    ['http://[2606:4700::1111]/', null],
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
