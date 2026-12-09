import { afterEach, describe, expect, it } from 'vitest';
import { deriveCoreComponents, deriveCoreProbes } from './derive';
import {
  collectStatusDefinitions,
  registerCoreStatusContributor,
  registerStatusContributor,
  resetStatusContributorsForTest,
  validateContributedDefinition,
  type ContributedComponentDefinition,
  type DeriveContext,
  type StatusProbe,
} from './registry';

const EMPTY: DeriveContext = {
  selfHost: false,
  signInStrategies: [],
  integrations: [],
  modelBackends: [],
  billingConfigured: false,
  mediaConfigured: false,
  notificationsConfigured: false,
  mailProbed: false,
  filesProbed: false,
  agentQueueProbed: false,
  realtimeAlarmsProbed: false,
  probedSites: [],
  signInProviderProbed: false,
};

const def = (overrides: Partial<ContributedComponentDefinition> = {}): ContributedComponentDefinition => ({
  key: 'widgets',
  publicSlug: 'widget-service',
  name: 'Widget service',
  group: 'platform',
  monitoring: 'manual',
  ...overrides,
});

const probe = (key: string, componentKey: string): StatusProbe => ({
  key,
  componentKey,
  tier: 'public',
  intervalSec: 60,
  hysteresis: { fail: 3, recover: 5 },
  failImpact: 'major',
  run: async () => ({ outcome: 'ok' }),
});

afterEach(resetStatusContributorsForTest);

describe('contributor registration', () => {
  it('registers core through the same path, so with no contributors the catalog is the core set', () => {
    const { components, rejected } = collectStatusDefinitions(EMPTY);
    expect(components.map(c => c.key)).toEqual(['web-app', 'chat', 'realtime', 'files', 'agents', 'sign-in']);
    expect(rejected).toEqual([]);
  });

  it.each(['', 'A', 'x', 'has space', 'core'])('rejects the contributor id %j', id => {
    expect(() => registerStatusContributor({ id, components: () => [], probes: () => [] })).toThrow();
  });

  it('rejects a duplicate contributor id', () => {
    registerStatusContributor({ id: 'extras', components: () => [], probes: () => [] });
    expect(() => registerStatusContributor({ id: 'extras', components: () => [], probes: () => [] })).toThrow(
      /already registered/
    );
  });

  it('adds contributed rows as admin-visible contributed components', () => {
    registerStatusContributor({
      id: 'extras',
      components: () => [
        def({
          vendor: { key: 'v', displayName: 'Vendor', statusPageUrl: 'https://v.example.test', publicNaming: false },
        }),
      ],
      probes: () => [probe('widgets.check', 'widgets')],
    });
    const { components, probes } = collectStatusDefinitions(EMPTY);
    const added = components.find(c => c.key === 'widgets');
    expect(added).toMatchObject({
      source: 'contributed',
      contributorId: 'extras',
      visibility: 'admin',
      externallyMonitored: false,
      publicSlug: 'widget-service',
    });
    expect(probes.map(p => p.key)).toContain('widgets.check');
  });

  it('never lets a contributor choose visibility, source or public vendor naming', () => {
    registerStatusContributor({
      id: 'extras',
      components: () => [
        { ...def(), visibility: 'public', source: 'core' } as unknown as ContributedComponentDefinition,
        def({
          key: 'gadgets',
          publicSlug: 'device-service',
          vendor: { key: 'v', displayName: 'Vendor', statusPageUrl: 'https://v.example.test', publicNaming: false },
        }),
      ],
      probes: () => [],
    });
    const added = collectStatusDefinitions(EMPTY).components.filter(c => c.contributorId === 'extras');
    expect(added.every(c => c.visibility === 'admin' && c.source === 'contributed')).toBe(true);
    expect(added.find(c => c.key === 'gadgets')?.vendor?.publicNaming).toBe(false);
  });

  it('refuses publicNaming: true', () => {
    registerStatusContributor({
      id: 'extras',
      components: () => [
        def({
          vendor: { key: 'v', displayName: 'Vendor', statusPageUrl: 'https://v.example.test', publicNaming: true },
        }),
      ],
      probes: () => [],
    });
    const { components, rejected } = collectStatusDefinitions(EMPTY);
    expect(components.some(c => c.key === 'widgets')).toBe(false);
    expect(rejected).toEqual([{ contributorId: 'extras', key: 'widgets', reason: 'public_naming_refused' }]);
  });

  it('rejects duplicate keys and slugs, including against core', () => {
    registerStatusContributor({
      id: 'extras',
      components: () => [
        def({ key: 'chat', publicSlug: 'conversation-two' }),
        def({ key: 'widgets', publicSlug: 'web-app' }),
        def({ key: 'gadgets', publicSlug: 'gadget-service' }),
        def({ key: 'gadgets', publicSlug: 'gadget-two' }),
        def({ key: 'gizmos', publicSlug: 'gadget-service' }),
      ],
      probes: () => [],
    });
    const { components, rejected } = collectStatusDefinitions(EMPTY);
    expect(rejected.map(r => r.reason)).toEqual(['duplicate_key', 'duplicate_slug', 'duplicate_key', 'duplicate_slug']);
    expect(components.filter(c => c.source === 'contributed').map(c => c.key)).toEqual(['gadgets']);
  });

  it('rejects probes that are duplicated or point at a component the contributor did not define', () => {
    registerStatusContributor({
      id: 'extras',
      components: () => [def()],
      probes: () => [
        probe('widgets.check', 'widgets'),
        probe('widgets.check', 'widgets'),
        probe('widgets.other', 'chat'),
        probe('app.health', 'widgets'),
        probe('Bad Key', 'widgets'),
      ],
    });
    const { probes, rejected } = collectStatusDefinitions(EMPTY);
    expect(rejected.map(r => r.reason)).toEqual([
      'duplicate_probe_key',
      'unknown_component',
      'reserved_probe_key',
      'invalid_probe_key',
    ]);
    expect(probes.filter(p => p.key.startsWith('widgets')).map(p => p.key)).toEqual(['widgets.check']);
  });

  it('contains a contributor that throws', () => {
    registerStatusContributor({
      id: 'extras',
      components: () => {
        throw new Error('boom');
      },
      probes: () => [],
    });
    const { components, rejected } = collectStatusDefinitions(EMPTY);
    expect(components).toHaveLength(6);
    expect(rejected).toEqual([{ contributorId: 'extras', key: '*', reason: 'contributor_error' }]);
  });

  it('a contributor returning a non-array cannot break collection', () => {
    registerStatusContributor({ id: 'extras', components: () => null as never, probes: () => [] });
    registerStatusContributor({
      id: 'others',
      components: () => [def({ key: 'gadgets', publicSlug: 'device-service' })],
      probes: () => [],
    });
    const { components, rejected } = collectStatusDefinitions(EMPTY);
    expect(rejected).toEqual([{ contributorId: 'extras', key: '*', reason: 'contributor_error' }]);
    expect(components.map(c => c.key)).toEqual([
      'web-app',
      'chat',
      'realtime',
      'files',
      'agents',
      'sign-in',
      'gadgets',
    ]);
  });

  it('a null entry is rejected alone and the contributor keeps its valid rows', () => {
    registerStatusContributor({
      id: 'extras',
      components: () => [def(), null as never],
      probes: () => [probe('widgets.check', 'widgets')],
    });
    const { components, probes, rejected } = collectStatusDefinitions(EMPTY);
    expect(components.some(c => c.key === 'widgets')).toBe(true);
    expect(probes.some(p => p.key === 'widgets.check')).toBe(true);
    expect(rejected.map(r => r.reason)).toEqual(['invalid_definition']);
    expect(components).toHaveLength(7);
  });

  it('a throw while validating drops that contributor entirely and keeps the rest', () => {
    const hostile = {
      get key(): string {
        throw new Error('boom');
      },
    };
    registerStatusContributor({ id: 'extras', components: () => [def(), hostile as never], probes: () => [] });
    const { components, rejected } = collectStatusDefinitions(EMPTY);
    expect(components).toHaveLength(6);
    expect(rejected).toEqual([{ contributorId: 'extras', key: '*', reason: 'contributor_error' }]);
  });

  it('a probes() that throws drops that contributor and keeps core', () => {
    registerStatusContributor({
      id: 'extras',
      components: () => [def()],
      probes: () => {
        throw new Error('boom');
      },
    });
    const { components, probes } = collectStatusDefinitions(EMPTY);
    expect(components.some(c => c.key === 'widgets')).toBe(false);
    expect(probes.length).toBeGreaterThan(0);
  });

  it.each([
    ['a numeric description', { description: 42 }, 'invalid_description'],
    ['a numeric name', { name: 7 }, 'invalid_name'],
    ['a missing group', { group: undefined }, 'invalid_group'],
    ['an unknown monitoring value', { monitoring: 'derived' }, 'invalid_monitoring'],
    ['vendor monitoring', { monitoring: 'vendor' }, 'unsupported_monitoring'],
    ['empty hysteresis', { hysteresis: {} }, 'invalid_hysteresis'],
    ['hysteresis out of range', { hysteresis: { fail: 11, recover: 5 } }, 'invalid_hysteresis'],
    ['a non-string slug', { publicSlug: 5 }, 'invalid_slug'],
    ['a non-string parent key', { parentKey: 3 }, 'invalid_parent_key'],
    ['an empty parent key', { parentKey: '' }, 'invalid_parent_key'],
    ['a non-object', null, 'invalid_definition'],
  ])('rejects %s without throwing', (_name, overrides, reason) => {
    const input = overrides === null ? null : { ...def(), ...overrides };
    registerStatusContributor({ id: 'extras', components: () => [input as never], probes: () => [] });
    expect(collectStatusDefinitions(EMPTY).rejected.map(r => r.reason)).toEqual([reason]);
  });

  it.each([
    ['a non-finite interval', { intervalSec: Number.NaN }, 'invalid_interval'],
    ['a fractional interval', { intervalSec: 60.5 }, 'invalid_interval'],
    ['a zero interval', { intervalSec: 0 }, 'invalid_interval'],
    ['empty hysteresis', { hysteresis: {} }, 'invalid_hysteresis'],
    ['hysteresis fail out of range', { hysteresis: { fail: 0, recover: 5 } }, 'invalid_hysteresis'],
    ['hysteresis recover out of range', { hysteresis: { fail: 3, recover: 21 } }, 'invalid_hysteresis'],
    ['a bad tier', { tier: 'private' }, 'invalid_tier'],
    ['a bad fail impact', { failImpact: 'minor' }, 'invalid_fail_impact'],
    ['a missing run', { run: undefined }, 'invalid_run'],
    ['an empty key', { key: '' }, 'invalid_probe_key'],
    ['a contributed vendor.* key', { key: 'vendor.x' }, 'reserved_probe_key'],
    ['a contributed app.* key', { key: 'app.health2' }, 'reserved_probe_key'],
    ['a contributed integration.* key', { key: 'integration.zed' }, 'reserved_probe_key'],
    ['a contributed mail.* key', { key: 'mail.transport2' }, 'reserved_probe_key'],
    ['a contributed oauth.* key', { key: 'oauth.google2' }, 'reserved_probe_key'],
    ['a contributed jobs.* key', { key: 'jobs.generation2' }, 'reserved_probe_key'],
    ['a contributed storage.* key', { key: 'storage.files2' }, 'reserved_probe_key'],
    ['a contributed queue.* key', { key: 'queue.agents2' }, 'reserved_probe_key'],
    ['a contributed alarm.* key', { key: 'alarm.realtime2' }, 'reserved_probe_key'],
    ['a contributed site.* key', { key: 'site.website2' }, 'reserved_probe_key'],
  ])('rejects a contributed probe with %s', (_name, overrides, reason) => {
    registerStatusContributor({
      id: 'extras',
      components: () => [def()],
      probes: () => [{ ...probe('widgets.check', 'widgets'), ...overrides } as StatusProbe],
    });
    const { probes, rejected } = collectStatusDefinitions(EMPTY);
    expect(rejected.map(r => r.reason)).toEqual([reason]);
    expect(probes.some(p => p.key === 'widgets.check')).toBe(false);
  });

  it('registering core twice is a no-op, not an error', () => {
    const core = { id: 'core', components: deriveCoreComponents, probes: deriveCoreProbes };
    expect(() => registerCoreStatusContributor(core)).not.toThrow();
    expect(() => registerCoreStatusContributor(core)).not.toThrow();
    expect(collectStatusDefinitions(EMPTY).components).toHaveLength(6);
  });

  it('reset leaves core registered', () => {
    registerStatusContributor({ id: 'extras', components: () => [def()], probes: () => [] });
    resetStatusContributorsForTest();
    expect(collectStatusDefinitions(EMPTY).components).toHaveLength(6);
  });
});

describe('validateContributedDefinition', () => {
  it.each([
    ['a valid definition', {}, null],
    ['a slug that is too short', { publicSlug: 'ab' }, 'invalid_slug'],
    ['a slug with uppercase', { publicSlug: 'Widget-service' }, 'invalid_slug'],
    ['a slug starting with a digit', { publicSlug: '1widget' }, 'invalid_slug'],
    ['a slug over 41 characters', { publicSlug: `a${'b'.repeat(41)}` }, 'invalid_slug'],
    [
      'a slug that contains the internal key',
      { key: 'orders', publicSlug: 'orders-service' },
      'slug_names_internal_identifier',
    ],
    [
      'a slug that contains the internal key in another case',
      { key: 'orders', publicSlug: 'big-orders' },
      'slug_names_internal_identifier',
    ],
    ['a slug that contains the contributor id', { publicSlug: 'acme-widgets' }, 'slug_names_internal_identifier'],
    ['a key with a space', { key: 'bad key' }, 'invalid_key'],
    ['an empty name', { name: '' }, 'label_text_policy'],
    ['a multi-line name', { name: 'a\nb' }, 'label_text_policy'],
    ['a name over 120 characters', { name: 'x'.repeat(121) }, 'label_text_policy'],
    ['a name with a placeholder', { name: 'Service {name}' }, 'label_text_policy'],
    ['a description over 200 characters', { description: 'x'.repeat(201) }, 'componentDescription_text_policy'],
  ])('%s', (_name, overrides, expected) => {
    expect(validateContributedDefinition('acme', def(overrides))).toBe(expected);
  });
});
