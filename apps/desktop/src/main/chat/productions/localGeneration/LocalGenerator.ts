export type LocalStepKey = 'images' | 'clips' | 'voiceover' | 'music' | 'soundEffects';

export interface LocalGenerationRequest {
  productionId: string;
  step: LocalStepKey;
  shotId?: string;
  prompt?: string;
  line?: string;
  durationSeconds: number;
  aspectRatio: string;
  inputPath?: string;
  options?: Record<string, unknown>;
  workDir: string;
  signal: AbortSignal;
}

export interface LocalGenerationResult {
  path: string;
  mimeType: string;
  durationSeconds?: number;
}

export interface LocalGeneratorAvailability {
  available: boolean;
  reason?: string;
}

export interface LocalGenerator {
  readonly id: string;
  readonly step: LocalStepKey;
  probe(): Promise<LocalGeneratorAvailability>;
  generate(request: LocalGenerationRequest): Promise<LocalGenerationResult>;
}
