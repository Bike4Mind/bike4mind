import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getSettingsValue,
  getSettingByName,
  getSettingsByNames,
  getSettingsMap,
  shutdownSettingsCache,
  loadTeamPlanSettings,
} from './settings';
import {
  KNOWLEDGE_BASE_RETRIEVAL_PROMPT,
  WEB_SEARCH_FRESHNESS_PROMPT,
  settingsMap,
  supportedChatModels,
  DECISION_MODEL_IDS,
} from '@bike4mind/common';
import { AdminSettingsCache } from './cache/AdminSettingsCache';
import { Logger } from '@bike4mind/observability';

describe('getSettingsValue - legacy numeric boolean rows', () => {
  it.each(['1', '0'])('accepts numeric values only for the opted-in setting: %s', stored => {
    const expected = stored === '1';
    expect(getSettingsValue('enableTeamPlan', { enableTeamPlan: stored })).toBe(expected);
    expect(getSettingsValue('EnableMCPServer', { EnableMCPServer: stored })).toBe(false);
    expect(getSettingsValue('enforceCredits', { enforceCredits: stored })).toBe(true);
  });

  it('keeps opposite defaults for missing or rejected values', () => {
    for (const stored of [undefined, 'not-a-boolean']) {
      const settings = stored === undefined ? {} : { EnableMCPServer: stored, enforceCredits: stored };
      expect(getSettingsValue('EnableMCPServer', settings)).toBe(false);
      expect(getSettingsValue('enforceCredits', settings)).toBe(true);
    }
  });
});

describe('getSettingsValue - freeTierFeatureAccess', () => {
  const voice = { models: ['elevenlabs'], allowApiKey: false };

  it('keeps the readable rules of a value another release wrote, and reports the rest once', () => {
    const warn = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => {});
    const read = (value: unknown) =>
      getSettingsValue('freeTierFeatureAccess', { freeTierFeatureAccess: JSON.stringify(value) });

    expect(read({ voiceConversation: voice })).toEqual({ voiceConversation: voice });
    expect(getSettingsValue('freeTierFeatureAccess', {})).toEqual({});
    expect(warn).not.toHaveBeenCalled();

    const newer = { voiceConversation: { ...voice, futureField: 5 }, tts: { models: [] } };
    expect(read(newer)).toEqual({ voiceConversation: voice, tts: { models: [] } });
    read(newer);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('voiceConversation.futureField, tts.models'));
    // Saving it still goes through the strict schema.
    expect(settingsMap.freeTierFeatureAccess.schema.safeParse(newer).success).toBe(false);
    warn.mockRestore();
  });
});

describe('getSettingsValue - enforceCredits hosted lock', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('hosted', () => {
    beforeEach(() => {
      vi.stubEnv('B4M_SELF_HOST', undefined);
    });

    it('resolves true over a stored false', () => {
      expect(getSettingsValue('enforceCredits', { enforceCredits: 'false' })).toBe(true);
    });

    it('resolves true over a stored false even when the caller passes a false default', () => {
      expect(getSettingsValue('enforceCredits', { enforceCredits: 'false' }, false)).toBe(true);
    });

    it('resolves true when no row is stored', () => {
      expect(getSettingsValue('enforceCredits', {})).toBe(true);
    });
  });

  describe('self-host', () => {
    beforeEach(() => {
      vi.stubEnv('B4M_SELF_HOST', 'true');
    });

    it('honours a stored false', () => {
      expect(getSettingsValue('enforceCredits', { enforceCredits: 'false' })).toBe(false);
    });

    it('honours a stored true', () => {
      expect(getSettingsValue('enforceCredits', { enforceCredits: 'true' })).toBe(true);
    });

    it('falls back to the setting default when no row is stored', () => {
      expect(getSettingsValue('enforceCredits', {})).toBe(settingsMap.enforceCredits.defaultValue);
    });
  });
});

/**
 * Regression coverage for the "cleared string setting must revert to the built-in default" contract.
 *
 * A cleared admin setting is stored as an empty string '', which passes `z.string()` validation, so
 * the resolver used to return '' verbatim - silently stripping prompts like ArtifactEmissionPrompt /
 * HelpCenterPrompt from completions even though every such setting's description promises "clearing
 * reverts to the built-in default". getSettingsValue now treats a blank stored value as "use the
 * default" WHEN the caller passed one, while leaving '' intact for callers that omit a default (e.g.
 * FormatPromptTemplate, whose sole reader applies its own fallback).
 */
describe('getSettingsValue - blank string reverts to a provided default', () => {
  const DEFAULT = 'BUILT_IN_DEFAULT_PROMPT';

  it('returns the provided default when the stored value is an empty string', () => {
    expect(getSettingsValue('ArtifactEmissionPrompt', { ArtifactEmissionPrompt: '' }, DEFAULT)).toBe(DEFAULT);
  });

  it('returns the provided default when the setting is unset (key absent)', () => {
    expect(getSettingsValue('ArtifactEmissionPrompt', {}, DEFAULT)).toBe(DEFAULT);
  });

  it('returns a real stored value unchanged (a non-blank custom value wins over the default)', () => {
    expect(getSettingsValue('ArtifactEmissionPrompt', { ArtifactEmissionPrompt: 'custom prompt' }, DEFAULT)).toBe(
      'custom prompt'
    );
  });

  it('applies the same blank->default behavior to HelpCenterPrompt', () => {
    expect(getSettingsValue('HelpCenterPrompt', { HelpCenterPrompt: '' }, DEFAULT)).toBe(DEFAULT);
  });

  it('applies the same blank->default behavior to AbstentionPrompt', () => {
    // The abstention licence must survive a cleared row - it is the only counterweight to the
    // completeness pressure the rest of the system prompt applies.
    expect(getSettingsValue('AbstentionPrompt', { AbstentionPrompt: '' }, DEFAULT)).toBe(DEFAULT);
    expect(getSettingsValue('AbstentionPrompt', {}, DEFAULT)).toBe(DEFAULT);
  });

  it('keeps an empty string when NO default is provided (blank is a legitimate value here)', () => {
    // No third arg: a cleared FormatPromptTemplate stays ''. Its only reader,
    // includeHardcodedSystemMessage, substitutes FORMAT_PROMPT_TEMPLATE for the blank itself.
    expect(getSettingsValue('FormatPromptTemplate', { FormatPromptTemplate: '' })).toBe('');
  });

  // The two tool-prompt sections (web-search freshness, knowledge-base retrieval) are read 2-arg
  // ON PURPOSE: neither has a companion boolean, so clearing the field is the section's only off
  // switch, and that off switch is what makes the wording A/B-able with no deploy. Both halves are
  // pinned here because both are load-bearing and neither is reachable from a ToolBuilder unit
  // test - that test can only be handed a string, never the resolver that produces it. Hardening
  // the blank->default guard to fire when no default was passed would make these sections
  // impossible to turn off, and every other test in the suite would still pass.
  it('leaves the tool-prompt sections turn-off-able: absent row -> constant, cleared row -> blank', () => {
    expect(getSettingsValue('KnowledgeBaseRetrievalPrompt', {})).toBe(KNOWLEDGE_BASE_RETRIEVAL_PROMPT);
    expect(getSettingsValue('KnowledgeBaseRetrievalPrompt', { KnowledgeBaseRetrievalPrompt: '' })).toBe('');
    expect(getSettingsValue('WebSearchFreshnessPrompt', {})).toBe(WEB_SEARCH_FRESHNESS_PROMPT);
    expect(getSettingsValue('WebSearchFreshnessPrompt', { WebSearchFreshnessPrompt: '' })).toBe('');
  });

  it('does NOT apply blank->default to a non-string setting - a stored boolean false still wins', () => {
    // The fix is guarded by a strict `parsed.data === ''`, which only a string schema can produce.
    // A stored boolean `false` must be returned as-is, not collapsed to the default. This pins that
    // guard: a future `!parsed.data` simplification would re-open the fail-open bug (false -> default).
    expect(getSettingsValue('EnableArtifacts', { EnableArtifacts: false }, true)).toBe(false);
    expect(getSettingsValue('EnableArtifacts', {}, true)).toBe(true);
  });
});

// Regression: a setting stored as boolean `false` (e.g. an admin-disabled defaultValue:true
// flag) must come back as `false`, not `null`. The old `|| null` collapsed it, letting callers
// fall back to the default and silently re-enable a disabled flag (fail-open).
const repoReturning = (settingValue: unknown) => ({
  findBySettingName: vi.fn().mockResolvedValue(settingValue === undefined ? null : { settingName: 'k', settingValue }),
});

describe('getSettingByName - stored boolean false survives the round-trip', () => {
  it('skipCache path returns false, not null', async () => {
    const db = { adminSettings: repoReturning(false) };
    const v: unknown = await getSettingByName('EnableMementos', db, { skipCache: true });
    expect(v).toBe(false);
  });

  it('skipCache path returns null when the setting is absent', async () => {
    const db = { adminSettings: repoReturning(undefined) };
    const v: unknown = await getSettingByName('EnableMementos', db, { skipCache: true });
    expect(v).toBeNull();
  });

  it('cached path (AdminSettingsCache) returns false, not null', async () => {
    const cache = new AdminSettingsCache(new Logger());
    // Unique name so the module-scope-free instance cache doesn't collide with other tests.
    const db = { adminSettings: repoReturning(false) };
    const v: unknown = await cache.getSettingByName('EnableFalseFlagRegression', db);
    expect(v).toBe(false);
  });
});

// Same regression class as above, one function over: getSettingsByNames' cached path used
// `|| null`, so a stored numeric 0 (e.g. a spend budget meaning "stop") or boolean false
// collapsed to null and read as "absent" - the caller then resumed at its coded default.
describe('getSettingsByNames - stored falsy values survive the cached path', () => {
  it('returns 0 and false as themselves, and null only for truly absent settings', async () => {
    const db = {
      adminSettings: {
        findAll: vi.fn().mockResolvedValue([
          { settingName: 'zeroBudgetRegression', settingValue: 0 },
          { settingName: 'falseSwitchRegression', settingValue: false },
        ]),
        findBySettingNames: vi.fn(),
      },
    };
    const values: Record<string, unknown> = await getSettingsByNames(
      ['zeroBudgetRegression', 'falseSwitchRegression', 'absentRegression'] as never,
      db as never
    );
    expect(values.zeroBudgetRegression).toBe(0);
    expect(values.falseSwitchRegression).toBe(false);
    expect(values.absentRegression).toBeNull();
  });

  // The skipCache branch is production code (a manual model-discovery run takes it), so it owes
  // the same contract as the cached branch: falsy stored values survive, absent reads as null.
  it('returns the same shape on the skipCache path', async () => {
    const db = {
      adminSettings: {
        findAll: vi.fn(),
        findBySettingNames: vi
          .fn()
          .mockResolvedValue([
            { settingName: 'zeroBudgetRegression', settingValue: 0 },
            { settingName: 'falseSwitchRegression', settingValue: false },
            { settingName: 'valuelessRowRegression' },
          ]),
      },
    };
    const values: Record<string, unknown> = await getSettingsByNames(
      ['zeroBudgetRegression', 'falseSwitchRegression', 'valuelessRowRegression', 'absentRegression'] as never,
      db as never,
      { skipCache: true }
    );
    expect(values.zeroBudgetRegression).toBe(0);
    expect(values.falseSwitchRegression).toBe(false);
    expect(values.valuelessRowRegression).toBeNull();
    expect(values.absentRegression).toBeNull();
    expect(db.adminSettings.findAll).not.toHaveBeenCalled();
  });
});

// The per-process cache only invalidates locally, so a long-lived process can serve a value an
// admin replaced in another process. This pins the contract every billing/security read relies on:
// `skipCache` sees the new row on the next call, while the plain read keeps serving the warm one.
describe('getSettingsMap - skipCache reads past a warm per-process cache', () => {
  const dbReturning = (value: string) => ({
    adminSettings: {
      findAll: vi.fn().mockResolvedValue([{ settingName: 'enforceCredits', settingValue: value }]),
      findBySettingNames: vi.fn(async (names: string[]) =>
        names.map(name => ({ settingName: name, settingValue: value }))
      ),
    },
  });

  beforeEach(() => shutdownSettingsCache());
  afterEach(() => shutdownSettingsCache());

  it('serves the flipped flag to skipCache while the cached read still returns the warmed value', async () => {
    expect(await getSettingsMap(dbReturning('true'))).toEqual({ enforceCredits: 'true' });

    // The admin's write lands in another process; this one's cache knows nothing about it.
    const flipped = dbReturning('false');
    expect(await getSettingsMap(flipped)).toEqual({ enforceCredits: 'true' });

    const fresh = await getSettingsMap(flipped, { names: ['enforceCredits'], skipCache: true });
    expect(fresh).toEqual({ enforceCredits: 'false' });
    expect(flipped.adminSettings.findBySettingNames).toHaveBeenCalledWith(['enforceCredits']);
    expect(flipped.adminSettings.findAll).not.toHaveBeenCalled();
  });
});

describe('loadTeamPlanSettings', () => {
  const fakeDb = (rows: Array<{ settingName: string; settingValue: unknown }>) =>
    ({
      adminSettings: {
        findBySettingNames: vi.fn(async (names: string[]) => rows.filter(r => names.includes(r.settingName))),
        findAll: vi.fn(async () => rows),
      },
    }) as unknown as Parameters<typeof loadTeamPlanSettings>[0];

  it('returns the historical constants when no rows are stored', async () => {
    await expect(loadTeamPlanSettings(fakeDb([]), { skipCache: true })).resolves.toEqual({
      minSeats: 4,
      maxSeats: 100,
      creditsPerSeat: 50000,
    });
  });

  it('reads stored rows and clamps a floor above the ceiling', async () => {
    const db = fakeDb([
      { settingName: 'teamPlanMinSeats', settingValue: '30' },
      { settingName: 'teamPlanMaxSeats', settingValue: 25 },
      { settingName: 'teamPlanCreditsPerSeat', settingValue: '80000' },
    ]);
    await expect(loadTeamPlanSettings(db, { skipCache: true })).resolves.toEqual({
      minSeats: 25,
      maxSeats: 25,
      creditsPerSeat: 80000,
    });
  });
});

describe('getSettingsValue - stored admin AI engine compatibility', () => {
  it('keeps master/budget/other-feature controls from a legacy feedback config', () => {
    const decisionModels = new Set<string>(DECISION_MODEL_IDS);
    const legacyModel = supportedChatModels.options.find(model => !decisionModels.has(model));
    if (!legacyModel) throw new Error('Expected a legacy chat-only model fixture');
    const config = getSettingsValue('adminAiConfig', {
      adminAiConfig: JSON.stringify({
        enabled: true,
        monthlyCapUsd: 20,
        features: {
          feedbackTriage: { mode: 'shadow', model: legacyModel, dailyBudgetUsd: 3 },
          dlqTriage: { mode: 'shadow', model: legacyModel },
        },
      }),
    });
    expect(config).toMatchObject({
      enabled: true,
      monthlyCapUsd: 20,
      features: {
        feedbackTriage: { mode: 'shadow', model: null, dailyBudgetUsd: 3 },
        dlqTriage: { mode: 'shadow', model: legacyModel },
      },
    });
  });
});
