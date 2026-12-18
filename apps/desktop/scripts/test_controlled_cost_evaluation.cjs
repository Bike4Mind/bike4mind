const assert = require('node:assert/strict');
const { test } = require('node:test');
const { main } = require('./controlled-cost-evaluation.cjs');

test('refuses live mode without explicit spending opt-in and refuses local budget proofs', () => {
  for (const args of [['--live'], ['--verified-budget=150'], ['--dry-run', '--live'], ['--help']]) {
    assert.equal(main(args), 2);
  }
});

test('dispatches live only with paid opt-in and forwards the optional config', () => {
  let call;
  const result = main(['--live', '--accept-paid-requests', '--config=fixture.json'], (...args) => {
    call = args;
    return { status: 0 };
  });
  assert.equal(result, 0);
  assert.equal(call[0], 'pnpm');
  assert.ok(call[1].includes('--controlled-cost-evaluation-live'));
  assert.ok(call[1].some(value => value.startsWith('--controlled-cost-evaluation-config=')));
});

test('forwards final phase only after paid opt-in and preserves explicit recovery identity', () => {
  let forwarded;
  assert.equal(main(['--live', '--accept-paid-requests', '--final', '--recover-run=known'], (_command, args) => {
    forwarded = args;
    return { status: 0 };
  }), 0);
  assert.ok(forwarded.includes('--controlled-cost-evaluation-final'));
  assert.ok(forwarded.includes('--controlled-cost-evaluation-recover-run=known'));
  assert.equal(main(['--final']), 2);
});

test('runs the orchestration dry run only with a single known suite flag', () => {
  let call;
  const spy = (...args) => {
    call = args;
    return { status: 0 };
  };
  assert.equal(main(['--dry-run', '--suite=orchestration'], spy), 0);
  assert.ok(call[1].includes('src/main/chat/ChatService.orchestrationEvaluation.test.ts'));
  assert.equal(call[2].env.B4M_CONTROLLED_COST_DRY_RUN, undefined);
  assert.equal(main([], spy), 0);
  assert.ok(call[1].includes('src/main/chat/ChatService.usage.test.ts'));
  assert.equal(main(['--dry-run'], spy), 0);
  assert.ok(call[1].includes('src/main/chat/ChatService.usage.test.ts'));
  for (const args of [
    ['--dry-run', '--suite=unknown'],
    ['--dry-run', '--suite=orchestration', '--suite=orchestration'],
    ['--suite=orchestration'],
    ['--dry-run', '--dry-run'],
  ]) {
    assert.equal(main(args, spy), 2);
  }
});
