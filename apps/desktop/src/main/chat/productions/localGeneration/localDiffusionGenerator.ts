import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalGenerationRequest, LocalGenerator } from './LocalGenerator';
import { localImageEndpoint } from './LocalImageEndpointPreference';

export const LOCAL_DIFFUSION_ID = 'local-diffusion';

/** ms. */
const PROBE_TIMEOUT_MS = 4000;
// CPU rendering on a home box can take minutes per image, as LocalImageService allows.
const RENDER_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_STEPS = 20;
const MAX_STEPS = 150;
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
  override_settings?: { sd_model_checkpoint: string };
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
  const steps = request.options?.steps;
  const checkpoint = request.options?.checkpoint;
  return {
    prompt,
    steps:
      typeof steps === 'number' && Number.isInteger(steps) && steps > 0 && steps <= MAX_STEPS ? steps : DEFAULT_STEPS,
    ...diffusionSize(request.aspectRatio),
    batch_size: 1,
    ...(typeof checkpoint === 'string' && checkpoint.trim()
      ? { override_settings: { sd_model_checkpoint: checkpoint.trim() } }
      : {}),
  };
}

const fileSlug = (shotId: string | undefined) => (shotId ?? 'shot').replace(/[^a-zA-Z0-9_-]/g, '-') || 'shot';

export interface LocalDiffusionDeps {
  endpoint: () => Promise<string | null>;
  fetch?: typeof fetch;
}

/** Key frames from the user's own SD.Next-compatible server, set in Settings; unavailable until one is set. */
export function createLocalDiffusionGenerator(deps: LocalDiffusionDeps): LocalGenerator {
  const call = (input: string, init: RequestInit) => (deps.fetch ?? fetch)(input, init);
  return {
    id: LOCAL_DIFFUSION_ID,
    step: 'images',
    async probe() {
      const endpoint = await deps.endpoint();
      if (!endpoint) return { available: false, reason: 'No local image server is set in Settings.' };
      try {
        const response = await call(`${endpoint}/sdapi/v1/sd-models`, {
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        if (response.ok) return { available: true };
        return { available: false, reason: `The local image server answered HTTP ${response.status}.` };
      } catch {
        return { available: false, reason: 'The local image server set in Settings is not answering.' };
      }
    },
    async generate(request) {
      const endpoint = await deps.endpoint();
      if (!endpoint) throw new Error('No local image server is set in Settings.');
      const body = buildTxt2ImgRequest(request);
      const response = await call(`${endpoint}/sdapi/v1/txt2img`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(RENDER_TIMEOUT_MS)]),
      });
      if (!response.ok) throw new Error(`The local image server answered HTTP ${response.status}.`);
      const data = (await response.json()) as { images?: unknown };
      const image = Array.isArray(data.images) ? data.images[0] : undefined;
      // An empty reply is a server-side failure, e.g. no checkpoint loaded (see LocalImageService).
      if (typeof image !== 'string' || !image)
        throw new Error('The local image server returned no image; check that a model is loaded.');
      request.signal.throwIfAborted();
      await mkdir(request.workDir, { recursive: true });
      const path = join(request.workDir, `keyframe-${fileSlug(request.shotId)}.png`);
      await writeFile(path, Buffer.from(image.replace(/^data:image\/\w+;base64,/, ''), 'base64'));
      return { path, mimeType: 'image/png' };
    },
  };
}

export const localDiffusionGenerator = createLocalDiffusionGenerator({ endpoint: () => localImageEndpoint.read() });
