import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileSlug } from './fileSlug';
import type { LocalGenerationRequest, LocalGenerator, LocalGeneratorAvailability } from './LocalGenerator';
import { localImageEndpoint } from './LocalImageEndpointPreference';
import { createTtlMemo } from './ttlMemo';

export const LOCAL_DIFFUSION_ID = 'local-diffusion';

/** ms. */
const PROBE_TIMEOUT_MS = 4000;
// CPU rendering on a home box can take minutes per image, as LocalImageService allows.
const RENDER_TIMEOUT_MS = 15 * 60_000;
/** ms. How long a probe result stands, so one Direct dialog or production does not probe per call. */
const PROBE_TTL_MS = 30_000;
/** ms. Short, so a server started just after the dialog opened is seen almost at once. */
const PROBE_FAILURE_TTL_MS = 3_000;
const DEFAULT_STEPS = 20;
// SD models want edges in multiples of 64; 1024 on the long edge suits SDXL and still runs on SD 1.5.
const LONG_EDGE = 1024;
const EDGE_STEP = 64;

/** The AUTOMATIC1111 `POST /sdapi/v1/txt2img` body, as LocalImageService (b4m-core/utils) sends it. */
export interface Txt2ImgRequest {
  prompt: string;
  steps: number;
  width: number;
  height: number;
  batch_size: number;
}

const parseAspect = (aspectRatio: string): [number, number] => {
  const [w, h] = aspectRatio.split(':').map(Number);
  return w > 0 && h > 0 ? [w, h] : [1, 1];
};

export function diffusionSize(aspectRatio: string): { width: number; height: number } {
  const [w, h] = parseAspect(aspectRatio);
  const scale = LONG_EDGE / Math.max(w, h);
  const snap = (edge: number) => Math.max(EDGE_STEP, Math.round((edge * scale) / EDGE_STEP) * EDGE_STEP);
  return { width: snap(w), height: snap(h) };
}

export function buildTxt2ImgRequest(request: LocalGenerationRequest): Txt2ImgRequest {
  const prompt = request.prompt?.trim();
  if (!prompt) throw new Error('This shot has no image prompt; storyboard it first.');
  return {
    prompt,
    steps: DEFAULT_STEPS,
    ...diffusionSize(request.aspectRatio),
    batch_size: 1,
  };
}

/** The format a server picked per its `samples_format` setting, read from the image's own magic bytes. */
function sniffImage(bytes: Buffer): { extension: string; mimeType: string } {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return { extension: 'jpg', mimeType: 'image/jpeg' };
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP')
    return { extension: 'webp', mimeType: 'image/webp' };
  return { extension: 'png', mimeType: 'image/png' };
}

export interface LocalDiffusionDeps {
  endpoint: () => Promise<string | null>;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Key frames from the user's own SD.Next-compatible server, set in Settings; unavailable until one is set. */
export function createLocalDiffusionGenerator(deps: LocalDiffusionDeps): LocalGenerator {
  const call = (input: string, init: RequestInit) => (deps.fetch ?? fetch)(input, init);
  const probes = createTtlMemo<LocalGeneratorAvailability>(PROBE_TTL_MS, deps.now, result =>
    result.available ? PROBE_TTL_MS : PROBE_FAILURE_TTL_MS
  );
  const probeEndpoint = async (endpoint: string): Promise<LocalGeneratorAvailability> => {
    try {
      const response = await call(`${endpoint}/sdapi/v1/sd-models`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (response.ok) return { available: true };
      return { available: false, reason: `The local image server answered HTTP ${response.status}.` };
    } catch {
      return { available: false, reason: 'The local image server set in Settings is not answering.' };
    }
  };
  return {
    id: LOCAL_DIFFUSION_ID,
    step: 'images',
    async probe() {
      const endpoint = await deps.endpoint();
      if (!endpoint) return { available: false, reason: 'No local image server is set in Settings.' };
      return probes.get(endpoint, () => probeEndpoint(endpoint));
    },
    async generate(request) {
      const endpoint = await deps.endpoint();
      if (!endpoint) throw new Error('No local image server is set in Settings.');
      const body = buildTxt2ImgRequest(request);
      const timeout = AbortSignal.timeout(RENDER_TIMEOUT_MS);
      let image: unknown;
      try {
        const response = await call(`${endpoint}/sdapi/v1/txt2img`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.any([request.signal, timeout]),
        });
        if (!response.ok) throw new Error(`The local image server answered HTTP ${response.status}.`);
        const data = (await response.json()) as { images?: unknown };
        image = Array.isArray(data.images) ? data.images[0] : undefined;
      } catch (error) {
        if (request.signal.aborted) throw error;
        if (timeout.aborted) throw new Error('The local image server took longer than 15 minutes.');
        if (error instanceof SyntaxError) throw new Error('The local image server sent a reply that is not JSON.');
        throw error;
      }
      // An empty reply is a server-side failure, e.g. no checkpoint loaded (see LocalImageService).
      if (typeof image !== 'string' || !image)
        throw new Error('The local image server returned no image; check that a model is loaded.');
      request.signal.throwIfAborted();
      const bytes = Buffer.from(image.replace(/^data:image\/[\w.+-]+;base64,/, ''), 'base64');
      const { extension, mimeType } = sniffImage(bytes);
      await mkdir(request.workDir, { recursive: true });
      const path = join(request.workDir, `keyframe-${fileSlug(request.shotId)}.${extension}`);
      await writeFile(path, bytes);
      return { path, mimeType };
    },
  };
}

export const localDiffusionGenerator = createLocalDiffusionGenerator({ endpoint: () => localImageEndpoint.read() });
