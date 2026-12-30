import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { z } from 'zod';
import type { DecisionQuestion } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { describeDecisionProviderConformance } from '../conformance';
import type { DecisionProviderRequest } from '../types';
import { SystemOneDecisionProvider, readSystemOneErrorMessage } from './SystemOneDecisionProvider';

const URL_SYSTEMONE = 'https://api.typesafe.ai/v1/systemone';
const URL_SUBQ = 'https://api.subq.ai/v1/systemone';

// Bare vendor bodies from the recorder (systemOne/__fixtures__/record.ts), with their HTTP statuses in statuses.json.
// Keys starting with '_' are metadata (e.g. `_provisional` while the files are hand-written).
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../__fixtures__/systemOne/${name}.json`, import.meta.url), 'utf8'));

const readStatuses = (file: string) =>
  Object.fromEntries(
    Object.entries(z.record(z.string(), z.unknown()).parse(fixture(file))).filter(([key]) => !key.startsWith('_'))
  );
const statuses = readStatuses('statuses');
const statusOf = (name: string): number => z.number().int().parse(statuses[name]);

// SubQ Snap fixtures live in their own folder (record.ts --vendor subq).
const subqStatuses = readStatuses('subq/statuses');
const subqFixture = (name: string): unknown => fixture(`subq/${name}`);
const subqStatusOf = (name: string): number => z.number().int().parse(subqStatuses[name]);

const VendorAnswersSchema = z.object({
  answers: z.record(z.string(), z.object({ confidence: z.number().optional() }).loose()),
});
const vendorConfidence = (name: string, question: string): number | undefined =>
  VendorAnswersSchema.parse(fixture(name)).answers[question].confidence;

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const respond =
  (body: unknown, status = 200, headers: Record<string, string> = {}, url = URL_SYSTEMONE) =>
  () =>
    server.use(http.post(url, () => HttpResponse.json(body as Record<string, unknown>, { status, headers })));
const respondWithFixture = (name: string) => respond(fixture(name), statusOf(name));
const respondWithSubqFixture = (name: string) => respond(subqFixture(name), subqStatusOf(name), {}, URL_SUBQ);
const respondSubq = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  respond(body, status, headers, URL_SUBQ);

const request = (
  questions: DecisionQuestion[],
  input: DecisionProviderRequest['input'] = 'Help, payouts failing.',
  model: DecisionProviderRequest['model'] = 'jev-1.13.0'
): DecisionProviderRequest => ({ model, input, questions });

const choice = (name: string, values: string[]): DecisionQuestion => ({
  type: 'choice',
  name,
  instructions: 'Pick one.',
  choices: values.map(value => ({ value })),
});
const score = (name: string, labels: string[]): DecisionQuestion => ({
  type: 'score',
  name,
  instructions: 'Rate it.',
  levels: labels.map(label => ({ label })),
});
const predicate = (name: string): DecisionQuestion => ({ type: 'predicate', name, instructions: 'Is it true?' });

const TEAM = choice('team', ['billing', 'technical', 'sales']);
const FRUSTRATION = score('frustration', ['calm', 'frustrated', 'angry']);
const LANGUAGE = choice('language', ['en', 'de', 'fr', 'es', 'it', 'pt', 'ja']);

describeDecisionProviderConformance('TypeSafe', {
  provider: () => new SystemOneDecisionProvider(),
  answers: [
    { label: 'a predicate', request: request([predicate('is_urgent')]), arm: respondWithFixture('noul') },
    {
      label: 'a choice',
      request: request([TEAM]),
      arm: respondWithFixture('choice'),
      vendorConfidence: [vendorConfidence('choice', 'team')],
    },
    {
      label: 'a choice with many options',
      request: request([LANGUAGE]),
      arm: respondWithFixture('choice_many'),
      vendorConfidence: [vendorConfidence('choice_many', 'language')],
    },
    {
      label: 'a score',
      request: request([FRUSTRATION]),
      arm: respondWithFixture('score'),
      vendorConfidence: [vendorConfidence('score', 'frustration')],
    },
    {
      label: 'an ambiguous score',
      request: request([score('severity', ['Cosmetic', 'Workaround available', 'Fully blocked'])]),
      arm: respondWithFixture('score_ambiguous'),
      vendorConfidence: [vendorConfidence('score_ambiguous', 'severity')],
    },
    {
      label: 'one of each question type',
      request: request([predicate('is_urgent'), TEAM, FRUSTRATION]),
      arm: respondWithFixture('multi'),
      vendorConfidence: [undefined, vendorConfidence('multi', 'team'), vendorConfidence('multi', 'frustration')],
    },
  ],
  errors: [
    { label: '529 overloaded', kind: 'overloaded', request: request([predicate('p')]), arm: respond({}, 529) },
    { label: '503 unavailable', kind: 'overloaded', request: request([predicate('p')]), arm: respond({}, 503) },
    { label: '429 rate limited', kind: 'overloaded', request: request([predicate('p')]), arm: respond({}, 429) },
    {
      label: '401 rejected key',
      kind: 'rejected_key',
      request: request([predicate('p')]),
      arm: respondWithFixture('err_bad_key'),
    },
    {
      label: 'a bad question type',
      kind: 'invalid_request',
      request: request([predicate('p')]),
      arm: respondWithFixture('err_bad_type'),
    },
    {
      label: 'empty choice criteria',
      kind: 'invalid_request',
      request: request([predicate('p')]),
      arm: respondWithFixture('err_bad_criteria'),
    },
    {
      label: 'too many choices',
      kind: 'invalid_request',
      request: request([predicate('p')]),
      arm: respondWithFixture('err_too_many_choices'),
    },
    {
      label: 'an unknown model (catalog drift)',
      kind: 'upstream',
      request: request([predicate('p')]),
      arm: respondWithFixture('err_unknown_model'),
    },
    {
      label: 'a 200 that does not parse',
      kind: 'upstream',
      request: request([predicate('p')]),
      arm: respond({ answers: 'nope' }),
    },
  ],
});

describe('SystemOneDecisionProvider wire mapping', () => {
  const ctx = () => ({ apiKey: 'ts-test', logger: new Logger(), signal: AbortSignal.timeout(5_000) });

  type Posted = { body: Record<string, unknown>; authorization: string | null };
  const capture = (name: string) => {
    const posted: Posted[] = [];
    server.use(
      http.post(URL_SYSTEMONE, async ({ request: incoming }) => {
        posted.push({
          body: z.record(z.string(), z.unknown()).parse(await incoming.json()),
          authorization: incoming.headers.get('authorization'),
        });
        return HttpResponse.json(fixture(name) as Record<string, unknown>, { status: statusOf(name) });
      })
    );
    return posted;
  };

  it('posts a string state, Bearer auth and one question of each type without a safety identifier', async () => {
    const posted = capture('multi');
    const questions: DecisionQuestion[] = [
      predicate('is_urgent'),
      { ...TEAM, choices: [{ value: 'billing', description: 'Payments' }, { value: 'technical' }, { value: 'sales' }] },
      {
        ...FRUSTRATION,
        levels: [{ label: 'calm', description: 'No irritation' }, { label: 'frustrated' }, { label: 'angry' }],
      },
    ];

    await new SystemOneDecisionProvider().decide({ ...request(questions), safetyIdentifier: 'abc' }, ctx());

    expect(posted).toHaveLength(1);
    expect(posted[0].authorization).toBe('Bearer ts-test');
    expect(posted[0].body).toEqual({
      model: 'jev-1.13.0',
      state: 'Help, payouts failing.',
      questions: {
        is_urgent: { type: 'noul', instructions: 'Is it true?' },
        team: {
          type: 'choice',
          instructions: 'Pick one.',
          criteria: { billing: 'Payments', technical: null, sales: null },
        },
        frustration: { type: 'score', instructions: 'Rate it.', criteria: ['No irritation', 'frustrated', 'angry'] },
      },
    });
    expect(posted[0].body).not.toHaveProperty('safety_identifier');
  });

  it('keeps choice criteria in request order', async () => {
    const posted = capture('choice_many');
    await new SystemOneDecisionProvider().decide(request([LANGUAGE]), ctx());
    const questions = z
      .record(z.string(), z.object({ criteria: z.record(z.string(), z.null()) }))
      .parse(posted[0].body.questions);
    expect(Object.keys(questions.language.criteria)).toEqual(['en', 'de', 'fr', 'es', 'it', 'pt', 'ja']);
  });

  it.each([
    ['a lone json part as the state itself', [{ type: 'json' as const, json: { plan: 'pro' } }], { plan: 'pro' }],
    ['a lone json array as a one-item string array', [{ type: 'json' as const, json: [1, 2] }], ['[1,2]']],
    [
      'several parts as strings, json serialized',
      [
        { type: 'text' as const, text: 'Payouts failing' },
        { type: 'json' as const, json: { plan: 'pro' } },
      ],
      ['Payouts failing', '{"plan":"pro"}'],
    ],
    ['a lone text part as a one-item array', [{ type: 'text' as const, text: 'Payouts failing' }], ['Payouts failing']],
  ])('sends %s', async (_label, input, expectedState) => {
    const posted = capture('noul');
    await new SystemOneDecisionProvider().decide(request([predicate('is_urgent')], input), ctx());
    expect(posted[0].body.state).toEqual(expectedState);
  });

  it('keeps a lone json object native and serializes a lone json array', async () => {
    const posted = capture('noul');
    const provider = new SystemOneDecisionProvider();
    await provider.decide(request([predicate('is_urgent')], [{ type: 'json', json: { plan: 'pro' } }]), ctx());
    await provider.decide(request([predicate('is_urgent')], [{ type: 'json', json: ['a', 'b'] }]), ctx());
    expect(posted.map(({ body }) => body.state)).toEqual([{ plan: 'pro' }, ['["a","b"]']]);
  });

  it('rejects an image part as an invalid request without calling the vendor', async () => {
    await expect(
      new SystemOneDecisionProvider().decide(
        request([predicate('is_urgent')], [{ type: 'image', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }]),
        ctx()
      )
    ).rejects.toMatchObject({ kind: 'invalid_request' });
  });

  it('re-orders choice probabilities to the request order and ignores the vendor confidence', async () => {
    respondWithFixture('choice_many')();
    // The recording came back in request order, so ask in reverse to make the two orders differ.
    const reversed = choice('language', ['ja', 'pt', 'it', 'es', 'fr', 'de', 'en']);
    const decision = await new SystemOneDecisionProvider().decide(request([reversed]), ctx());
    const [answer] = decision.answers;
    expect(answer.type).toBe('choice');
    if (answer.type !== 'choice') return;
    expect(Object.keys(answer.probabilities)).toEqual(['ja', 'pt', 'it', 'es', 'fr', 'de', 'en']);
    expect(answer.probabilities.de).toBe(1);
    expect(answer.probabilities.en).toBe(0);
    expect(answer).not.toHaveProperty('confidence');
  });

  it('turns score probabilities keyed by level index into a level-ordered distribution', async () => {
    respondWithFixture('score')();
    const decision = await new SystemOneDecisionProvider().decide(request([FRUSTRATION]), ctx());
    expect(decision.answers[0]).toEqual({ type: 'score', probabilities: { 0: 0.01, 1: 0.97, 2: 0.02 } });
  });

  it('returns the versioned model and the vendor usage as-is', async () => {
    respondWithFixture('choice')();
    const decision = await new SystemOneDecisionProvider().decide(
      request([TEAM], 'Help, payouts failing.', 'jev-latest'),
      ctx()
    );
    expect(decision).toMatchObject({ model: 'jev-1.13.0', usage: { inputTokens: 316, outputTokens: 38 } });
  });

  it('posts to a custom base URL', async () => {
    const posted: string[] = [];
    server.use(
      http.post('https://laya.internal.example/v1/systemone', ({ request: incoming }) => {
        posted.push(incoming.url);
        return HttpResponse.json(fixture('noul') as Record<string, unknown>);
      })
    );
    const provider = new SystemOneDecisionProvider('https://laya.internal.example');
    expect(provider.models).toEqual(['jev-1.13.0', 'jev-latest']);
    await provider.decide(request([predicate('is_urgent')]), ctx());
    expect(posted).toEqual(['https://laya.internal.example/v1/systemone']);
  });

  it('serves only Jev when constructed without vendor options', () => {
    expect(new SystemOneDecisionProvider().models).toEqual(['jev-1.13.0', 'jev-latest']);
  });

  it('ignores usage extensions on a Jev-compatible response', async () => {
    respond({
      model: 'jev-1.13.0',
      answers: { p: { type: 'noul', noul: 0.9 } },
      usage: { input_tokens: 120, output_tokens: 12, input_tokens_details: null },
    })();
    const decision = await new SystemOneDecisionProvider().decide(request([predicate('p')]), ctx());
    expect(decision.usage).toEqual({ inputTokens: 120, outputTokens: 12 });
  });

  it('keeps a Jev 402 as an upstream failure', async () => {
    respond({ detail: 'Payment required' }, 402)();
    await expect(new SystemOneDecisionProvider().decide(request([predicate('p')]), ctx())).rejects.toMatchObject({
      kind: 'upstream',
    });
  });

  it.each([429, 529])('carries the vendor retry-after on a %i', async status => {
    respond({}, status, { 'retry-after': '3' })();
    await expect(new SystemOneDecisionProvider().decide(request([predicate('p')]), ctx())).rejects.toMatchObject({
      kind: 'overloaded',
      details: { status, retryAfterMs: 3000 },
    });
  });

  it.each(['err_bad_type', 'err_bad_criteria'])(
    'keeps the vendor wording out of the message and in raw for %s',
    async name => {
      respondWithFixture(name)();
      const error: unknown = await new SystemOneDecisionProvider()
        .decide(request([predicate('p')]), ctx())
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({ kind: 'invalid_request', message: 'The decision provider rejected the request.' });
      expect((error as { details: { raw: { message: string } } }).details.raw.message).toMatch(/\S/);
    }
  );

  it.each([404, 405, 409, 413])('maps a %i to upstream, not a caller error', async status => {
    respond({ detail: 'Not Found' }, status)();
    await expect(new SystemOneDecisionProvider().decide(request([predicate('p')]), ctx())).rejects.toMatchObject({
      kind: 'upstream',
      message: `TypeSafe returned ${status}`,
      details: { status },
    });
  });

  it('logs the status but not the vendor message for a rejected request', async () => {
    respondWithFixture('err_bad_type')();
    const logger = new Logger();
    const warn = vi.spyOn(logger, 'warn');
    await expect(
      new SystemOneDecisionProvider().decide(request([predicate('p')]), { ...ctx(), logger })
    ).rejects.toMatchObject({ kind: 'invalid_request' });
    const expected = readSystemOneErrorMessage(fixture('err_bad_type'));
    expect(expected).toMatch(/\S/);
    expect(warn).toHaveBeenCalledWith(
      'systemone_request_rejected',
      expect.objectContaining({ status: 400, unknownModel: false })
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(expected);
  });

  it('accepts a single-level score body without judging it; level counts are enforced upstream of the adapter', async () => {
    respondWithFixture('err_one_level')();
    const decision = await new SystemOneDecisionProvider().decide(request([score('q', ['only'])]), ctx());
    expect(decision.answers[0]).toEqual({ type: 'score', probabilities: { 0: 1 } });
  });

  it('treats a choice probability key the question does not have as an upstream error', async () => {
    respond({
      model: 'jev-1.13.0',
      answers: {
        team: { type: 'choice', choice: 'billing', probabilities: { billing: 0.5, technical: 0.3, other: 0.2 } },
      },
      usage: { input_tokens: 10, output_tokens: 5 },
    })();
    await expect(new SystemOneDecisionProvider().decide(request([TEAM]), ctx())).rejects.toMatchObject({
      kind: 'upstream',
    });
  });

  it('treats a missing probability key as an upstream error', async () => {
    respond({
      model: 'jev-1.13.0',
      answers: { frustration: { type: 'score', score: 1, probabilities: { '0': 0.4, '1': 0.6 } } },
      usage: { input_tokens: 10, output_tokens: 5 },
    })();
    await expect(new SystemOneDecisionProvider().decide(request([FRUSTRATION]), ctx())).rejects.toMatchObject({
      kind: 'upstream',
    });
  });

  it('treats a missing or mistyped answer as an upstream error', async () => {
    respondWithFixture('noul')();
    await expect(new SystemOneDecisionProvider().decide(request([TEAM]), ctx())).rejects.toMatchObject({
      kind: 'upstream',
    });
  });

  it('does not send store or images to TypeSafe', async () => {
    const posted = capture('noul');
    await new SystemOneDecisionProvider().decide(request([predicate('is_urgent')]), ctx());
    expect(posted[0].body).not.toHaveProperty('store');
    expect(posted[0].body).not.toHaveProperty('images');
  });
});

// A 16x16 solid red PNG (record.ts posts the same bytes).
const RED_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII=';
const RED_PNG = `data:image/png;base64,${RED_PNG_BASE64}`;

const subqRequest = (
  questions: DecisionQuestion[],
  input: DecisionProviderRequest['input'] = 'Help, payouts failing.',
  model: DecisionProviderRequest['model'] = 'subq-snap-1.3'
): DecisionProviderRequest => ({ model, input, questions });

describeDecisionProviderConformance('SubQ', {
  provider: () => new SystemOneDecisionProvider({}),
  answers: [
    { label: 'a predicate', request: subqRequest([predicate('is_urgent')]), arm: respondWithSubqFixture('noul') },
    {
      label: 'one of each question type',
      request: subqRequest([predicate('is_urgent'), TEAM, FRUSTRATION]),
      arm: respondWithSubqFixture('multi'),
      vendorConfidence: [
        undefined,
        vendorConfidence('subq/multi', 'team'),
        vendorConfidence('subq/multi', 'frustration'),
      ],
    },
    {
      label: 'a choice with many options',
      request: subqRequest([LANGUAGE]),
      arm: respondWithSubqFixture('choice_many'),
      vendorConfidence: [vendorConfidence('subq/choice_many', 'language')],
    },
    {
      label: 'an ambiguous score',
      request: subqRequest([score('severity', ['Cosmetic', 'Workaround available', 'Fully blocked'])]),
      arm: respondWithSubqFixture('score_ambiguous'),
      vendorConfidence: [vendorConfidence('subq/score_ambiguous', 'severity')],
    },
    {
      label: 'an image with text',
      request: subqRequest(
        [predicate('mostly_red')],
        [
          { type: 'text', text: 'A product photo.' },
          { type: 'image', dataUrl: RED_PNG },
        ]
      ),
      arm: respondWithSubqFixture('image'),
    },
  ],
  errors: [
    { label: '529 overloaded', kind: 'overloaded', request: subqRequest([predicate('p')]), arm: respondSubq({}, 529) },
    {
      label: '429 rate limited',
      kind: 'overloaded',
      request: subqRequest([predicate('p')]),
      arm: respondSubq({}, 429),
    },
    {
      label: '401 rejected key',
      kind: 'rejected_key',
      request: subqRequest([predicate('p')]),
      arm: respondWithSubqFixture('err_bad_key'),
    },
    {
      label: 'a 422 bad question type',
      kind: 'invalid_request',
      request: subqRequest([predicate('p')]),
      arm: respondWithSubqFixture('err_bad_type'),
    },
    {
      label: 'a 422 invalid image',
      kind: 'invalid_request',
      request: subqRequest([predicate('p')]),
      arm: respondWithSubqFixture('err_bad_image'),
    },
    {
      label: 'a 422 too many choices',
      kind: 'invalid_request',
      request: subqRequest([predicate('p')]),
      arm: respondWithSubqFixture('err_too_many_choices'),
    },
    {
      label: 'a 422 not-a-decision-model (catalog drift)',
      kind: 'upstream',
      request: subqRequest([predicate('p')]),
      arm: respondWithSubqFixture('err_not_decision_model'),
    },
  ],
});

describe('SystemOneDecisionProvider SubQ routing and wire mapping', () => {
  const ctx = () => ({ apiKey: 'subq-test', logger: new Logger(), signal: AbortSignal.timeout(5_000) });

  const captureSubq = (name: string) => {
    const posted: Record<string, unknown>[] = [];
    server.use(
      http.post(URL_SUBQ, async ({ request: incoming }) => {
        posted.push(z.record(z.string(), z.unknown()).parse(await incoming.json()));
        return HttpResponse.json(subqFixture(name) as Record<string, unknown>, { status: subqStatusOf(name) });
      })
    );
    return posted;
  };

  it('routes each model to its vendor by the catalog provider', async () => {
    const authorizationByVendor: Record<string, string | null> = {};
    server.use(
      http.post(URL_SYSTEMONE, ({ request: incoming }) => {
        authorizationByVendor.typesafe = incoming.headers.get('authorization');
        return HttpResponse.json(fixture('noul') as Record<string, unknown>);
      }),
      http.post(URL_SUBQ, ({ request: incoming }) => {
        authorizationByVendor.subq = incoming.headers.get('authorization');
        return HttpResponse.json(subqFixture('noul') as Record<string, unknown>);
      })
    );
    const provider = new SystemOneDecisionProvider({});
    await provider.decide(request([predicate('is_urgent')]), { ...ctx(), apiKey: 'typesafe-test' });
    await provider.decide(subqRequest([predicate('is_urgent')], 'x', 'subq-snap-latest'), ctx());
    expect(authorizationByVendor).toEqual({ typesafe: 'Bearer typesafe-test', subq: 'Bearer subq-test' });
  });

  it('keeps SubQ on its own API when the TypeSafe base URL is overridden', async () => {
    const posted = captureSubq('noul');
    await new SystemOneDecisionProvider({ typesafe: 'https://laya.internal.example' }).decide(
      subqRequest([predicate('is_urgent')]),
      ctx()
    );
    expect(posted).toHaveLength(1);
  });

  it('lists all four systemOne models', () => {
    expect(new SystemOneDecisionProvider({}).models).toEqual([
      'jev-1.13.0',
      'jev-latest',
      'subq-snap-1.3',
      'subq-snap-latest',
    ]);
  });

  it('sends images as bare base64 with their media type, text parts as the state, and store: false', async () => {
    const posted = captureSubq('image');
    await new SystemOneDecisionProvider({}).decide(
      subqRequest(
        [predicate('mostly_red')],
        [
          { type: 'text', text: 'A product photo.' },
          { type: 'image', dataUrl: RED_PNG },
          { type: 'json', json: { listing: 'red mug' } },
          { type: 'image', dataUrl: `data:image/webp;base64,UklGRg==` },
        ]
      ),
      ctx()
    );
    expect(posted[0]).toEqual({
      model: 'subq-snap-1.3',
      state: ['A product photo.', '{"listing":"red mug"}'],
      images: [
        { mediaType: 'image/png', base64: RED_PNG_BASE64 },
        { mediaType: 'image/webp', base64: 'UklGRg==' },
      ],
      questions: { mostly_red: { type: 'noul', instructions: 'Is it true?' } },
      store: false,
    });
  });

  it('sends a lone json object natively next to images', async () => {
    const posted = captureSubq('image');
    await new SystemOneDecisionProvider({}).decide(
      subqRequest(
        [predicate('mostly_red')],
        [
          { type: 'json', json: { listing: 'red mug' } },
          { type: 'image', dataUrl: RED_PNG },
        ]
      ),
      ctx()
    );
    expect(posted[0].state).toEqual({ listing: 'red mug' });
  });

  it('sends store: false and no images on a text request', async () => {
    const posted = captureSubq('noul');
    await new SystemOneDecisionProvider({}).decide(subqRequest([predicate('is_urgent')]), ctx());
    expect(posted[0]).toMatchObject({ state: 'Help, payouts failing.', store: false });
    expect(posted[0]).not.toHaveProperty('images');
  });

  // The documented breakdown (docs.subq.ai/endpoints/decisions-api#response). Live SubQ omitted it on every image
  // request we recorded, so it is staged here rather than read from a fixture.
  it('reports the image share of the input tokens when the vendor sends the breakdown', async () => {
    respondSubq({
      model: 'subq-snap-1.3',
      answers: { mostly_red: { type: 'noul', noul: 0.99 } },
      usage: { input_tokens: 512, output_tokens: 0, input_tokens_details: { multimodal_tokens: { image: 258 } } },
    })();
    const decision = await new SystemOneDecisionProvider({}).decide(
      subqRequest([predicate('mostly_red')], [{ type: 'image', dataUrl: RED_PNG }]),
      ctx()
    );
    expect(decision.usage).toEqual({ inputTokens: 512, outputTokens: 0, imageInputTokens: 258 });
  });

  it('omits imageInputTokens when the vendor leaves out the breakdown, as live SubQ does', async () => {
    respondWithSubqFixture('image')();
    const decision = await new SystemOneDecisionProvider({}).decide(
      subqRequest([predicate('mostly_red')], [{ type: 'image', dataUrl: RED_PNG }]),
      ctx()
    );
    expect(decision.usage).toEqual({ inputTokens: 156, outputTokens: 0 });
  });

  it.each([
    ['a gif', [{ type: 'image' as const, dataUrl: 'data:image/gif;base64,R0lGODlh' }], /PNG, JPEG or WebP/],
    ['a non-data URL', [{ type: 'image' as const, dataUrl: 'https://example.com/a.png' }], /data URLs/],
    [
      'an image over 4 MiB',
      [
        {
          type: 'image' as const,
          dataUrl: `data:image/webp;base64,${'A'.repeat(Math.ceil((4 * 1024 * 1024 + 3) / 3) * 4)}`,
        },
      ],
      /4 MiB/,
    ],
    [
      'more than 16 images',
      Array.from({ length: 17 }, () => ({ type: 'image' as const, dataUrl: RED_PNG })),
      /at most 16 images/,
    ],
  ])('rejects %s before calling the vendor', async (_label, input, message) => {
    // No handler: onUnhandledRequest 'error' fails the test if the adapter posts.
    await expect(
      new SystemOneDecisionProvider({}).decide(subqRequest([predicate('p')], input), ctx())
    ).rejects.toMatchObject({ kind: 'invalid_request', message: expect.stringMatching(message) });
  });

  it('rejects more than 23 MiB of decoded images before posting', async () => {
    const dataUrl = 'data:image/png;base64,' + Buffer.alloc(4 * 1024 * 1024).toString('base64');
    const input = Array.from({ length: 6 }, () => ({ type: 'image' as const, dataUrl }));
    await expect(
      new SystemOneDecisionProvider({}).decide(subqRequest([predicate('p')], input), ctx())
    ).rejects.toMatchObject({ kind: 'invalid_request', message: expect.stringContaining('23 MiB') });
  });

  it.each([
    [402, 'rejected_key'],
    [403, 'rejected_key'],
    [413, 'invalid_request'],
    [404, 'upstream'],
    [503, 'overloaded'],
  ])('maps a SubQ %i to %s', async (status, kind) => {
    respondSubq({ detail: { error_type: 'some_error', message: 'nope' } }, status)();
    await expect(new SystemOneDecisionProvider({}).decide(subqRequest([predicate('p')]), ctx())).rejects.toMatchObject({
      kind,
      details: { status },
    });
  });

  it('names SubQ, not TypeSafe, in its error messages', async () => {
    respondSubq({ detail: 'Not Found' }, 404)();
    await expect(new SystemOneDecisionProvider({}).decide(subqRequest([predicate('p')]), ctx())).rejects.toMatchObject({
      message: 'SubQ returned 404',
    });
  });

  it.each([429, 529])('carries the SubQ retry-after on a %i', async status => {
    respondSubq({ detail: { error_type: 'rate_limit_error', message: 'slow down' } }, status, { 'retry-after': '2' })();
    await expect(new SystemOneDecisionProvider({}).decide(subqRequest([predicate('p')]), ctx())).rejects.toMatchObject({
      kind: 'overloaded',
      details: { status, retryAfterMs: 2000 },
    });
  });

  it.each([
    [400, 'input is over the 393216 token limit', 'context_length'],
    [400, 'input exceeds the context window', 'context_length'],
    [400, 'questions/context: invalid criteria', 'invalid_request'],
    [422, "Unknown model 'subq-snap-1.3'.", 'upstream'],
    [422, "questions/team: invalid choice 'unknown model'", 'invalid_request'],
  ])('classifies a SubQ %i with message %s as %s', async (status, message, kind) => {
    respondSubq({ detail: { error_type: 'validation_error', message } }, status)();
    await expect(new SystemOneDecisionProvider({}).decide(subqRequest([predicate('p')]), ctx())).rejects.toMatchObject({
      kind,
    });
  });

  it('logs the vendor and error type but not the vendor message', async () => {
    respondWithSubqFixture('err_bad_type')();
    const logger = new Logger();
    const warn = vi.spyOn(logger, 'warn');
    await expect(
      new SystemOneDecisionProvider({}).decide(subqRequest([predicate('p')]), { ...ctx(), logger })
    ).rejects.toMatchObject({ kind: 'invalid_request' });
    expect(warn).toHaveBeenCalledWith(
      'systemone_request_rejected',
      expect.objectContaining({ vendor: 'subq', status: 422, errorType: 'validation_error', unknownModel: false })
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('must be equal to');
  });

  it('refuses a model of a disabled vendor without calling it', async () => {
    await expect(
      new SystemOneDecisionProvider({ subq: null }).decide(subqRequest([predicate('p')]), ctx())
    ).rejects.toMatchObject({ kind: 'upstream' });
  });
});
