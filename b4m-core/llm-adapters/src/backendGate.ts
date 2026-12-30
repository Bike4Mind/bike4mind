import { ModelBackend } from '@bike4mind/common';

/**
 * Per-backend credentials as the caller's effective key table resolved them. A
 * missing or null value means "this caller has no key for that backend"; the
 * literal 'expired' sentinel is a key that getLlmByModel rejects loudly. Only direct OpenAI and
 * Anthropic credentials accept trusted symbols; factories reject unrecognized symbols.
 */
export type ApiKeyTable = {
  [key in ModelBackend]?: string | null | (key extends ModelBackend.OpenAI | ModelBackend.Anthropic ? symbol : never);
};

/**
 * What the deployment plus this caller can reach. Catalog rows describe what the
 * DEPLOYMENT's discovery credentials could see and are never a statement about
 * what a given caller may use, so the merge needs the same context the backend
 * fan-out has.
 */
export interface BackendGateContext {
  apiKeys: ApiKeyTable | null;
  /**
   * B4M_SELF_HOST. Opens the IMAGE_GEN_BASE_URL fallback in resolveListingKey and
   * closes the AWS (Transcribe) backend in isBackendUsable.
   */
  isSelfHost: boolean;
  /**
   * Bedrock has credentials: always on hosted (IAM role), on self-host only with
   * BEDROCK_AWS_* set. Required, not optional: a ctx that left it undefined would
   * hide Bedrock on hosted. Compute it with bedrockClientCredentials (@bike4mind/common).
   */
  bedrockReachable: boolean;
}

/**
 * The provider-keyed shape `getEffectiveLLMApiKeys` returns. Declared here rather
 * than imported from @bike4mind/auth because this package cannot depend on auth,
 * and structural typing makes the real return value assignable anyway.
 */
export interface EffectiveLLMKeys {
  openai?: string | null;
  anthropic?: string | null;
  gemini?: string | null;
  bfl?: string | null;
  ollama?: string | null;
  xai?: string | null;
  kimi?: string | null;
  deepseek?: string | null;
  subq?: string | null;
  voyageai?: string | null;
  /** The getEffectiveLLMApiKeys spelling of the local-image base URL. */
  imageGen?: string | null;
}

/**
 * Translate resolved provider keys into the backend-keyed table every
 * getAvailableModels / getLlmByModel caller passes.
 *
 * THIS FUNCTION EXISTS TO BE A RATCHET. `ApiKeyTable` is a Partial, so for years
 * every call site hand-wrote this literal and every new provider was silently
 * absent from whichever ones nobody remembered - the Kimi launch missed five of
 * them at once, and the picker listed no Kimi model at all as a result. The
 * `table` local below is a TOTAL Record<ModelBackend, ...>, so adding a
 * ModelBackend member is a compile error here, once, instead of five silent
 * omissions. Prefer this over a fresh literal in any new caller.
 *
 * A backend that takes no credential (Bedrock, AWS - both AWS-IAM) maps to
 * undefined: absence here means "no key to pass", and `isBackendUsable` decides
 * their availability from `bedrockReachable` / `isSelfHost` instead.
 */
export function buildApiKeyTable(keys: EffectiveLLMKeys): ApiKeyTable {
  const table: Record<ModelBackend, string | null | undefined> = {
    [ModelBackend.OpenAI]: keys.openai || undefined,
    [ModelBackend.Anthropic]: keys.anthropic || undefined,
    [ModelBackend.Gemini]: keys.gemini || undefined,
    [ModelBackend.BFL]: keys.bfl || undefined,
    [ModelBackend.Ollama]: keys.ollama || undefined,
    [ModelBackend.OpenAICompatible]: undefined,
    [ModelBackend.XAI]: keys.xai || undefined,
    [ModelBackend.Kimi]: keys.kimi || undefined,
    [ModelBackend.DeepSeek]: keys.deepseek || undefined,
    [ModelBackend.SubQ]: keys.subq || undefined,
    [ModelBackend.VoyageAI]: keys.voyageai || undefined,
    // `imageGen` has no backend of that name; leaving it un-normalized drops
    // every local image model on the floor.
    [ModelBackend.LocalImage]: keys.imageGen || undefined,
    [ModelBackend.Bedrock]: undefined,
    [ModelBackend.AWS]: undefined,
  };
  return table;
}

/**
 * The key table for a caller that holds one credential and knows which backend it
 * belongs to (the syncModelDescriptions script). Keyed by the stated backend, never
 * by the model id: `deepseek-r1:latest` is an Ollama pull and `moonshot.kimi-*` is
 * Bedrock, so id text cannot say whose key it is. The AWS-IAM backends get an empty
 * table - there is no key to pass.
 */
export function apiKeyTableForBackend(backend: ModelBackend, apiKey: string): ApiKeyTable {
  return isKeyless(LISTING_KIND[backend]) ? {} : { [backend]: apiKey };
}

/**
 * How getAvailableModels constructs each backend's listing. Total over
 * ModelBackend, so a new provider is a compile error here instead of a silent
 * fail-closed omission.
 *
 * - `aws-bedrock` / `aws-hosted`: take no key, but need real AWS credentials at
 *   dispatch. A self-host install's AWS_ACCESS_KEY_ID is the local MinIO credential,
 *   so Bedrock is listed there only with the dedicated BEDROCK_AWS_* credentials
 *   (`bedrockReachable`), and the AWS (Transcribe) backend never is - it reads media
 *   from S3, which self-host keeps in MinIO.
 * - `keyed`: constructed with a credential from resolveListingKey.
 * - `unlisted`: no entry in the getAvailableModels fan-out at all (VoyageAI), so no
 *   caller can list it and a catalog row naming it must fail closed.
 */
type ListingKind = 'aws-bedrock' | 'aws-hosted' | 'keyed' | 'unlisted';

const LISTING_KIND: Readonly<Record<ModelBackend, ListingKind>> = {
  [ModelBackend.Bedrock]: 'aws-bedrock',
  [ModelBackend.AWS]: 'aws-hosted',
  [ModelBackend.OpenAI]: 'keyed',
  [ModelBackend.Anthropic]: 'keyed',
  [ModelBackend.Gemini]: 'keyed',
  [ModelBackend.Ollama]: 'keyed',
  [ModelBackend.OpenAICompatible]: 'unlisted',
  [ModelBackend.BFL]: 'keyed',
  [ModelBackend.XAI]: 'keyed',
  [ModelBackend.Kimi]: 'keyed',
  [ModelBackend.DeepSeek]: 'keyed',
  [ModelBackend.SubQ]: 'keyed',
  [ModelBackend.LocalImage]: 'keyed',
  [ModelBackend.VoyageAI]: 'unlisted',
};

const isKeyless = (kind: ListingKind) => kind === 'aws-bedrock' || kind === 'aws-hosted';

/** Catalog rows carry a plain string backend, which may name no enum member. */
const listingKindOf = (backend: string) =>
  Object.hasOwn(LISTING_KIND, backend) ? LISTING_KIND[backend as ModelBackend] : 'unlisted';

/**
 * The credential getAvailableModels constructs the listing backend for `backend`
 * with, or null when this context cannot construct one. The one special case
 * lives here rather than at the construction site so the seeded tier and the
 * catalog tier cannot disagree about who is reachable: local-image falls back to
 * IMAGE_GEN_BASE_URL only under self-host, so a hosted deploy that happens to set
 * the var never enumerates free local models.
 *
 * BFL used to resolve unconditionally through a 'demo-key' literal, which listed
 * the Flux models on a deployment holding no BFL credential. They then survived
 * the client's accessibility check (which reads this catalog) and could be picked
 * as the default image model, so the first generation died on a provider 403. The
 * invariant SELF_HOST.md states - only providers with a key appear in the picker -
 * is what a keyless BFL has to honor too.
 */
export function resolveListingKey<Backend extends ModelBackend>(
  backend: Backend,
  ctx: BackendGateContext
): NonNullable<ApiKeyTable[Backend]> | null;
export function resolveListingKey(backend: ModelBackend, ctx: BackendGateContext): string | symbol | null {
  if (backend === ModelBackend.LocalImage) {
    const envUrl = ctx.isSelfHost ? process.env.IMAGE_GEN_BASE_URL : undefined;
    return ctx.apiKeys?.[ModelBackend.LocalImage] || envUrl || null;
  }
  const key = ctx.apiKeys?.[backend];
  if (backend === ModelBackend.SubQ && key === 'expired') return null;
  return key || null;
}

/**
 * Can this context list models for `backend`? The single predicate both tiers of
 * getAvailableModels answer with - the seeded fan-out through resolveListingKey,
 * the catalog tier directly - so a catalog-only record can never be emitted to a
 * caller whose key table would not have produced its backend. Backends this
 * build cannot list fail closed.
 */
export function isBackendUsable(backend: string, ctx: BackendGateContext): boolean {
  const kind = listingKindOf(backend);
  if (kind === 'aws-bedrock') return ctx.bedrockReachable;
  if (kind === 'aws-hosted') return !ctx.isSelfHost;
  if (kind === 'unlisted') return false;
  return resolveListingKey(backend as ModelBackend, ctx) !== null;
}
