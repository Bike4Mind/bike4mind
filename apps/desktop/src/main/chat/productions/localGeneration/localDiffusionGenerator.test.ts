import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalGenerationRequest } from './LocalGenerator';
import { buildTxt2ImgRequest, createLocalDiffusionGenerator, diffusionSize } from './localDiffusionGenerator';

const ENDPOINT = 'http://127.0.0.1:7860';
let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'keyframe-diffusion-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

const request = (overrides: Partial<LocalGenerationRequest> = {}): LocalGenerationRequest => ({
  productionId: 'p1',
  step: 'images',
  shotId: 'shot-1',
  prompt: 'a runner at dawn',
  durationSeconds: 4,
  aspectRatio: '16:9',
  workDir,
  signal: new AbortController().signal,
  ...overrides,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('diffusionSize', () => {
  it('puts 1024 on the long edge in multiples of 64, at the aspect ratio', () => {
    expect(diffusionSize('16:9')).toEqual({ width: 1024, height: 576 });
    expect(diffusionSize('9:16')).toEqual({ width: 576, height: 1024 });
    expect(diffusionSize('1:1')).toEqual({ width: 1024, height: 1024 });
    expect(diffusionSize('4:5')).toEqual({ width: 832, height: 1024 });
  });

  it('falls back to square for an unreadable ratio', () => {
    expect(diffusionSize('wide')).toEqual({ width: 1024, height: 1024 });
  });
});

describe('buildTxt2ImgRequest', () => {
  it('builds the LocalImageService txt2img body from the shot prompt', () => {
    expect(buildTxt2ImgRequest(request({ aspectRatio: '9:16' }))).toEqual({
      prompt: 'a runner at dawn',
      steps: 20,
      width: 576,
      height: 1024,
      batch_size: 1,
    });
  });

  it('takes valid steps and a checkpoint from the options, and ignores bad ones', () => {
    expect(buildTxt2ImgRequest(request({ options: { steps: 30, checkpoint: ' sdxl ' } }))).toMatchObject({
      steps: 30,
      override_settings: { sd_model_checkpoint: 'sdxl' },
    });
    const bad = buildTxt2ImgRequest(request({ options: { steps: 1000, checkpoint: 3 } }));
    expect(bad.steps).toBe(20);
    expect(bad.override_settings).toBeUndefined();
  });

  it('refuses a shot with no image prompt', () => {
    expect(() => buildTxt2ImgRequest(request({ prompt: '  ' }))).toThrow(/no image prompt/);
  });
});

describe('local diffusion generator', () => {
  it('is unavailable with no endpoint set, and makes no call', async () => {
    const fetch = vi.fn();
    const generator = createLocalDiffusionGenerator({ endpoint: async () => null, fetch });
    await expect(generator.probe()).resolves.toMatchObject({ available: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('is available when the endpoint answers its models list', async () => {
    const fetch = vi.fn(async () => json([]));
    const generator = createLocalDiffusionGenerator({ endpoint: async () => ENDPOINT, fetch });
    await expect(generator.probe()).resolves.toEqual({ available: true });
    expect(fetch).toHaveBeenCalledWith(`${ENDPOINT}/sdapi/v1/sd-models`, expect.anything());
  });

  it('is unavailable when the endpoint errors or does not answer', async () => {
    const failing = createLocalDiffusionGenerator({ endpoint: async () => ENDPOINT, fetch: async () => json({}, 500) });
    await expect(failing.probe()).resolves.toMatchObject({ available: false, reason: expect.stringContaining('500') });
    const down = createLocalDiffusionGenerator({
      endpoint: async () => ENDPOINT,
      fetch: async () => Promise.reject(new Error('ECONNREFUSED')),
    });
    await expect(down.probe()).resolves.toMatchObject({ available: false });
  });

  it('posts the txt2img body and writes the returned image', async () => {
    const png = Buffer.from('png-bytes');
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      json({ images: [png.toString('base64')] })
    );
    const generator = createLocalDiffusionGenerator({ endpoint: async () => ENDPOINT, fetch });
    const result = await generator.generate(request());
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`${ENDPOINT}/sdapi/v1/txt2img`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual(buildTxt2ImgRequest(request()));
    expect(result).toEqual({ path: join(workDir, 'keyframe-shot-1.png'), mimeType: 'image/png' });
    expect(await readFile(result.path)).toEqual(png);
  });

  it('aborts the call when the request signal aborts', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          if (init?.signal?.aborted) reject(init.signal.reason);
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );
    const generator = createLocalDiffusionGenerator({ endpoint: async () => ENDPOINT, fetch });
    const pending = generator.generate(request({ signal: controller.signal }));
    controller.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
  });

  it('says so when the server returns no image', async () => {
    const generator = createLocalDiffusionGenerator({
      endpoint: async () => ENDPOINT,
      fetch: async () => json({ images: [] }),
    });
    await expect(generator.generate(request())).rejects.toThrow(/no image/);
  });
});
