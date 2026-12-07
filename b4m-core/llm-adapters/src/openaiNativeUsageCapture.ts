import {
  bindOpenAiAttemptRates,
  freezeOpenAiCacheCapability,
  freezeOpenAiRateContext,
  mergeOpenAiNativeUsageObservations,
  OPENAI_NATIVE_USAGE_ATTEMPT_CAP,
  type IOpenAiNativeUsageAttempt,
  type IOpenAiNativeUsageObservations,
  type OpenAiCacheCapability,
  type OpenAiCacheCapabilityInput,
  type OpenAiFrozenRateContext,
  type OpenAiFrozenRateContextInput,
} from '@bike4mind/common';
import { decodeOpenAiUsageObservation } from './openaiUsageObservation';

export interface OpenAiNativeCaptureContext {
  capability?: OpenAiCacheCapabilityInput;
  rates?: OpenAiFrozenRateContextInput;
}

const absent = { provenance: 'not_reported' } as const;
const identity = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null &&
  typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    ? (value as Record<string, unknown>)
    : undefined;
const own = (value: Record<string, unknown> | undefined, key: string): unknown =>
  value && Object.hasOwn(value, key) ? value[key] : undefined;

function counter(value: unknown): IOpenAiNativeUsageAttempt['inclusiveInput'] {
  if (value === undefined) return absent;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? { provenance: 'reported', value }
    : { provenance: 'invalid' };
}

export class OpenAiNativeUsageCapture {
  private capability?: OpenAiCacheCapability;
  private rates?: OpenAiFrozenRateContext;
  private invalidContext = false;
  private receipt: IOpenAiNativeUsageObservations = {
    version: 1,
    coverage: 'app_visible_attempts',
    truncated: false,
    invalidCapture: false,
    attempts: [],
  };
  private revision = 0;
  private publishedRevision = 0;
  private cachedRevision = -1;
  private cachedSnapshot?: IOpenAiNativeUsageObservations;

  constructor(context?: OpenAiNativeCaptureContext) {
    try {
      if (context?.capability) this.capability = freezeOpenAiCacheCapability(context.capability);
      if (context?.rates) this.rates = freezeOpenAiRateContext(context.rates);
      if (this.capability?.api !== 'responses') this.capability = undefined;
    } catch {
      this.invalidContext = true;
      this.capability = undefined;
      this.rates = undefined;
    }
  }

  begin(attemptId: string, baseURL: string | undefined, requestedModel: string): string | undefined {
    if (this.receipt.attempts.length >= OPENAI_NATIVE_USAGE_ATTEMPT_CAP) {
      this.receipt = { ...this.receipt, truncated: true };
      this.revision++;
      return undefined;
    }
    const native = typeof baseURL === 'string' && baseURL.replace(/\/$/, '') === 'https://api.openai.com/v1';
    const attempt: IOpenAiNativeUsageAttempt = {
      attemptId,
      api: 'responses',
      endpoint: native ? 'native_openai' : 'unsupported',
      ...(identity(requestedModel) ? { requestedModel } : {}),
      capturedAt: new Date().toISOString(),
      terminalStatus: 'pending',
      contractStatus: this.invalidContext ? 'invalid_context' : native && this.capability ? 'admitted' : 'unsupported',
      ...(native && this.capability ? { contractId: this.capability.contractId } : {}),
      inclusiveInput: absent,
      output: absent,
      cachedReads: absent,
      cacheWrites: absent,
      writes30m: absent,
      writes12h: absent,
      partitionStatus: 'unknown',
      issues: [],
      rateBinding: { status: 'unresolved', reason: 'missing_usage' },
    };
    this.receipt = { ...this.receipt, attempts: [...this.receipt.attempts, attempt] };
    this.revision++;
    return attemptId;
  }

  terminal(attemptId: string | undefined, envelope: unknown, terminalStatus: 'completed' | 'incomplete' | 'failed') {
    try {
      this.parseTerminal(attemptId, envelope, terminalStatus);
    } catch {
      this.receipt = { ...this.receipt, invalidCapture: true };
      this.revision++;
    }
  }

  private parseTerminal(
    attemptId: string | undefined,
    envelope: unknown,
    terminalStatus: 'completed' | 'incomplete' | 'failed'
  ) {
    if (!attemptId) return;
    const previous = this.receipt.attempts.find(attempt => attempt.attemptId === attemptId);
    if (!previous) return;
    const body = record(envelope);
    const usage = record(own(body, 'usage'));
    const details = record(own(usage, 'input_tokens_details'));
    const retention = record(own(details, 'cache_write_tokens_details'));
    const native = previous.endpoint === 'native_openai';
    const admitted = native && this.capability !== undefined;
    const issues: string[] = [];
    if (!body) issues.push('invalid_envelope');
    else if (!usage) issues.push('missing_or_invalid_usage');
    if (own(usage, 'input_tokens_details') !== undefined && !details) issues.push('invalid_details');
    if (own(details, 'cache_write_tokens_details') !== undefined && !retention) issues.push('invalid_retention');
    const observation = admitted
      ? decodeOpenAiUsageObservation(envelope, {
          attemptId,
          api: 'responses',
          terminal: true,
          capability: this.capability,
        })
      : undefined;
    const returnedModel = own(body, 'model');
    const actualServiceTier = own(body, 'service_tier');
    if (returnedModel !== undefined && !identity(returnedModel)) issues.push('invalid_model');
    if (actualServiceTier !== undefined && !identity(actualServiceTier)) issues.push('invalid_service_tier');
    const result: IOpenAiNativeUsageAttempt = {
      ...previous,
      terminalStatus,
      ...(identity(returnedModel) ? { returnedModel } : {}),
      ...(identity(actualServiceTier) ? { actualServiceTier } : {}),
      inclusiveInput: native ? counter(own(usage, 'input_tokens')) : absent,
      output: native ? counter(own(usage, 'output_tokens')) : absent,
      cachedReads: native ? counter(own(details, 'cached_tokens')) : absent,
      cacheWrites: native ? counter(own(details, 'cache_write_tokens')) : absent,
      writes30m: native ? counter(own(retention, 'ttl_30m_tokens')) : absent,
      writes12h: native ? counter(own(retention, 'ttl_12h_tokens')) : absent,
      partitionStatus: observation?.partitionStatus ?? 'unknown',
      issues: [
        ...new Set([...issues, ...(observation?.issues ?? []), ...(!admitted ? ['unsupported_contract'] : [])]),
      ].slice(0, 16),
      rateBinding: { status: 'unresolved', reason: !admitted ? 'unsupported_contract' : 'missing_rate_context' },
    };
    if (
      admitted &&
      this.rates &&
      observation?.envelopeStatus === 'terminal' &&
      observation.partitionStatus === 'complete' &&
      identity(returnedModel) &&
      identity(actualServiceTier) &&
      result.inclusiveInput.value !== undefined &&
      this.rates.wireModel === previous.requestedModel &&
      JSON.stringify(this.rates.capability) === JSON.stringify(this.capability)
    ) {
      const binding = bindOpenAiAttemptRates(this.rates, {
        returnedModel,
        actualServiceTier,
        inclusiveInputTokens: result.inclusiveInput.value,
      });
      if (
        binding.status === 'resolved' &&
        binding.rates.write30m !== undefined &&
        binding.rates.write12h !== undefined
      ) {
        result.rateBinding = {
          status: 'resolved',
          units: 'usd_per_token',
          returnedModel,
          actualServiceTier,
          maxInputTokens: binding.maxInputTokens,
          rates: { ...binding.rates, write30m: binding.rates.write30m, write12h: binding.rates.write12h },
          priceSourceId: this.rates.priceSourceId,
          identityContractId: this.rates.identityContractId,
          capturedAt: this.rates.capturedAt,
          effectiveAt: this.rates.effectiveAt,
        };
      } else if (binding.status === 'unresolved') result.rateBinding = binding;
    } else if (admitted && this.rates)
      result.rateBinding = { status: 'unresolved', reason: 'unresolved_usage_or_identity' };
    if (previous.terminalStatus !== 'pending') {
      if (JSON.stringify(previous) !== JSON.stringify(result)) {
        this.receipt = { ...this.receipt, invalidCapture: true };
        this.revision++;
      }
      return;
    }
    this.receipt = {
      ...this.receipt,
      attempts: this.receipt.attempts.map(attempt => (attempt.attemptId === attemptId ? result : attempt)),
    };
    this.revision++;
  }

  failed(attemptId?: string) {
    let changed = false;
    this.receipt = {
      ...this.receipt,
      attempts: this.receipt.attempts.map(attempt => {
        if ((!attemptId || attempt.attemptId === attemptId) && attempt.terminalStatus === 'pending') {
          changed = true;
          return {
            ...attempt,
            terminalStatus: 'error',
            rateBinding: { status: 'unresolved', reason: 'missing_terminal_usage' },
          };
        }
        return attempt;
      }),
    };
    if (changed) this.revision++;
  }

  snapshot(): IOpenAiNativeUsageObservations | undefined {
    if (this.cachedRevision !== this.revision) {
      this.cachedSnapshot =
        this.receipt.attempts.length || this.receipt.truncated
          ? mergeOpenAiNativeUsageObservations(undefined, this.receipt)
          : undefined;
      this.cachedRevision = this.revision;
    }
    return this.cachedSnapshot;
  }

  unpublished(): boolean {
    return this.revision > this.publishedRevision && this.snapshot() !== undefined;
  }
  published() {
    this.publishedRevision = this.revision;
  }
}
