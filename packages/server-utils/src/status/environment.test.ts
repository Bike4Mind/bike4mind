import { afterEach, describe, expect, it, vi } from 'vitest';

const mailConfig = vi.hoisted(
  () =>
    ({ STAGE: 'test', MAIL_HOST: '', MAIL_PORT: '', MAIL_USERNAME: '', MAIL_PASSWORD: '', MAIL_FROM: '' }) as Record<
      string,
      string
    >
);
vi.mock('../utils/config', () => ({ Config: mailConfig }));
vi.mock('sst', () => ({ Resource: {} }));
const providerKeys = vi.hoisted(() => ({
  resolve: vi.fn<(userId: string, backend: string) => Promise<string | null>>(),
  listFoundationModels: vi.fn<(signal: AbortSignal) => Promise<unknown[]>>(),
}));
vi.mock('../services/operationsModelService', () => ({ getEffectiveApiKeyByBackend: providerKeys.resolve }));
vi.mock('../modelDiscovery/bedrockControlPlane', () => ({
  createBedrockControlPlane: () => ({ listFoundationModels: providerKeys.listFoundationModels }),
}));

import {
  agentQueueTarget,
  breakGlassSource,
  buildPageConfig,
  createStatusEnvironment,
  externalCheckReader,
  filesTarget,
  providerKeyTarget,
  realtimeAlarmsTarget,
  resetS3Publishers,
  s3Publishers,
  siteTarget,
} from './environment';

describe('buildPageConfig', () => {
  const env = { APP_URL: 'https://app.example.com/', STATUS_PAGE_URL: 'https://status.example.com' };

  it('points the page at the status site when one is configured', () => {
    const page = buildPageConfig(env);
    expect(page.appUrl).toBe('https://app.example.com');
    expect(page.statusPageUrl).toBe('https://status.example.com');
    expect(page.linkHosts).toEqual(expect.arrayContaining(['app.example.com', 'status.example.com']));
  });

  it('falls back to the app path when there is no status site', () => {
    expect(buildPageConfig({ APP_URL: 'https://app.example.com' }).statusPageUrl).toBe(
      'https://app.example.com/status'
    );
    expect(
      buildPageConfig({ APP_URL: 'https://app.example.com', STATUS_PAGE_URL: 'https://x.example.com/path' })
        .statusPageUrl
    ).toBe('https://app.example.com/status');
  });

  it('names the page after the configured app name and carries no brand otherwise', () => {
    expect(buildPageConfig({ ...env, APP_NAME: 'Acme' }).title).toBe('Acme Status');
    expect(buildPageConfig(env).title).toBe('Status');
  });

  it('lets a caller override the app address and passes the support address through', () => {
    const page = buildPageConfig(env, { appUrl: 'https://other.example.com', supportEmail: 'help@example.com' });
    expect(page.appUrl).toBe('https://other.example.com');
    expect(page.supportEmail).toBe('help@example.com');
  });
});

describe('mail probe target', () => {
  const smtpSettings = {
    MAIL_HOST: 'smtp.example.test',
    MAIL_PORT: '587',
    MAIL_USERNAME: 'mailer',
    MAIL_PASSWORD: 'secret',
    MAIL_FROM: 'noreply@example.test',
  };
  const target = (env: Record<string, string>, config: Record<string, string>) => {
    vi.stubEnv('B4M_SELF_HOST', undefined);
    vi.stubEnv('MAIL_TRANSPORT', undefined);
    vi.stubEnv('MAIL_STATUS_TRANSPORT', undefined);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    Object.assign(
      mailConfig,
      { MAIL_HOST: '', MAIL_PORT: '', MAIL_USERNAME: '', MAIL_PASSWORD: '', MAIL_FROM: '' },
      config
    );
    return createStatusEnvironment().probes().mail;
  };
  afterEach(() => vi.unstubAllEnvs());

  it('a hosted tick without the transport variables has no mail target, whatever SMTP secrets are stored', () => {
    expect(target({}, smtpSettings)).toBeNull();
  });

  it('hosted SMTP resolves once the stage names it, and the target holds no credentials', () => {
    const resolved = target({ MAIL_STATUS_TRANSPORT: 'smtp' }, smtpSettings);
    expect(resolved?.kind).toBe('smtp');
    expect(Object.keys(resolved ?? {}).sort()).toEqual(['kind', 'verify']);
    expect(JSON.stringify(resolved)).not.toContain('secret');
  });

  it('is absent when the mail settings are incomplete', () => {
    expect(target({ MAIL_STATUS_TRANSPORT: 'smtp' }, { ...smtpSettings, MAIL_HOST: '' })).toBeNull();
  });

  it('self-host resolves SMTP with no transport variables, with or without credentials', () => {
    expect(target({ B4M_SELF_HOST: 'true' }, smtpSettings)?.kind).toBe('smtp');
    expect(target({ B4M_SELF_HOST: 'true' }, { ...smtpSettings, MAIL_USERNAME: '', MAIL_PASSWORD: '' })?.kind).toBe(
      'smtp'
    );
  });

  it('self-host ignores a stray SES flag', () => {
    expect(target({ B4M_SELF_HOST: 'true', MAIL_STATUS_TRANSPORT: 'ses' }, smtpSettings)?.kind).toBe('smtp');
  });

  it('SES resolves when the stage names it, and needs only the sender', () => {
    expect(target({ MAIL_STATUS_TRANSPORT: 'ses' }, { MAIL_FROM: 'noreply@example.test' })?.kind).toBe('ses');
    expect(target({ MAIL_TRANSPORT: 'ses' }, { MAIL_FROM: 'noreply@example.test' })?.kind).toBe('ses');
    expect(target({ MAIL_STATUS_TRANSPORT: 'ses' }, {})).toBeNull();
  });
});

describe('storage, queue and alarm probe targets', () => {
  it('exist only when the stage names them', () => {
    expect(filesTarget({})).toBeNull();
    expect(filesTarget({ STATUS_FILES_BUCKET: '  ' })).toBeNull();
    expect(filesTarget({ STATUS_FILES_BUCKET: 'files-bucket' })).not.toBeNull();
    expect(agentQueueTarget({})).toBeNull();
    expect(agentQueueTarget({ STATUS_AGENT_QUEUE_URL: 'https://queue.example.test/q' })).not.toBeNull();
    expect(realtimeAlarmsTarget({})).toBeNull();
    expect(realtimeAlarmsTarget({ STATUS_REALTIME_ALARM_NAMES: ' , ' })).toBeNull();
    expect(realtimeAlarmsTarget({ STATUS_REALTIME_ALARM_NAMES: 'a,b' })).not.toBeNull();
  });

  it('expose only a read closure, never the resource name', () => {
    const files = filesTarget({ STATUS_FILES_BUCKET: 'sentinel-files-bucket' });
    expect(Object.keys(files ?? {})).toEqual(['list']);
    expect(JSON.stringify(files)).not.toContain('sentinel');
  });

  it('reach the probes from the deployed environment', () => {
    vi.stubEnv('STATUS_FILES_BUCKET', 'files-bucket');
    vi.stubEnv('STATUS_AGENT_QUEUE_URL', '');
    vi.stubEnv('STATUS_REALTIME_ALARM_NAMES', 'fanout-no-tasks');
    try {
      const probes = createStatusEnvironment().probes();
      expect(probes.files).not.toBeNull();
      expect(probes.agentQueue).toBeNull();
      expect(probes.realtimeAlarms).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('site probe targets', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('needs both the address and the marker', () => {
    expect(siteTarget('website', { WEBSITE_URL: 'https://www.example.test', STATUS_WEBSITE_MARKER: ' ok ' })).toEqual({
      url: 'https://www.example.test/',
      marker: 'ok',
    });
    expect(siteTarget('docs', { DOCS_URL: 'https://docs.example.test/intro', STATUS_DOCS_MARKER: 'm' })).toEqual({
      url: 'https://docs.example.test/intro',
      marker: 'm',
    });
    expect(siteTarget('website', { WEBSITE_URL: 'https://www.example.test' })).toBeNull();
    expect(siteTarget('website', { WEBSITE_URL: '', STATUS_WEBSITE_MARKER: 'ok' })).toBeNull();
    expect(siteTarget('docs', { DOCS_URL: 'https://docs.example.test', STATUS_DOCS_MARKER: '  ' })).toBeNull();
  });

  it('refuses an address that is not http(s)', () => {
    expect(siteTarget('website', { WEBSITE_URL: 'not a url', STATUS_WEBSITE_MARKER: 'ok' })).toBeNull();
    expect(siteTarget('website', { WEBSITE_URL: 'file:///etc/hosts', STATUS_WEBSITE_MARKER: 'ok' })).toBeNull();
  });

  it('the deployed environment probes only the configured sites', async () => {
    vi.stubEnv('WEBSITE_URL', 'https://www.example.test');
    vi.stubEnv('STATUS_WEBSITE_MARKER', 'ok');
    vi.stubEnv('DOCS_URL', 'https://docs.example.test');
    vi.stubEnv('STATUS_DOCS_MARKER', '');
    const sites = createStatusEnvironment().probes().sites;
    expect(sites.website).toEqual({ url: 'https://www.example.test/', marker: 'ok' });
    expect(sites.docs).toBeNull();
  });
});

describe('s3Publishers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetS3Publishers();
  });

  const all = {
    APP_URL: 'https://app.example.com',
    STATUS_PAGE_URL: 'https://status.example.com',
    STATUS_SNAPSHOT_BUCKET: 'sentinel-bucket',
    STATUS_SNAPSHOT_REGION: 'test-region-1',
  };

  it('registers the S3 publisher only when the bucket, its region and the status site are all set', () => {
    expect(s3Publishers(all).map(publisher => publisher.name)).toEqual(['s3']);
    for (const missing of ['STATUS_SNAPSHOT_BUCKET', 'STATUS_SNAPSHOT_REGION', 'STATUS_PAGE_URL'] as const) {
      expect(s3Publishers({ ...all, [missing]: undefined })).toEqual([]);
      expect(s3Publishers({ ...all, [missing]: '  ' })).toEqual([]);
    }
  });

  it('reuses one publisher per bucket and region across calls', () => {
    expect(s3Publishers(all)[0]).toBe(s3Publishers(all)[0]);
    expect(s3Publishers({ ...all, STATUS_SNAPSHOT_REGION: 'test-region-2' })[0]).not.toBe(s3Publishers(all)[0]);
  });

  it('stays out when the status site address is not a valid site origin', () => {
    expect(s3Publishers({ ...all, STATUS_PAGE_URL: 'https://status.example.com/path' })).toEqual([]);
    expect(s3Publishers({ ...all, STATUS_PAGE_URL: 'https://app.example.com' })).toEqual([]);
  });

  it('adds the S3 publisher after the Mongo publisher in the deployed environment', () => {
    vi.stubEnv('APP_URL', all.APP_URL);
    vi.stubEnv('STATUS_PAGE_URL', all.STATUS_PAGE_URL);
    vi.stubEnv('STATUS_SNAPSHOT_BUCKET', all.STATUS_SNAPSHOT_BUCKET);
    vi.stubEnv('STATUS_SNAPSHOT_REGION', all.STATUS_SNAPSHOT_REGION);
    expect(
      createStatusEnvironment()
        .publishers()
        .map(publisher => publisher.name)
    ).toEqual(['mongo', 's3']);
    vi.stubEnv('STATUS_SNAPSHOT_BUCKET', '');
    expect(
      createStatusEnvironment()
        .publishers()
        .map(publisher => publisher.name)
    ).toEqual(['mongo']);
  });
});

describe('breakGlassSource', () => {
  afterEach(() => vi.unstubAllEnvs());

  const all = {
    APP_URL: 'https://app.example.com',
    STATUS_PAGE_URL: 'https://status.example.com',
    STATUS_SNAPSHOT_BUCKET: 'sentinel-bucket',
    STATUS_PRIVATE_BUCKET: 'sentinel-private',
    STATUS_SNAPSHOT_REGION: 'test-region-1',
  };

  it('exists only with both buckets, the region and a valid status site', () => {
    expect(breakGlassSource(all)).not.toBeNull();
    const required = ['STATUS_SNAPSHOT_BUCKET', 'STATUS_PRIVATE_BUCKET', 'STATUS_SNAPSHOT_REGION', 'STATUS_PAGE_URL'];
    for (const missing of required) {
      expect(breakGlassSource({ ...all, [missing]: undefined })).toBeNull();
      expect(breakGlassSource({ ...all, [missing]: '  ' })).toBeNull();
    }
    expect(breakGlassSource({ ...all, STATUS_PAGE_URL: 'https://app.example.com' })).toBeNull();
  });

  it('is wired into the deployed environment and stays null without the private bucket', () => {
    for (const [key, value] of Object.entries(all)) vi.stubEnv(key, value);
    expect(createStatusEnvironment().breakGlassSource()).not.toBeNull();
    vi.stubEnv('STATUS_PRIVATE_BUCKET', '');
    expect(createStatusEnvironment().breakGlassSource()).toBeNull();
  });
});

describe('externalCheckReader', () => {
  afterEach(() => vi.unstubAllEnvs());

  const all = {
    APP_URL: 'https://app.example.com',
    STATUS_PAGE_URL: 'https://status.example.com',
    STATUS_SNAPSHOT_BUCKET: 'sentinel-bucket',
    STATUS_SNAPSHOT_REGION: 'test-region-1',
    STATUS_EXTERNAL_WATCH_REGION: 'test-region-2',
  };
  const body = (text: string) => ({ Body: { transformToString: async () => text } });

  it('exists only where the status site is configured, and the deployed environment carries it', () => {
    expect(externalCheckReader(all)).not.toBeNull();
    for (const missing of [
      'STATUS_SNAPSHOT_BUCKET',
      'STATUS_SNAPSHOT_REGION',
      'STATUS_PAGE_URL',
      'STATUS_EXTERNAL_WATCH_REGION',
    ]) {
      expect(externalCheckReader({ ...all, [missing]: undefined })).toBeNull();
    }
    expect(createStatusEnvironment().readExternal).toBeUndefined();
    for (const [key, value] of Object.entries(all)) vi.stubEnv(key, value);
    expect(createStatusEnvironment().readExternal).toBeTypeOf('function');
  });

  it('returns the parsed file, null for a missing key, and throws on a body that is not an object', async () => {
    const send = vi.fn();
    const read = externalCheckReader(all, { send })!;
    send.mockResolvedValueOnce(body('{"schemaVersion":1,"seq":4,"state":"up"}'));
    await expect(read()).resolves.toEqual({ schemaVersion: 1, seq: 4, state: 'up' });
    send.mockRejectedValueOnce(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
    await expect(read()).resolves.toBeNull();
    // The tick holds no s3:ListBucket on the snapshot bucket, so S3 answers its read of a missing key with 403.
    send.mockRejectedValueOnce(Object.assign(new Error('missing'), { name: 'AccessDenied' }));
    await expect(read()).resolves.toBeNull();
    send.mockResolvedValueOnce(body('[]'));
    await expect(read()).resolves.toBeNull();
    send.mockResolvedValueOnce(body('not json'));
    await expect(read()).rejects.toThrow();
  });

  it('gives up after two seconds', async () => {
    vi.useFakeTimers();
    try {
      const read = externalCheckReader(all, { send: () => new Promise(() => undefined) })!;
      const pending = expect(read()).rejects.toThrow('external read timed out');
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('provider key target', () => {
  const KEY = 'sk-sentinel-provider-key';
  const fetchReturning = (status: number) =>
    vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) => new Response('{"error":"' + KEY + '"}', { status })
    );

  afterEach(() => vi.clearAllMocks());

  it('reads the platform key as the system user and returns only the status code', async () => {
    providerKeys.resolve.mockResolvedValue(KEY);
    const fetchImpl = fetchReturning(401);
    const signal = new AbortController().signal;

    const result = await providerKeyTarget(fetchImpl as unknown as typeof fetch).check('openai', signal);

    expect(result).toEqual({ status: 401 });
    expect(providerKeys.resolve).toHaveBeenCalledWith('system', 'openai');
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/models');
    expect(String(url)).not.toContain(KEY);
    expect(init).toMatchObject({ redirect: 'manual', signal, headers: { authorization: `Bearer ${KEY}` } });
  });

  it.each([null, '', 'not-configured'])('returns null without a request when the key is %j', async key => {
    providerKeys.resolve.mockResolvedValue(key);
    const fetchImpl = fetchReturning(200);
    expect(await providerKeyTarget(fetchImpl as unknown as typeof fetch).check('anthropic')).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns null for a backend it has no check for', async () => {
    const fetchImpl = fetchReturning(200);
    expect(await providerKeyTarget(fetchImpl as unknown as typeof fetch).check('ollama')).toBeNull();
    expect(providerKeys.resolve).not.toHaveBeenCalled();
  });

  it('checks bedrock through the control plane and rethrows its errors for the probe to classify', async () => {
    const fetchImpl = fetchReturning(200);
    const target = providerKeyTarget(fetchImpl as unknown as typeof fetch);
    providerKeys.listFoundationModels.mockResolvedValueOnce([]);
    expect(await target.check('bedrock')).toEqual({ status: 200 });
    const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    providerKeys.listFoundationModels.mockRejectedValueOnce(denied);
    await expect(target.check('bedrock')).rejects.toBe(denied);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(providerKeys.resolve).not.toHaveBeenCalled();
  });

  it('returns null for bedrock without a request on a self-host install without Bedrock credentials', async () => {
    vi.stubEnv('B4M_SELF_HOST', 'true');
    vi.stubEnv('BEDROCK_AWS_ACCESS_KEY_ID', '');
    vi.stubEnv('BEDROCK_AWS_SECRET_ACCESS_KEY', '');
    try {
      expect(await providerKeyTarget().check('bedrock')).toBeNull();
      expect(providerKeys.listFoundationModels).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reaches the probes from the environment', () => {
    expect(Object.keys(createStatusEnvironment().probes().providerKeys ?? {})).toEqual(['check']);
  });
});
