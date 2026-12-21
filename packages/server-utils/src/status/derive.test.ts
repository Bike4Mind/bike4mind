import { describe, expect, it } from 'vitest';
import {
  CORE_GROUPS,
  configuredSignInStrategies,
  deriveCoreComponents,
  deriveCoreProbes,
  isSecretConfigured,
} from './derive';
import type { DeriveContext } from './registry';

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

const derive = (overrides: Partial<DeriveContext> = {}) => deriveCoreComponents({ ...EMPTY, ...overrides });
const byKey = (overrides: Partial<DeriveContext> = {}) => new Map(derive(overrides).map(row => [row.key, row]));

describe('nothing configured', () => {
  it('yields exactly the always-present core rows, all public in Platform', () => {
    const rows = derive();
    expect(rows.map(r => r.key)).toEqual(['web-app', 'chat', 'realtime', 'files', 'agents', 'sign-in']);
    expect(rows.every(r => r.visibility === 'public' && r.group === 'platform' && r.source === 'core')).toBe(true);
    expect(rows.map(r => r.publicSlug)).toEqual(['web-app', 'chat', 'realtime', 'files', 'agents', 'sign-in']);
  });

  it.each([
    ['web-app', 'probed', ['app.health', 'server.status', 'external.reachability']],
    ['chat', 'probed', ['completions.health']],
    ['realtime', 'manual', []],
    ['files', 'manual', []],
    ['agents', 'manual', []],
    ['sign-in', 'manual', []],
  ])('%s is %s on hosted', (key, monitoring, probeKeys) => {
    expect(byKey().get(key)).toMatchObject({ monitoring, probeKeys });
  });

  it('only web-app is externally monitored', () => {
    expect(
      derive()
        .filter(r => r.externallyMonitored)
        .map(r => r.key)
    ).toEqual(['web-app']);
  });

  it('every slug is a constant that fits the slug pattern', () => {
    for (const row of derive({
      signInStrategies: ['google'],
      mediaConfigured: true,
      notificationsConfigured: true,
      billingConfigured: true,
      integrations: ['slack', 'github', 'jira', 'confluence'],
      modelBackends: ['openai', 'anthropic', 'bedrock', 'gemini', 'xai', 'deepseek', 'bfl'],
    })) {
      expect(row.publicSlug).toMatch(/^[a-z][a-z0-9-]{2,40}$/);
    }
  });
});

describe('self-host', () => {
  it('probes realtime through the gateway', () => {
    expect(byKey({ selfHost: true }).get('realtime')).toMatchObject({
      monitoring: 'probed',
      probeKeys: ['realtime.ws'],
    });
    expect(deriveCoreProbes({ ...EMPTY, selfHost: true }).map(p => p.key)).toContain('realtime.ws');
    expect(deriveCoreProbes(EMPTY).map(p => p.key)).not.toContain('realtime.ws');
  });
});

describe('storage, queue and alarm probes', () => {
  const ALL = { filesProbed: true, agentQueueProbed: true, realtimeAlarmsProbed: true };

  it.each([
    ['realtime', ['alarm.realtime']],
    ['files', ['storage.files']],
    ['agents', ['queue.agents']],
  ])('%s is probed when the stage hands the tick its target', (key, probeKeys) => {
    expect(byKey(ALL).get(key)).toMatchObject({ monitoring: 'probed', visibility: 'public', probeKeys });
  });

  it('registers each probe on its own row, only when its target is set', () => {
    const probes = deriveCoreProbes({ ...EMPTY, ...ALL });
    const find = (key: string) => probes.find(p => p.key === key);
    expect(find('alarm.realtime')).toMatchObject({ componentKey: 'realtime', tier: 'public', failImpact: 'major' });
    expect(find('storage.files')).toMatchObject({ componentKey: 'files', tier: 'public' });
    expect(find('queue.agents')).toMatchObject({ componentKey: 'agents', tier: 'public' });
    const none = deriveCoreProbes(EMPTY).map(p => p.key);
    for (const key of ['alarm.realtime', 'storage.files', 'queue.agents']) expect(none).not.toContain(key);
  });

  it('self-host with realtime alarms lists both realtime probes', () => {
    expect(byKey({ selfHost: true, realtimeAlarmsProbed: true }).get('realtime')).toMatchObject({
      monitoring: 'probed',
      probeKeys: ['realtime.ws', 'alarm.realtime'],
    });
  });

  it('every probe key listed on a row exists', () => {
    const ctx = { ...EMPTY, ...ALL, selfHost: true };
    const keys = new Set(deriveCoreProbes(ctx).map(p => p.key));
    for (const row of deriveCoreComponents(ctx)) for (const key of row.probeKeys) expect(keys.has(key)).toBe(true);
  });
});

describe('rows that come from configuration start admin', () => {
  it('sign-in sub-rows hang off sign-in', () => {
    const rows = byKey({ signInStrategies: ['google', 'github', 'google', 'Bad Name'] });
    expect([...rows.keys()].filter(k => k.startsWith('sign-in-'))).toEqual(['sign-in-google', 'sign-in-github']);
    expect(rows.get('sign-in-google')).toMatchObject({
      visibility: 'admin',
      parentKey: 'sign-in',
      monitoring: 'probed',
    });
    expect(rows.get('sign-in')?.visibility).toBe('public');
  });

  it('adds the probed sign-in provider row under sign-in only when the app serves its discovery document', () => {
    expect(byKey().has('sign-in-provider')).toBe(false);
    expect(deriveCoreProbes(EMPTY).map(p => p.key)).not.toContain('oauth.issuer');
    const rows = byKey({ signInProviderProbed: true });
    expect(rows.get('sign-in-provider')).toMatchObject({
      visibility: 'admin',
      monitoring: 'probed',
      parentKey: 'sign-in',
      probeKeys: ['oauth.issuer'],
    });
    const probe = deriveCoreProbes({ ...EMPTY, signInProviderProbed: true }).find(p => p.key === 'oauth.issuer');
    expect(probe?.componentKey).toBe('sign-in-provider');
  });

  describe('sign-in monitoring', () => {
    it('stays manual with no strategy and no mail', () => {
      expect(byKey().get('sign-in')).toMatchObject({ monitoring: 'manual', probeKeys: [] });
      expect(deriveCoreProbes(EMPTY).map(p => p.key)).not.toContain('mail.transport');
    });

    it('a strategy with a discovery document is probed, one without stays manual', () => {
      const rows = byKey({ signInStrategies: ['google', 'github', 'apple'] });
      expect(rows.get('sign-in-google')).toMatchObject({ monitoring: 'probed', probeKeys: ['oauth.google'] });
      expect(rows.get('sign-in-apple')).toMatchObject({ monitoring: 'probed', probeKeys: ['oauth.apple'] });
      expect(rows.get('sign-in-github')).toMatchObject({ monitoring: 'manual', probeKeys: [] });
      expect(rows.get('sign-in')).toMatchObject({ monitoring: 'probed', probeKeys: ['oauth.google', 'oauth.apple'] });
    });

    it('only github configured leaves the parent manual', () => {
      expect(byKey({ signInStrategies: ['github'] }).get('sign-in')).toMatchObject({
        monitoring: 'manual',
        probeKeys: [],
      });
    });

    it('the parent lists only the oauth probes, never mail', () => {
      const rows = byKey({ signInStrategies: ['google'], notificationsConfigured: true, mailProbed: true });
      expect(rows.get('sign-in')).toMatchObject({ monitoring: 'probed', probeKeys: ['oauth.google'] });
      expect(byKey({ notificationsConfigured: true, mailProbed: true }).get('sign-in')).toMatchObject({
        monitoring: 'manual',
        probeKeys: [],
      });
    });

    it('a probed mail backend adds an email sub-row fed by mail.transport at a fixed order', () => {
      const rows = byKey({ signInStrategies: ['google'], notificationsConfigured: true, mailProbed: true });
      expect(rows.get('sign-in-email')).toMatchObject({
        visibility: 'admin',
        parentKey: 'sign-in',
        monitoring: 'probed',
        probeKeys: ['mail.transport'],
        order: 650,
      });
      expect(rows.get('notifications')).toMatchObject({ monitoring: 'probed', probeKeys: ['mail.transport'] });
      expect(byKey({ signInStrategies: ['google'] }).has('sign-in-email')).toBe(false);
    });

    it('configured mail with an unknown backend keeps notifications and the email row manual, with no mail probe', () => {
      const ctx = { ...EMPTY, signInStrategies: ['google'], notificationsConfigured: true };
      const rows = byKey(ctx);
      expect(rows.get('notifications')).toMatchObject({ monitoring: 'manual', probeKeys: [] });
      expect(rows.get('sign-in-email')).toMatchObject({ monitoring: 'manual', probeKeys: [] });
      expect(deriveCoreProbes(ctx).map(p => p.key)).not.toContain('mail.transport');
    });

    it('registers one probe per probed strategy and one mail probe, each on its own row', () => {
      const probes = deriveCoreProbes({
        ...EMPTY,
        signInStrategies: ['google', 'github', 'apple'],
        notificationsConfigured: true,
        mailProbed: true,
      });
      const find = (key: string) => probes.find(p => p.key === key);
      expect(find('oauth.google')?.componentKey).toBe('sign-in-google');
      expect(find('oauth.apple')?.componentKey).toBe('sign-in-apple');
      expect(find('oauth.github')).toBeUndefined();
      expect(find('mail.transport')?.componentKey).toBe('notifications');
    });

    it('every probe a row lists exists, and every sub-row probe is registered', () => {
      const ctx = {
        ...EMPTY,
        signInStrategies: ['google', 'github', 'apple'],
        notificationsConfigured: true,
        mailProbed: true,
      };
      const keys = new Set(deriveCoreProbes(ctx).map(p => p.key));
      for (const row of deriveCoreComponents(ctx).filter(
        r => r.key.startsWith('sign-in') || r.key === 'notifications'
      )) {
        for (const probeKey of row.probeKeys) expect(keys.has(probeKey)).toBe(true);
      }
    });
  });

  it('billing appears only when configured, as admin and manual', () => {
    expect(byKey().has('billing')).toBe(false);
    expect(byKey({ billingConfigured: true }).get('billing')).toMatchObject({
      visibility: 'admin',
      monitoring: 'manual',
      group: 'platform',
    });
  });

  it('media appears only when configured, as admin and probed by the generation job probe', () => {
    expect(byKey().has('media')).toBe(false);
    expect(byKey({ mediaConfigured: true }).get('media')).toMatchObject({
      visibility: 'admin',
      monitoring: 'probed',
      group: 'platform',
    });
    const probes = deriveCoreProbes({ ...EMPTY, mediaConfigured: true });
    expect(probes.find(p => p.key === 'jobs.generation')).toMatchObject({ componentKey: 'media', tier: 'public' });
    expect(deriveCoreProbes(EMPTY).map(p => p.key)).not.toContain('jobs.generation');
  });

  it('notifications appears only when mail is configured, as admin and probed', () => {
    expect(byKey().has('notifications')).toBe(false);
    expect(byKey({ notificationsConfigured: true, mailProbed: true }).get('notifications')).toMatchObject({
      visibility: 'admin',
      monitoring: 'probed',
      group: 'platform',
    });
  });

  it('website and docs rows appear only for probed sites, as admin rows fed by their marker probe', () => {
    expect(byKey().has('website')).toBe(false);
    expect(byKey().has('docs')).toBe(false);
    expect(deriveCoreProbes(EMPTY).some(p => p.key.startsWith('site.'))).toBe(false);

    const rows = byKey({ probedSites: ['website', 'docs'] });
    expect(rows.get('website')).toMatchObject({
      publicSlug: 'website',
      visibility: 'admin',
      monitoring: 'probed',
      group: 'platform',
      probeKeys: ['site.website'],
    });
    expect(rows.get('docs')).toMatchObject({ publicSlug: 'docs', visibility: 'admin', probeKeys: ['site.docs'] });

    const probes = deriveCoreProbes({ ...EMPTY, probedSites: ['docs'] });
    expect(probes.find(p => p.key === 'site.docs')).toMatchObject({
      componentKey: 'docs',
      tier: 'public',
      failImpact: 'major',
    });
    expect(probes.map(p => p.key)).not.toContain('site.website');
    expect(byKey({ probedSites: ['docs'] }).has('website')).toBe(false);
  });

  it('billing carries the payments processor as its upstream notice', () => {
    expect(byKey({ billingConfigured: true }).get('billing')?.vendor).toMatchObject({
      key: 'stripe',
      publicNaming: true,
    });
  });

  it('integration rows use the catalog slug and the vendor feed when there is one', () => {
    const rows = byKey({ integrations: ['slack', 'jira', 'unheard-of'] });
    expect(rows.get('integration-slack')).toMatchObject({
      publicSlug: 'slack',
      visibility: 'admin',
      group: 'integrations',
      monitoring: 'vendor',
      probeKeys: ['vendor.slack', 'integration.slack'],
    });
    expect(rows.has('integration-unheard-of')).toBe(false);
    expect(rows.get('integration-jira')?.publicSlug).toBe('jira');
  });
});

describe('provider rows', () => {
  it('exist only for backends of enabled, user-visible models', () => {
    expect([...byKey().keys()].some(k => k.startsWith('provider-'))).toBe(false);
    const rows = byKey({ modelBackends: ['openai', 'anthropic'] });
    expect(rows.get('provider-openai')).toMatchObject({
      publicSlug: 'openai',
      visibility: 'admin',
      group: 'ai-model-providers',
      monitoring: 'vendor',
      probeKeys: ['vendor.openai', 'provider.openai'],
    });
    expect(rows.has('provider-gemini')).toBe(false);
  });

  it('skips backends with no catalog entry', () => {
    const rows = byKey({ modelBackends: ['ollama', 'openai-compatible', 'voyageai', 'openai'] });
    expect([...rows.keys()].filter(k => k.startsWith('provider-'))).toEqual(['provider-openai']);
  });

  it('a vendor without a supported feed is manual and has no feed probe', () => {
    const row = byKey({ modelBackends: ['xai'] }).get('provider-xai');
    expect(row).toMatchObject({ monitoring: 'manual', probeKeys: ['provider.xai'] });
    expect(row?.vendor).toMatchObject({ key: 'xai' });
    expect(deriveCoreProbes({ ...EMPTY, modelBackends: ['xai'] }).map(p => p.key)).not.toContain('vendor.xai');
  });

  it('a model backend with no status page gets an admin, manual row with no vendor object', () => {
    const row = byKey({ modelBackends: ['kimi'] }).get('provider-kimi');
    expect(row).toMatchObject({
      visibility: 'admin',
      monitoring: 'manual',
      publicSlug: 'moonshot',
      name: 'Moonshot',
      probeKeys: ['provider.kimi'],
    });
    expect(row).not.toHaveProperty('vendor');
    expect(deriveCoreProbes({ ...EMPTY, modelBackends: ['kimi'] }).map(p => p.key)).not.toContain('vendor.kimi');
  });

  it('checks the key of every key-checked backend, with or without a vendor feed, on an admin-tier probe', () => {
    const backends = ['openai', 'xai', 'kimi', 'bedrock'];
    const probes = deriveCoreProbes({ ...EMPTY, modelBackends: backends });
    for (const backend of backends) {
      const probe = probes.find(p => p.key === `provider.${backend}`);
      expect(probe, backend).toMatchObject({ componentKey: `provider-${backend}`, tier: 'admin' });
      expect(byKey({ modelBackends: backends }).get(`provider-${backend}`)?.probeKeys).toContain(`provider.${backend}`);
    }
    expect(probes.find(p => p.key === 'vendor.openai')).toBeDefined();
  });

  it('adds no key probe for a backend with no catalog entry', () => {
    const keys = deriveCoreProbes({ ...EMPTY, modelBackends: ['ollama', 'voyageai', 'unknown'] }).map(p => p.key);
    expect(keys.filter(key => key.startsWith('provider.'))).toEqual([]);
  });

  it.each(['ollama', 'openai-compatible', 'voyageai', 'aws', 'local-image'])(
    'the uncataloged backend %s produces no row',
    backend => {
      expect(derive({ modelBackends: [backend] }).map(r => r.key)).toEqual(derive().map(r => r.key));
    }
  );

  it('core rows are spaced so sign-in sub-rows never reach the next row', () => {
    const rows = derive({
      signInStrategies: ['google', 'github', 'apple'],
      mediaConfigured: true,
      billingConfigured: true,
      probedSites: ['website', 'docs'],
    });
    const orders = rows.map(r => r.order);
    expect(new Set(orders).size).toBe(orders.length);
    const signIn = rows.find(r => r.key === 'sign-in')?.order ?? 0;
    const subs = rows.filter(r => r.parentKey === 'sign-in').map(r => r.order);
    expect(subs).toEqual([signIn + 1, signIn + 2, signIn + 3]);
    expect(Math.max(...subs)).toBeLessThan(rows.find(r => r.key === 'media')?.order ?? 0);
  });

  it('names the cloud provider only as a model provider', () => {
    const rows = derive({ modelBackends: ['bedrock'], integrations: ['github'] });
    const named = rows.filter(r => /aws|amazon|bedrock/i.test(`${r.name} ${r.publicSlug} ${r.description ?? ''}`));
    expect(named.map(r => r.key)).toEqual(['provider-bedrock']);
  });
});

describe('probes line up with rows', () => {
  it('every probe key listed on a row exists, and every probe belongs to a row', () => {
    const ctx = {
      ...EMPTY,
      selfHost: true,
      mediaConfigured: true,
      integrations: ['slack', 'github'],
      modelBackends: ['openai', 'xai'],
      probedSites: ['website', 'docs'] as const,
    };
    const rows = deriveCoreComponents(ctx);
    const probes = deriveCoreProbes(ctx);
    const probeKeys = new Set(probes.map(p => p.key));
    for (const row of rows) for (const key of row.probeKeys) expect(probeKeys.has(key)).toBe(true);
    const rowKeys = new Set(rows.map(r => r.key));
    for (const p of probes) expect(rowKeys.has(p.componentKey)).toBe(true);
    expect(new Set(probes.map(p => p.key)).size).toBe(probes.length);
  });

  it('only the web app and chat probes are public-tier among first-party rows, plus feed probes', () => {
    const probes = deriveCoreProbes({ ...EMPTY, integrations: ['slack'], modelBackends: ['openai'] });
    expect(probes.filter(p => p.tier === 'admin').map(p => p.key)).toEqual([
      'external.reachability',
      'integration.slack',
      'provider.openai',
    ]);
  });
});

describe('configuration helpers', () => {
  it.each([
    ['a value', 'abc', true],
    ['the sentinel', 'not-configured', false],
    ['empty', '', false],
    ['blank', '   ', false],
    ['undefined', undefined, false],
    ['null', null, false],
  ])('isSecretConfigured: %s', (_name, value, expected) => {
    expect(isSecretConfigured(value)).toBe(expected);
  });

  it('derives configured sign-in strategies from secrets', () => {
    expect(
      configuredSignInStrategies({
        GOOGLE_CLIENT_ID: 'id',
        GOOGLE_CLIENT_SECRET: 'secret',
        GITHUB_CLIENT_ID: 'id',
        GITHUB_CLIENT_SECRET: 'not-configured',
        APPLE_CLIENT_ID: 'a',
        APPLE_TEAM_ID: 'b',
        APPLE_KEY_ID: 'c',
        APPLE_PRIVATE_KEY: 'd',
      })
    ).toEqual(['google', 'apple']);
  });

  it('groups are ordered with Platform first', () => {
    expect(CORE_GROUPS.map(g => g.name)).toEqual(['Platform', 'Integrations', 'AI model providers']);
  });
});
