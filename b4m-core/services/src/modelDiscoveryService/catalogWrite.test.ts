import {
  CATALOG_SCHEMA_VERSION,
  ModelBackend,
  ModelCatalogRowInput,
  resolveApiSurface,
  type FieldGroup,
  type IModelCatalogRow,
  type IModelCatalogRowInput,
  type ModelInfo,
} from '@bike4mind/common';
import { mergeCatalogWithDrops, resolveCatalogRecords } from '@bike4mind/llm-adapters';
import { describe, expect, it } from 'vitest';
import { testCredentials } from './__fixtures__/fakes';
import {
  DISCOVERY_CONTRIBUTOR,
  planCatalogWrites,
  reportsSunset,
  SIBLING_CONTRIBUTOR_PREFIX,
  type CatalogWriteInput,
} from './catalogWrite';
import { planLifecycleSignals } from './lifecyclePlan';
import {
  normalizeBedrockModels,
  type BedrockAvailability,
  type BedrockFoundationModelSummary,
} from './sources/bedrock';
import type { DiscoveredModel } from './types';

const RUN_AT = new Date('2026-07-26T10:00:00Z');
const SEED_AT = new Date('2026-01-01T00:00:00Z');

const gpt6 = (patch: DiscoveredModel['patch'] = {}): DiscoveredModel => ({
  modelId: 'gpt-6',
  patch: {
    id: 'gpt-6',
    vendor: 'openai',
    backend: ModelBackend.OpenAI,
    type: 'text',
    name: 'GPT-6',
    contextWindow: 400_000,
    ...patch,
  },
});

const dispatchable: CatalogWriteInput['resolveDispatch'] = record =>
  record.backend === ModelBackend.OpenAI
    ? {
        adapterFamily: 'openai-chat',
        dispatchProfile: { maxTokensParam: 'max_completion_tokens', toolTransport: 'chat' },
      }
    : null;

const plan = (overrides: Partial<CatalogWriteInput> = {}) =>
  planCatalogWrites({
    contributions: [{ name: 'openai', kind: 'provider', records: [gpt6()] }],
    base: new Map(),
    // The default is a healthy run: every fixture is OpenAI-backed, so the
    // aggregator enrich-only rule is off unless a test asks for it.
    coveredBackends: new Set<string>([ModelBackend.OpenAI]),
    providerSourceNames: new Set(['openai', 'elevenlabs']),
    operatorOwnedModelIds: new Set(),
    credentials: testCredentials(),
    policy: 'priced',
    runStartedAt: RUN_AT,
    runId: 'run-1',
    ...overrides,
  });

/** Persist a planned row the way the collection would, then read it back as base. */
const asBase = (rows: IModelCatalogRowInput[], extra: IModelCatalogRow[] = []) =>
  resolveCatalogRecords([
    ...extra,
    ...rows.map(row => ({ ...row, schemaVersion: CATALOG_SCHEMA_VERSION }) as unknown as IModelCatalogRow),
  ]);

const seedRow = (patch: Record<string, unknown>, ownedGroups: string[]): IModelCatalogRow =>
  ({
    modelId: String(patch.id),
    schemaVersion: CATALOG_SCHEMA_VERSION,
    source: 'seed',
    ownedGroups,
    patch,
    effectiveFrom: SEED_AT,
  }) as unknown as IModelCatalogRow;

/** A curation row, which outranks discovery for the groups it owns and no others. */
const operatorRow = (patch: Record<string, unknown>, ownedGroups: string[]): IModelCatalogRow =>
  ({ ...seedRow(patch, ownedGroups), source: 'operator', effectiveFrom: RUN_AT }) as IModelCatalogRow;

describe('planCatalogWrites', () => {
  it('enters a new model as discovered and auto-disabled while it has no trusted price', () => {
    const result = plan({ resolveDispatch: dispatchable });

    expect(result.diff).toHaveLength(1);
    expect(result.diff[0]).toMatchObject({
      modelId: 'gpt-6',
      kind: 'added',
      lifecycleStatus: 'discovered',
      promoted: false,
      blockedBy: ['no-trusted-price'],
    });
    expect(result.rows[0].patch).toMatchObject({
      lifecycle: { status: 'discovered' },
      autoDisabled: true,
      autoDisabledReason: 'discovered, awaiting price',
    });
  });

  // A source that disabled the model this run (Bedrock: not invocable on demand, not entitled) has
  // already answered the invocability question; promotion must not flip it back to enabled.
  it('does not promote a model its source disabled this run, and keeps the source reason', () => {
    const result = plan({
      resolveDispatch: dispatchable,
      contributions: [
        {
          name: 'openai',
          kind: 'provider',
          records: [
            {
              ...gpt6({ autoDisabled: true, autoDisabledReason: 'not invocable on demand' }),
              pricing: { inputPerMTok: 2, outputPerMTok: 8 },
            },
          ],
        },
      ],
    });

    expect(result.diff[0]).toMatchObject({
      promoted: false,
      lifecycleStatus: 'discovered',
      blockedBy: ['disabled-by-source'],
    });
    expect(result.rows[0].patch).toMatchObject({
      autoDisabled: true,
      autoDisabledReason: 'not invocable on demand',
    });
  });

  // The prod shape: a bare Bedrock id promoted on an earlier run is ACTIVE, so promotion never
  // re-decides it. The source's disable still has to land on the row, or the fix never reaches it.
  it('disables an already-active model when its source disables it', () => {
    const priced = { name: 'openai', kind: 'provider' as const };
    const first = plan({
      resolveDispatch: dispatchable,
      contributions: [{ ...priced, records: [{ ...gpt6(), pricing: { inputPerMTok: 2, outputPerMTok: 8 } }] }],
    });
    expect(first.diff[0]).toMatchObject({ promoted: true, lifecycleStatus: 'active' });

    const second = plan({
      resolveDispatch: dispatchable,
      base: asBase(first.rows),
      contributions: [
        {
          ...priced,
          records: [
            {
              ...gpt6({ autoDisabled: true, autoDisabledReason: 'not invocable on demand' }),
              pricing: { inputPerMTok: 2, outputPerMTok: 8 },
            },
          ],
        },
      ],
    });

    expect(second.rows[0].patch).toMatchObject({
      autoDisabled: true,
      autoDisabledReason: 'not invocable on demand',
    });
  });

  // End to end through the real normalizer: what lifts a disable is the listing and the availability
  // answer Bedrock gives, not a patch shape a test hand-writes.
  describe('a disable the Bedrock source put on a row', () => {
    const MODEL = 'anthropic.claude-opus-9-v1:0';
    const available: BedrockAvailability = {
      modelId: MODEL,
      authorizationStatus: 'AUTHORIZED',
      entitlementAvailability: 'AVAILABLE',
      regionAvailability: 'AVAILABLE',
    };
    const summary = (inferenceTypesSupported: string[]): BedrockFoundationModelSummary => ({
      modelId: MODEL,
      modelName: 'Claude Opus 9',
      providerName: 'Anthropic',
      inputModalities: ['TEXT'],
      outputModalities: ['TEXT'],
      responseStreamingSupported: true,
      inferenceTypesSupported,
      modelLifecycle: { status: 'ACTIVE' },
    });
    const bedrockDispatch: CatalogWriteInput['resolveDispatch'] = record =>
      record.backend === ModelBackend.Bedrock
        ? {
            adapterFamily: 'bedrock-anthropic',
            dispatchProfile: { maxTokensParam: 'max_tokens', toolTransport: 'native' },
          }
        : null;

    /** The adapter literal the seven-id catalog carries for this model, once it is curated. */
    const curated: ModelInfo = {
      id: MODEL as ModelInfo['id'],
      type: 'text',
      name: 'Claude Opus 9',
      backend: ModelBackend.Bedrock,
      contextWindow: 200_000,
      max_tokens: 8_192,
      pricing: {},
      can_stream: true,
      supportsTools: true,
      supportsImageVariation: false,
      rank: 1,
      description: 'the curated description',
    };

    const bedrockRun = (
      inferenceTypes: string[],
      entitlement?: BedrockAvailability,
      previous?: IModelCatalogRowInput,
      // A priced run promotes on price; the unpriced ones pin what a run with no price in force does.
      priced = true
    ): Partial<CatalogWriteInput> => ({
      contributions: [
        {
          name: 'bedrock',
          kind: 'provider',
          records: normalizeBedrockModels({
            summaries: [summary(inferenceTypes)],
            availability: entitlement ? new Map([[MODEL, entitlement]]) : undefined,
          }).map(record => (priced ? { ...record, pricing: { inputPerMTok: 15, outputPerMTok: 75 } } : record)),
        },
      ],
      coveredBackends: new Set<string>([ModelBackend.Bedrock]),
      resolveDispatch: bedrockDispatch,
      // What runModelDiscovery hands the next run: the discovery row in force, its groups and credits.
      ...(previous && {
        base: asBase([previous]),
        priorDiscoveryGroups: new Map([[MODEL, previous.ownedGroups]]),
        priorContributors: new Map([[MODEL, previous.contributors ?? []]]),
      }),
    });

    /** Promoted on a healthy run, then disabled by a later listing that dropped ON_DEMAND. */
    const disabledWhileActive = () => {
      const first = plan(bedrockRun(['ON_DEMAND']));
      expect(first.diff[0]).toMatchObject({ promoted: true, lifecycleStatus: 'active' });
      const second = plan(bedrockRun(['INFERENCE_PROFILE'], undefined, first.rows[0]));
      expect(second.rows[0].patch).toMatchObject({ autoDisabled: true, autoDisabledReason: /inference profile/ });
      return second.rows[0];
    };

    it('promotes a discovered row once a later run lists it on demand', () => {
      const first = plan(bedrockRun(['INFERENCE_PROFILE']));
      expect(first.diff[0]).toMatchObject({ lifecycleStatus: 'discovered', blockedBy: ['disabled-by-source'] });

      const second = plan(bedrockRun(['ON_DEMAND'], available, first.rows[0]));

      expect(second.diff[0]).toMatchObject({ promoted: true, lifecycleStatus: 'active', blockedBy: [] });
      expect(second.rows[0].patch).toMatchObject({ lifecycle: { status: 'active' }, autoDisabled: false });
      expect(second.rows[0].patch).not.toHaveProperty('autoDisabledReason');
    });

    // Promotion never re-decides an active row, so without the clearance this disable was sticky.
    it('re-enables an active row once its source confirms the model can be called', () => {
      const disabled = disabledWhileActive();

      const next = plan(bedrockRun(['ON_DEMAND'], available, disabled));

      expect(next.diff[0]).toMatchObject({
        lifecycleStatus: 'active',
        changedKeys: ['autoDisabled', 'autoDisabledReason'],
      });
      expect(next.rows[0].patch).toMatchObject({ autoDisabled: false });
      expect(next.rows[0].patch).not.toHaveProperty('autoDisabledReason');
      expect(asBase(next.rows).get(MODEL)?.record).toMatchObject({ autoDisabled: false });
    });

    it('keeps the disable when the run had no availability answer to confirm it by', () => {
      const disabled = disabledWhileActive();

      expect(plan(bedrockRun(['ON_DEMAND'], undefined, disabled)).rows).toHaveLength(0);
    });

    it('keeps the entitlement disable while the account is still not entitled', () => {
      const first = plan(bedrockRun(['ON_DEMAND']));
      const unentitled = { ...available, authorizationStatus: 'NOT_AUTHORIZED' };
      const disabled = plan(bedrockRun(['ON_DEMAND'], unentitled, first.rows[0])).rows[0];
      expect(disabled.patch).toMatchObject({ autoDisabledReason: 'not entitled in this AWS account' });

      expect(plan(bedrockRun(['ON_DEMAND'], unentitled, disabled)).rows).toHaveLength(0);
    });

    it('serves a curated model disabled by a provider-declared disable', () => {
      // Pins the availability half only: the Bedrock introduction already carries the curated name
      // and claims no limits, so the name and window assertions would hold with or without a yield.
      // The identity/limits side is pinned in mergeCatalog.test.ts.
      const { rows } = plan(bedrockRun(['ON_DEMAND'], { ...available, authorizationStatus: 'NOT_AUTHORIZED' }));

      const { models } = mergeCatalogWithDrops([curated], rows as unknown as IModelCatalogRow[], {
        apiKeys: null,
        isSelfHost: false,
        bedrockReachable: true,
      });

      expect(models[0]).toMatchObject({
        name: 'Claude Opus 9',
        contextWindow: 200_000,
        disabled: true,
        disabledReason: 'not entitled in this AWS account',
      });
    });

    it('keeps a provider-declared disable when a later run has no availability answer', () => {
      const unentitled = { ...available, authorizationStatus: 'NOT_AUTHORIZED' };
      const first = plan(bedrockRun(['ON_DEMAND'], unentitled, undefined, false));
      expect(first.rows[0].patch).toMatchObject({
        autoDisabled: true,
        autoDisabledReason: 'not entitled in this AWS account',
      });

      // A throttled availability call returns null by contract, so this run only re-states the
      // listing and promotion denies on price. Its verdict must not overwrite the provider's answer,
      // which leaves nothing for the run to write.
      const second = plan(bedrockRun(['ON_DEMAND'], undefined, first.rows[0], false));
      expect(second.rows).toHaveLength(0);

      // Nothing is rewritten, so run 1's row is the one the read path serves.
      const { models } = mergeCatalogWithDrops([curated], first.rows as unknown as IModelCatalogRow[], {
        apiKeys: null,
        isSelfHost: false,
        bedrockReachable: true,
      });

      expect(models[0]).toMatchObject({
        disabled: true,
        disabledReason: 'not entitled in this AWS account',
      });
    });

    it.each(['priced', 'all'] as const)(
      'keeps a discovered provider disable when availability is unknown under policy %s',
      policy => {
        const unentitled = { ...available, authorizationStatus: 'NOT_AUTHORIZED' };
        const first = plan(bedrockRun(['ON_DEMAND'], unentitled, undefined, false));

        const second = plan({
          ...bedrockRun(['ON_DEMAND'], undefined, first.rows[0]),
          policy,
        });

        expect(second.diff.every(entry => !entry.promoted)).toBe(true);
        const held = asBase([...first.rows, ...second.rows]).get(MODEL)?.record;
        expect(held).toMatchObject({
          lifecycle: { status: 'discovered' },
          autoDisabled: true,
          autoDisabledReason: 'not entitled in this AWS account',
        });
      }
    );

    it('keeps a provider-credited legacy verdict disable when a newly trusted price arrives', () => {
      const unentitled = { ...available, authorizationStatus: 'NOT_AUTHORIZED' };
      const first = plan(bedrockRun(['ON_DEMAND'], unentitled, undefined, false)).rows[0];
      const restamped = {
        ...first,
        patch: { ...first.patch, autoDisabledReason: 'discovered, awaiting price' },
      };

      const second = plan(bedrockRun(['ON_DEMAND'], undefined, restamped));

      expect(second.diff.every(entry => !entry.promoted)).toBe(true);
      expect(asBase([restamped, ...second.rows]).get(MODEL)?.record).toMatchObject({
        lifecycle: { status: 'discovered' },
        autoDisabled: true,
        autoDisabledReason: 'discovered, awaiting price',
      });
    });

    // The contributor is a supply credit, so the writer has to align it with the disable in force:
    // the read path reads a provider credit as proof the provider is what disabled the model.
    it('credits a run decision to discovery even when the same run cleared the provider disable', () => {
      const unentitled = { ...available, authorizationStatus: 'NOT_AUTHORIZED' };
      const first = plan({ ...bedrockRun(['ON_DEMAND'], unentitled, undefined, false), policy: 'manual' });
      expect(first.rows[0].contributors).toContainEqual({ group: 'availability', source: 'bedrock' });

      // The provider now says callable, and a manual policy's promotion refuses for its own reason.
      const second = plan({ ...bedrockRun(['ON_DEMAND'], available, first.rows[0]), policy: 'manual' });

      expect(second.rows[0].patch).toMatchObject({
        autoDisabled: true,
        autoDisabledReason: 'discovered, awaiting admin approval',
      });
      expect(second.rows[0].contributors).toContainEqual({ group: 'availability', source: 'discovery' });

      const { models } = mergeCatalogWithDrops([curated], second.rows as unknown as IModelCatalogRow[], {
        apiKeys: null,
        isSelfHost: false,
        bedrockReachable: true,
      });

      expect(models[0]).toMatchObject({ name: 'Claude Opus 9', contextWindow: 200_000 });
      expect(models[0].disabled, "the credit is discovery's, so curation reclaims the disable").toBeFalsy();
    });

    it('persists a cleared legacy provider credit even when promotion restates the same verdict', () => {
      const unentitled = { ...available, authorizationStatus: 'NOT_AUTHORIZED' };
      const first = plan({ ...bedrockRun(['ON_DEMAND'], unentitled), policy: 'manual' }).rows[0];
      const legacy = {
        ...first,
        patch: { ...first.patch, autoDisabledReason: 'discovered, awaiting admin approval' },
      };

      const next = plan({ ...bedrockRun(['ON_DEMAND'], available, legacy), policy: 'manual' });

      expect(next.rows).toHaveLength(1);
      expect(next.rows[0].patch).toEqual(legacy.patch);
      expect(next.diff[0].changedKeys).toEqual(['contributors']);
      expect(next.rows[0].contributors).toContainEqual({ group: 'availability', source: 'discovery' });
      const { models } = mergeCatalogWithDrops([curated], next.rows as unknown as IModelCatalogRow[], {
        apiKeys: null,
        isSelfHost: false,
        bedrockReachable: true,
      });
      expect(models[0].disabled).toBeFalsy();

      const repeated = plan({ ...bedrockRun(['ON_DEMAND'], available, next.rows[0]), policy: 'manual' });
      expect(repeated.rows).toHaveLength(0);
    });

    // No availability answer this run (a throttled call returns null by contract), so the disable
    // in force stands; the row is written because the listing moved another field.
    const relistedWithoutAnswer = (previous: IModelCatalogRowInput, policy?: CatalogWriteInput['policy']) =>
      plan({
        ...bedrockRun(['ON_DEMAND'], undefined, previous, false),
        ...(policy && { policy }),
        contributions: [
          {
            name: 'bedrock',
            kind: 'provider',
            records: normalizeBedrockModels({
              summaries: [{ ...summary(['ON_DEMAND']), inputModalities: ['TEXT', 'IMAGE'] }],
            }),
          },
        ],
      });

    it('keeps the provider credit on a row that writes a carried provider reason', () => {
      const unentitled = { ...available, authorizationStatus: 'NOT_AUTHORIZED' };
      const first = plan(bedrockRun(['ON_DEMAND'], unentitled, undefined, false));

      const second = relistedWithoutAnswer(first.rows[0]);

      expect(second.rows[0].patch).toMatchObject({
        autoDisabled: true,
        autoDisabledReason: 'not entitled in this AWS account',
      });
      expect(second.rows[0].contributors).toContainEqual({ group: 'availability', source: 'bedrock' });

      const { models } = mergeCatalogWithDrops([curated], second.rows as unknown as IModelCatalogRow[], {
        apiKeys: null,
        isSelfHost: false,
        bedrockReachable: true,
      });

      expect(models[0]).toMatchObject({ disabled: true, disabledReason: 'not entitled in this AWS account' });
    });

    // The row main's writer left when a throttled run restamped a provider disable to a verdict: the
    // wording is discovery's but the credit is still the provider's (mergeCatalog.test.ts pins its merge).
    it('keeps the provider credit on a verdict-worded disable this run did not decide', () => {
      const unentitled = { ...available, authorizationStatus: 'NOT_AUTHORIZED' };
      const first = plan(bedrockRun(['ON_DEMAND'], unentitled, undefined, false)).rows[0];
      const legacy = { ...first, patch: { ...first.patch, autoDisabledReason: 'discovered, awaiting admin approval' } };

      const next = relistedWithoutAnswer(legacy, 'manual');

      expect(next.rows[0].patch).toMatchObject({ autoDisabled: true });
      expect(next.rows[0].contributors).toContainEqual({ group: 'availability', source: 'bedrock' });

      const { models } = mergeCatalogWithDrops([curated], next.rows as unknown as IModelCatalogRow[], {
        apiKeys: null,
        isSelfHost: false,
        bedrockReachable: true,
      });

      expect(models[0]).toMatchObject({ disabled: true, disabledReason: 'discovered, awaiting admin approval' });
    });

    // Rows written before contributors existed carry no credit map; the merge then reads the wording.
    it('leaves availability uncredited on a pre-contributor row that carries a provider reason', () => {
      const unentitled = { ...available, authorizationStatus: 'NOT_AUTHORIZED' };
      const { contributors: _omitted, ...preContributor } = plan(
        bedrockRun(['ON_DEMAND'], unentitled, undefined, false)
      ).rows[0];

      const next = relistedWithoutAnswer(preContributor);

      expect(next.rows[0].patch).toMatchObject({ autoDisabledReason: 'not entitled in this AWS account' });
      expect(next.rows[0].contributors?.find(credit => credit.group === 'availability')).toBeUndefined();

      const { models } = mergeCatalogWithDrops([curated], next.rows as unknown as IModelCatalogRow[], {
        apiKeys: null,
        isSelfHost: false,
        bedrockReachable: true,
      });

      expect(models[0]).toMatchObject({ disabled: true, disabledReason: 'not entitled in this AWS account' });
    });

    it('leaves a manual disable in force when it lifts its own', () => {
      const disabled = disabledWhileActive();
      const next = plan(bedrockRun(['ON_DEMAND'], available, disabled));

      const merged = asBase(next.rows, [
        operatorRow({ id: MODEL, disabled: true, disabledReason: 'paused by an operator' }, ['availability']),
      ]);

      expect(next.rows[0].patch).not.toHaveProperty('disabled');
      expect(merged.get(MODEL)?.record).toMatchObject({ disabled: true, disabledReason: 'paused by an operator' });
    });

    it('does not lift a disable some other writer put on the row', () => {
      const seeded = asBase(
        [],
        [
          seedRow(
            {
              id: MODEL,
              vendor: 'anthropic',
              backend: 'bedrock',
              type: 'text',
              name: 'Claude Opus 9',
              contextWindow: 200_000,
              lifecycle: { status: 'active' },
              autoDisabled: true,
              autoDisabledReason: 'shipped disabled',
            },
            ['identity', 'limits', 'lifecycle', 'availability']
          ),
        ]
      );

      const result = plan({ ...bedrockRun(['ON_DEMAND'], available), base: seeded });

      for (const row of result.rows) expect(row.ownedGroups).not.toContain('availability');
      for (const entry of result.diff) expect(entry.changedKeys).not.toContain('autoDisabled');
    });
  });

  it('never writes the operator-owned disabled fields', () => {
    const patch = plan({ resolveDispatch: dispatchable }).rows[0].patch as Record<string, unknown>;

    expect(patch).not.toHaveProperty('disabled');
    expect(patch).not.toHaveProperty('disabledReason');
  });

  it('promotes a provider-priced model in a dispatchable family', () => {
    const result = plan({
      resolveDispatch: dispatchable,
      contributions: [
        {
          name: 'openai',
          kind: 'provider',
          records: [{ ...gpt6(), pricing: { inputPerMTok: 2, outputPerMTok: 8 } }],
        },
      ],
    });

    expect(result.diff[0]).toMatchObject({ promoted: true, lifecycleStatus: 'active', blockedBy: [] });
    expect(result.rows[0].patch).toMatchObject({ lifecycle: { status: 'active' }, autoDisabled: false });
    expect(result.rows[0].patch).not.toHaveProperty('autoDisabledReason');
  });

  it('appends nothing on a second run over identical source data', () => {
    const first = plan({ resolveDispatch: dispatchable });
    expect(first.rows).toHaveLength(1);

    const second = plan({ resolveDispatch: dispatchable, base: asBase(first.rows) });

    expect(second.rows).toHaveLength(0);
    expect(second.diff).toHaveLength(0);
    // The model was still sighted; only the write is suppressed.
    expect([...second.sightedModelIds]).toEqual(['gpt-6']);
  });

  it('appends again once a source reports a changed field', () => {
    const first = plan({ resolveDispatch: dispatchable });

    const second = plan({
      resolveDispatch: dispatchable,
      base: asBase(first.rows),
      contributions: [{ name: 'openai', kind: 'provider', records: [gpt6({ contextWindow: 1_000_000 })] }],
    });

    expect(second.diff[0]).toMatchObject({ kind: 'updated', changedKeys: ['contextWindow'] });
  });

  it('refuses to add a model only an aggregator has seen', () => {
    const result = plan({
      contributions: [{ name: 'models.dev', kind: 'aggregator', records: [gpt6()] }],
    });

    expect(result.rows).toHaveLength(0);
    expect(result.dropped).toEqual([
      { source: 'models.dev', modelId: 'gpt-6', reason: 'aggregator-only model with no catalog row' },
    ]);
  });

  it('does not count an aggregator listing as a sighting', () => {
    const base = asBase(
      [],
      [seedRow({ id: 'gpt-6', vendor: 'openai', backend: 'openai', type: 'text' }, ['identity'])]
    );
    const result = plan({
      base,
      contributions: [{ name: 'models.dev', kind: 'aggregator', records: [gpt6()] }],
    });

    // The aggregators keep retired ids forever; treating one as evidence the
    // model still exists would freeze the absence protocol permanently.
    expect([...result.sightedModelIds]).toEqual([]);
  });

  it('keeps the dates a status-only lifecycle patch never mentioned', () => {
    const base = asBase(
      [],
      [
        seedRow(
          {
            id: 'gpt-6',
            vendor: 'openai',
            backend: 'openai',
            type: 'text',
            name: 'GPT-6',
            contextWindow: 400_000,
            lifecycle: { status: 'deprecated', deprecationDate: '2026-10-23' },
          },
          ['identity', 'limits', 'lifecycle']
        ),
      ]
    );
    const result = plan({
      base,
      contributions: [
        {
          name: 'models.dev',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: { lifecycle: { status: 'deprecated' } }, lifecycleEvidence: 'typed' }],
        },
      ],
    });

    // Same status, date carried forward: nothing changed, so nothing appends.
    // Wholesale object replacement would erase the date instead - and a past
    // date is what hides the model, so erasing it un-hides a sunset model.
    expect(result.rows).toEqual([]);
  });

  it('appends a status transition without erasing the dates already in force', () => {
    const base = asBase(
      [],
      [
        seedRow(
          {
            id: 'gpt-6',
            vendor: 'openai',
            backend: 'openai',
            type: 'text',
            name: 'GPT-6',
            contextWindow: 400_000,
            lifecycle: { status: 'active', deprecationDate: '2026-10-23' },
          },
          ['identity', 'limits', 'lifecycle']
        ),
      ]
    );
    const result = plan({
      base,
      contributions: [
        {
          name: 'models.dev',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: { lifecycle: { status: 'deprecated' } }, lifecycleEvidence: 'typed' }],
        },
      ],
    });

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].patch.lifecycle).toMatchObject({ status: 'deprecated', deprecationDate: '2026-10-23' });
  });

  describe('a model the catalog holds as sunset', () => {
    const deprecatedSeed = seedRow(
      {
        id: 'gpt-6',
        vendor: 'openai',
        backend: 'openai',
        type: 'text',
        name: 'GPT-6',
        contextWindow: 400_000,
        lifecycle: { status: 'deprecated', deprecationDate: '2026-06-01' },
      },
      ['identity', 'limits', 'lifecycle']
    );
    const deprecated = asBase([], [deprecatedSeed]);

    it('records an earlier announced date without letting it reactivate the model', () => {
      // litellm's shape for a future deprecation_date: a date and no status.
      const result = plan({
        base: deprecated,
        contributions: [
          {
            name: 'litellm',
            kind: 'aggregator',
            records: [{ modelId: 'gpt-6', patch: { lifecycle: { deprecationDate: '2026-05-01' } } }],
          },
          { name: 'openai', kind: 'provider', records: [gpt6()] },
        ],
      });

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].patch.lifecycle).toEqual({ status: 'deprecated', deprecationDate: '2026-05-01' });
    });

    type Lifecycle = NonNullable<DiscoveredModel['patch']['lifecycle']>;

    const sunsetSeed = (lifecycle: Lifecycle) =>
      seedRow({ ...deprecatedSeed.patch, lifecycle }, ['identity', 'limits', 'lifecycle']);

    /** What a feed's claim would look like if it were persisted unclamped. */
    const discoveryRow = (lifecycle: Lifecycle): IModelCatalogRow =>
      ({
        ...seedRow({ id: 'gpt-6', lifecycle }, ['lifecycle']),
        source: 'discovery',
        effectiveFrom: RUN_AT,
      }) as IModelCatalogRow;

    const typed = (lifecycle: Lifecycle): CatalogWriteInput['contributions'] => [
      { name: 'openai', kind: 'provider', records: [{ ...gpt6({ lifecycle }), lifecycleEvidence: 'typed' }] },
    ];

    const announced = (lifecycle: Partial<Lifecycle>): CatalogWriteInput['contributions'] => [
      { name: 'litellm', kind: 'aggregator', records: [{ modelId: 'gpt-6', patch: { lifecycle } }] },
    ];

    const lifecycleOf = (base: ReturnType<typeof asBase>) => base.get('gpt-6')?.record.lifecycle;

    /** Plan, persist the rows, read them back, and plan again against that view: a stable plan has nothing to add. */
    const settle = (existing: IModelCatalogRow[], contributions: CatalogWriteInput['contributions']) => {
      const first = plan({ base: asBase([], existing), contributions });
      const resolved = asBase(first.rows, existing);
      const second = plan({ base: resolved, contributions });
      return { first, resolved, second };
    };

    const lifecycleDrops = (dropped: ReturnType<typeof plan>['dropped']) =>
      dropped.filter(drop => drop.reason.startsWith('lifecycle'));

    const dateDrop = (key: string, later: string, held: string) =>
      `lifecycle ${key} "${later}" is later than the "${held}" in force; kept "${held}"`;
    const statusDrop = (verb: string, claimed: string, held: string) =>
      `lifecycle status "${claimed}" would ${verb} a model the catalog holds as "${held}"; kept "${held}"`;

    it.each([
      {
        name: 'clamps a later announced date to the one in force',
        held: { status: 'deprecated', deprecationDate: '2026-06-01' },
        contributions: announced({ deprecationDate: '2026-11-30' }),
        source: 'litellm',
        appended: [],
        reasons: [dateDrop('deprecationDate', '2026-11-30', '2026-06-01')],
        resolved: { status: 'deprecated', deprecationDate: '2026-06-01' },
      },
      {
        name: 'clamps a later retirementDate the same way',
        held: { status: 'deprecated', retirementDate: '2026-08-01' },
        contributions: announced({ retirementDate: '2026-09-01' }),
        source: 'litellm',
        appended: [],
        reasons: [dateDrop('retirementDate', '2026-09-01', '2026-08-01')],
        resolved: { status: 'deprecated', retirementDate: '2026-08-01' },
      },
      {
        name: 'reports one drop per date when both dates are later',
        held: { status: 'deprecated', deprecationDate: '2026-06-01', retirementDate: '2026-08-01' },
        contributions: typed({ status: 'deprecated', deprecationDate: '2026-07-01', retirementDate: '2026-09-01' }),
        source: 'openai',
        appended: [],
        reasons: [
          dateDrop('deprecationDate', '2026-07-01', '2026-06-01'),
          dateDrop('retirementDate', '2026-09-01', '2026-08-01'),
        ],
        resolved: { status: 'deprecated', deprecationDate: '2026-06-01', retirementDate: '2026-08-01' },
      },
      {
        name: 'does not report an equal date',
        held: { status: 'deprecated', deprecationDate: '2026-06-01' },
        contributions: announced({ deprecationDate: '2026-06-01' }),
        source: 'litellm',
        appended: [],
        reasons: [],
        resolved: { status: 'deprecated', deprecationDate: '2026-06-01' },
      },
      {
        name: 'keeps the held status but takes an earlier date from an active claim, with one status drop',
        held: { status: 'deprecated', deprecationDate: '2026-06-01' },
        contributions: typed({ status: 'active', deprecationDate: '2026-05-01' }),
        source: 'openai',
        appended: [{ status: 'deprecated', deprecationDate: '2026-05-01' }],
        reasons: [statusDrop('resurrect', 'active', 'deprecated')],
        resolved: { status: 'deprecated', deprecationDate: '2026-05-01' },
      },
      {
        name: 'clamps a held later deprecation with a typed earlier legacy date',
        held: { status: 'deprecated', deprecationDate: '2027-03-30' },
        contributions: typed({ status: 'legacy', deprecationDate: '2026-09-30', retirementDate: '2027-03-30' }),
        source: 'openai',
        appended: [{ status: 'deprecated', deprecationDate: '2026-09-30', retirementDate: '2027-03-30' }],
        reasons: [statusDrop('step back', 'legacy', 'deprecated')],
        resolved: { status: 'deprecated', deprecationDate: '2026-09-30', retirementDate: '2027-03-30' },
      },
      {
        name: 'keeps a held retired status over a typed deprecated claim',
        held: { status: 'retired', retirementDate: '2026-06-01' },
        contributions: typed({ status: 'deprecated' }),
        source: 'openai',
        appended: [],
        reasons: [statusDrop('step back', 'deprecated', 'retired')],
        resolved: { status: 'retired', retirementDate: '2026-06-01' },
      },
      {
        name: 'steps back from deprecated to legacy no more than from retired to deprecated',
        held: { status: 'deprecated', deprecationDate: '2026-06-01' },
        contributions: typed({ status: 'legacy' }),
        source: 'openai',
        appended: [],
        reasons: [statusDrop('step back', 'legacy', 'deprecated')],
        resolved: { status: 'deprecated', deprecationDate: '2026-06-01' },
      },
      {
        name: 'does not let an unranked status claim displace a held ranked status',
        held: { status: 'active' },
        contributions: typed({ status: 'unlisted' }),
        source: 'openai',
        appended: [],
        reasons: [statusDrop('step back', 'unlisted', 'active')],
        resolved: { status: 'active' },
      },
      {
        name: 'lets a ranked claim replace a held unranked status',
        held: { status: 'unlisted' },
        contributions: typed({ status: 'active' }),
        source: 'openai',
        appended: [{ status: 'active' }],
        reasons: [],
        resolved: { status: 'active' },
      },
    ])('$name, and settles', ({ held, contributions, source, appended, reasons, resolved }) => {
      const result = settle([sunsetSeed(held)], contributions);

      expect(result.first.rows.map(row => row.patch.lifecycle)).toEqual(appended);
      const drops = lifecycleDrops(result.first.dropped);
      expect(drops.map(drop => drop.reason)).toEqual(reasons);
      expect(drops.every(drop => drop.source === source && drop.modelId === 'gpt-6')).toBe(true);
      expect(lifecycleOf(result.resolved)).toEqual(resolved);
      expect(result.second.rows).toEqual([]);
    });

    it('is what the read side holds anyway: an unclamped later date resolves back to the date in force', () => {
      // Without the clamp this row would be appended, ignored on read, and appended again on the next run.
      const unclamped = asBase(
        [],
        [deprecatedSeed, discoveryRow({ status: 'deprecated', deprecationDate: '2026-11-30' })]
      );
      expect(lifecycleOf(unclamped)).toEqual({ status: 'deprecated', deprecationDate: '2026-06-01' });
    });

    it('is what the read side holds anyway: an unclamped step back resolves to the furthest status', () => {
      const retiredSeed = sunsetSeed({ status: 'retired', retirementDate: '2026-06-01' });
      const unclamped = asBase([], [retiredSeed, discoveryRow({ status: 'deprecated' })]);
      expect(lifecycleOf(unclamped)).toEqual({ status: 'retired', retirementDate: '2026-06-01' });
    });

    it('refuses a typed active claim from a provider and reports the disagreement', () => {
      const result = plan({
        base: deprecated,
        contributions: [
          {
            name: 'openai',
            kind: 'provider',
            records: [{ ...gpt6({ lifecycle: { status: 'active' } }), lifecycleEvidence: 'typed' }],
          },
        ],
      });

      // Resurrection is operator work: nothing changes, and the refusal is
      // counted rather than swallowed.
      expect(result.rows).toEqual([]);
      expect(result.dropped).toContainEqual({
        source: 'openai',
        modelId: 'gpt-6',
        reason:
          'lifecycle status "active" would resurrect a model the catalog holds as "deprecated"; kept "deprecated"',
      });
    });

    it('still lets one sunset status move to another', () => {
      const result = plan({
        base: deprecated,
        contributions: [
          {
            name: 'openai',
            kind: 'provider',
            records: [{ ...gpt6({ lifecycle: { status: 'retired' } }), lifecycleEvidence: 'typed' }],
          },
        ],
      });

      expect(result.rows[0].patch.lifecycle).toEqual({ status: 'retired', deprecationDate: '2026-06-01' });
    });
  });

  describe('a future deprecation date the model provider does not report', () => {
    const FUTURE = '2026-10-15';
    const GROUPS = ['identity', 'limits', 'lifecycle'];
    const held = (lifecycle: Record<string, unknown>, source: 'discovery' | 'seed' = 'discovery') =>
      asBase(
        [],
        [
          {
            ...seedRow(
              {
                id: 'gpt-6',
                vendor: 'openai',
                backend: 'openai',
                type: 'text',
                name: 'GPT-6',
                contextWindow: 400_000,
                lifecycle,
              },
              GROUPS
            ),
            source,
          } as IModelCatalogRow,
        ]
      );
    const priorDiscoveryGroups = new Map([['gpt-6', GROUPS as never]]);
    const providerUndated = new Map([['gpt-6', ['openai']]]);
    const litellmDate = {
      name: 'litellm',
      kind: 'aggregator' as const,
      records: [
        { modelId: 'gpt-6', patch: { lifecycle: { deprecationDate: FUTURE } }, lifecycleEvidence: 'typed' as const },
      ],
    };

    it('clears a held future date when the provider reports the model active with no date', () => {
      const result = plan({
        base: held({ status: 'active', deprecationDate: FUTURE }),
        priorDiscoveryGroups,
        providerUndated,
        contributions: [{ name: 'openai', kind: 'provider', records: [gpt6()] }, litellmDate],
      });

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].patch.lifecycle).toEqual({ status: 'active' });
      expect(result.rows[0].contributors).toContainEqual({ group: 'lifecycle', source: 'openai' });
      expect(result.dropped).toContainEqual({
        source: 'litellm',
        modelId: 'gpt-6',
        reason: `held deprecationDate ${FUTURE} cleared: openai reports the model "active" with no deprecation date`,
      });

      // The next run, with the aggregator still repeating the date, appends nothing.
      const next = plan({
        base: asBase(result.rows),
        priorDiscoveryGroups,
        providerUndated,
        contributions: [{ name: 'openai', kind: 'provider', records: [gpt6()] }, litellmDate],
      });
      expect(next.rows).toEqual([]);
      expect(next.dropped).toContainEqual({
        source: 'litellm',
        modelId: 'gpt-6',
        reason: `deprecationDate ${FUTURE} refused: openai reports the model "active" with no deprecation date`,
      });
    });

    /** One run as runModelDiscovery drives it: signals first, then the plan over what the last run left. */
    const run = (
      contributions: CatalogWriteInput['contributions'],
      previous: { rows: IModelCatalogRowInput[]; base?: ReturnType<typeof asBase> },
      providerSourceNames: ReadonlySet<string> = new Set(['openai', 'azure', 'bedrock'])
    ) => {
      const signals = planLifecycleSignals({ contributions });
      const last = previous.rows[0];
      return plan({
        contributions: signals.contributions,
        base: previous.base ?? asBase(previous.rows),
        priorDiscoveryGroups: new Map([['gpt-6', (last?.ownedGroups ?? GROUPS) as never]]),
        priorContributors: new Map([['gpt-6', last?.contributors ?? []]]),
        providerUndated: signals.providerUndated,
        providerSourceNames,
      });
    };
    const seeded = { rows: [], base: held({ status: 'active' }) };
    const typedProvider = (name: string, lifecycle: Record<string, unknown>) => ({
      name,
      kind: 'provider' as const,
      records: [{ ...gpt6({ lifecycle }), lifecycleEvidence: 'typed' as const }],
    });
    const openaiDated = typedProvider('openai', { status: 'active', deprecationDate: FUTURE });
    const openaiUndated = typedProvider('openai', { status: 'active' });
    /** A discovery row whose lifecycle group an earlier run credited to `source`, holding no date. */
    const creditedTo = (source: string) => ({
      rows: [
        { ownedGroups: GROUPS, contributors: [{ group: 'lifecycle', source }] } as unknown as IModelCatalogRowInput,
      ],
      base: held({ status: 'active' }),
    });

    it('keeps a date one provider supplied when a different provider later reports the model undated', () => {
      const dated = run([openaiDated], seeded);
      expect(dated.rows[0].patch.lifecycle).toEqual({ status: 'active', deprecationDate: FUTURE });

      const next = run([typedProvider('azure', { status: 'active' })], dated);

      expect(next.rows).toEqual([]);
      expect(dated.rows[0].contributors).toContainEqual({ group: 'lifecycle', source: 'openai' });
      expect(next.dropped).toEqual([
        {
          source: 'azure',
          modelId: 'gpt-6',
          reason: `held deprecationDate ${FUTURE} kept: supplied by openai, azure reports the model "active" undated`,
        },
      ]);
    });

    it.each([
      ['azure first', ['azure', 'openai']],
      ['openai first', ['openai', 'azure']],
    ])(
      'lets the supplying provider clear its date when another provider also reports the model undated (%s)',
      (_label, order) => {
        const dated = run([openaiDated], seeded);
        const next = run(
          order.map(name => typedProvider(name, { status: 'active' })),
          dated
        );

        expect(next.rows).toHaveLength(1);
        expect(next.rows[0].patch.lifecycle).toEqual({ status: 'active' });
        expect(next.rows[0].contributors).toContainEqual({ group: 'lifecycle', source: 'openai' });
      }
    );

    it('lets the provider that supplied a date clear it by later reporting the model undated', () => {
      const dated = run([openaiDated], seeded);
      const next = run([openaiUndated], dated);

      expect(next.rows).toHaveLength(1);
      expect(next.rows[0].patch.lifecycle).toEqual({ status: 'active' });
      expect(next.rows[0].contributors).toContainEqual({ group: 'lifecycle', source: 'openai' });
    });

    it('does not bring a cleared date back on a run where the provider source is down', () => {
      const models = { ...litellmDate, name: 'models.dev' };
      const held0 = { rows: [], base: held({ status: 'active', deprecationDate: FUTURE }) };

      const cleared = run([openaiUndated, models], held0);
      expect(cleared.rows[0].patch.lifecycle).toEqual({ status: 'active' });

      const providerDown = run([models], { rows: cleared.rows });
      expect(providerDown.rows).toEqual([]);
      expect(providerDown.dropped).toEqual([
        { source: 'models.dev', modelId: 'gpt-6', reason: 'record carries no usable fields' },
      ]);

      const providerBack = run([openaiUndated, models], { rows: cleared.rows });
      expect(providerBack.rows).toEqual([]);
    });

    it('keeps a held date the down provider supplied when an aggregator repeats a future date', () => {
      const dated = run([openaiDated], seeded);
      const next = run([litellmDate], dated);

      expect(next.rows).toEqual([]);
      expect(next.dropped.filter(d => d.reason.includes('earlier run'))).toEqual([]);
    });

    const silent = { name: 'openai', kind: 'provider' as const, records: [] };
    it.each([
      {
        name: 'withholds an unconfirmed date when the prior contributor was another aggregator',
        contributions: [litellmDate],
        previous: creditedTo('models.dev'),
        providerSourceNames: undefined,
      },
      {
        name: 'withholds an unconfirmed date when the credited provider is not configured',
        contributions: [litellmDate],
        previous: creditedTo('openai'),
        providerSourceNames: new Set<string>(),
      },
      {
        name: 'withholds an unconfirmed date when the provider ran but did not list the model',
        contributions: [silent, litellmDate],
        previous: creditedTo('openai'),
        providerSourceNames: undefined,
      },
    ])('$name', ({ contributions, previous, providerSourceNames }) => {
      const result = run(contributions, previous, providerSourceNames);

      expect(result.dropped.filter(d => d.reason.includes('earlier run'))).toEqual([]);
      expect(result.rows).toEqual([]);
    });

    it('keeps the date when only an aggregator speaks to the lifecycle', () => {
      const result = plan({
        base: held({ status: 'active', deprecationDate: FUTURE }),
        priorDiscoveryGroups,
        contributions: [
          { name: 'openai', kind: 'provider', records: [gpt6()] },
          {
            name: 'litellm',
            kind: 'aggregator',
            records: [
              {
                modelId: 'gpt-6',
                patch: { lifecycle: { status: 'active', deprecationDate: FUTURE } },
                lifecycleEvidence: 'typed',
              },
            ],
          },
        ],
      });

      expect(result.rows).toEqual([]);
    });

    it('keeps a date that has already passed', () => {
      const result = plan({
        base: held({ status: 'active', deprecationDate: FUTURE }),
        priorDiscoveryGroups,
        providerUndated,
        runStartedAt: new Date(`${FUTURE}T00:30:00Z`),
      });

      expect(result.rows).toEqual([]);
    });

    it('keeps a future date a provider itself supplies, whatever another provider reports', () => {
      const result = plan({
        base: held({ status: 'active' }),
        priorDiscoveryGroups,
        providerUndated,
        contributions: [
          { name: 'openai', kind: 'provider', records: [gpt6()] },
          {
            name: 'bedrock',
            kind: 'provider',
            records: [
              {
                modelId: 'gpt-6',
                patch: { lifecycle: { status: 'active', deprecationDate: FUTURE } },
                lifecycleEvidence: 'typed',
              },
            ],
          },
        ],
      });

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].patch.lifecycle).toEqual({ status: 'active', deprecationDate: FUTURE });
      expect(result.dropped).toEqual([]);
    });

    it('keeps a held date that has passed when an aggregator reports a later one', () => {
      const result = plan({
        base: held({ status: 'active', deprecationDate: '2026-07-01' }),
        priorDiscoveryGroups,
        providerUndated,
        contributions: [{ name: 'openai', kind: 'provider', records: [gpt6()] }, litellmDate],
      });

      // Dates only move earlier below operator: a later date would un-hide the model.
      expect(result.rows).toEqual([]);
      expect(result.dropped).toContainEqual(
        expect.objectContaining({
          modelId: 'gpt-6',
          reason: `lifecycle deprecationDate "${FUTURE}" is later than the "2026-07-01" in force; kept "2026-07-01"`,
        })
      );
    });

    it('keeps the date of a model held in a sunset status', () => {
      const result = plan({
        base: held({ status: 'deprecated', deprecationDate: FUTURE }),
        priorDiscoveryGroups,
        providerUndated,
      });

      expect(result.rows).toEqual([]);
    });

    it('leaves a date a seed row holds alone', () => {
      const result = plan({
        base: held({ status: 'active', deprecationDate: FUTURE }, 'seed'),
        providerUndated,
      });

      expect(result.rows).toEqual([]);
    });

    it('changes nothing when the provider and the catalog already agree', () => {
      const result = plan({
        base: held({ status: 'active' }),
        priorDiscoveryGroups,
        providerUndated,
      });

      expect(result.rows).toEqual([]);
      expect(result.dropped).toEqual([]);
    });
  });

  it('drops a lifecycle date no status in force can carry', () => {
    const result = plan({
      contributions: [
        { name: 'openai', kind: 'provider', records: [gpt6()] },
        {
          name: 'litellm',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: { lifecycle: { deprecationDate: '2026-11-30' } } }],
        },
      ],
    });

    // The model is new, so there is no status for the date to hide it at. The
    // row still enters the model, at the status the promotion decision gives it,
    // and the date is counted as refused rather than written.
    expect(result.rows[0].patch.lifecycle).toEqual({ status: 'discovered' });
    expect(result.dropped).toContainEqual({
      source: 'litellm',
      modelId: 'gpt-6',
      reason: 'lifecycle dates with no status behind them, in the patch or in force',
    });
  });

  describe('a sunset declared while the model is still discovered', () => {
    /** gpt-6 as a previous run left it: entered, not yet promoted. */
    const discovered = asBase(
      [],
      [
        seedRow(
          {
            id: 'gpt-6',
            vendor: 'openai',
            backend: 'openai',
            type: 'text',
            name: 'GPT-6',
            contextWindow: 400_000,
            lifecycle: { status: 'discovered' },
          },
          ['identity', 'limits', 'lifecycle']
        ),
      ]
    );

    /** A trusted price and a typed sunset arriving in the same run. */
    const sunsetting = (base = discovered) =>
      plan({
        base,
        resolveDispatch: dispatchable,
        contributions: [
          {
            name: 'openai',
            kind: 'provider',
            records: [{ ...gpt6(), pricing: { inputPerMTok: 2, outputPerMTok: 8 } }],
          },
          {
            name: 'litellm',
            kind: 'aggregator',
            records: [
              {
                modelId: 'gpt-6',
                patch: { lifecycle: { status: 'deprecated', deprecationDate: '2026-01-15' } },
                lifecycleEvidence: 'typed',
              },
            ],
          },
        ],
      });

    it('writes the declared status and dates instead of promoting the model', () => {
      const result = sunsetting();

      // The price would satisfy the promotion predicate, and promoting would
      // overwrite the sunset with 'active' while keeping its dates.
      expect(result.diff[0]).toMatchObject({
        modelId: 'gpt-6',
        lifecycleStatus: 'deprecated',
        promoted: false,
        blockedBy: [],
      });
      expect(result.rows[0].patch).toMatchObject({
        lifecycle: { status: 'deprecated', deprecationDate: '2026-01-15' },
      });
      // Nothing decided availability, so the row claims nothing there either.
      expect(result.rows[0].ownedGroups).not.toContain('availability');
      expect(result.rows[0].patch).not.toHaveProperty('autoDisabled');
    });

    it('appends nothing on the next plan over the same sunset', () => {
      const result = sunsetting(asBase(sunsetting().rows));

      expect(result.rows).toEqual([]);
      expect(result.diff).toEqual([]);
    });
  });

  it('lets an aggregator enrich a model a provider already sighted', () => {
    // supportsVision rather than supportsTools: an introduced OpenAI model has
    // its tools withheld deliberately, which is its own case below.
    const result = plan({
      resolveDispatch: dispatchable,
      contributions: [
        { name: 'openai', kind: 'provider', records: [gpt6()] },
        { name: 'models.dev', kind: 'aggregator', records: [{ modelId: 'gpt-6', patch: { supportsVision: true } }] },
      ],
    });

    expect(result.rows[0].patch).toMatchObject({ supportsVision: true });
    expect(result.rows[0].contributors).toContainEqual({ group: 'modalities', source: 'models.dev' });
    expect(result.rows[0].contributors).toContainEqual({ group: 'identity', source: 'openai' });
  });

  it('keeps the provider value when an aggregator disagrees', () => {
    const result = plan({
      resolveDispatch: dispatchable,
      contributions: [
        { name: 'models.dev', kind: 'aggregator', records: [gpt6({ contextWindow: 1 })] },
        { name: 'openai', kind: 'provider', records: [gpt6({ contextWindow: 400_000 })] },
      ],
    });

    expect(result.rows[0].patch).toMatchObject({ contextWindow: 400_000 });
  });

  it('re-claims the groups the discovery row it supersedes held', () => {
    const discovered = plan({ resolveDispatch: dispatchable });
    const base = asBase(discovered.rows);

    // Anthropic-style outage: only the aggregator reports, and only limits.
    const next = plan({
      base,
      coveredBackends: new Set<string>(),
      priorDiscoveryGroups: new Map([['gpt-6', discovered.rows[0].ownedGroups]]),
      priorContributors: new Map([['gpt-6', discovered.rows[0].contributors ?? []]]),
      contributions: [
        { name: 'openai', kind: 'provider', records: [gpt6({ contextWindow: 500_000 })] },
        { name: 'models.dev', kind: 'aggregator', records: [{ modelId: 'gpt-6', patch: { maxOutputTokens: 64_000 } }] },
      ],
    });

    // Claiming only {limits} would leave identity with no row behind it and the
    // merged record would fail asRenderableRecord on missing id/vendor/name.
    expect(next.rows[0].ownedGroups).toEqual(expect.arrayContaining(['identity', 'lifecycle', 'availability']));
    expect(next.rows[0].patch).toMatchObject({ id: 'gpt-6', vendor: 'openai', name: 'GPT-6' });
    expect(next.rows[0].contributors).toContainEqual({ group: 'dispatch', source: 'seed' });
  });

  it('lets an aggregator fill a gap but not overwrite when no provider listed the backend', () => {
    const base = asBase(
      [],
      [
        seedRow(
          {
            id: 'gpt-6',
            vendor: 'openai',
            backend: 'openai',
            type: 'text',
            name: 'GPT-6',
            contextWindow: 400_000,
            lifecycle: { status: 'active' },
          },
          ['identity', 'limits', 'lifecycle']
        ),
      ]
    );

    const result = plan({
      base,
      coveredBackends: new Set<string>(),
      contributions: [
        {
          name: 'models.dev',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: { contextWindow: 128_000, maxOutputTokens: 64_000 } }],
        },
      ],
    });

    expect(result.rows[0].patch).toMatchObject({ contextWindow: 400_000, maxOutputTokens: 64_000 });
    expect(result.dropped).toContainEqual({
      source: 'models.dev',
      modelId: 'gpt-6',
      reason: 'aggregator may not overwrite "contextWindow" on a run no openai listing succeeded',
    });
  });

  it("lets an aggregator update once the model's own backend listed successfully", () => {
    const base = asBase(
      [],
      [
        seedRow(
          {
            id: 'gpt-6',
            vendor: 'openai',
            backend: 'openai',
            type: 'text',
            name: 'GPT-6',
            contextWindow: 400_000,
            lifecycle: { status: 'active' },
          },
          ['identity', 'limits', 'lifecycle']
        ),
      ]
    );

    const result = plan({
      base,
      contributions: [
        { name: 'models.dev', kind: 'aggregator', records: [{ modelId: 'gpt-6', patch: { contextWindow: 128_000 } }] },
      ],
    });

    expect(result.rows[0].patch).toMatchObject({ contextWindow: 128_000 });
  });

  it('drops malformed and unknown source data instead of writing it', () => {
    const result = plan({
      contributions: [
        {
          name: 'openai',
          kind: 'provider',
          records: [
            { modelId: '', patch: { name: 'nameless' } },
            { modelId: 'gpt-7', patch: null as unknown as DiscoveredModel['patch'] },
            { modelId: 'gpt-8', patch: { somethingNew: true } as unknown as DiscoveredModel['patch'] },
          ],
        },
      ],
    });

    expect(result.rows).toHaveLength(0);
    expect(result.dropped.map(drop => drop.reason)).toEqual([
      'record has no modelId',
      'record patch is not an object',
      'unknown field "somethingNew"',
      'record carries no usable fields',
    ]);
  });

  it('drops feed contributions to the seed- and operator-owned groups', () => {
    const result = plan({
      resolveDispatch: dispatchable,
      contributions: [
        {
          name: 'models.dev',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: { rank: 1, adapterFamily: 'openai-responses' } }],
        },
        { name: 'openai', kind: 'provider', records: [gpt6()] },
      ],
    });

    expect(result.dropped.map(drop => drop.reason).sort()).toEqual([
      'field "adapterFamily" is seed- or operator-owned',
      'field "rank" is seed- or operator-owned',
      'record carries no usable fields',
    ]);
    expect(result.rows[0].patch).not.toHaveProperty('rank');
    expect(result.rows[0].patch).toMatchObject({ adapterFamily: 'openai-chat' });
  });

  describe('a feed-reported releaseDate', () => {
    const withReleaseDate = (releaseDate?: string) => [
      { name: 'openai', kind: 'provider' as const, records: [gpt6()] },
      {
        name: 'models.dev',
        kind: 'aggregator' as const,
        records: [{ modelId: 'gpt-6', patch: { supportsTools: true, ...(releaseDate ? { releaseDate } : {}) } }],
      },
    ];

    it('claims presentation for a model no seed or operator row presents', () => {
      const result = plan({ resolveDispatch: dispatchable, contributions: withReleaseDate('2026-09-01') });

      expect(result.rows[0].patch).toMatchObject({ releaseDate: '2026-09-01' });
      expect(result.rows[0].ownedGroups).toContain('presentation');
      expect(result.rows[0].contributors).toContainEqual({ group: 'presentation', source: 'models.dev' });
      expect(result.dropped.map(drop => drop.reason)).not.toContain('field "releaseDate" is seed- or operator-owned');
    });

    it('keeps the date in force when a later run reports none', () => {
      const first = plan({ resolveDispatch: dispatchable, contributions: withReleaseDate('2026-09-01') });
      const second = plan({
        resolveDispatch: dispatchable,
        base: asBase(first.rows),
        priorDiscoveryGroups: new Map([['gpt-6', first.rows[0].ownedGroups]]),
        contributions: [
          { name: 'openai', kind: 'provider', records: [gpt6({ contextWindow: 1_000_000 })] },
          { name: 'models.dev', kind: 'aggregator', records: [{ modelId: 'gpt-6', patch: { supportsTools: true } }] },
        ],
      });

      expect(second.rows[0].patch).toMatchObject({ releaseDate: '2026-09-01' });
      expect(second.rows[0].ownedGroups).toContain('presentation');
    });

    it('leaves a seeded presentation group alone, date and all', () => {
      const seeded = seedRow({ id: 'gpt-6', description: 'Seeded copy.', releaseDate: '2026-08-15' }, ['presentation']);
      const first = plan({ resolveDispatch: dispatchable });
      const result = plan({
        resolveDispatch: dispatchable,
        base: asBase(first.rows, [seeded]),
        presentationOwnedElsewhere: new Set(['gpt-6']),
        contributions: withReleaseDate('2026-09-01'),
      });

      for (const row of result.rows) {
        expect(row.ownedGroups).not.toContain('presentation');
        expect((row.patch as Record<string, unknown>).releaseDate).not.toBe('2026-09-01');
      }
    });

    describe('once a seed row presents a model discovery already dated', () => {
      const first = plan({ resolveDispatch: dispatchable, contributions: withReleaseDate('2026-09-01') });
      const seeded = seedRow({ id: 'gpt-6', description: 'Seeded copy.' }, ['presentation']);
      const later = (provider: DiscoveredModel) =>
        plan({
          resolveDispatch: dispatchable,
          base: asBase(first.rows, [seeded]),
          priorDiscoveryGroups: new Map([['gpt-6', first.rows[0].ownedGroups]]),
          presentationOwnedElsewhere: new Set(['gpt-6']),
          contributions: [
            { name: 'openai', kind: 'provider', records: [provider] },
            {
              name: 'models.dev',
              kind: 'aggregator',
              records: [{ modelId: 'gpt-6', patch: { releaseDate: '2026-09-01' } }],
            },
          ],
        });

      it('appends no row just to give the group up, since the seed row already wins it at merge', () => {
        expect(later(gpt6()).rows).toHaveLength(0);
        expect(asBase(first.rows, [seeded]).get('gpt-6')?.record).toMatchObject({ description: 'Seeded copy.' });
        expect(asBase(first.rows, [seeded]).get('gpt-6')?.record).not.toHaveProperty('releaseDate');
      });

      it('leaves the group out of the next row it writes for another reason', () => {
        expect(later(gpt6({ contextWindow: 1_000_000 })).rows[0].ownedGroups).not.toContain('presentation');
      });
    });
  });

  it('leaves the lifecycle and auto-disable of an already-active model alone', () => {
    const base = asBase(
      [],
      [
        seedRow(
          { id: 'gpt-6', vendor: 'openai', backend: 'openai', type: 'text', name: 'GPT-6', contextWindow: 400_000 },
          ['identity', 'limits']
        ),
        seedRow({ id: 'gpt-6', lifecycle: { status: 'active' } }, ['lifecycle']),
      ]
    );

    const result = plan({
      base,
      credentials: testCredentials({ openai: null }),
      contributions: [{ name: 'openai', kind: 'provider', records: [gpt6({ contextWindow: 500_000 })] }],
    });

    expect(result.rows[0].ownedGroups).toEqual(['identity', 'limits']);
    expect(result.rows[0].patch).not.toHaveProperty('autoDisabled');
    expect(result.diff[0].blockedBy).toEqual([]);
  });

  it('stays metadata-only when nothing can derive a dispatch profile', () => {
    const result = plan();

    expect(result.diff[0]).toMatchObject({
      lifecycleStatus: 'discovered',
      blockedBy: ['no-adapter-family', 'no-dispatch-profile', 'no-trusted-price'],
    });
  });

  it('flags a model an operator already has a row for', () => {
    const result = plan({ resolveDispatch: dispatchable, operatorOwnedModelIds: new Set(['gpt-6']) });

    expect(result.diff[0].operatorOwned).toBe(true);
  });

  it('trusts two aggregators that agree and distrusts a lone one', () => {
    const agreeing = plan({
      resolveDispatch: dispatchable,
      contributions: [
        { name: 'openai', kind: 'provider', records: [gpt6()] },
        {
          name: 'models.dev',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: 2, outputPerMTok: 8 } }],
        },
        {
          name: 'litellm',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: 2.05, outputPerMTok: 8.1 } }],
        },
      ],
    });
    const alone = plan({
      resolveDispatch: dispatchable,
      contributions: [
        { name: 'openai', kind: 'provider', records: [gpt6()] },
        {
          name: 'models.dev',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: 2, outputPerMTok: 8 } }],
        },
      ],
    });

    expect(agreeing.diff[0].promoted).toBe(true);
    expect(alone.diff[0].blockedBy).toEqual(['no-trusted-price']);
    expect(alone.rows[0].patch).toMatchObject({
      autoDisabledReason: 'discovered, awaiting price (aggregator quote not corroborated)',
    });
  });

  describe('non-text models', () => {
    const image = gpt6({ id: 'gpt-image-9', name: 'GPT Image 9', type: 'image' });
    const imageSource = (pricing?: DiscoveredModel['pricing']) => ({
      name: 'openai',
      kind: 'provider' as const,
      records: [{ ...image, modelId: 'gpt-image-9', ...(pricing ? { pricing } : {}) }],
    });

    it('promotes on a build literal alone, with no price row or source quote', () => {
      const result = plan({
        resolveDispatch: dispatchable,
        contributions: [imageSource()],
        buildPricedModelIds: new Set(['gpt-image-9']),
      });

      expect(result.diff[0]).toMatchObject({ promoted: true, blockedBy: [] });
      expect(result.rows[0].patch).toMatchObject({ lifecycle: { status: 'active' }, autoDisabled: false });
    });

    it('ignores per-token rows, consensus and provider quotes without a build literal', () => {
      const result = plan({
        resolveDispatch: dispatchable,
        contributions: [imageSource({ inputPerMTok: 5, outputPerMTok: 40 })],
        knownPricedModelIds: new Set(['gpt-image-9']),
        consensusPricedModelIds: new Set(['gpt-image-9']),
        buildPricedModelIds: new Set(['other']),
      });

      expect(result.diff[0].blockedBy).toEqual(['no-trusted-price']);
      expect(result.rows[0].patch).toMatchObject({
        autoDisabled: true,
        autoDisabledReason: "discovered, no price in this build's model tables",
      });
    });

    it('leaves a text model to its own clauses: a build literal alone is not a trusted price', () => {
      const result = plan({ resolveDispatch: dispatchable, buildPricedModelIds: new Set(['gpt-6']) });

      expect(result.diff[0].blockedBy).toEqual(['no-trusted-price']);
      expect(result.rows[0].patch).toMatchObject({ autoDisabledReason: 'discovered, awaiting price' });
    });
  });

  describe('uncorroborated wording across runs', () => {
    const lone = {
      name: 'models.dev',
      kind: 'aggregator' as const,
      records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: 2, outputPerMTok: 8 } }],
    };
    const provider = { name: 'openai', kind: 'provider' as const, records: [gpt6()] };

    const afterLoneQuote = () => plan({ resolveDispatch: dispatchable, contributions: [provider, lone] });

    it('keeps the wording in force when no aggregator ran, so the wording alone appends nothing', () => {
      const first = afterLoneQuote();
      expect(first.rows[0].patch).toMatchObject({
        autoDisabledReason: 'discovered, awaiting price (aggregator quote not corroborated)',
      });

      const second = plan({ resolveDispatch: dispatchable, contributions: [provider], base: asBase(first.rows) });

      expect(second.rows).toEqual([]);
    });

    it('replaces the wording when the denial is no longer a price one, even with no aggregator running', () => {
      const second = plan({
        resolveDispatch: dispatchable,
        contributions: [provider],
        base: asBase(afterLoneQuote().rows),
        policy: 'manual',
      });

      expect(second.rows[0].patch).toMatchObject({ autoDisabledReason: 'discovered, awaiting admin approval' });
    });

    it('drops the wording once an aggregator listing the model ran and still quoted nothing', () => {
      const second = plan({
        resolveDispatch: dispatchable,
        contributions: [provider, { ...lone, records: [gpt6()] }],
        base: asBase(afterLoneQuote().rows),
      });

      expect(second.rows[0].patch).toMatchObject({ autoDisabledReason: 'discovered, awaiting price' });
    });

    it('keeps the wording when an aggregator that does not list the model ran', () => {
      const second = plan({
        resolveDispatch: dispatchable,
        contributions: [provider, { name: 'litellm', kind: 'aggregator' as const, records: [] }],
        base: asBase(afterLoneQuote().rows),
      });

      expect(second.rows).toEqual([]);
    });
  });

  // A text row whose output reserve eats its whole context window makes safeInputWindow
  // non-positive, and the chat path then refuses to build a prompt at all. The static tables are
  // held to that by modelCatalogInputBudget.test.ts; these cover the feed, which outranks them.
  describe('maxOutputTokens that would starve the input budget', () => {
    const claiming = (patch: DiscoveredModel['patch']) => ({
      contributions: [{ name: 'openai' as const, kind: 'provider' as const, records: [gpt6(patch)] }],
    });
    const gpt6Seed = (patch: Record<string, unknown>) =>
      seedRow(
        {
          id: 'gpt-6',
          vendor: 'openai',
          backend: ModelBackend.OpenAI,
          type: 'text',
          name: 'GPT-6',
          contextWindow: 400_000,
          ...patch,
        },
        ['identity', 'limits']
      );

    it('refuses the claim and reports it, keeping the rest of the record', () => {
      const result = plan({ resolveDispatch: dispatchable, ...claiming({ maxOutputTokens: 400_000 }) });

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].patch).not.toHaveProperty('maxOutputTokens');
      expect(result.rows[0].patch).toMatchObject({ contextWindow: 400_000 });
      expect(result.dropped).toContainEqual({
        source: 'openai',
        modelId: 'gpt-6',
        reason:
          'maxOutputTokens 400000 leaves no input budget in a contextWindow of 400000 (safety buffer 1000); maxOutputTokens dropped',
      });
    });

    it('leaves the value in force standing when the starving claim was the only limits field', () => {
      // The starving claim is refused and the seed's own non-starving figure is carried forward, so
      // the draft matches what is already in force and nothing is appended. Clamping instead would
      // append a row and overwrite it.
      const seed = gpt6Seed({ maxOutputTokens: 32_000 });
      const result = plan({
        base: asBase([], [seed]),
        resolveDispatch: dispatchable,
        contributions: [
          { name: 'openai', kind: 'provider', records: [{ modelId: 'gpt-6', patch: { maxOutputTokens: 400_000 } }] },
        ],
      });

      expect(result.rows).toEqual([]);
      expect(asBase(result.rows, [seed]).get('gpt-6')?.record.maxOutputTokens).toBe(32_000);
      expect(result.dropped.map(drop => drop.reason)).toContain(
        'maxOutputTokens 400000 leaves no input budget in a contextWindow of 400000 (safety buffer 1000); ' +
          'carried forward the in-force maxOutputTokens 32000'
      );
    });

    it('carries the cap in force forward when the starving claim wins the limits group', () => {
      // The common case: a feed sends a bogus maxOutputTokens alongside a real contextWindow, so
      // the appended row wins the whole `limits` group. Deleting the field would drop the read path
      // to DEFAULT_MAX_OUTPUT_TOKENS (4096) - a 31x cut on a frontier model - so the non-starving
      // 128000 already in force is carried forward and credited to discovery, not the feed.
      const seed = gpt6Seed({ maxOutputTokens: 128_000 });
      const result = plan({
        base: asBase([], [seed]),
        resolveDispatch: dispatchable,
        contributions: [
          {
            name: 'openai',
            kind: 'provider',
            records: [{ modelId: 'gpt-6', patch: { contextWindow: 1_000_000, maxOutputTokens: 1_000_000 } }],
          },
        ],
      });

      expect(result.rows[0].patch).toMatchObject({ contextWindow: 1_000_000, maxOutputTokens: 128_000 });
      expect(result.rows[0].contributors).toContainEqual({ group: 'limits', source: 'discovery' });
      expect(asBase(result.rows, [seed]).get('gpt-6')?.record.maxOutputTokens).toBe(128_000);
      expect(result.dropped.map(drop => drop.reason)).toContain(
        'maxOutputTokens 1000000 leaves no input budget in a contextWindow of 1000000 (safety buffer 1000); ' +
          'carried forward the in-force maxOutputTokens 128000'
      );
    });

    it('drops the field when the value in force also starves the window', () => {
      // A window lowered under the cap already in force: the held value cannot be carried, so the
      // field drops and the read path takes over. Same shape as the mirror case below.
      const seed = gpt6Seed({ maxOutputTokens: 200_000 });
      const result = plan({
        base: asBase([], [seed]),
        resolveDispatch: dispatchable,
        contributions: [
          {
            name: 'openai',
            kind: 'provider',
            records: [{ modelId: 'gpt-6', patch: { contextWindow: 100_000, maxOutputTokens: 100_000 } }],
          },
        ],
      });

      expect(result.rows[0].patch).toMatchObject({ contextWindow: 100_000 });
      expect(result.rows[0].patch).not.toHaveProperty('maxOutputTokens');
      expect(result.dropped.map(drop => drop.reason)).toContain(
        'maxOutputTokens 100000 leaves no input budget in a contextWindow of 100000 (safety buffer 1000); maxOutputTokens dropped'
      );
    });

    it('persists a claim that leaves room, and says nothing', () => {
      const result = plan({ resolveDispatch: dispatchable, ...claiming({ maxOutputTokens: 128_000 }) });

      expect(result.rows[0].patch).toMatchObject({ maxOutputTokens: 128_000 });
      expect(result.dropped).toEqual([]);
    });

    it('leaves a media claim alone, where max output is the prompt-length limit', () => {
      const result = plan({
        resolveDispatch: dispatchable,
        ...claiming({ type: 'image', contextWindow: 10_000, maxOutputTokens: 10_000 }),
      });

      expect(result.rows[0].patch).toMatchObject({ maxOutputTokens: 10_000 });
      expect(result.dropped).toEqual([]);
    });

    it('catches a claim that lowers only contextWindow onto an output cap already in force', () => {
      // The mirror case, and the one a real feed produces: the Kimi and xAI provider sources emit
      // contextWindow and never maxOutputTokens. A window lowered to whatever the catalog already
      // holds as the output cap is the same starving pair, arriving from the other side.
      const seed = gpt6Seed({ maxOutputTokens: 131_072, contextWindow: 262_144 });
      const result = plan({
        base: asBase([], [seed]),
        resolveDispatch: dispatchable,
        contributions: [
          { name: 'openai', kind: 'provider', records: [{ modelId: 'gpt-6', patch: { contextWindow: 131_072 } }] },
        ],
      });

      expect(result.rows[0].patch).toMatchObject({ contextWindow: 131_072 });
      expect(result.rows[0].patch).not.toHaveProperty('maxOutputTokens');
      expect(result.dropped.map(drop => drop.reason)).toContain(
        'maxOutputTokens 131072 leaves no input budget in a contextWindow of 131072 (safety buffer 1000); maxOutputTokens dropped'
      );
    });

    it('clamps rather than refuses when the window cannot fund the read-path fallback', () => {
      // Refusing here would hand the read path min(contextWindow, DEFAULT_MAX_OUTPUT_TOKENS), which
      // starves just as badly. The model still answers at a lower output setting, so it keeps its
      // row with a reserve that leaves room: half of what is left after the buffer.
      const result = plan({
        resolveDispatch: dispatchable,
        ...claiming({ contextWindow: 4_096, maxOutputTokens: 4_096 }),
      });

      expect(result.rows[0].patch).toMatchObject({ maxOutputTokens: 1_548 });
      expect(4_096 - 1_548 - 1_000).toBeGreaterThan(0);
      expect(result.dropped).toContainEqual({
        source: 'openai',
        modelId: 'gpt-6',
        reason:
          'maxOutputTokens 4096 leaves no input budget in a contextWindow of 4096 (safety buffer 1000); clamped to 1548',
      });
    });

    it('drops a window at or under the buffer, where no reserve leaves room', () => {
      const result = plan({
        resolveDispatch: dispatchable,
        ...claiming({ contextWindow: 1_000, maxOutputTokens: 1_000 }),
      });

      expect(result.rows).toEqual([]);
      expect(result.dropped).toContainEqual({
        source: 'openai',
        modelId: 'gpt-6',
        reason:
          'maxOutputTokens 1000 leaves no input budget in a contextWindow of 1000 (safety buffer 1000); no reserve leaves room for a prompt',
      });
    });
  });

  it('distrusts two aggregators that disagree beyond the tolerance', () => {
    const result = plan({
      resolveDispatch: dispatchable,
      contributions: [
        { name: 'openai', kind: 'provider', records: [gpt6()] },
        {
          name: 'models.dev',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: 2, outputPerMTok: 8 } }],
        },
        {
          name: 'litellm',
          kind: 'aggregator',
          records: [{ modelId: 'gpt-6', patch: {}, pricing: { inputPerMTok: 20, outputPerMTok: 80 } }],
        },
      ],
    });

    expect(result.diff[0].blockedBy).toEqual(['no-trusted-price']);
    expect(result.rows[0].patch).toMatchObject({
      autoDisabledReason: 'discovered, awaiting price (aggregator quote not corroborated)',
    });
  });

  describe('introducing a model no source describes fully', () => {
    /** The openai source's output for a new id whose docs page it read: no window. */
    const astra = (patch: DiscoveredModel['patch'] = {}): DiscoveredModel => ({
      modelId: 'gpt-6-astra',
      patch: {
        id: 'gpt-6-astra',
        vendor: 'openai',
        backend: ModelBackend.OpenAI,
        type: 'text',
        name: 'GPT-6 Astra',
        ...patch,
      },
    });

    const introduce = (records: DiscoveredModel[], overrides: Partial<CatalogWriteInput> = {}) =>
      plan({ contributions: [{ name: 'openai', kind: 'provider', records }], ...overrides });

    /** The listing record alone: what an id whose docs page was never read leaves. */
    const unnamed = (modelId: string, type: NonNullable<DiscoveredModel['patch']['type']>): DiscoveredModel => ({
      modelId,
      patch: { id: modelId, vendor: 'openai', backend: ModelBackend.OpenAI, type },
    });

    it('refuses an OpenAI introduction no docs page named', () => {
      const result = introduce([unnamed('gpt-5.7', 'text')]);

      expect(result.rows).toHaveLength(0);
      // The reason names the cause, so a docs host that moved reads as itself in
      // the run report instead of as an absence of new models.
      expect(result.dropped[0].reason).toContain('no docs page supplied a name');
      expect(result.sightedModelIds.has('gpt-5.7')).toBe(true);
    });

    /** The elevenlabs source's output: a full record that names no backend. */
    const spoken = (patch: DiscoveredModel['patch'] = {}): DiscoveredModel => ({
      modelId: 'eleven_multilingual_v2',
      patch: {
        id: 'eleven_multilingual_v2',
        vendor: 'elevenlabs',
        type: 'tts',
        name: 'Eleven Multilingual v2',
        contextWindow: 0,
        ...patch,
      },
    });

    const introduceSpoken = (records: DiscoveredModel[]) =>
      plan({
        contributions: [{ name: 'elevenlabs', kind: 'provider', records }],
        coveredBackends: new Set<string>(),
      });

    it('refuses an introduction no source placed at a backend', () => {
      const result = introduceSpoken([spoken()]);

      expect(result.rows).toHaveLength(0);
      // The run report gets the cause, not the append schema's enum parse error,
      // which reads as a malformed record rather than an undispatchable one.
      expect(result.dropped).toEqual([
        {
          source: 'elevenlabs',
          modelId: 'eleven_multilingual_v2',
          reason: expect.stringContaining('no usable backend'),
        },
      ]);
      expect(result.dropped[0].reason).not.toContain('append schema');
      expect(result.sightedModelIds.has('eleven_multilingual_v2')).toBe(true);
    });

    it('refuses a backend a source emitted empty', () => {
      const result = introduceSpoken([spoken({ backend: '' as ModelBackend })]);

      expect(result.rows).toHaveLength(0);
      expect(result.dropped[0].reason).toContain('no usable backend');
    });

    it('refuses the legacy pins and non-product ids the chat namespaces classify', () => {
      // All of these are `type: 'text'` to the OpenAI source, and all of them
      // sort ahead of a genuinely new id in the probe queue's tie-break.
      const ids = [
        'gpt-3.5-turbo-16k',
        'gpt-3.5-turbo-instruct',
        'gpt-4-32k',
        'gpt-4o-search-preview',
        'chatgpt-4o-latest',
        'codex-mini-latest',
      ];

      const result = introduce(ids.map(id => unnamed(id, 'text')));

      expect(result.rows).toHaveLength(0);
      expect(result.dropped).toHaveLength(ids.length);
    });

    it('refuses the non-text ids it can classify but nobody names', () => {
      const result = introduce([
        unnamed('text-embedding-ada-002', 'embedding'),
        unnamed('tts-1-hd', 'tts'),
        unnamed('dall-e-2', 'image'),
        unnamed('gpt-realtime', 'realtime-voice'),
      ]);

      expect(result.rows).toHaveLength(0);
    });

    it('still names a backend with no docs parser off its listed id', () => {
      // kimi, xai and bfl list the product id itself, so the id IS the label and
      // the default is the only name available.
      const result = introduce([
        {
          modelId: 'kimi-k3',
          patch: {
            id: 'kimi-k3',
            vendor: 'moonshotai',
            backend: ModelBackend.Kimi,
            type: 'text',
            contextWindow: 256_000,
          },
        },
      ]);

      expect(result.rows[0].patch).toMatchObject({ name: 'kimi-k3' });
      expect(result.rows[0].ownedGroups).toContain('identity');
    });

    it('lands the row on the name the docs page supplied', () => {
      const result = introduce([astra()]);

      expect(result.diff[0]).toMatchObject({ modelId: 'gpt-6-astra', kind: 'added' });
      expect(result.rows[0].patch).toMatchObject({ name: 'GPT-6 Astra' });
      expect(result.rows[0].ownedGroups).toContain('identity');
    });

    it('leaves the context window it had to invent inert on the read path', () => {
      const result = introduce([astra()]);

      // A zero satisfies the append schema; NOT claiming `limits` is what stops
      // it beating the real window an aggregator supplies on the next pass.
      expect(result.rows[0].patch).toMatchObject({ contextWindow: 0 });
      expect(result.rows[0].ownedGroups).not.toContain('limits');
      expect(asBase(result.rows).get('gpt-6-astra')?.record).not.toHaveProperty('contextWindow');
    });

    it('claims the limits group for a window a source did supply', () => {
      const result = introduce([astra({ contextWindow: 1_050_000 })]);

      expect(result.rows[0].patch).toMatchObject({ contextWindow: 1_050_000 });
      expect(result.rows[0].ownedGroups).toContain('limits');
    });

    it('reports the append schema rejection for a record it still cannot complete', () => {
      // `type` is the one required field that cannot be defaulted honestly: the
      // OpenAI source omits it for a namespace it does not recognize rather than
      // labelling a new modality 'text'.
      const result = introduce([
        {
          modelId: 'gpt-audio',
          patch: { id: 'gpt-audio', vendor: 'openai', backend: ModelBackend.OpenAI, name: 'GPT Audio' },
        },
      ]);

      expect(result.rows).toHaveLength(0);
      expect(result.dropped[0].reason).toContain('record failed the append schema');
      // Naming the field is the difference between a reader acting on the report
      // and re-deriving which of six required fields the enum message meant.
      expect(result.dropped[0].reason).toContain('type: ');
      expect(result.sightedModelIds.has('gpt-audio')).toBe(true);
    });

    it('drops an output cap it has no window to claim the group alongside', () => {
      const result = introduce([{ ...astra(), patch: { ...astra().patch, maxOutputTokens: 64_000 } }]);

      expect(result.rows[0].patch).not.toHaveProperty('maxOutputTokens');
      expect(result.rows[0].ownedGroups).not.toContain('limits');
      expect(result.dropped.map(drop => drop.reason)).toContain(
        'maxOutputTokens dropped: no context window to claim the limits group alongside it'
      );
    });

    it('appends nothing over a model the catalog already names', () => {
      const base = asBase(
        [],
        [
          seedRow(
            {
              id: 'gpt-6-astra',
              vendor: 'openai',
              backend: 'openai',
              type: 'text',
              name: 'GPT-6 Astra',
              contextWindow: 1_050_000,
            },
            ['identity', 'limits']
          ),
        ]
      );

      // Introduction-only, so a run over a model the catalog already names has
      // nothing to change and appends nothing.
      const result = introduce([astra()], { base });

      expect(result.rows).toHaveLength(0);
      expect(base.get('gpt-6-astra')?.record).toMatchObject({ name: 'GPT-6 Astra' });
    });

    it('withholds tools on introduction, over a source that says otherwise', () => {
      // The pin defers the one dispatch field the id cannot reveal: which of
      // OpenAI's two tool conventions the model's endpoint takes. A feed's "it
      // has tools" is not that claim, so it loses.
      const result = plan({
        contributions: [
          { name: 'openai', kind: 'provider', records: [astra()] },
          {
            name: 'models.dev',
            kind: 'aggregator',
            records: [{ modelId: 'gpt-6-astra', patch: { supportsTools: true } }],
          },
        ],
      });

      expect(result.rows[0].patch).toMatchObject({ supportsTools: false });
      expect(result.rows[0].ownedGroups).toContain('modalities');
      expect(result.dropped.map(drop => drop.reason)).toContain(
        'supportsTools claim refused: tools stay withheld until the toolTransport is verified'
      );
    });

    it('withholds tools from a model an operator merely pinned', () => {
      // operatorOwnedModelIds means "SOME operator row exists" and precedence is
      // per field group, so a rank or display-name pin owns no `modalities` and
      // cannot answer which tool transport the model takes.
      const result = plan({
        operatorOwnedModelIds: new Set(['gpt-6-astra']),
        contributions: [
          { name: 'openai', kind: 'provider', records: [astra()] },
          {
            name: 'models.dev',
            kind: 'aggregator',
            records: [{ modelId: 'gpt-6-astra', patch: { supportsTools: true } }],
          },
        ],
      });

      expect(result.rows[0].patch).toMatchObject({ supportsTools: false });
      expect(result.rows[0].patch).not.toHaveProperty('dispatchProfile');
      expect(result.rows[0].ownedGroups).toContain('modalities');
    });

    it('lets an operator row that owns modalities carry the tools it claims', () => {
      const result = plan({
        operatorOwnedModelIds: new Set(['gpt-6-astra']),
        contributions: [{ name: 'openai', kind: 'provider', records: [astra()] }],
      });

      const merged = asBase(result.rows, [operatorRow({ id: 'gpt-6-astra', supportsTools: true }, ['modalities'])]);

      expect(merged.get('gpt-6-astra')?.record.supportsTools).toBe(true);
    });

    it('leaves the tools of a model already holding them alone', () => {
      const base = asBase(
        [],
        [
          seedRow(
            { id: 'gpt-6', vendor: 'openai', backend: 'openai', type: 'text', name: 'GPT-6', contextWindow: 400_000 },
            ['identity', 'limits']
          ),
          seedRow({ id: 'gpt-6', supportsTools: true, lifecycle: { status: 'active' } }, ['modalities', 'lifecycle']),
        ]
      );

      const result = plan({
        base,
        contributions: [{ name: 'openai', kind: 'provider', records: [gpt6({ contextWindow: 500_000 })] }],
      });

      expect(result.rows[0].patch).toMatchObject({ supportsTools: true });
      expect(result.rows[0].ownedGroups).not.toContain('modalities');
    });

    describe('a probe-verified dispatch group', () => {
      const RUN_2 = new Date(RUN_AT.getTime() + 60_000);
      const RUN_3 = new Date(RUN_AT.getTime() + 120_000);

      /** What resolveDispatchForRecord returns for every OpenAI id: a family, no profile. */
      const familyOnly: CatalogWriteInput['resolveDispatch'] = record =>
        record.backend === ModelBackend.OpenAI ? { adapterFamily: 'openai-chat' } : null;

      const probedResponses = new Map([
        [
          'gpt-6-astra',
          {
            adapterFamily: 'openai-responses' as const,
            dispatchProfile: { maxTokensParam: 'max_completion_tokens' as const, toolTransport: 'responses' as const },
            maxTokensParamVerified: true,
          },
        ],
      ]);

      /** The same answer off the route that never got a 200 out of the chat endpoint. */
      const probedUnverifiedParam = new Map(
        [...probedResponses].map(([modelId, answer]) => [modelId, { ...answer, maxTokensParamVerified: false }])
      );

      /**
       * The catalog as the runtime reads it after a run: rowsInForce keeps ONE
       * discovery row per model, so the next run diffs against that row alone and
       * re-claims its groups.
       */
      const afterRun = (row: IModelCatalogRowInput): Partial<CatalogWriteInput> => ({
        base: asBase([row]),
        priorDiscoveryGroups: new Map([[row.modelId, row.ownedGroups]]),
      });

      it('overwrites the family the resolver guessed, because the probe verified it', () => {
        const introduced = introduce([astra()], { resolveDispatch: familyOnly });
        expect(introduced.rows[0].patch).toMatchObject({ adapterFamily: 'openai-chat' });
        expect(introduced.rows[0].patch).not.toHaveProperty('dispatchProfile');

        const probed = introduce([astra()], {
          ...afterRun(introduced.rows[0]),
          resolveDispatch: familyOnly,
          probedProfiles: probedResponses,
          runStartedAt: RUN_2,
        });

        // Both halves move together or the model dispatches through a family
        // that contradicts its own transport.
        expect(probed.rows[0].patch).toMatchObject({
          adapterFamily: 'openai-responses',
          dispatchProfile: { maxTokensParam: 'max_completion_tokens', toolTransport: 'responses' },
          supportsTools: true,
        });
        expect(probed.rows[0].ownedGroups).toContain('dispatch');
        expect(probed.rows[0].ownedGroups).toContain('modalities');
        // Provenance: verified here, not derived by the seed layer.
        expect(probed.rows[0].contributors).toContainEqual({ group: 'dispatch', source: DISCOVERY_CONTRIBUTOR });
      });

      it('keeps those tools on the next run, which does not probe again', () => {
        const introduced = introduce([astra()], { resolveDispatch: familyOnly });
        const probed = introduce([astra()], {
          ...afterRun(introduced.rows[0]),
          resolveDispatch: familyOnly,
          probedProfiles: probedResponses,
          runStartedAt: RUN_2,
        });
        expect(probed.rows[0].patch).toMatchObject({ supportsTools: true });

        // A model with a dispatchProfile is no longer a probe candidate, so
        // `probed` is false here. Without the supportsTools claim in the row
        // above, the pin re-engages off the withheld introducing row and the
        // model flip-flops between tools-on and tools-off run after run.
        const later = plan({
          ...afterRun(probed.rows[0]),
          resolveDispatch: familyOnly,
          runStartedAt: RUN_3,
          contributions: [
            { name: 'openai', kind: 'provider', records: [astra()] },
            {
              name: 'models.dev',
              kind: 'aggregator',
              records: [{ modelId: 'gpt-6-astra', patch: { supportsTools: true } }],
            },
          ],
        });

        expect(later.dropped.map(drop => drop.reason)).not.toContain(
          'supportsTools claim refused: tools stay withheld until the toolTransport is verified'
        );
        expect(later.rows.map(row => (row.patch as Record<string, unknown>).supportsTools)).not.toContain(false);
      });

      it('declines the profile when no call verified its token parameter', () => {
        const introduced = introduce([astra()], { resolveDispatch: familyOnly });

        const probed = introduce([astra()], {
          ...afterRun(introduced.rows[0]),
          resolveDispatch: familyOnly,
          probedProfiles: probedUnverifiedParam,
          runStartedAt: RUN_2,
        });

        // The family is the responses endpoint's own answer, but maxTokensParam
        // is still a guess and the terminal no-tools turn sends it on the chat
        // path. Writing it would promote a row that 400s in production.
        expect(probed.rows[0].patch).toMatchObject({ adapterFamily: 'openai-responses', supportsTools: false });
        expect(probed.rows[0].patch).not.toHaveProperty('dispatchProfile');
      });

      it('leaves the tools of a model this run did not probe withheld', () => {
        const introduced = introduce([astra()], { resolveDispatch: familyOnly });

        const later = introduce([astra()], {
          ...afterRun(introduced.rows[0]),
          resolveDispatch: familyOnly,
          probedProfiles: new Map(),
          runStartedAt: RUN_2,
        });

        expect(later.rows.map(row => (row.patch as Record<string, unknown>).supportsTools)).not.toContain(true);
      });
    });

    it('sights a dated snapshot and a fine-tune without introducing either', () => {
      const result = introduce([
        astra(),
        {
          modelId: 'gpt-6-astra-2026-09-01',
          patch: { id: 'gpt-6-astra-2026-09-01', vendor: 'openai', backend: ModelBackend.OpenAI, type: 'text' },
        },
        {
          modelId: 'ft:gpt-6-astra:acme::x1',
          patch: { id: 'ft:gpt-6-astra:acme::x1', vendor: 'openai', backend: ModelBackend.OpenAI, type: 'text' },
        },
      ]);

      expect(result.diff.map(entry => entry.modelId)).toEqual(['gpt-6-astra']);
      expect(result.dropped.filter(drop => drop.reason.includes('not a model to introduce'))).toHaveLength(2);
      // Still sighted: the absence protocol counts a miss streak per id, and an
      // id it never hears about looks like one the provider stopped listing.
      expect([...result.sightedModelIds].sort()).toEqual([
        'ft:gpt-6-astra:acme::x1',
        'gpt-6-astra',
        'gpt-6-astra-2026-09-01',
      ]);
    });

    it('refuses the alias of a dated snapshot a static adapter table ships', () => {
      // The seed holds only the snapshot, so `base` does not; a named alias would
      // otherwise list as a second "GPT-6 Astra" next to the static entry.
      const result = introduce([astra()], { staticModelIds: new Set(['gpt-6-astra-2026-09-01']) });

      expect(result.rows).toHaveLength(0);
      expect(result.dropped).toContainEqual({
        source: 'openai',
        modelId: 'gpt-6-astra',
        reason: 'id is the alias of a dated snapshot the catalog already holds',
      });
      expect(result.sightedModelIds.has('gpt-6-astra')).toBe(true);
    });

    it('refuses the alias of a dated snapshot the catalog holds', () => {
      const base = asBase(
        [],
        [
          seedRow(
            {
              id: 'gpt-6-astra-2026-09-01',
              vendor: 'openai',
              backend: 'openai',
              type: 'text',
              name: 'GPT-6 Astra',
              contextWindow: 400_000,
            },
            ['identity', 'limits']
          ),
        ]
      );

      expect(introduce([astra()], { base }).rows).toHaveLength(0);
    });

    it('still introduces an alias the static adapter tables ship next to their snapshot', () => {
      const result = introduce([astra()], { staticModelIds: new Set(['gpt-6-astra', 'gpt-6-astra-2026-09-01']) });

      expect(result.dropped.map(drop => drop.reason)).not.toContain(
        'id is the alias of a dated snapshot the catalog already holds'
      );
    });

    it('still introduces an alias whose only dated sibling is unheld', () => {
      const result = introduce([astra()], { staticModelIds: new Set(['gpt-6-nova-2026-09-01']) });

      expect(result.diff.map(entry => entry.modelId)).toEqual(['gpt-6-astra']);
    });

    it('keeps updating an alias row the catalog already holds next to its snapshot', () => {
      const introduced = introduce([astra()]);
      const row = introduced.rows[0];
      const result = introduce([astra({ contextWindow: 1_050_000 })], {
        base: asBase([row]),
        priorDiscoveryGroups: new Map([[row.modelId, row.ownedGroups]]),
        staticModelIds: new Set(['gpt-6-astra-2026-09-01']),
        runStartedAt: new Date(RUN_AT.getTime() + 60_000),
      });

      expect(result.dropped.map(drop => drop.reason)).not.toContain(
        'id is the alias of a dated snapshot the catalog already holds'
      );
      expect(result.diff[0]).toMatchObject({ modelId: 'gpt-6-astra', kind: 'updated' });
    });

    it('keeps updating a snapshot the catalog already holds', () => {
      const base = asBase(
        [],
        [
          seedRow(
            {
              id: 'gpt-6-astra-2026-09-01',
              vendor: 'openai',
              backend: 'openai',
              type: 'text',
              name: 'GPT-6 Astra (2026-09-01)',
              contextWindow: 400_000,
            },
            ['identity', 'limits']
          ),
        ]
      );

      const result = introduce(
        [
          {
            modelId: 'gpt-6-astra-2026-09-01',
            patch: {
              id: 'gpt-6-astra-2026-09-01',
              vendor: 'openai',
              backend: ModelBackend.OpenAI,
              type: 'text',
              contextWindow: 1_050_000,
            },
          },
        ],
        { base }
      );

      expect(result.diff[0]).toMatchObject({ modelId: 'gpt-6-astra-2026-09-01', kind: 'updated' });
      expect(result.rows[0].patch).toMatchObject({ contextWindow: 1_050_000 });
    });
  });
});

describe('apiSurface inheritance', () => {
  const claudeDispatch: CatalogWriteInput['resolveDispatch'] = record =>
    record.backend === ModelBackend.Anthropic
      ? {
          adapterFamily: 'anthropic-messages',
          dispatchProfile: { maxTokensParam: 'max_tokens', toolTransport: 'native' },
        }
      : record.backend === ModelBackend.Bedrock
        ? {
            adapterFamily: 'bedrock-anthropic',
            dispatchProfile: { maxTokensParam: 'max_tokens', toolTransport: 'native' },
          }
        : null;

  const claude = (id: string, patch: Record<string, unknown> = {}) => ({
    id,
    vendor: 'anthropic',
    backend: ModelBackend.Anthropic,
    type: 'text',
    name: id,
    contextWindow: 1_000_000,
    ...patch,
  });

  /** A model an earlier run introduced, as the catalog holds it now. */
  const heldRow = (patch: Record<string, unknown>, status = 'active'): IModelCatalogRow =>
    ({
      modelId: String(patch.id),
      schemaVersion: CATALOG_SCHEMA_VERSION,
      source: 'discovery',
      ownedGroups: ['identity', 'limits', 'dispatch', 'lifecycle', ...('toolSearch' in patch ? ['apiSurface'] : [])],
      patch: {
        adapterFamily: patch.backend === ModelBackend.Bedrock ? 'bedrock-anthropic' : 'anthropic-messages',
        dispatchProfile: { maxTokensParam: 'max_tokens', toolTransport: 'native' },
        lifecycle: { status },
        ...patch,
      },
      effectiveFrom: SEED_AT,
    }) as unknown as IModelCatalogRow;

  const fable53 = (patch: Record<string, unknown> = {}): DiscoveredModel => ({
    modelId: 'claude-fable-5-3',
    patch: claude('claude-fable-5-3', { reasoning: { supported: true, style: 'anthropic-adaptive' }, ...patch }),
  });

  /** A model the seed ships: no dispatch fields (the resolver derives them) and no apiSurface flags. */
  const seededRow = (patch: Record<string, unknown>): IModelCatalogRow =>
    seedRow({ lifecycle: { status: 'active' }, ...patch }, ['identity', 'limits', 'reasoning', 'lifecycle']);

  const adaptive = { reasoning: { supported: true, style: 'anthropic-adaptive' } };

  /** One run over the rows in force, the way planPass splits them into base and inForce. */
  const anthropicRun = (
    rows: IModelCatalogRow[],
    records: DiscoveredModel[] = [fable53()],
    extra: Partial<CatalogWriteInput> = {}
  ) =>
    plan({
      contributions: [{ name: 'anthropic', kind: 'provider', records }],
      base: resolveCatalogRecords(rows.filter(row => row.source !== 'operator')),
      inForce: resolveCatalogRecords(rows),
      coveredBackends: new Set<string>([ModelBackend.Anthropic]),
      providerSourceNames: new Set(['anthropic']),
      knownPricedModelIds: new Set(['claude-fable-5-3']),
      resolveDispatch: claudeDispatch,
      ...extra,
    });

  const persisted = (rows: IModelCatalogRowInput[]) =>
    rows.map(row => ({ ...row, schemaVersion: CATALOG_SCHEMA_VERSION }) as unknown as IModelCatalogRow);

  const servedSurface = (rows: IModelCatalogRow[], modelId: string) => {
    const { models } = mergeCatalogWithDrops([], rows, {
      apiKeys: { anthropic: 'key' },
      isSelfHost: false,
      bedrockReachable: true,
    });
    const served = models.find(model => model.id === modelId);
    expect(served, modelId).toBeDefined();
    return resolveApiSurface(served!);
  };

  const siblings = [
    heldRow(claude('claude-fable-5')),
    heldRow(claude('claude-fable-5-1')),
    // Newer, but not active yet: an unpromoted introduction has not been served.
    heldRow(claude('claude-fable-5-4', { toolSearch: false, forcedToolChoice: true }), 'discovered'),
    // Active and newer, but another product line.
    heldRow(claude('claude-opus-6', { toolSearch: false, forcedToolChoice: true })),
    // Same line and version, but another adapter.
    heldRow(claude('global.anthropic.claude-fable-5-1', { backend: ModelBackend.Bedrock })),
  ];

  it('copies the newest active sibling in the same line and adapter family, and names it as the contributor', () => {
    const result = anthropicRun(siblings);

    expect(result.rows).toHaveLength(1);
    const [row] = result.rows;
    expect(row.ownedGroups).toContain('apiSurface');
    expect(row.patch).toMatchObject({
      forcedToolChoice: false,
      assistantPrefill: false,
      toolSearch: true,
      toolChanges: true,
      deferredToolAddition: true,
    });
    expect(row.patch).not.toHaveProperty('refusalFallback');
    expect(row.contributors).toContainEqual({
      group: 'apiSurface',
      source: `${SIBLING_CONTRIBUTOR_PREFIX}claude-fable-5-1`,
    });
  });

  it('never copies from a sibling newer than the model', () => {
    const newer = [heldRow(claude('claude-opus-5-5')), heldRow(claude('claude-opus-5'))];
    const legacy = anthropicRun(newer, [{ modelId: 'claude-opus-4-1', patch: claude('claude-opus-4-1') }]);
    expect(legacy.rows[0].ownedGroups).not.toContain('apiSurface');

    const withNewerFable = anthropicRun([...siblings, heldRow(claude('claude-fable-5-4', { toolSearch: false }))]);
    expect(withNewerFable.rows[0].contributors).toContainEqual({
      group: 'apiSurface',
      source: `${SIBLING_CONTRIBUTOR_PREFIX}claude-fable-5-1`,
    });
  });

  it('copies nothing for an id with no Claude version', () => {
    const openAiDispatch = {
      adapterFamily: 'openai-chat',
      dispatchProfile: { maxTokensParam: 'max_tokens', toolTransport: 'chat' },
    };
    const gpt5 = heldRow({ ...gpt6().patch, id: 'gpt-5', name: 'GPT-5', ...openAiDispatch, toolSearch: true });
    const result = plan({ resolveDispatch: dispatchable, base: resolveCatalogRecords([gpt5]) });

    expect(result.rows[0].modelId).toBe('gpt-6');
    expect(result.rows[0].ownedGroups).not.toContain('apiSurface');
  });

  it('serves the introduced model with no forced tool_choice, no prefill and tool search on', () => {
    const result = anthropicRun(siblings);
    const persisted = result.rows.map(
      row => ({ ...row, schemaVersion: CATALOG_SCHEMA_VERSION }) as unknown as IModelCatalogRow
    );
    const { models } = mergeCatalogWithDrops([], [...siblings, ...persisted], {
      apiKeys: { anthropic: 'key' },
      isSelfHost: false,
      bedrockReachable: true,
    });
    const served = models.find(model => model.id === 'claude-fable-5-3');

    expect(served).toBeDefined();
    expect(resolveApiSurface(served!)).toMatchObject({
      forcedToolChoice: false,
      assistantPrefill: false,
      toolSearch: true,
    });
  });

  it('prefers a value the sibling row states over its seed-table verdict', () => {
    const result = anthropicRun([heldRow(claude('claude-fable-5-1', { toolSearch: false }))]);

    expect(result.rows[0].patch).toMatchObject({ toolSearch: false, forcedToolChoice: false, toolChanges: true });
  });

  it('inherits nothing when a source states a flag for the model', () => {
    const result = anthropicRun(siblings, [fable53({ toolSearch: true })]);

    expect(result.rows[0].patch).toMatchObject({ toolSearch: true });
    expect(result.rows[0].patch).not.toHaveProperty('forcedToolChoice');
    expect(result.rows[0].contributors).not.toContainEqual(
      expect.objectContaining({ source: expect.stringMatching(/^sibling:/) })
    );
  });

  it('inherits nothing for a model the seed tables already describe', () => {
    const result = anthropicRun(siblings, [{ modelId: 'claude-mythos-5-1', patch: claude('claude-mythos-5-1') }]);

    expect(result.rows[0].ownedGroups).not.toContain('apiSurface');
  });

  it('leaves the default in place when no active sibling in the line states or seeds a flag', () => {
    const result = anthropicRun([heldRow(claude('claude-opus-6', { toolSearch: false }))]);

    expect(result.rows[0].ownedGroups).not.toContain('apiSurface');
    expect(result.rows[0].patch).not.toHaveProperty('toolSearch');
  });

  it.each([true, false])('skips refusal-only siblings with usable older sibling=%s', hasOlderSibling => {
    const refusalOnly = heldRow(claude('claude-fable-5-3'));
    const result = anthropicRun(
      [
        ...(hasOlderSibling ? [heldRow(claude('claude-fable-5-1'))] : []),
        refusalOnly,
        operatorRow({ id: refusalOnly.modelId, refusalFallback: true }, ['apiSurface']),
      ],
      [{ modelId: 'claude-fable-5-4', patch: claude('claude-fable-5-4', adaptive) }]
    );

    const [row] = result.rows;
    expect(ModelCatalogRowInput.safeParse(row).success).toBe(true);
    if (hasOlderSibling) {
      expect(row.contributors).toContainEqual({
        group: 'apiSurface',
        source: `${SIBLING_CONTRIBUTOR_PREFIX}claude-fable-5-1`,
      });
      expect(row.patch).toMatchObject({ toolSearch: true });
    } else {
      expect(row.ownedGroups).not.toContain('apiSurface');
    }
    expect(row.patch).not.toHaveProperty('refusalFallback');
  });

  it('writes the copy once: a later run carries it and its contributor unchanged', () => {
    const first = anthropicRun(siblings);
    const held = [
      ...siblings,
      ...first.rows.map(row => ({ ...row, schemaVersion: CATALOG_SCHEMA_VERSION }) as unknown as IModelCatalogRow),
    ];
    const second = plan({
      contributions: [{ name: 'anthropic', kind: 'provider', records: [fable53()] }],
      base: resolveCatalogRecords(held),
      coveredBackends: new Set<string>([ModelBackend.Anthropic]),
      providerSourceNames: new Set(['anthropic']),
      knownPricedModelIds: new Set(['claude-fable-5-3']),
      resolveDispatch: claudeDispatch,
      priorDiscoveryGroups: new Map([['claude-fable-5-3', first.rows[0].ownedGroups]]),
      priorContributors: new Map([['claude-fable-5-3', first.rows[0].contributors ?? []]]),
    });

    expect(second.rows.filter(row => row.modelId === 'claude-fable-5-3')).toEqual([]);
  });

  it.each([
    ['claude-haiku-6', 'claude-haiku-5-5'],
    ['claude-fable-5-3', 'claude-fable-5'],
  ])('never widens %s past its own answer when the only sibling, %s, is a permissive older seed', (id, siblingId) => {
    const result = anthropicRun(
      [seededRow(claude(siblingId, adaptive))],
      [{ modelId: id, patch: claude(id, adaptive) }]
    );

    const [row] = result.rows;
    expect(row.contributors).toContainEqual({
      group: 'apiSurface',
      source: `${SIBLING_CONTRIBUTOR_PREFIX}${siblingId}`,
    });
    expect(row.patch).toMatchObject({
      forcedToolChoice: false,
      assistantPrefill: false,
      toolSearch: true,
      toolChanges: true,
    });
    expect(row.patch).not.toHaveProperty('refusalFallback');
  });

  it('chooses the sibling as operator rows corrected it', () => {
    const corrected = anthropicRun([
      ...siblings,
      operatorRow({ id: 'claude-fable-5-1', toolSearch: false }, ['apiSurface']),
    ]);
    expect(corrected.rows[0].patch).toMatchObject({ toolSearch: false, toolChanges: true });

    const deprecated = anthropicRun([
      ...siblings,
      operatorRow({ id: 'claude-fable-5-1', lifecycle: { status: 'deprecated' } }, ['lifecycle']),
    ]);
    expect(deprecated.rows[0].contributors).toContainEqual({
      group: 'apiSurface',
      source: `${SIBLING_CONTRIBUTOR_PREFIX}claude-fable-5`,
    });
  });

  // The seed, a discovery row for first-party Fable 5.1, a newer Fable promoted before apiSurface existed,
  // and an operator row that presents it.
  it('backfills a model promoted before the group existed', () => {
    const promoted: IModelCatalogRow = {
      ...heldRow(claude('claude-fable-5-3', { ...adaptive, autoDisabled: false })),
      ownedGroups: ['identity', 'limits', 'reasoning', 'dispatch', 'lifecycle', 'availability'],
      contributors: [{ group: 'identity', source: 'anthropic' }],
    } as IModelCatalogRow;
    const rows = [
      seededRow(claude('claude-fable-5', adaptive)),
      seededRow(claude('global.anthropic.claude-fable-5-1', { ...adaptive, backend: ModelBackend.Bedrock })),
      heldRow(claude('claude-fable-5-1', adaptive)),
      promoted,
      operatorRow({ id: 'claude-fable-5-3', description: 'Claude Fable 5.3', rank: 1 }, ['presentation']),
    ];
    const listed = ['claude-fable-5-1', 'claude-fable-5-3'];

    const result = anthropicRun(
      rows,
      listed.map(id => ({ modelId: id, patch: claude(id, adaptive) })),
      {
        staticModelIds: new Set(['claude-fable-5', 'global.anthropic.claude-fable-5-1']),
        operatorOwnedModelIds: new Set(['claude-fable-5-3']),
        presentationOwnedElsewhere: new Set(['claude-fable-5-3']),
        knownPricedModelIds: new Set(listed),
        priorDiscoveryGroups: new Map([
          ['claude-fable-5-1', rows[2].ownedGroups as FieldGroup[]],
          ['claude-fable-5-3', promoted.ownedGroups as FieldGroup[]],
        ]),
        priorContributors: new Map([['claude-fable-5-3', promoted.contributors ?? []]]),
      }
    );

    const row = result.rows.find(candidate => candidate.modelId === 'claude-fable-5-3');
    expect(row?.ownedGroups).toContain('apiSurface');
    expect(row?.contributors).toContainEqual({
      group: 'apiSurface',
      source: `${SIBLING_CONTRIBUTOR_PREFIX}claude-fable-5-1`,
    });
    const inForce = [...rows.filter(held => held !== promoted), ...persisted(row ? [row] : [])];
    expect(servedSurface(inForce, 'claude-fable-5-3')).toEqual({
      forcedToolChoice: false,
      assistantPrefill: false,
      toolSearch: true,
      toolChanges: true,
      deferredToolAddition: true,
      refusalFallback: false,
    });
  });

  it.each([
    ['the seed tables now name it', 'claude-mythos-5-1', new Set<string>()],
    ['the adapter tables now ship it', 'claude-opus-4-1', new Set(['claude-opus-4-1'])],
  ])('releases an inherited copy once %s', (_label, id, staticModelIds) => {
    const held = heldRow(claude(id, { forcedToolChoice: true, toolSearch: false }));
    const result = anthropicRun([held], [{ modelId: id, patch: claude(id) }], {
      staticModelIds,
      priorDiscoveryGroups: new Map([[id, held.ownedGroups as FieldGroup[]]]),
      priorContributors: new Map([[id, [{ group: 'apiSurface', source: `${SIBLING_CONTRIBUTOR_PREFIX}claude-x` }]]]),
    });

    const [row] = result.rows;
    expect(row.ownedGroups).not.toContain('apiSurface');
    expect(row.patch).not.toHaveProperty('forcedToolChoice');
    expect(row.patch).not.toHaveProperty('toolSearch');
    expect(result.diff[0].changedKeys).toEqual(expect.arrayContaining(['forcedToolChoice', 'toolSearch']));
    if (id === 'claude-mythos-5-1') {
      expect(servedSurface(persisted(result.rows), id)).toMatchObject({ forcedToolChoice: false, toolSearch: true });
    }
  });

  it('keeps values a source stated even once the seed tables name the model', () => {
    const held = heldRow(claude('claude-mythos-5-1', { forcedToolChoice: true, toolSearch: false }));
    const result = anthropicRun([held], [{ modelId: 'claude-mythos-5-1', patch: claude('claude-mythos-5-1') }], {
      priorDiscoveryGroups: new Map([['claude-mythos-5-1', held.ownedGroups as FieldGroup[]]]),
      priorContributors: new Map([['claude-mythos-5-1', [{ group: 'apiSurface', source: 'anthropic' }]]]),
    });

    expect(result.rows).toEqual([]);
  });

  it.each([true, false])('keeps a source toolSearch=%s while releasing an inherited copy', toolSearch => {
    const id = 'claude-mythos-5-1';
    const held = heldRow(claude(id, { forcedToolChoice: true, toolSearch: !toolSearch }));
    const result = anthropicRun([held], [{ modelId: id, patch: claude(id, { toolSearch }) }], {
      priorDiscoveryGroups: new Map([[id, held.ownedGroups as FieldGroup[]]]),
      priorContributors: new Map([[id, [{ group: 'apiSurface', source: `${SIBLING_CONTRIBUTOR_PREFIX}claude-x` }]]]),
    });

    const [row] = result.rows;
    expect(row.ownedGroups).toContain('apiSurface');
    expect(row.patch).toMatchObject({ toolSearch });
    expect(row.patch).not.toHaveProperty('forcedToolChoice');
    expect(row.contributors).toContainEqual({ group: 'apiSurface', source: 'anthropic' });
    expect(servedSurface(persisted(result.rows), id).toolSearch).toBe(toolSearch);
  });

  it('records a source claim equal to the inherited value so a later build does not release it', () => {
    const id = 'claude-fable-5-3';
    const held = heldRow(claude(id, { toolSearch: false }));
    const result = anthropicRun([held], [{ modelId: id, patch: claude(id, { toolSearch: false }) }], {
      priorDiscoveryGroups: new Map([[id, held.ownedGroups as FieldGroup[]]]),
      priorContributors: new Map([[id, [{ group: 'apiSurface', source: `${SIBLING_CONTRIBUTOR_PREFIX}claude-x` }]]]),
    });

    const [row] = result.rows;
    expect(row).toBeDefined();
    expect(row.contributors).toContainEqual({ group: 'apiSurface', source: 'anthropic' });
    expect(result.diff[0].changedKeys).toEqual(['contributors']);

    const later = anthropicRun(persisted(result.rows), [{ modelId: id, patch: claude(id) }], {
      staticModelIds: new Set([id]),
      priorDiscoveryGroups: new Map([[id, row.ownedGroups as FieldGroup[]]]),
      priorContributors: new Map([[id, row.contributors ?? []]]),
    });
    expect(later.rows).toEqual([]);
  });

  it('releases other inherited flags when a source starts stating its own partial surface', () => {
    const id = 'claude-fable-5-3';
    const held = heldRow(claude(id, { toolSearch: false, toolChanges: true }));
    const result = anthropicRun([held], [{ modelId: id, patch: claude(id, { toolSearch: false }) }], {
      priorDiscoveryGroups: new Map([[id, held.ownedGroups as FieldGroup[]]]),
      priorContributors: new Map([[id, [{ group: 'apiSurface', source: `${SIBLING_CONTRIBUTOR_PREFIX}claude-x` }]]]),
    });

    const [row] = result.rows;
    expect(row.patch).toMatchObject({ toolSearch: false });
    expect(row.patch).not.toHaveProperty('toolChanges');
    expect(row.contributors).toContainEqual({ group: 'apiSurface', source: 'anthropic' });
    expect(result.diff[0].changedKeys).toEqual(['contributors', 'toolChanges']);
    expect(servedSurface(persisted(result.rows), id)).toMatchObject({ toolSearch: false, toolChanges: false });
  });
});

describe('reportsSunset', () => {
  it.each([
    [{ status: 'deprecated' }, true],
    [{ deprecationDate: '2026-07-01' }, true],
    [{ deprecationDate: '2026-07-02' }, false],
    [{ retirementDate: '2026-01-01' }, false],
    [{ status: 'active' }, false],
    ['deprecated', false],
    [null, false],
  ])('%j -> %s on 2026-07-01', (lifecycle, expected) => {
    expect(reportsSunset(lifecycle, '2026-07-01')).toBe(expected);
  });
});
