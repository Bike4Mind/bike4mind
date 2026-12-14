// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const QUEUE = {
  name: 'exampleJobQueue',
  visibilityTimeout: '6 minutes',
  label: 'example-job',
  displayName: 'Example Job',
  application: 'Example',
};

const DLQ_URLS = {
  'example-job': 'https://sqs.example/exampleJobQueueDLQ',
  'image-generation': 'https://sqs.example/core',
};
const SOURCE_URLS = { exampleJobQueue: 'https://sqs.example/exampleJobQueue' };

type GeneratedModule = typeof import('../premium-generated/infraResources.generated');
type CoreNames = Pick<GeneratedModule, 'coreResourceNames' | 'coreEnvNames' | 'coreDlqLabels'>;

// The core names default to the checked-in generated module, so a collision is caught by the
// same names a real codegen run produces.
async function load(queues: unknown[], core?: CoreNames) {
  const actual = await vi.importActual<GeneratedModule>('../premium-generated/infraResources.generated');
  const names = core ?? {
    coreResourceNames: actual.coreResourceNames,
    coreEnvNames: actual.coreEnvNames,
    coreDlqLabels: actual.coreDlqLabels,
  };
  vi.doMock('sst', () => ({ Resource: { dlqUrls: DLQ_URLS, sourceQueueUrls: SOURCE_URLS } }));
  vi.doMock('../premium-generated/infraResources.generated', () => ({
    contributedInfraResources: { secrets: [], rotations: [], queues },
    ...names,
  }));
  return import('./dlqRegistry');
}

// Each reload builds fresh `describe` closures and toEqual compares functions by reference, so
// entries from two loads are compared on their data, with `describe` checked for presence only.
function comparable<T extends { describe?: unknown }>({ describe: describer, ...rest }: T) {
  return { ...rest, hasDescribe: typeof describer === 'function' };
}

const NO_CORE_NAMES: CoreNames = { coreResourceNames: null, coreEnvNames: null, coreDlqLabels: null };

describe('contributed DLQ registry', () => {
  let baseline: string[];

  beforeEach(async () => {
    vi.resetModules();
    vi.doMock('@bike4mind/observability', () => ({ Logger: { warn: vi.fn() } }));
    baseline = (await load([])).getDlqRegistry().map(d => d.label);
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('sst');
    vi.doUnmock('../premium-generated/infraResources.generated');
    vi.restoreAllMocks();
  });

  it('resolves a declared pair from label to DLQ URL to source URL', async () => {
    const registry = await load([QUEUE]);
    const entry = registry.getDlqByLabel('example-job');
    expect(entry).toEqual({
      label: 'example-job',
      displayName: 'Example Job',
      application: 'Example',
      sourceQueue: 'exampleJobQueue',
    });
    expect(registry.getDlqUrl(entry!.label)).toBe(DLQ_URLS['example-job']);
    expect(registry.getSourceQueueUrl(registry.contributedSourceQueueName(entry!.sourceQueue!))).toBe(
      SOURCE_URLS.exampleJobQueue
    );
    expect(registry.getDlqUrl(registry.contributedDlqLabel('example-job'))).toBe(DLQ_URLS['example-job']);
    expect(registry.getSourceQueueUrl(registry.contributedSourceQueueName('exampleJobQueue'))).toBe(
      SOURCE_URLS.exampleJobQueue
    );
  });

  it('registers a contributed entry without queue help', async () => {
    const entry = (await load([QUEUE])).getDlqByLabel('example-job');
    expect(entry).toBeDefined();
    for (const key of ['description', 'replay', 'replayNote', 'owner']) expect(entry).not.toHaveProperty(key);
  });

  it('copies declared queue help into the entry, as a core entry carries it', async () => {
    const help = {
      description: 'Runs the example job.',
      replay: 'side-effects',
      replayNote: 'A replay can send the notice again.',
      owner: 'Example',
    };
    const entry = (await load([{ ...QUEUE, ...help, dlqVisibilityTimeout: '15 minutes' }])).getDlqByLabel(
      'example-job'
    );
    expect(entry).toEqual({
      label: 'example-job',
      displayName: 'Example Job',
      application: 'Example',
      sourceQueue: 'exampleJobQueue',
      ...help,
    });
  });

  it('gives a pair that declares its entity a describer, as a core entry carries one', async () => {
    const registry = await load([{ ...QUEUE, entity: { type: 'Job', paths: ['jobId', 'detail.jobId'] } }]);
    const entry = registry.getDlqByLabel('example-job')!;
    expect(registry.describeDlqMessage(entry, JSON.stringify({ detail: { jobId: 'j-1' } }))).toEqual({
      type: 'Job',
      id: 'j-1',
    });
    expect(entry.describe?.({ other: 1 })).toBeNull();
  });

  it('gives a pair without an entity no describer', async () => {
    expect((await load([QUEUE])).getDlqByLabel('example-job')).not.toHaveProperty('describe');
  });

  it('copies only the help fields a pair declares', async () => {
    const entry = (await load([{ ...QUEUE, replay: 'safe' }])).getDlqByLabel('example-job');
    expect(entry?.replay).toBe('safe');
    for (const key of ['description', 'replayNote', 'owner']) expect(entry).not.toHaveProperty(key);
  });

  it('drops a pair whose help text is malformed, like any other invalid field', async () => {
    const registry = await load([{ ...QUEUE, description: 'Runs\nthe job.' }]);
    expect(registry.getDlqRegistry().map(d => d.label)).toEqual(baseline);
    expect(() => registry.contributedDlqLabel('example-job')).toThrow('not registered');
  });

  it('appends contributed entries and leaves the core labels and order alone', async () => {
    const labels = (await load([QUEUE])).getDlqRegistry().map(d => d.label);
    expect(labels).toEqual([...baseline, 'example-job']);
  });

  it('drops a pair that re-declares a core label or queue, keeping the core entry', async () => {
    const registry = await load([
      { ...QUEUE, label: 'image-generation' },
      { ...QUEUE, name: 'imageGenerationQueue', label: 'example-two' },
    ]);
    expect(registry.getDlqRegistry().map(d => d.label)).toEqual(baseline);
    expect(registry.getDlqByLabel('image-generation')?.sourceQueue).toBe('imageGenerationQueue');
    expect(() => registry.contributedDlqLabel('image-generation')).toThrow('not registered');
  });

  it('drops every pair that re-declares a real core label or source queue', async () => {
    const core = (await load([])).getDlqRegistry();
    vi.resetModules();
    const registry = await load(
      core.flatMap((d, i) => [
        { ...QUEUE, name: `redeclared${i}Queue`, label: d.label },
        ...(d.sourceQueue ? [{ ...QUEUE, name: d.sourceQueue, label: `redeclared-${i}` }] : []),
      ])
    );
    expect(registry.getDlqRegistry().map(comparable)).toEqual(core.map(comparable));
    for (const d of core) expect(() => registry.contributedDlqLabel(d.label)).toThrow('not registered');
    expect(() => registry.contributedDlqLabel('redeclared-0')).toThrow('not registered');
  });

  it('registers nothing when the generated core names miss a DLQ_REGISTRY entry', async () => {
    const actual = await vi.importActual<GeneratedModule>('../premium-generated/infraResources.generated');
    const [first] = (await load([])).getDlqRegistry();
    vi.resetModules();
    const registry = await load([{ ...QUEUE, label: first.label }, QUEUE], {
      coreResourceNames: actual.coreResourceNames,
      coreEnvNames: actual.coreEnvNames,
      coreDlqLabels: actual.coreDlqLabels!.filter(label => label !== first.label),
    });
    expect(registry.getDlqRegistry().map(d => d.label)).toEqual(baseline);
    const found = registry.getDlqByLabel(first.label);
    expect(found && comparable(found)).toEqual(comparable(first));
    expect(() => registry.contributedDlqLabel('example-job')).toThrow('not registered');
  });

  it('keeps the first of duplicate pairs instead of failing the registry', async () => {
    const registry = await load([QUEUE, { ...QUEUE, displayName: 'Second' }]);
    expect(registry.getDlqRegistry().filter(d => d.label === 'example-job')).toHaveLength(1);
    expect(registry.getDlqByLabel('example-job')?.displayName).toBe('Example Job');
  });

  it('throws when narrowing a name nobody declared', async () => {
    const registry = await load([QUEUE]);
    expect(() => registry.contributedDlqLabel('missing')).toThrow('not registered');
    expect(() => registry.contributedSourceQueueName('missingQueue')).toThrow('not registered');
  });

  it('registers nothing when codegen could not read the core names', async () => {
    const registry = await load([QUEUE], NO_CORE_NAMES);
    expect(registry.getDlqRegistry().map(d => d.label)).toEqual(baseline);
    expect(() => registry.contributedDlqLabel('example-job')).toThrow('not registered');
  });
});
