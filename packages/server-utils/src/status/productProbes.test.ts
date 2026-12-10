import { describe, expect, it, vi } from 'vitest';
import type { StatusProductDoc } from '@bike4mind/common/status';
import type { ProbeStateRecord } from './hysteresis';
import {
  runProductProbePhase,
  selectProbedProducts,
  type ProductChecker,
  type ProductProbeResult,
} from './productProbes';

const T0 = new Date('2026-12-01T10:00:00Z');

const product = (overrides: Partial<StatusProductDoc> = {}): StatusProductDoc => ({
  key: 'acme',
  publicSlug: 'acme',
  name: 'Acme',
  order: 0,
  lifecycle: 'published',
  hosting: 'external',
  monitoring: 'contract',
  dependsOn: [],
  sites: [],
  egress: { checkUrl: 'https://status.acme.example/status', allowedHosts: ['acme.example'] },
  ownerIds: [],
  createdBy: 'a',
  createdAt: T0,
  updatedAt: T0,
  ...overrides,
});

const neverTimer = () => () => undefined;

function harness(
  results: ProductProbeResult[],
  opts: { mode?: 'scheduled' | 'manual'; resolveToken?: (ref: string) => Promise<string | null> } = {}
) {
  const states = new Map<string, ProbeStateRecord>();
  const checker = vi.fn<ProductChecker>(async () => results.shift() ?? { outcome: 'ok' });
  let now = T0.getTime();
  const run = async (products: StatusProductDoc[] = [product()], extra: { deadline?: number } = {}) => {
    const warnings: string[] = [];
    const at = new Date(now);
    const phase = await runProductProbePhase({
      products,
      states,
      checkers: { contract: checker },
      fetch: async () => new Response(null),
      resolveToken: opts.resolveToken ?? (async () => null),
      clock: () => at,
      startTimer: neverTimer,
      deadline: extra.deadline ?? now + 30_000,
      timeoutCapMs: 10_000,
      scheduledAt: at,
      mode: opts.mode ?? 'scheduled',
      warnings,
    });
    for (const [key, record] of phase.records) states.set(key, record);
    now += 300_000;
    return { ...phase, warnings };
  };
  return { run, checker, states };
}

describe('selectProbedProducts', () => {
  it('keeps only listed products with a checker, and an egress target where the mode needs one', () => {
    const products = [
      product({ key: 'ok' }),
      product({ key: 'pending', lifecycle: 'pending' }),
      product({ key: 'retired', retiredAt: T0 }),
      product({ key: 'no-egress', egress: undefined }),
      product({ key: 'manual', monitoring: 'manual' }),
    ];
    expect(selectProbedProducts(products, { contract: vi.fn() }).map(p => p.key)).toEqual(['ok']);
    expect(selectProbedProducts([], { contract: vi.fn() })).toEqual([]);
  });
});

describe('runProductProbePhase', () => {
  it('turns major after two failures and recovers after two passes, keyed product:<key>', async () => {
    const h = harness([
      { outcome: 'fail', errorClass: 'http_500' },
      { outcome: 'fail', errorClass: 'http_500' },
      { outcome: 'ok' },
      { outcome: 'ok' },
    ]);
    expect((await h.run()).views.get('acme')?.state).toBe('operational');
    const second = await h.run();
    expect(second.views.get('acme')?.state).toBe('major_outage');
    expect(second.rows).toEqual([
      expect.objectContaining({ probeKey: 'product:acme', componentKey: 'product:acme', outcome: 'fail' }),
    ]);
    expect((await h.run()).views.get('acme')?.state).toBe('major_outage');
    expect((await h.run()).views.get('acme')?.state).toBe('operational');
  });

  it('uses the result failImpact for the outage level', async () => {
    const h = harness([], { mode: 'manual' });
    h.checker.mockResolvedValueOnce({ outcome: 'fail', failImpact: 'partial', errorClass: 'partial' });
    expect((await h.run()).views.get('acme')?.state).toBe('partial_outage');
  });

  it('records an unknown result as unknown, keeping the counters, with a skipped row carrying the reason', async () => {
    const h = harness([{ outcome: 'fail' }, { outcome: 'skipped', unknown: true, errorClass: 'blocked_address' }]);
    await h.run();
    const phase = await h.run();
    expect(phase.records.get('product:acme')).toMatchObject({
      state: 'unknown',
      fails: 1,
      passes: 0,
      heldState: 'operational',
      lastErrorClass: 'blocked_address',
    });
    expect(phase.rows).toEqual([expect.objectContaining({ outcome: 'skipped', errorClass: 'blocked_address' })]);
    expect(phase.ops).toHaveLength(1);
  });

  it('keeps an outage through unknown readings: the next fail stays an outage, never operational', async () => {
    const unknown: ProductProbeResult = { outcome: 'skipped', unknown: true, errorClass: 'schema_mismatch' };
    const h = harness([{ outcome: 'fail' }, { outcome: 'fail' }, unknown, unknown, { outcome: 'fail' }]);
    await h.run();
    expect((await h.run()).views.get('acme')?.state).toBe('major_outage');
    await h.run();
    expect((await h.run()).records.get('product:acme')).toMatchObject({ state: 'unknown', heldState: 'major_outage' });
    const after = await h.run();
    expect(after.views.get('acme')?.state).toBe('major_outage');
    expect(after.records.get('product:acme')?.heldState).toBeUndefined();
    expect(after.ops[0]).toMatchObject({ updateOne: { update: { $unset: { heldState: 1 } } } });
  });

  it('drops the stored error class when a later failure carries none', async () => {
    const h = harness([{ outcome: 'fail', errorClass: 'http_500' }, { outcome: 'fail' }]);
    expect((await h.run()).records.get('product:acme')?.lastErrorClass).toBe('http_500');
    const after = await h.run();
    expect(after.records.get('product:acme')?.lastErrorClass).toBeUndefined();
    expect(after.ops[0]).toMatchObject({ updateOne: { update: { $unset: { lastErrorClass: 1 } } } });
  });

  it('needs the recover threshold after an outage hidden by an unknown reading', async () => {
    const h = harness([
      { outcome: 'fail' },
      { outcome: 'fail' },
      { outcome: 'skipped', unknown: true, errorClass: 'token_unavailable' },
      { outcome: 'ok' },
      { outcome: 'ok' },
    ]);
    for (let i = 0; i < 3; i += 1) await h.run();
    expect((await h.run()).views.get('acme')?.state).toBe('major_outage');
    expect((await h.run()).views.get('acme')?.state).toBe('operational');
  });

  it('marks a product with a detail-token name and no token unknown without calling the checker', async () => {
    const h = harness([]);
    const phase = await h.run([
      product({ egress: { checkUrl: 'https://a.example/s', allowedHosts: [], credentialRef: 'acme' } }),
    ]);
    expect(h.checker).not.toHaveBeenCalled();
    expect(phase.views.get('acme')).toMatchObject({ state: 'unknown', lastErrorClass: 'token_unavailable' });
  });

  it('records only the error name when the token lookup fails, and hands a resolved token to the checker', async () => {
    const withRef = product({ egress: { checkUrl: 'https://a.example/s', allowedHosts: [], credentialRef: 'acme' } });
    const failing = harness([], {
      resolveToken: async () => {
        throw Object.assign(new Error('secret value sk-should-not-leak'), { name: 'AccessDeniedException' });
      },
    });
    const failed = await failing.run([withRef]);
    expect(failing.checker).not.toHaveBeenCalled();
    expect(failed.warnings).toEqual(['product_token_unavailable:acme:AccessDeniedException']);
    expect(failed.views.get('acme')).toMatchObject({ state: 'unknown', lastErrorClass: 'token_unavailable' });

    const resolved = harness([], { resolveToken: async () => 'detail-token' });
    await resolved.run([withRef]);
    expect(resolved.checker).toHaveBeenCalledWith(withRef, expect.objectContaining({ token: 'detail-token' }));
  });

  it('skips a product that is not due, but runs every time in manual mode', async () => {
    const scheduled = harness([]);
    await scheduled.run();
    const states = scheduled.states;
    const again = await runProductProbePhase({
      products: [product()],
      states,
      checkers: { contract: scheduled.checker },
      fetch: async () => new Response(null),
      resolveToken: async () => null,
      clock: () => new Date(T0.getTime() + 60_000),
      startTimer: neverTimer,
      deadline: T0.getTime() + 90_000,
      timeoutCapMs: 10_000,
      scheduledAt: new Date(T0.getTime() + 60_000),
      mode: 'scheduled',
      warnings: [],
    });
    expect(again.probesRun).toBe(0);
    expect(again.views.get('acme')?.state).toBe('operational');

    const manual = harness([], { mode: 'manual' });
    await manual.run();
    await manual.run();
    expect(manual.checker).toHaveBeenCalledTimes(2);
  });

  it('warns and writes nothing when the budget is spent', async () => {
    const h = harness([]);
    const phase = await h.run([product()], { deadline: T0.getTime() });
    expect(phase.warnings).toEqual(['product_not_run:acme:budget_exhausted']);
    expect(phase.ops).toEqual([]);
    expect(phase.rows).toEqual([]);
    expect(h.checker).not.toHaveBeenCalled();
  });

  it('bounds the token lookup by the budget, leaving the product unrun when the deadline cuts it short', async () => {
    const withRef = product({ egress: { checkUrl: 'https://a.example/s', allowedHosts: [], credentialRef: 'acme' } });
    const checker = vi.fn<ProductChecker>(async () => ({ outcome: 'ok' }));
    const timers: number[] = [];
    const warnings: string[] = [];
    const phase = await runProductProbePhase({
      products: [withRef],
      states: new Map(),
      checkers: { contract: checker },
      fetch: async () => new Response(null),
      resolveToken: () => new Promise(() => undefined),
      clock: () => T0,
      startTimer: (fire, ms) => {
        timers.push(ms);
        fire();
        return () => undefined;
      },
      deadline: T0.getTime() + 4_000,
      timeoutCapMs: 10_000,
      scheduledAt: T0,
      mode: 'scheduled',
      warnings,
    });
    expect(timers).toEqual([4_000]);
    expect(checker).not.toHaveBeenCalled();
    expect(warnings).toEqual(['product_not_run:acme:budget_exhausted']);
    expect(phase.ops).toEqual([]);
    expect(phase.views.has('acme')).toBe(false);
  });

  it('reads a lookup hung past its own cap as an unavailable token', async () => {
    const withRef = product({ egress: { checkUrl: 'https://a.example/s', allowedHosts: [], credentialRef: 'acme' } });
    const checker = vi.fn<ProductChecker>(async () => ({ outcome: 'ok' }));
    const timers: number[] = [];
    const warnings: string[] = [];
    const phase = await runProductProbePhase({
      products: [withRef],
      states: new Map(),
      checkers: { contract: checker },
      fetch: async () => new Response(null),
      resolveToken: () => new Promise(() => undefined),
      clock: () => T0,
      startTimer: (fire, ms) => {
        timers.push(ms);
        fire();
        return () => undefined;
      },
      deadline: T0.getTime() + 60_000,
      timeoutCapMs: 10_000,
      scheduledAt: T0,
      mode: 'scheduled',
      warnings,
    });
    expect(timers).toEqual([10_000]);
    expect(checker).not.toHaveBeenCalled();
    expect(warnings).toEqual(['product_token_unavailable:acme:TimeoutError']);
    expect(phase.views.get('acme')).toMatchObject({ state: 'unknown', lastErrorClass: 'token_unavailable' });
  });

  it('turns a thrown checker into a failed result and a hang into a timeout', async () => {
    const h = harness([]);
    h.checker.mockRejectedValueOnce(new TypeError('boom'));
    expect((await h.run()).rows).toEqual([expect.objectContaining({ outcome: 'fail', errorClass: 'TypeError' })]);

    const phase = await runProductProbePhase({
      products: [product()],
      states: new Map(),
      checkers: { contract: () => new Promise(() => undefined) },
      fetch: async () => new Response(null),
      resolveToken: async () => null,
      clock: () => T0,
      startTimer: fire => {
        fire();
        return () => undefined;
      },
      deadline: T0.getTime() + 30_000,
      timeoutCapMs: 10_000,
      scheduledAt: T0,
      mode: 'scheduled',
      warnings: [],
    });
    expect(phase.rows).toEqual([expect.objectContaining({ outcome: 'fail', errorClass: 'timeout' })]);
  });
});

describe('alias products', () => {
  const site = (key: string, probeKeys: string[], retiredAt?: Date) => ({
    key,
    publicSlug: key,
    name: key,
    url: `https://${key}.example/`,
    order: 0,
    probeKeys,
    ...(retiredAt ? { retiredAt } : {}),
  });
  const alias = (sites = [site('web', ['app-health', 'docs-site']), site('old', ['retired-probe'], T0)]) =>
    product({ monitoring: 'alias', egress: undefined, sites });
  const probe = (state: ProbeStateRecord['state']) => ({ state }) as ProbeStateRecord;

  async function run(
    states: Map<string, ProbeStateRecord>,
    products = [alias()],
    extra: { deadline?: number; resolveToken?: () => Promise<string | null> } = {}
  ) {
    const warnings: string[] = [];
    const checker = vi.fn<ProductChecker>(async () => ({ outcome: 'ok' }));
    const resolveToken = vi.fn(extra.resolveToken ?? (async () => null));
    const phase = await runProductProbePhase({
      products,
      states,
      checkers: { contract: checker, static: checker },
      fetch: async () => new Response(null),
      resolveToken,
      clock: () => T0,
      startTimer: neverTimer,
      deadline: extra.deadline ?? T0.getTime() + 30_000,
      timeoutCapMs: 10_000,
      scheduledAt: T0,
      mode: 'scheduled',
      warnings,
    });
    return { ...phase, checker, resolveToken, warnings };
  }

  it('mirrors the worst live site probe at once, ignoring retired sites and other products', async () => {
    const states = new Map([
      ['app-health', probe('operational')],
      ['docs-site', probe('partial_outage')],
      ['retired-probe', probe('major_outage')],
      ['product:other', probe('major_outage')],
    ]);
    const withProductKey = alias([site('web', ['app-health', 'docs-site', 'product:other'])]);
    const phase = await run(states, [withProductKey]);
    expect(phase.checker).not.toHaveBeenCalled();
    expect(phase.views.get('acme')).toMatchObject({ state: 'partial_outage' });
    expect(phase.records.get('product:acme')).toMatchObject({ fails: 0, passes: 0 });
    expect(phase.records.get('product:acme')?.lastErrorClass).toBeUndefined();
    expect(phase.rows).toEqual([expect.objectContaining({ probeKey: 'product:acme', outcome: 'fail' })]);
  });

  it('runs every tick, even right after a previous run and past the probe budget', async () => {
    const states = new Map<string, ProbeStateRecord>([
      ['app-health', probe('degraded')],
      ['product:acme', { ...probe('operational'), lastRunScheduledAt: T0 } as ProbeStateRecord],
    ]);
    const phase = await run(states, [alias()], { deadline: T0.getTime() - 1 });
    expect(phase.views.get('acme')).toMatchObject({ state: 'degraded' });
    expect(phase.warnings).toEqual([]);
  });

  it('reads as unknown when no mirrored probe has a state, and is skipped with no probe keys', async () => {
    const phase = await run(new Map());
    expect(phase.views.get('acme')).toMatchObject({ state: 'unknown', lastErrorClass: 'alias_target_unknown' });
    const none = await run(new Map(), [alias([site('web', [])])]);
    expect(none.probesRun).toBe(0);
  });

  it('never looks up a detail token for an alias or static product', async () => {
    const states = new Map([['app-health', probe('operational')]]);
    const statics = product({
      key: 'page',
      monitoring: 'static',
      egress: { checkUrl: 'https://www.acme.example/', allowedHosts: ['www.acme.example'], credentialRef: 'acme' },
    });
    const withRef = { ...alias(), egress: { checkUrl: '', allowedHosts: [], credentialRef: 'acme' } };
    const phase = await run(states, [withRef, statics], { resolveToken: async () => 'detail-token' });
    expect(phase.resolveToken).not.toHaveBeenCalled();
    expect(phase.checker).toHaveBeenCalledWith(statics, expect.objectContaining({ token: null }));
  });
});

describe('selectProbedProducts with the default checkers', () => {
  it('selects static products with a check URL and alias products with a site probe key', async () => {
    const { DEFAULT_PRODUCT_CHECKERS } = await import('./productProbes');
    const site = { key: 's', publicSlug: 's', name: 's', url: 'https://s.example/', order: 0, probeKeys: ['p'] };
    const selected = selectProbedProducts(
      [
        product({ key: 'static', monitoring: 'static' }),
        product({ key: 'static-no-url', monitoring: 'static', egress: undefined }),
        product({ key: 'alias', monitoring: 'alias', sites: [site] }),
        product({ key: 'alias-empty', monitoring: 'alias', sites: [{ ...site, probeKeys: [] }] }),
        product({ key: 'manual', monitoring: 'manual' }),
      ],
      DEFAULT_PRODUCT_CHECKERS
    );
    expect(selected.map(p => p.key)).toEqual(['static', 'alias']);
  });
});
