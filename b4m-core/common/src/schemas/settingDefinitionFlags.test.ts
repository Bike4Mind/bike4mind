import { afterEach, describe, expect, it } from 'vitest';
import {
  ABUSE_CONTROL_GROUPS,
  abuseControlSettingKeys,
  allSettingDefinitions,
  makeContributedBooleanSetting,
  registerContributedSettings,
  resetContributedSettings,
  resolveSettingDefinition,
  settingsMap,
} from './settings';

afterEach(() => resetContributedSettings());

describe('hideFromSettingsList', () => {
  // Pinned, not derived: a setting joining or leaving the Admin Settings list has to be a deliberate edit here.
  it('is set on exactly the core settings with their own editor or no editor at all', () => {
    const hidden = Object.values(settingsMap)
      .filter(definition => definition.hideFromSettingsList)
      .map(definition => definition.key)
      .sort();
    expect(hidden).toEqual(
      [
        'EnableContextTelemetry',
        'RapidReplySettings',
        'SystemFiles',
        'contextTelemetryAlerts',
        'freeTierDailyVoiceMinutes',
        'freeTierFeatureAccess',
        'logoSettings',
        'modelAccessRevision',
        'modelListRevision',
        'overwatchRollupSync',
        'prReportEgressAllowlist',
        'prReportIdentityMap',
        'prReportRepo',
        'prReportWebhookUrl',
        'releaseNotesConfig',
        'sreAgentConfig',
        'voicePaidReservedCalls',
        'voiceRealtimeVoices',
      ].sort()
    );
  });

  it('is carried by a contributed definition', () => {
    registerContributedSettings([
      makeContributedBooleanSetting({
        key: 'ExtensionOwnEditor',
        name: 'Extension own editor',
        description: 'x',
        defaultValue: false,
        hideFromSettingsList: true,
      }),
    ]);
    expect(resolveSettingDefinition('ExtensionOwnEditor')?.hideFromSettingsList).toBe(true);
  });
});

describe('modelReferences', () => {
  it('lists the model of each enabled item under its path, for the core setting that declares it', () => {
    const declaring = allSettingDefinitions().filter(definition => definition.modelReferences);
    expect(declaring.map(definition => definition.key)).toEqual(['sreAgentConfig']);

    const value = settingsMap.sreAgentConfig.schema.parse({
      repos: [
        { owner: 'o', repo: 'paused', enabled: false, modelId: 'model-a' },
        { owner: 'o', repo: 'live', enabled: true, modelId: 'model-b' },
      ],
    });
    expect(declaring[0].modelReferences?.(value)).toEqual({ 'repos.1.modelId': 'model-b' });
  });

  it('lists nothing for the default value', () => {
    const { defaultValue, modelReferences } = settingsMap.sreAgentConfig;
    expect(modelReferences?.(defaultValue)).toEqual({});
  });

  it('is carried by a contributed definition', () => {
    const definition = {
      ...makeContributedBooleanSetting({
        key: 'ExtensionPinnedModel',
        name: 'Extension pinned model',
        description: 'x',
        defaultValue: false,
      }),
      modelReferences: () => ({ model: 'model-c' }),
    };
    registerContributedSettings([definition]);
    expect(resolveSettingDefinition('ExtensionPinnedModel')?.modelReferences?.(true)).toEqual({ model: 'model-c' });
  });
});

describe('abuseControl', () => {
  // Pinned, not derived: a setting joining or leaving the Abuse controls view has to be a deliberate edit here.
  const pinned = {
    signup: [
      'allowOpenRegistration',
      'autoConfirmDisposableAggregateHolds',
      'blockDisposableEmails',
      'blockedEmailDomains',
      'enableDomainIntelligence',
      'holdSignupsFromDomainsYoungerThanDays',
      'maxSignupsPerAsnPerHour',
      'maxSignupsPerIpPerDay',
      'refuseTorSignups',
      'signupAnomaly',
      'signupBotChecksEnabled',
      'signupBurstAutoHold',
      'signupBurstThreshold',
      'signupBurstWindowHours',
      'signupDomainHoldAssessmentConfig',
      'signupDomainHoldAssessmentEnabled',
      'signupDomainHoldsSettledVisibleDays',
      'signupGrantRiskPolicy',
      'signupGrantSignupPoolDaily',
      'signupGrantTricklePoolDaily',
      'signupGrantUnprotectedMaxCredits',
      'signupMinSubmitMs',
      'signupNetworkAlertMaxPerAsn',
      'signupNetworkAlertMaxPerHostingAsn',
      'signupNetworkAlertMaxPerIp',
      'signupNetworkAlertMinUncorroboratedPerIp',
      'signupNetworkAlertWindowMinutes',
      'signupNetworkAlertsEnabled',
      'signupRiskAutoApproval',
      'signupRiskScoring',
      'turnstileEnabled',
      'turnstileFailClosed',
      'turnstileSiteKey',
    ],
    spend: [
      'cheapLaneDailySpendCapCredits',
      'cheapLaneEnabled',
      'cheapLaneMaxOutputUsdPer1M',
      'cheapLaneMaxPromptTokens',
      'cheapLaneOutOfCreditsDailyBudgetUsd',
      'cheapLaneRequestsPerMinute',
      'cheapLaneWebOnly',
      'freeTierDailySpendCapCredits',
      'freeTierDailySystemCostCapUsd',
      'freeTierDay1SpendCapCredits',
      'freeTierDays2To7SpendCapCredits',
      'modelTrialDailyBudgetUsd',
      'modelTrialModelId',
      'modelTrialTriesPerAccount',
      'newAccountDailySpendCapCredits',
      'newAccountHourlySpendCapCredits',
      'newAccountSpendCapDays',
      'paidCompletionOverdraftCredits',
      'providerSpendAnthropicUsdPerHour',
      'providerSpendOpenaiUsdPerHour',
      'spendMonitorAccountCeilingCredits',
      'spendMonitorAccountSpikeFloorCredits',
      'spendMonitorAccountSpikeRatio',
      'spendMonitorAutoPauseMode',
      'spendMonitorAutoPausePaidMinCredits',
      'spendMonitorAutoPauseStandardMinCredits',
      'spendMonitorAutoPauseTrustedMinCredits',
      'spendMonitorEnabled',
      'spendMonitorMarginCostFloorUsd',
      'spendMonitorMarginEnabled',
      'spendMonitorMarginMinRatio',
      'spendMonitorMarginWindowHours',
      'spendMonitorPaidAccountCeilingCredits',
      'spendMonitorPaidAccountMinAgeDays',
      'spendMonitorPaidAccountSpikeFloorCredits',
      'spendMonitorPlatformCostFloorUsd',
      'spendMonitorPlatformCriticalRatio',
      'spendMonitorPlatformSpikeFloorCredits',
      'spendMonitorPlatformSpikeRatio',
      'spendMonitorSlackEnabled',
      'spendMonitorTrustedAccountCeilingCredits',
      'spendMonitorTrustedAccountIds',
      'spendMonitorTrustedAccountSpikeFloorCredits',
      'spendMonitorTrustedEmailDomains',
      'unchargedTurnEstablishedSharedDailyCredits',
      'unchargedTurnFreeDailyCredits',
      'unchargedTurnNewAccountDailyCredits',
      'unchargedTurnNewAccountsSharedDailyCredits',
      'unchargedTurnPaidDailyCredits',
      'youngAccountSpendPageUsdPerHour',
      'youngAccountSpendWarnUsdPerHour',
    ],
    payments: [
      'paymentRiskAlertsEnabled',
      'paymentRiskAutoRefundEnabled',
      'paymentRiskAutoRefundMinUnspentPercent',
      'paymentRiskCardWindowMinutes',
      'paymentRiskCheckoutBlockedWindowMinutes',
      'paymentRiskCheckoutMaxBlockedAttempts',
      'paymentRiskFlagHostingNetwork',
      'paymentRiskLinkedAccountActions',
      'paymentRiskMaxAccountsPerCard',
      'paymentRiskMaxCardsPerWindow',
      'paymentRiskYoungAccountMinutes',
      'requireThreeDSecureOnFirstPurchase',
      'threeDSecureNewAccountDays',
    ],
    traffic: [
      'abuseAssessmentEnabled',
      'apiKeyAccountAgeTrustsKeys',
      'apiKeyMinAccountAgeDays',
      'apiKeyTrustGateEnabled',
      'apiKeyUntrustedMaxConcurrent',
      'apiKeyUntrustedRateLimitPerMin',
      'apiKeyUntrustedRequestsPerDay',
      'apiKeyUntrustedTokensPerMin',
      'apiRateLimitBasicPerMin',
      'apiRateLimitCreditsPerMin',
      'apiRateLimitDefaultWriteMode',
      'apiRateLimitDefaultWritePerMin',
      'apiRateLimitFreePerMin',
      'apiRateLimitProPerMin',
      'autoContainmentConfig',
      'maxActiveKeysUntrusted',
      'oauthAbuseAttemptThreshold',
      'oauthAbuseAutoBlockEnabled',
      'oauthAbuseBlockEscalationMinutes',
      'oauthAbuseLookbackHours',
      'oauthAbuseWindowMinutes',
      'oauthRateLimitPerIp',
      'oauthRateLimitWindowMinutes',
      'otcLimitFormTokenPerIp',
      'otcLimitRegisterPerDomainDaily',
      'otcLimitRegisterPerDomainHourly',
      'otcLimitSendGlobalHourly',
      'otcLimitSendPerEmail',
      'otcLimitSendPerEmailDaily',
      'otcLimitSendPerEmailPerIp',
      'otcLimitSendPerEmailPerIpDaily',
      'otcLimitSendPerIpDaily',
      'otcLimitSendPerIpDistinctEmails',
      'otcLimitSendPerIpTotal',
      'otcLimitVerifyPerEmailPerIp',
      'otcLimitVerifyPerIp',
      'subscriberLimitPerIp',
      'subscriberLimitPerIpDaily',
      'subscriberLimitSlackAlertsPerHour',
    ],
  } as const;

  it.each(ABUSE_CONTROL_GROUPS)('tags exactly the %s settings', group => {
    expect(abuseControlSettingKeys(group).sort()).toEqual([...pinned[group]]);
  });

  it('lists every tagged key once across the groups', () => {
    const all = abuseControlSettingKeys();
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(Object.values(pinned).flat().length);
  });

  // The abuse controls view hides a child while its parent is off, so an untagged parent
  // leaves the child unreachable from that view.
  it('tags the parent of every tagged child', () => {
    const untaggedParents = abuseControlSettingKeys()
      .map(key => settingsMap[key as keyof typeof settingsMap]?.dependsOn)
      .filter((parent): parent is string => !!parent)
      .filter(parent => !settingsMap[parent as keyof typeof settingsMap]?.abuseControl);
    expect(untaggedParents).toEqual([]);
  });

  it('is carried by a contributed definition', () => {
    registerContributedSettings([
      makeContributedBooleanSetting({
        key: 'ExtensionAbuseLever',
        name: 'Extension abuse lever',
        description: 'x',
        defaultValue: false,
        abuseControl: 'traffic',
      }),
    ]);
    expect(resolveSettingDefinition('ExtensionAbuseLever')?.abuseControl).toBe('traffic');
    expect(abuseControlSettingKeys('traffic')).toContain('ExtensionAbuseLever');
  });
});

describe('cheap lane rollout', () => {
  it('defaults the master flag off and the free-account daily ceiling to 2,000 credits', () => {
    expect(settingsMap.cheapLaneEnabled.defaultValue).toBe(false);
    expect(settingsMap.cheapLaneDailySpendCapCredits.defaultValue).toBe(2_000);
  });

  it('pays for nothing after credits run out until an admin sets a budget', () => {
    expect(settingsMap.cheapLaneOutOfCreditsDailyBudgetUsd.defaultValue).toBe(0);
  });
});
