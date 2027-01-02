/**
 * Test-only harness shared by the video, music and scene route integration tests in pages/api/v1/__tests__. It imports vitest, so
 * app code must never import it. vi.mock calls cannot live here (vitest hoists them per test file): each test
 * file keeps its own vi.mock lines and points every factory at the builders below.
 */
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';
import { vi } from 'vitest';
import { CreditHolderType, type IGenerationJobDocument } from '@bike4mind/common';

type ImportOriginal = <T>() => Promise<T>;
type ModuleExports = Record<string, unknown>;

/** Every organization the route tests put a caller in. */
const memberOrgIds = ['c'.repeat(24), 'd'.repeat(24), 'billing-org'];

export const h = {
  validate: vi.fn(),
  userFindById: vi.fn(),
  rateLimit: vi.fn(),
  createVideoJob: vi.fn(),
  createMusicJob: vi.fn(),
  createSceneCompositionJob: vi.fn(),
  listByRequester: vi.fn(),
  findById: vi.fn(),
  requestCancel: vi.fn(),
  sign: vi.fn(),
  listUsableVideoModels: vi.fn(),
  listUsableImageModels: vi.fn(),
  getCallerModelList: vi.fn(),
  listUsableMusicModels: vi.fn(),
  hasUsableKey: vi.fn(),
  providersGet: vi.fn(),
  resolveBillingOrgId: vi.fn(),
  orgFindAccessibleById: vi.fn(),
  orgFindById: vi.fn(),
};

export const VALID_KEY = 'sk-test-valid-key';
export const JOB_ID = '6'.repeat(24); // a valid ObjectId string without a pasted-id literal (check-no-account-ids)

const RATE_LIMIT_HEADERS = {
  'X-RateLimit-Limit-Minute': '60',
  'X-RateLimit-Remaining-Minute': '59',
  'X-RateLimit-Reset-Minute': '0',
  'X-RateLimit-Limit-Day': '1000',
  'X-RateLimit-Remaining-Day': '999',
  'X-RateLimit-Reset-Day': '0',
};
const JWT_USER = { id: 'jwt-user', _id: 'jwt-user', organizationId: null, isBanned: false, disputePending: false };

// vi.mock factories (one per mocked module), called from each test file's own vi.mock lines.
export const apiKeyRateLimitCheckMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  checkApiKeyRateLimit: (...a: unknown[]) => h.rateLimit(...a),
});

// perUserRateLimit would otherwise count in Mongo (cacheRepository), which these tests do not connect to.
export const rateLimitMiddlewareMock = () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
});

export const userRateTierMock = () => ({ resolveUserRateLimitPerMin: () => 60 });

export const orgAccessMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  resolveBillingOrgId: (...a: unknown[]) => h.resolveBillingOrgId(...a),
});

export const validateApiKeyMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  validateUserApiKey: (...a: unknown[]) => h.validate(...a),
});

export const videoJobsServiceMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  createVideoJob: (...a: unknown[]) => h.createVideoJob(...a),
});

export const musicJobsServiceMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  createMusicJob: (...a: unknown[]) => h.createMusicJob(...a),
});

export const sceneJobsServiceMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  createSceneCompositionJob: (...a: unknown[]) => h.createSceneCompositionJob(...a),
});

const generationJobRepository = {
  listByRequester: (...a: unknown[]) => h.listByRequester(...a),
  findById: (...a: unknown[]) => h.findById(...a),
};

export const databaseMock = async (orig: ImportOriginal) => {
  const actual = await orig<ModuleExports>();
  const RealUser = actual.User as Record<string, unknown>;
  const realOrgs = actual.organizationRepository as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => h.userFindById(...a) }),
    // The membership gate the real resolveBillingOrgId reaches for a non-admin caller, and the key-org lookup
    // resolveMediaBillingOrgId makes for an org-billed API key.
    organizationRepository: Object.assign(Object.create(realOrgs), {
      findById: (...a: unknown[]) => h.orgFindById(...a),
      findMembershipOrgIds: async () => memberOrgIds,
      shareable: { findAccessibleById: (...a: unknown[]) => h.orgFindAccessibleById(...a) },
    }),
    generationJobRepository,
  };
};

// The single-job lookup imports the repository from its model file, past the databaseMock above.
export const generationJobModelMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  generationJobRepository,
});

// The org gate and billing-org resolvers import the repository from its model file, past the databaseMock above.
export const organizationModelMock = async (orig: ImportOriginal) => {
  const actual = await orig<ModuleExports>();
  const realOrgs = actual.organizationRepository as Record<string, unknown>;
  return {
    ...actual,
    organizationRepository: Object.assign(Object.create(realOrgs), {
      findById: (...a: unknown[]) => h.orgFindById(...a),
      findMembershipOrgIds: async () => memberOrgIds,
      shareable: { findAccessibleById: (...a: unknown[]) => h.orgFindAccessibleById(...a) },
    }),
  };
};

// baseApi's middleware imports connectDB and User per module, past the databaseMock above.
export const connectMock = () => ({ connectDB: vi.fn().mockResolvedValue(undefined) });

export const userModelMock = async (orig: ImportOriginal) => {
  const actual = await orig<ModuleExports>();
  return {
    ...actual,
    User: Object.assign(Object.create(actual.User as object), { findById: (...a: unknown[]) => h.userFindById(...a) }),
  };
};

export const wiringMock = () => ({
  getCreateVideoJobDeps: () => ({ providers: { get: (...a: unknown[]) => h.providersGet(...a) } }),
  getVideoJobDeps: () => ({}),
  getImageJobDeps: () => ({}),
  getCreateMusicJobDeps: () => ({}),
  getMusicJobDeps: () => ({}),
  getCreateSceneCompositionJobDeps: () => ({}),
  getGenerationJobEngine: () => ({ requestCancel: (...a: unknown[]) => h.requestCancel(...a) }),
});

export const signOutputUrlMock = () => ({ signOutputUrl: (...a: unknown[]) => h.sign(...a) });

export const listUsableVideoModelsMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  listUsableVideoModels: (...a: unknown[]) => h.listUsableVideoModels(...a),
  hasUsableKey: (...a: unknown[]) => h.hasUsableKey(...a),
});

export const listUsableImageModelsMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  listUsableImageModels: (...a: unknown[]) => h.listUsableImageModels(...a),
});

export const listUsableMusicModelsMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  listUsableMusicModels: (...a: unknown[]) => h.listUsableMusicModels(...a),
});

export const authMock = async (orig: ImportOriginal) => ({
  ...(await orig<ModuleExports>()),
  // any: node-mocks-http req/res aren't structurally the Express types this seam is typed for.
  auth: (req: any, _res: any, next: any) => {
    if (!req.user) req.user = JWT_USER;
    next();
  },
});

export const fire = ({
  method = 'GET',
  url,
  apiKey = VALID_KEY as string | null,
  body,
  query,
  headers = {},
}: {
  method?: 'GET' | 'POST';
  url: string;
  apiKey?: string | null;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
  headers?: Record<string, string>;
}) => {
  const { req, res } = createMocks(
    { method, url, body, query, headers: { ...(apiKey ? { 'x-api-key': apiKey } : {}), ...headers } },
    { eventEmitter: EventEmitter }
  );
  // any: node-mocks-http mocks aren't structurally the Express Request/Response types.
  return { req: req as any, res: res as any };
};

export const validateWithScopes = (
  scopes: string[],
  userId = 'user-1',
  billing: { billingOwnerType?: CreditHolderType; organizationId?: string } = {}
) =>
  h.validate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId,
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    ...billing,
  });

export const asUser = (id: string, organizationId: string | null = null) =>
  h.userFindById.mockResolvedValue({ id, _id: id, organizationId, isBanned: false, disputePending: false });

export const videoJob = (overrides: Partial<IGenerationJobDocument> = {}): IGenerationJobDocument =>
  ({
    id: JOB_ID,
    kind: 'video',
    ownerType: CreditHolderType.User,
    ownerId: 'user-1',
    requestedBy: 'user-1',
    source: 'api',
    state: 'pending',
    payload: {
      request: {
        model: 'gemini-omni-1.1-flash',
        mode: 'text_to_video',
        prompt: 'a lighthouse',
        durationSeconds: 6,
        aspectRatio: '16:9',
        resolution: '720p',
      },
      providerId: 'gemini-omni',
    },
    pollCount: 0,
    attempts: 0,
    cancelRequested: false,
    deadlineAt: new Date('2026-10-06T00:20:00Z'),
    creditHold: null,
    createdAt: new Date('2026-10-06T00:00:00Z'),
    updatedAt: new Date('2026-10-06T00:00:00Z'),
    ...overrides,
  }) as IGenerationJobDocument;

export const musicJob = (overrides: Partial<IGenerationJobDocument> = {}): IGenerationJobDocument =>
  ({
    id: JOB_ID,
    kind: 'music',
    ownerType: CreditHolderType.User,
    ownerId: 'user-1',
    requestedBy: 'user-1',
    source: 'api',
    state: 'pending',
    payload: {
      request: { model: 'test-music', prompt: 'a calm piano piece', instrumental: false, durationSeconds: 5 },
      providerId: 'test',
    },
    pollCount: 0,
    attempts: 0,
    cancelRequested: false,
    deadlineAt: new Date('2026-10-06T00:20:00Z'),
    creditHold: null,
    createdAt: new Date('2026-10-06T00:00:00Z'),
    updatedAt: new Date('2026-10-06T00:00:00Z'),
    ...overrides,
  }) as IGenerationJobDocument;

export const sceneJob = (overrides: Partial<IGenerationJobDocument> = {}): IGenerationJobDocument =>
  ({
    id: JOB_ID,
    kind: 'compose',
    ownerType: CreditHolderType.User,
    ownerId: 'user-1',
    requestedBy: 'user-1',
    source: 'api',
    state: 'pending',
    payload: {
      request: {
        videoFileId: 'a'.repeat(24),
        audioFileId: 'b'.repeat(24),
        audio: { fit: 'trim', fadeInSeconds: 0, fadeOutSeconds: 1.5 },
      },
    },
    pollCount: 0,
    attempts: 0,
    cancelRequested: false,
    deadlineAt: new Date('2026-10-06T00:20:00Z'),
    creditHold: null,
    createdAt: new Date('2026-10-06T00:00:00Z'),
    updatedAt: new Date('2026-10-06T00:00:00Z'),
    ...overrides,
  }) as IGenerationJobDocument;

export const resetHarness = () => {
  vi.clearAllMocks();
  asUser('user-1');
  h.rateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
  // Default: the caller's own org pointer, as for a member in good standing.
  h.resolveBillingOrgId.mockImplementation(async (req: { user?: { organizationId?: unknown } }) =>
    req.user?.organizationId ? String(req.user.organizationId) : null
  );
  h.orgFindById.mockImplementation(async (id: string) => ({ id, userId: 'owner', users: [{ userId: 'user-1' }] }));
  h.providersGet.mockReturnValue({ id: 'gemini-omni' });
  h.hasUsableKey.mockResolvedValue(true);
  h.sign.mockImplementation(async (output: { s3Key: string }) => ({
    availability: 'ready',
    url: `https://signed.example/${output.s3Key}`,
  }));
};
