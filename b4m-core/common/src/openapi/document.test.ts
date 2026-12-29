import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { buildOpenApiDocument, toPythonLiteral } from './document';
import { registerContracts } from './operations';
import { assertUniqueOperations } from './assertUniqueOperations';
import { assertContractConventions } from '../api-contract/assertContractConventions';
import {
  API_KEY_RATE_LIMIT_DEFAULTS,
  ApiKeyScope,
  PUBLIC_DOC_API_KEY_SCOPES,
  UNDOCUMENTED_API_KEY_SCOPES,
} from '../types/entities/UserApiKeyTypes';
import { CONTRACTS, chatContract, getMeContract, synthesizeSpeechContract } from '../api-contract';
import { QUEST_OUTCOME_ERROR_CODES } from '../types/entities/SessionTypes';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- spec doc is loosely typed for traversal
const doc = buildOpenApiDocument('9.9.9') as any;
const completions = doc.paths['/api/ai/v1/completions'].post;
const tools = doc.paths['/api/ai/v1/tools'].post;
const chat = doc.paths['/api/chat'].post;
const me = doc.paths['/api/v1/me'].get;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function findUnreferencedSchemas(paths: unknown, schemas: Readonly<Record<string, unknown>>): string[] {
  const referenced = new Set<string>();
  const prefix = '#/components/schemas/';
  const collectReferences = (value: unknown, owner?: string): void => {
    if (typeof value !== 'object' || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) collectReferences(item, owner);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === '$ref' && typeof child === 'string' && child.startsWith(prefix)) {
        const target = child.slice(prefix.length).split('/')[0].replace(/~1/g, '/').replace(/~0/g, '~');
        if (target !== owner) referenced.add(target);
      }
      collectReferences(child, owner);
    }
  };
  collectReferences(paths);
  for (const [name, schema] of Object.entries(schemas)) collectReferences(schema, name);
  return Object.keys(schemas).filter(name => !referenced.has(name));
}

describe('buildOpenApiDocument', () => {
  it('emits an OpenAPI 3.1 document with the API version', () => {
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info.version).toBe('9.9.9');
    expect(doc.info.title).toBe('Bike4Mind API');
  });

  it('populates info completeness: contact, license, servers, tags', () => {
    expect(doc.info.contact).toBeDefined();
    expect(doc.info.license?.name).toBeTruthy();
    expect(doc.servers.map((s: { description: string }) => s.description)).toEqual([
      'Production',
      'Staging',
      'Local dev',
    ]);
    expect(doc.tags.map((t: { name: string }) => t.name)).toContain('AI');
  });

  it('declares both /v1 operations with stable camelCase operationIds + summary + description', () => {
    for (const op of [completions, tools]) {
      expect(op.summary).toBeTruthy();
      expect(op.description).toBeTruthy();
    }
    expect(completions.operationId).toBe('createCompletion');
    expect(tools.operationId).toBe('executeTool');
  });

  it('publishes the sync music route as deprecated, pointing at the job resource', () => {
    const music = doc.paths['/api/ai/music'].post;
    expect(music.deprecated).toBe(true);
    expect(music.description).toMatch(
      /^\*\*Deprecated, sunset \d{4}-\d{2}-\d{2}\.\*\* Use `\/api\/v1\/music-generations`/
    );
    expect(music.responses['200'].headers).toHaveProperty('Sunset');
    expect(doc.paths['/api/v1/music-generations'].post.deprecated).toBeUndefined();
  });

  it('declares the security schemes and requires the right one per operation', () => {
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual(['apiKeyAuth', 'bearerAuth', 'jwtAuth']);
    // Completions accepts an API key (either header) OR a JWT.
    expect(completions.security).toEqual([{ bearerAuth: [] }, { apiKeyAuth: [] }]);
    // Tools is JWT-only - its handler rejects b4m_live_ keys, so no apiKeyAuth here.
    expect(tools.security).toEqual([{ jwtAuth: [] }]);
    expect(JSON.stringify(tools.security)).not.toContain('apiKeyAuth');
  });

  it('models the completions response as an SSE stream referencing the stream-event component', () => {
    const ok = completions.responses['200'];
    expect(Object.keys(ok.content)).toEqual(['text/event-stream']);
    expect(ok.content['text/event-stream'].schema).toEqual(ref('createCompletionResponse200'));
  });

  it('wires request bodies and responses via $ref (no inline duplication)', () => {
    expect(completions.requestBody.content['application/json'].schema).toEqual(ref('createCompletionRequest'));
    expect(tools.requestBody.content['application/json'].schema).toEqual(ref('executeToolRequest'));
    // 4xx references the shared error envelope; tools 500 returns the full result body.
    expect(completions.responses['400'].content['application/json'].schema).toEqual(ref('createCompletionResponse400'));
    expect(tools.responses['400'].content['application/json'].schema).toEqual(ref('ErrorResponse'));
    expect(tools.responses['200'].content['application/json'].schema).toEqual(ref('executeToolResponse200'));
    expect(tools.responses['500'].content['application/json'].schema).toEqual(ref('executeToolResponse500'));
  });

  it('publishes the completions message minimum from the shared request schema', () => {
    const requestSchema = doc.components.schemas.createCompletionRequest;
    expect(requestSchema.properties.messages.minItems).toBe(1);
  });

  it('provides request AND response examples for both operations', () => {
    expect(doc.components.schemas.createCompletionRequest.example).toBeDefined();
    expect(doc.components.schemas.createCompletionResponse200.example).toBeDefined();
    expect(doc.components.schemas.executeToolRequest.example).toBeDefined();
    expect(doc.components.schemas.executeToolResponse200.example).toBeDefined();
  });

  it('attaches x-required-scopes ONLY where scopes are enforced, x-codeSamples on both', () => {
    // createCompletion enforces scopes (verifyApiKey); executeTool does not (JWT-only).
    expect(completions['x-required-scopes']).toContain(ApiKeyScope.AI_CHAT);
    expect(tools['x-required-scopes']).toBeUndefined();
    for (const op of [completions, tools]) {
      expect(op['x-codeSamples'].map((s: { lang: string }) => s.lang)).toEqual(['curl', 'JavaScript', 'Python']);
    }
  });

  it('derives x-required-scopes AND x-codeSamples for a CONTRACT-based op from the contract itself', () => {
    // Guards against spec-only drift: the contract-derived operation must publish
    // exactly the contract's scopes + code samples. This catches a published-vs-
    // enforced mismatch that runtime tests can't (e.g. dropping the CONTRACTS spread
    // in document.ts strips x-required-scopes while every runtime test still passes).
    expect(chat.operationId).toBe(chatContract.operationId);
    expect(chat['x-required-scopes']).toEqual([...(chatContract.scopes ?? [])]);
    expect(chat['x-required-scopes'].length).toBeGreaterThan(0);
    expect(chat['x-codeSamples'].map((s: { lang: string }) => s.lang)).toEqual(['curl', 'JavaScript', 'Python']);
  });

  it('documents tools 401/429 and JWT-only code samples (matches the JWT-only handler)', () => {
    expect(tools.responses['401'].content['application/json'].schema).toEqual(ref('ErrorResponse'));
    expect(tools.responses['429'].content['application/json'].schema).toEqual(ref('ErrorResponse'));
    // Tools code samples must show a JWT bearer, never a b4m_live_ API key.
    const toolsCurl = tools['x-codeSamples'].find((s: { lang: string }) => s.lang === 'curl').source as string;
    expect(toolsCurl).toContain('Bearer <access_token>');
    expect(toolsCurl).not.toContain('b4m_live_');
  });

  it('auto-injects 401 (and 403 for scoped ops) on authenticated endpoints, streaming included', () => {
    // Guards the central auth-response injection in registerContract. getMeContract
    // is scoped and declares neither 401 nor 403 itself, so both come purely from the
    // injection; dropping it silently narrows the published spec and generated SDKs
    // stop modelling the missing-credential / under-scoped-key paths.
    expect(getMeContract.scopes?.length).toBeGreaterThan(0);
    expect(getMeContract.responses).not.toHaveProperty('401');
    expect(getMeContract.responses).not.toHaveProperty('403');
    expect(me.responses['401'].content['application/json'].schema).toEqual(ref('ErrorResponse'));
    // The scope 403 extends the envelope with the route's required scopes (apiKeyAuth.ts).
    expect(me.responses['403'].content['application/json'].schema).toEqual(ref('ScopeForbiddenResponse'));
    // Chat and completions declare their own 403 (it also carries spend_frozen), which
    // replaces the injected one; their 401 is still injected. Completions
    // authenticates before it opens its stream, so the streaming op gets it too.
    expect(chat.responses['401'].content['application/json'].schema).toEqual(ref('ErrorResponse'));
    expect(completions.responses['401'].content['application/json'].schema).toEqual(ref('ErrorResponse'));
  });

  it('publishes the organization policy and spend freeze refusals on the chat and completions 403s', () => {
    const errorCodes = (op: string) => doc.components.schemas[op].properties.errorCode.enum;
    expect(chat.responses['403'].content['application/json'].schema).toEqual(ref('sendChatMessageResponse403'));
    expect(errorCodes('sendChatMessageResponse403')).toEqual(
      expect.arrayContaining(['account_suspended', 'org_model_not_allowed', 'org_tool_not_allowed', 'spend_frozen'])
    );
    expect(completions.responses['403'].content['application/json'].schema).toEqual(ref('createCompletionResponse403'));
    expect(errorCodes('createCompletionResponse403')).toEqual(
      expect.arrayContaining(['account_suspended', 'org_model_not_allowed', 'spend_frozen'])
    );
  });

  it('documents every pre-stream completions failure as a JSON error with a real status', () => {
    const json = (status: string) => completions.responses[status].content['application/json'].schema;
    expect(json('400')).toEqual(ref('createCompletionResponse400'));
    expect(doc.components.schemas.createCompletionResponse400.properties.errorCode.enum).toEqual([
      'invalid_request',
      'unknown_model',
      'assistant_prefill_unsupported',
      'tool_search_unsupported',
      'all_tools_deferred',
      'deferred_tool_cache_control',
      'unknown_tool_reference',
      'tool_changes_unsupported',
      'invalid_tool_change',
      'end_user_id_not_allowed',
      'invalid_end_user_id',
    ]);
    expect(json('413')).toEqual(ref('ErrorResponse'));
    expect(json('422')).toEqual(ref('createCompletionResponse422'));
    expect(doc.components.schemas.createCompletionResponse422.properties.errorCode).toBeDefined();
    expect(json('429')).toEqual(ref('createCompletionResponse429'));
    expect(doc.components.schemas.createCompletionResponse429.properties.model_switch).toBeDefined();
    expect(completions.responses['429'].headers['Retry-After']).toBeDefined();
    expect(json('500')).toEqual(ref('ErrorResponse'));
    expect(json('503')).toEqual(ref('createCompletionResponse503'));
    expect(doc.components.schemas.createCompletionResponse503.properties.errorCode).toBeDefined();
    expect(completions.responses['402']).toBeUndefined();
  });

  it('publishes a declared scope 403 as ScopeForbiddenResponse, keeping its own description', () => {
    // These contracts declare their own 403 (it also covers a feature-disabled answer), which
    // bypasses the injection above - so the schema they declare is what reaches the spec.
    for (const op of [doc.paths['/api/v1/data-lakes'].get, doc.paths['/api/v1/sessions'].post]) {
      expect(op.responses['403'].content['application/json'].schema).toEqual(ref('ScopeForbiddenResponse'));
      expect(op.responses['403'].description).not.toBe('The API key does not hold any of the required scopes.');
    }
  });

  it('auto-injects 405 with an Allow header on every operation, streaming and Lambda-served included', () => {
    // Every transport serving a contract guards its method ahead of auth and before a stream opens
    // (baseApi `allowedMethods`, defineLambdaRoute, and the Express completions route in
    // chatCompletion/external/sseRoute.ts), so unlike 401/403 there is no exclusion.
    for (const op of [chat, completions, tools]) {
      expect(op.responses['405'].content['application/json'].schema).toEqual(ref('ErrorResponse'));
      expect(op.responses['405'].headers.Allow).toBeDefined();
      // Answered ahead of apiKeyRateLimit, so the limiter never sets its headers on it.
      expect(op.responses['405'].headers['X-RateLimit-Limit-Minute']).toBeUndefined();
    }
  });

  it('auto-injects the client-version 426 on every operation, streaming and Lambda-served included', () => {
    // Every transport runs the gate: nextRouteForContract's prelude, defineLambdaRoute, and the
    // completions route in chatCompletion/external/sseRoute.ts.
    for (const op of [chat, completions, tools]) {
      expect(op.responses['426'].content['application/json'].schema).toEqual(ref('UpgradeRequiredResponse'));
    }
    const component = doc.components.schemas.UpgradeRequiredResponse;
    expect(component.required).toEqual(
      expect.arrayContaining(['error', 'errorCode', 'client_name', 'minimum_version'])
    );
  });

  it('documents OR semantics for required scopes in info.description', () => {
    expect(doc.info.description.toLowerCase()).toContain('any one');
  });

  it('emits streaming affordances only for the streaming endpoint', () => {
    const sampleSource = (op: typeof completions, lang: string) =>
      op['x-codeSamples'].find((s: { lang: string }) => s.lang === lang).source as string;
    // Completions streams: curl -sN + Python stream=True.
    expect(sampleSource(completions, 'curl')).toContain('-sN');
    expect(sampleSource(completions, 'Python')).toContain('stream=True');
    // Tools is plain JSON: neither.
    expect(sampleSource(tools, 'curl')).not.toContain('-sN');
    expect(sampleSource(tools, 'Python')).not.toContain('stream=True');
  });

  it('escapes the curl body via a quoted heredoc so a single quote cannot break the shell string', () => {
    const curl = (op: typeof completions) =>
      op['x-codeSamples'].find((s: { lang: string }) => s.lang === 'curl').source as string;
    for (const op of [completions, tools]) {
      const source = curl(op);
      // Body is piped in, not inlined as -d '...': a quote in the JSON is now safe.
      expect(source).toContain("--data-binary @- <<'B4M_REQUEST_BODY'");
      expect(source).toContain('\nB4M_REQUEST_BODY');
      expect(source).not.toContain("-d '");
    }
  });

  it('sends a request body in code samples only when the operation declares one', () => {
    const sessionPath = doc.paths['/api/sessions/{id}'];
    const sources = (op: typeof completions) =>
      op['x-codeSamples'].map((s: { source: string }) => s.source) as string[];
    // DELETE and GET declare no requestBody, so no sample sends Content-Type or a `{}` body.
    for (const op of [sessionPath.delete, sessionPath.get]) {
      expect(op.requestBody).toBeUndefined();
      for (const source of sources(op)) {
        expect(source).not.toContain('Content-Type');
        expect(source).not.toContain('B4M_REQUEST_BODY');
        expect(source).not.toContain('JSON.stringify');
        expect(source).not.toContain('json=');
      }
    }
    // PUT on the same path declares one, so its samples still carry it.
    for (const source of sources(sessionPath.put)) expect(source).toContain('knowledgeIds');
  });

  it('sources the code-sample URL from the same env as servers() (B4M_OPENAPI_PROD_URL)', () => {
    const original = process.env.B4M_OPENAPI_PROD_URL;
    process.env.B4M_OPENAPI_PROD_URL = 'https://api.test.example';
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- spec doc is loosely typed for traversal
      const rebuilt = buildOpenApiDocument('9.9.9') as any;
      expect(rebuilt.servers[0].url).toBe('https://api.test.example');
      expect(rebuilt.info.contact.url).toBe('https://api.test.example');
      const curl = rebuilt.paths['/api/ai/v1/completions'].post['x-codeSamples'].find(
        (s: { lang: string }) => s.lang === 'curl'
      ).source as string;
      expect(curl).toContain('https://api.test.example/api/ai/v1/completions');
    } finally {
      if (original === undefined) delete process.env.B4M_OPENAPI_PROD_URL;
      else process.env.B4M_OPENAPI_PROD_URL = original;
    }
  });

  it('renders Python literals without mangling string values that contain true/false/null', () => {
    expect(toPythonLiteral(true)).toBe('True');
    expect(toPythonLiteral(false)).toBe('False');
    expect(toPythonLiteral(null)).toBe('None');
    // A string that literally contains those words must survive verbatim.
    expect(toPythonLiteral({ query: 'is this true or null' })).toContain('"is this true or null"');
    expect(toPythonLiteral({ query: 'is this true or null' })).not.toContain('True or None');
  });

  it('publishes the real ApiKeyScope vocabulary in info.description', () => {
    expect(doc.info.description).toContain(ApiKeyScope.AI_CHAT);
    expect(doc.info.description).toContain(ApiKeyScope.READ_FILES);
    const section = doc.info.description.split('\n## Scopes\n')[1].split('\n## ')[0];
    const listed = section
      .split('\n')
      .filter((line: string) => line.startsWith('- '))
      .map((line: string) => line.slice(3, -1));
    expect(listed).toEqual([...PUBLIC_DOC_API_KEY_SCOPES]);
    for (const scope of UNDOCUMENTED_API_KEY_SCOPES) expect(doc.info.description).not.toContain(`\`${scope}\``);
    // The aspirational vocab from the issue must NOT leak in (Decision 2).
    expect(doc.info.description).not.toContain('ai.completions:write');
  });

  it('publishes every scope any operation requires', () => {
    const required = new Set<string>();
    for (const item of Object.values(doc.paths)) {
      for (const op of Object.values(item)) {
        for (const scope of op?.['x-required-scopes'] ?? []) required.add(scope);
      }
    }
    expect(required.size).toBeGreaterThan(0);
    const published = new Set<string>(PUBLIC_DOC_API_KEY_SCOPES);
    expect([...required].filter(scope => !published.has(scope))).toEqual([]);
  });

  it('quotes the enforced rate-limit defaults and every published rate-limit header in info.description', () => {
    const { requestsPerMinute, requestsPerDay } = API_KEY_RATE_LIMIT_DEFAULTS;
    expect(doc.info.description).toContain(`${requestsPerMinute} requests/minute`);
    expect(doc.info.description).toContain(`${requestsPerDay} requests/day`);
    // Hardcoded rather than read back from the spec, so a header dropped from RATE_LIMIT_HEADER_SPEC
    // can't vanish from both sides of the comparison at once.
    const expectedHeaders = [
      'X-RateLimit-Limit-Minute',
      'X-RateLimit-Remaining-Minute',
      'X-RateLimit-Reset-Minute',
      'X-RateLimit-Limit-Day',
      'X-RateLimit-Remaining-Day',
      'X-RateLimit-Reset-Day',
    ];
    const publishedHeaders = Object.keys(chat.responses['200'].headers).filter(h => h.startsWith('X-RateLimit-'));
    expect(new Set(publishedHeaders)).toEqual(new Set(expectedHeaders));
    const describedHeaders = [...doc.info.description.matchAll(/`(X-RateLimit-[A-Za-z-]+)`/g)].map(m => m[1]);
    expect(new Set(describedHeaders)).toEqual(new Set(expectedHeaders));
    // 401/403 and the streaming completions endpoint carry no rate-limit headers.
    const rateLimitsStart = doc.info.description.indexOf('## Rate limits');
    const rateLimitsEnd = doc.info.description.indexOf('## Credits');
    expect(rateLimitsStart).toBeGreaterThanOrEqual(0);
    expect(rateLimitsEnd).toBeGreaterThan(rateLimitsStart);
    expect(doc.info.description.slice(rateLimitsStart, rateLimitsEnd)).not.toMatch(/every response/i);
  });

  it('names the poll target of every operation that answers 202 in the Async jobs section', () => {
    const description: string = doc.info.description;
    const asyncStart = description.indexOf('## Async jobs');
    const asyncEnd = description.indexOf('## Versioning');
    // A renamed heading would make indexOf return -1 and slice() silently return a
    // truncated tail; the assertions below would then check the wrong text.
    expect(asyncStart).toBeGreaterThanOrEqual(0);
    expect(asyncEnd).toBeGreaterThan(asyncStart);
    const asyncJobs = description.slice(asyncStart, asyncEnd);
    const queued = Object.entries(doc.paths as Record<string, Record<string, { responses?: object }>>)
      .filter(([, item]) => Object.values(item).some(op => op.responses && '202' in op.responses))
      .map(([path]) => path);
    expect(queued.length).toBeGreaterThan(0);
    // Sync audio routes whose 202 (a clip that outlasted the request, opt-in via `Prefer: respond-async`) has no poll
    // route yet; named instead, until the GET routes land in a later step.
    const unpollable = new Set(['/api/ai/tts', '/api/ai/sound-effects']);
    // A 202 that starts work on another resource is polled there, so both routes must be named.
    // A run is polled at a path whose own id segment is named, because the lake already owns `{id}`.
    const polledElsewhere: Record<string, string> = {
      '/api/v1/agent-executions/{id}/cancel': '/api/v1/agent-executions/{id}',
      '/api/v1/briefs/{id}/decisions/{decisionId}/reply': '/api/v1/agent-executions/{id}',
      '/api/v1/briefs/follow-ups': '/api/v1/briefs/{id}',
      '/api/v1/data-lakes/{id}/research/runs': '/api/v1/data-lakes/{id}/research/runs/{run_id}',
      '/api/v1/functions/{id}/invoke': '/api/v1/functions/calls/{call_id}',
    };
    // A publish (or notebook or function delete, or shared-lake file add) an API key's exposure ceiling holds for
    // confirmation is polled at its confirmation.
    const heldForConfirmation = new Set([
      '/api/sessions/{id}',
      '/api/v1/functions/{id}',
      '/api/v1/data-lakes/{id}/files/{file_id}',
      '/api/v1/artifacts/{id}/publish',
      '/api/v1/artifacts/{id}/republish',
      '/api/v1/published-pages/uploads/{draft_id}/finalize',
      '/api/v1/published-pages/{public_id}',
      '/api/v1/published-pages/{public_id}/comments',
      '/api/v1/published-pages/{public_id}/comments/{comment_id}',
      '/api/v1/published-pages/{public_id}/restore',
      '/api/v1/published-pages/{public_id}/share-links',
    ]);
    for (const path of queued) {
      if (heldForConfirmation.has(path)) {
        expect(asyncJobs).toContain(`${path}\``);
        expect(asyncJobs).toContain('GET /api/v1/mcp-confirmations/{id}');
        continue;
      }
      if (path in polledElsewhere) {
        expect(asyncJobs).toContain(`POST ${path}`);
        expect(asyncJobs).toContain(`GET ${polledElsewhere[path]}`);
        continue;
      }
      expect(asyncJobs).toContain(unpollable.has(path) ? `POST ${path}` : `GET ${path}/{id}`);
    }
  });

  it('states the shared 400-vs-422 split and the provider_rejected note in the Errors section', () => {
    const description: string = doc.info.description;
    const errorsStart = description.indexOf('## Errors');
    const errorsEnd = description.indexOf('## Async jobs');
    expect(errorsStart).toBeGreaterThanOrEqual(0);
    expect(errorsEnd).toBeGreaterThan(errorsStart);
    const errors = description.slice(errorsStart, errorsEnd);
    expect(errors).toContain('malformed JSON body is `400`');
    expect(errors).toContain('fails schema validation is `422`');
    expect(errors).toContain('`errorCode: "provider_rejected"`');
    expect(errors).toContain('your API key itself was accepted');
  });

  it('gives every tag used by an operation a top-level description', () => {
    const declared = new Set(doc.tags.map((tag: { name: string }) => tag.name));
    const used = Object.values(doc.paths).flatMap(pathItem =>
      Object.values(pathItem as Record<string, { tags?: string[] }>).flatMap(op => op.tags ?? [])
    );
    expect(used.filter(tag => !declared.has(tag))).toEqual([]);
    for (const tag of doc.tags as { name: string; description?: string }[]) {
      expect(tag.description, tag.name).toBeTruthy();
    }
  });

  it('declares X-Request-ID on every response', () => {
    expect(completions.responses['200'].headers['X-Request-ID']).toBeDefined();
    expect(tools.responses['200'].headers['X-Request-ID']).toBeDefined();
    expect(chat.responses['200'].headers['X-Request-ID']).toBeDefined();
  });

  it('documents the oversized-audio 303 as a bodiless redirect with a Location header', () => {
    const redirect = doc.paths['/api/ai/tts'].post.responses['303'];
    expect(redirect).toBeDefined();
    expect(redirect.content).toBeUndefined();
    expect(redirect.headers.Location).toBeDefined();
  });

  it('publishes the WINDOWED rate-limit header names the middleware actually sets', () => {
    // The unwindowed spelling is what the spec used to publish; nothing sets it,
    // so a client coding against it reads undefined.
    for (const window of ['Minute', 'Day']) {
      for (const field of ['Limit', 'Remaining', 'Reset']) {
        expect(chat.responses['200'].headers[`X-RateLimit-${field}-${window}`]).toBeDefined();
      }
    }
    expect(chat.responses['200'].headers['X-RateLimit-Limit']).toBeUndefined();
  });

  it('attaches rate-limit headers only where the contract declares them', () => {
    // tools is JWT-only on the Lambda adapter and completions is the Fargate SSE
    // route: neither sets a rate-limit header, so neither may publish one.
    expect(tools.responses['200'].headers['X-RateLimit-Limit-Minute']).toBeUndefined();
    expect(completions.responses['200'].headers['X-RateLimit-Limit-Minute']).toBeUndefined();
    // Every baseApi-served endpoint does emit them. This list is deliberately
    // spelled out rather than derived from the flag: enumerating the real
    // baseApi-served surface is what catches a contract that forgot to declare it,
    // which is how PUT /api/sessions/{id} shipped without the flag.
    const baseApiServed: readonly [string, string][] = [
      ['/api/ai/tts', 'post'],
      ['/api/ai/music', 'post'],
      ['/api/ai/sound-effects', 'post'],
      ['/api/sessions/{id}', 'put'],
      ['/api/v1/me', 'get'],
      ['/api/v1/credits', 'get'],
      ['/api/v1/models', 'get'],
    ];
    for (const [path, method] of baseApiServed) {
      const headers = doc.paths[path][method].responses['200'].headers;
      expect(headers['X-RateLimit-Limit-Minute'], `${method.toUpperCase()} ${path}`).toBeDefined();
    }
  });

  it('excludes rate-limit headers from the INJECTED 401/403 but keeps them on a contract-declared 401', () => {
    // getMe declares neither status: both come from registerContract's auth injection
    // and mean "apiKeyAuth rejected the credential", which happens before
    // apiKeyRateLimit runs - so those responses genuinely carry no rate-limit headers,
    // even though the route's own 200 does.
    expect(me.responses['200'].headers['X-RateLimit-Limit-Minute']).toBeDefined();
    expect(me.responses['401'].headers['X-RateLimit-Limit-Minute']).toBeUndefined();
    expect(me.responses['403'].headers['X-RateLimit-Limit-Minute']).toBeUndefined();
    // tts declares its OWN 401 (provider_not_configured), thrown from the handler
    // long after the middleware set all six. A status-keyed exclusion would have
    // published it as header-less, which is the same spec-vs-runtime drift as the
    // unwindowed names above.
    expect(synthesizeSpeechContract.responses[401]).toBeDefined();
    const tts = doc.paths['/api/ai/tts'].post;
    for (const window of ['Minute', 'Day']) {
      expect(tts.responses['401'].headers[`X-RateLimit-Limit-${window}`]).toBeDefined();
    }
  });

  // The async chat path 200s an ACK and then reports a FAILED turn on the polled
  // quest - so credit exhaustion arrives as prose in `reply` with no non-2xx
  // anywhere. `errorCode` is the only machine-readable signal, and it has to be in
  // the spec or a contract-faithful client has no documented reason to look.
  it('publishes the chat poll result with the quest error classifier', () => {
    const pollResult = chat.responses['200']['x-poll-result'];
    expect(pollResult.schema).toEqual(ref('sendChatMessage200PollResult'));

    const component = doc.components.schemas.sendChatMessage200PollResult;
    expect(component.properties.type.enum).toContain('error');
    // The stored quest-outcome vocabulary includes billing failures and moderation refusals.
    expect(component.properties.errorCode.enum).toEqual([...QUEST_OUTCOME_ERROR_CODES]);
    expect(doc.components.schemas.generateMusicResponse422.properties.errorCode.enum).toContain('insufficient_credits');
  });

  it('tells a caller that type, not errorCode, is the failure signal', () => {
    // The failure text lands in `reply`, the same field an answer uses, so the
    // instruction is the difference between a handled failure and a consumed one.
    // errorCode refines billing failures and moderation refusals; other failures remain unclassified.
    // The contract must say `type` is checked first and `errorCode`'s absence is not success.
    expect(chat.description).toContain('insufficient_credits');
    expect(chat.description).toMatch(/type.*is the failure signal/i);
    expect(chat.responses['200'].description).toMatch(/errorCode/);
    const pollResultDescription = doc.components.schemas.sendChatMessage200PollResult.description;
    expect(pollResultDescription).toMatch(/optional refinement/i);
    expect(pollResultDescription).toMatch(/absence does not mean success/i);
  });

  it.each([
    { label: 'unused schema', paths: {}, schemas: { Unused: {} }, unused: ['Unused'] },
    {
      label: 'self-only reference',
      paths: {},
      schemas: { Node: { properties: { next: ref('Node') } } },
      unused: ['Node'],
    },
    { label: 'path reference in an array', paths: { responses: [ref('Used')] }, schemas: { Used: {} }, unused: [] },
    { label: 'cross-schema reference', paths: ref('Entry'), schemas: { Entry: ref('Child'), Child: {} }, unused: [] },
    { label: 'mutual references', paths: {}, schemas: { First: ref('Second'), Second: ref('First') }, unused: [] },
    { label: 'longer name', paths: ref('Shorter'), schemas: { Short: {}, Shorter: {} }, unused: ['Short'] },
    {
      label: 'description text',
      paths: { description: '#/components/schemas/Unused' },
      schemas: { Unused: {} },
      unused: ['Unused'],
    },
    {
      label: 'vendor reference with escaped pointer',
      paths: { 'x-poll-result': { $ref: '#/components/schemas/A~1B~0C/properties/id' } },
      schemas: { 'A/B~C': {} },
      unused: [],
    },
  ])('finds orphaned components: $label', ({ paths, schemas, unused }) => {
    expect(findUnreferencedSchemas(paths, schemas)).toEqual(unused);
  });

  it('emits no orphaned component schemas (every schema is $ref-ed somewhere)', () => {
    // Mirrors redocly no-unused-components: a registered-but-never-referenced
    // component is dead weight and confuses SDK generators. Sub-schemas that
    // CompletionRequest composes are inlined, not registered, on purpose.
    const names = Object.keys(doc.components.schemas);
    expect(names.length).toBeGreaterThan(0);
    expect(findUnreferencedSchemas(doc.paths, doc.components.schemas)).toEqual([]);
  });
});

// The guards are called from operations.ts at module scope. Testing them directly
// proves they WORK; this proves they are actually WIRED - delete either call in
// registerContracts and these fail, which was not true when they were inlined.
//
// Only the REJECTING cases may go through registerContracts. It writes into the
// module-global registry and zod-openapi's `definitions` getter returns a copy, so
// there is no removal API: a conforming contract would leave a phantom
// /api/v1/widgets operation behind for anything that builds a document afterwards.
// That is invisible today only because `doc` above is built at module load, before
// any test body runs - which is exactly the trap. The positive control therefore
// calls the two guards directly, registering nothing.
describe('registerContracts wiring', () => {
  const conformingContract = {
    method: 'post' as const,
    path: '/api/v1/widgets',
    operationId: 'createWidget',
    summary: 'Create a widget',
    auth: 'apiKeyOrJwt' as const,
    scopes: [ApiKeyScope.AI_GENERATE],
    responses: { 200: { description: 'Created.', schema: z.object({ id: z.string() }) } },
  };

  it('runs the conventions guard before registering', () => {
    expect(() => registerContracts([{ ...conformingContract, path: '/api/widgets' }])).toThrow(/version root/);
  });

  it('runs the uniqueness guard before registering', () => {
    expect(() => registerContracts([conformingContract, conformingContract])).toThrow(/Duplicate operationId/);
  });

  it('registers nothing from a rejected batch', () => {
    expect(() => registerContracts([conformingContract, conformingContract])).toThrow(/Duplicate operationId/);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- spec doc is loosely typed for traversal
    const rebuilt = buildOpenApiDocument('9.9.9') as any;
    expect(rebuilt.paths[conformingContract.path]).toBeUndefined();
  });

  it('rejects a contract that reuses an already-registered operation', () => {
    const core = CONTRACTS[0];
    expect(() => registerContracts([{ ...conformingContract, operationId: core.operationId }])).toThrow(
      /Duplicate operationId/
    );
    expect(() => registerContracts([{ ...conformingContract, method: core.method, path: core.path }])).toThrow(
      /Duplicate route/
    );
  });

  it('rejects those two for the injected violation, not for the fixture itself', () => {
    // Without this control, both throws above would still pass if the fixture were
    // independently non-conforming and the guards were rejecting everything.
    const { operationId, method, path } = conformingContract;
    expect(() => assertUniqueOperations([{ operationId, method, path }])).not.toThrow();
    expect(() => assertContractConventions([conformingContract])).not.toThrow();
  });
});
