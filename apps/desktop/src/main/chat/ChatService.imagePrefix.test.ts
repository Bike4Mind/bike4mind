import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatStreamEvent } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService, type ChatServiceDeps } from './ChatService';
import { MediaStore } from './media/MediaStore';
import type { ModelCatalog } from './ModelCatalog';
import * as localGenerators from './productions/localGeneration/registry';
import type { SceneAuthoring } from './productions/localGeneration/sceneAuthoring';
import * as sceneContext from './productions/localGeneration/sceneContext';
import { SessionStore } from './SessionStore';
import { TITLE_INSTRUCTION } from './sessionTitle';
import { BATCHED_IMAGES } from './toolImageTurns';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Image sizes in bytes of each tool round of a real 42-request Studio Direct run; its last request only answers. */
const REAL_RUN: readonly (readonly number[])[] = [
  [470487, 1412536],
  [],
  [358646],
  [305178],
  ...Array.from({ length: 17 }, () => []),
  [866338, 772807, 386005],
  [865936, 769994, 391159],
  [844542, 779952, 363302],
  [836299, 807414, 384992],
  [836620, 809484, 386118],
  [726152, 729113, 328983],
  [726594, 727444, 327409],
  [726920, 727731, 327644],
  [726306, 728971, 326763],
  [742375, 812957, 369670],
  [905903, 856456, 412429],
  [905982, 849168, 476667],
  [1123509, 894042, 523717],
  [1157404, 905868, 522064],
  [1157295, 910218, 521339],
  [1097606, 891235, 516877],
  [1097606, 891227, 516261],
  [],
  [],
  [],
];

interface WireMessage {
  role: string;
  content: unknown;
  cache?: boolean;
}

interface SentRequest {
  /** One comparable string per message, without the cache marker. */
  messages: string[];
  lastIsMarked: boolean;
  newestImages: number;
  images: number;
  imageChars: number;
  stream: PassThrough;
}

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

function imageData(message: WireMessage | undefined): string[] {
  if (!Array.isArray(message?.content)) return [];
  return (message.content as { type: string; source?: { data: string } }[]).flatMap(block =>
    block.type === 'image' && block.source ? [block.source.data] : []
  );
}

function extendsRequest(next: SentRequest, previous: SentRequest): boolean {
  return previous.messages.every((message, index) => message === next.messages[index]);
}

/** The 1-based numbers of the requests that changed a message the request before them had sent. */
function prefixBreaks(requests: readonly SentRequest[]): number[] {
  return requests.flatMap((request, index) =>
    index > 0 && !extendsRequest(request, requests[index - 1]) ? [index + 1] : []
  );
}

describe('ChatService tool images and the prompt-cache prefix', () => {
  let root: string;
  let mediaRoot: string;
  let store: SessionStore;
  let services: ChatService[];
  let requests: SentRequest[];
  let events: ChatStreamEvent[];
  let written: number;
  /** Each distinct image's index, so comparing requests does not copy megabytes of base64. */
  let seenImages: Map<string, number>;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-imgprefix-')));
    mediaRoot = await mkdtemp(join(tmpdir(), 'b4m-imgprefix-media-'));
    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-imgprefix-sessions-')), 'test-model');
    services = [];
    requests = [];
    events = [];
    written = 0;
    seenImages = new Map();
  });

  afterEach(async () => {
    for (const service of services) service.dispose();
    for (const request of requests) request.stream.end();
    await rm(root, { recursive: true, force: true });
    await rm(mediaRoot, { recursive: true, force: true });
  });

  function record(messages: WireMessage[], stream: PassThrough): SentRequest {
    const data = messages.flatMap(imageData);
    for (const image of data) if (!seenImages.has(image)) seenImages.set(image, seenImages.size);
    return {
      messages: messages.map(({ cache: _cache, ...message }) =>
        JSON.stringify(message, (key, value: unknown) =>
          key === 'data' && typeof value === 'string' ? `image ${seenImages.get(value)}` : value
        )
      ),
      lastIsMarked: messages.at(-1)?.cache === true,
      newestImages: imageData(messages.at(-1)).length,
      images: data.length,
      imageChars: data.reduce((sum, image) => sum + image.length, 0),
      stream,
    };
  }

  /** Two services built over the same stores stand for the app before and after a restart. */
  function start(backend: 'anthropic' | 'openai', extra: Partial<ChatServiceDeps> = {}): ChatService {
    const post = (_url: string, body: { messages: WireMessage[] }) => {
      const stream = new PassThrough();
      if (body.messages[0]?.content === TITLE_INSTRUCTION) stream.end();
      else requests.push(record(body.messages, stream));
      return Promise.resolve({ data: stream, status: 200 });
    };
    const service = new ChatService({
      store,
      approvals: new ApprovalGate(),
      access: { list: async () => [root] } as unknown as AccessStore,
      media: new MediaStore(mediaRoot),
      models: {
        list: async () => ({ models: [{ id: 'test-model', name: 'Test', backend }] }),
        cached: () => [],
      } as unknown as ModelCatalog,
      prepareImage: (bytes, mediaType) => ({
        bytes,
        mediaType,
        width: 10,
        height: 10,
        sourceWidth: 10,
        sourceHeight: 10,
      }),
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          getAxiosInstance: () => ({ post }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => events.push(event),
      ...extra,
    });
    services.push(service);
    return service;
  }

  async function session(service: ChatService): Promise<string> {
    const { id } = await service.createSession();
    await store.setApprovalMode(id, 'full');
    return id;
  }

  const waitForRequest = (count: number) =>
    vi.waitUntil(() => requests.length >= count, { timeout: 10_000, interval: 2 });

  /** Answer the newest request with one round that reads new images of these sizes, or a call that shows none. */
  async function toolRound(sizes: readonly number[]): Promise<void> {
    const calls = await Promise.all(
      sizes.map(async size => {
        const name = `shot-${written++}`;
        const path = join(root, `${name}.png`);
        const head = Buffer.concat([PNG_SIGNATURE, Buffer.from(name)]);
        await writeFile(path, Buffer.concat([head, Buffer.alloc(size - head.length)]));
        return { id: name, name: 'file_read', arguments: JSON.stringify({ path }) };
      })
    );
    const tag = `plain-${written++}`;
    const tools = calls.length > 0 ? calls : [{ id: tag, name: 'no_such_tool', arguments: JSON.stringify({ tag }) }];
    const { stream } = requests[requests.length - 1];
    stream.write(frame({ type: 'tool_use', tools }));
    stream.write(frame('[DONE]'));
  }

  async function finish(): Promise<void> {
    const done = events.filter(event => event.type === 'done').length;
    const { stream } = requests[requests.length - 1];
    stream.write(frame({ type: 'content', text: 'Done.' }));
    stream.write(frame('[DONE]'));
    await vi.waitUntil(() => events.filter(event => event.type === 'done').length > done, {
      timeout: 10_000,
      interval: 2,
    });
  }

  async function realRun(service: ChatService, id: string): Promise<SentRequest[]> {
    const first = requests.length;
    await service.send(id, 'direct the film');
    await waitForRequest(first + 1);
    for (const [index, sizes] of REAL_RUN.entries()) {
      await toolRound(sizes);
      await waitForRequest(first + index + 2);
    }
    await finish();
    return requests.slice(first);
  }

  it('keeps earlier messages an exact prefix of the next request, apart from the batched drops', async () => {
    const cached = start('anthropic');
    const after = await realRun(cached, await session(cached));
    expect(after).toHaveLength(42);
    expect(prefixBreaks(after)).toEqual([29, 35]);
    for (const [index, request] of after.entries()) {
      expect(request.lastIsMarked).toBe(true);
      expect(request.images).toBeLessThanOrEqual(BATCHED_IMAGES.maxImages);
      expect(request.imageChars).toBeLessThanOrEqual(BATCHED_IMAGES.maxChars);
      if (index > 0) expect(request.newestImages).toBe(REAL_RUN[index - 1].length);
    }

    // A model with no marked cache keeps the latest-two window every model used to have: the before number.
    const uncached = start('openai');
    const before = await realRun(uncached, await session(uncached));
    expect(prefixBreaks(before)).toEqual([5, ...Array.from({ length: 17 }, (_unused, index) => 23 + index)]);
  }, 120_000);

  it('rebuilds the same wire on the next turn after a restart', async () => {
    const service = start('anthropic');
    const id = await session(service);
    const last = (await realRun(service, id)).at(-1) as SentRequest;
    expect(last.images).toBeGreaterThan(0);
    service.dispose();

    await start('anthropic').send(id, 'thanks');
    await waitForRequest(REAL_RUN.length + 2);
    const next = requests[requests.length - 1];
    expect(next.messages.slice(0, last.messages.length)).toEqual(last.messages);
    expect(next.images).toBe(last.images);
  }, 120_000);

  it.each([true, false])('replays scene images according to whether a linked folder was used (%s)', async linked => {
    const local = vi.spyOn(localGenerators, 'usableLocalModes').mockResolvedValue({ clips: 'local' });
    const scenes = { look: vi.fn(async () => PNG_SIGNATURE) } as unknown as SceneAuthoring;
    const authoring = vi.spyOn(sceneContext, 'sceneAuthoringFor').mockResolvedValue({
      scenes,
      ...(linked ? { readsLinkedFolder: true } : {}),
    });
    try {
      const service = start('anthropic', { directModes: { read: async () => ({ clips: 'local' }) } });
      const { id } = await service.createDirectedSession('e'.repeat(24), 'Template test', () => undefined);
      await service.send(id, 'Review the synthetic art');
      await waitForRequest(1);
      requests[0].stream.write(
        frame({
          type: 'tool_use',
          tools: [{ id: 'fixture-art', name: 'studio_look', arguments: JSON.stringify({ paths: ['fixture.png'] }) }],
        })
      );
      requests[0].stream.write(frame('[DONE]'));
      await waitForRequest(2);
      expect(requests[1].newestImages).toBe(1);
      await finish();
      await vi.waitUntil(() => !service.isSessionBusy(id), { timeout: 10_000, interval: 2 });

      await service.send(id, 'Thanks');
      await waitForRequest(3);
      expect(requests[2].images).toBe(linked ? 0 : 1);
      await finish();
    } finally {
      local.mockRestore();
      authoring.mockRestore();
    }
  });

  it('rebuilds the same wire when a stopped reply is continued', async () => {
    const service = start('anthropic', { turnLimits: { rounds: 3 } });
    const id = await session(service);
    await service.send(id, 'direct the film');
    for (let round = 0; round < 3; round++) {
      await waitForRequest(round + 1);
      await toolRound([2000]);
    }
    await vi.waitUntil(() => events.some(event => event.type === 'done'), { timeout: 10_000, interval: 2 });
    await vi.waitUntil(() => !service.isSessionBusy(id), { timeout: 10_000, interval: 2 });

    expect(await service.continueReply(id)).toMatchObject({ ok: true });
    await waitForRequest(4);
    expect(extendsRequest(requests[3], requests[2])).toBe(true);
    expect(requests[3].images).toBe(3);
  });
});
