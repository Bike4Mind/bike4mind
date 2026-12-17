import { z } from 'zod';

/** The artifact types drawn from a document main compiles, rather than from their own markup. */
export const ArtifactCompileRequestSchema = z.object({
  type: z.enum(['react', 'recharts']),
  content: z.string(),
});
export type ArtifactCompileRequest = z.infer<typeof ArtifactCompileRequestSchema>;

export type ArtifactCompileFailure = {
  ok: false;
  kind: 'compile' | 'import' | 'chart' | 'timeout';
  message: string;
  /** The module an `import` failure names. */
  module?: string;
};

export type ArtifactCompileResult = { ok: true; html: string } | ArtifactCompileFailure;

/** The colors a chart is drawn in, sent into its frame. Literal values: a frame sees none of the app's CSS variables. */
export type ChartPalette = {
  background: string;
  text: string;
  muted: string;
  grid: string;
  axis: string;
  series: readonly string[];
};
