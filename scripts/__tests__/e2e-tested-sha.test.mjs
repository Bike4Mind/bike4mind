import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolve } = require('../../.github/scripts/e2e-tested-sha.cjs');
const green = [{ context: 'staging/deploy', state: 'success' }];
const red = [{ context: 'staging/deploy', state: 'failure' }];

function fixture(statusBySha) {
  const calls = { listCommits: 0, statusRefs: [] };
  const outputs = {};
  const warnings = [];
  const infos = [];
  const github = { rest: { repos: {
    listCommits: async () => {
      calls.listCommits += 1;
      return { data: Object.keys(statusBySha).map(sha => ({ sha })) };
    },
    getCombinedStatusForRef: async ({ ref }) => {
      calls.statusRefs.push(ref);
      return { data: { statuses: statusBySha[ref] || [] } };
    },
  } } };
  const core = {
    setOutput: (key, value) => { outputs[key] = value; },
    warning: message => warnings.push(message),
    info: message => infos.push(message),
  };
  return { github, core, calls, outputs, warnings, infos };
}

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const c = 'c'.repeat(40);

test('default path picks the newest staging-green commit', async () => {
  const f = fixture({ [a]: red, [b]: green, [c]: green });
  await resolve({ ...f, testedSha: '', statusContext: 'e2e/core' });
  assert.equal(f.outputs.sha, b);
  assert.equal(f.calls.listCommits, 1);
  assert.equal(f.warnings.length, 0);
});

test('default path with no green commit warns and sets nothing', async () => {
  const f = fixture({ [a]: red, [b]: [] });
  await resolve({ ...f, testedSha: undefined, statusContext: 'e2e/core' });
  assert.deepEqual(f.outputs, {});
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0], /e2e\/core/);
});

test('given SHA is used only when it matches the newest staging-green main commit', async () => {
  const f = fixture({ [a]: green, [b]: green });
  await resolve({ ...f, testedSha: a, statusContext: 'e2e/core' });
  assert.equal(f.outputs.sha, a);
  assert.equal(f.calls.listCommits, 1);
  assert.deepEqual(f.calls.statusRefs, [a]);
});

test('given SHA without a staging success sets nothing instead of using a different commit', async () => {
  const f = fixture({ [a]: red, [b]: green });
  await resolve({ ...f, testedSha: a, statusContext: 'e2e/core' });
  assert.deepEqual(f.outputs, {});
  assert.equal(f.calls.listCommits, 1);
  assert.equal(f.warnings.length, 1);
});

test('malformed SHA sets nothing and makes no API calls', async () => {
  for (const bad of ['abc123', 'A'.repeat(40), `${a}0`, `${a.slice(1)}g`]) {
    const f = fixture({ [b]: green });
    await resolve({ ...f, testedSha: bad, statusContext: 'e2e/core' });
    assert.deepEqual(f.outputs, {});
    assert.equal(f.calls.listCommits, 0);
    assert.deepEqual(f.calls.statusRefs, []);
    assert.equal(f.warnings.length, 1);
  }
});

test('a rerun pinned to an older successful deployment sets no status SHA', async () => {
  const f = fixture({ [b]: green, [a]: green });
  await resolve({ ...f, testedSha: a, statusContext: 'e2e/core' });
  assert.deepEqual(f.outputs, {});
  assert.equal(f.calls.listCommits, 1);
  assert.deepEqual(f.calls.statusRefs, [b]);
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0], /not the newest main commit/);
});

test('a pinned SHA with no recent successful deployment sets no status SHA', async () => {
  const f = fixture({ [b]: red, [a]: [] });
  await resolve({ ...f, testedSha: a, statusContext: 'e2e/core' });
  assert.deepEqual(f.outputs, {});
  assert.equal(f.warnings.length, 1);
  assert.match(f.warnings[0], /No recent main commit/);
});
