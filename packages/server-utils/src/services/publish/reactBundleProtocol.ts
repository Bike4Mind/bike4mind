import { ReactArtifactTranspileError, UnsupportedReactDependencyError } from './reactArtifactErrors';

// The wire contract between the web server and the reactArtifactTranspiler Lambda
// (apps/workers/src/publish/reactArtifactTranspiler.ts, infra/reactArtifactTranspiler.ts). Free of
// @babel/standalone and AWS imports so both sides can load it.

export type ReactBundleInput = { source: string; title: string; files?: Record<string, string> };

export type SerializedReactBundleError =
  { kind: 'unsupported_dependency'; dependency: string } | { kind: 'transpile'; message: string };

/** A rejectable-input failure is a value, so its class survives the hop; anything else is a FunctionError. */
export type ReactBundleLambdaResponse =
  { ok: true; indexHtml: string } | { ok: false; error: SerializedReactBundleError };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function isReactBundleInput(value: unknown): value is ReactBundleInput {
  if (!isObject(value) || typeof value.source !== 'string' || typeof value.title !== 'string') return false;
  if (value.files === undefined) return true;
  return isObject(value.files) && Object.values(value.files).every(file => typeof file === 'string');
}

export async function runReactBundleForLambda(
  build: (input: ReactBundleInput) => Promise<{ indexHtml: string }>,
  input: ReactBundleInput
): Promise<ReactBundleLambdaResponse> {
  try {
    return { ok: true, indexHtml: (await build(input)).indexHtml };
  } catch (error) {
    if (error instanceof UnsupportedReactDependencyError) {
      return { ok: false, error: { kind: 'unsupported_dependency', dependency: error.dependency } };
    }
    if (error instanceof ReactArtifactTranspileError) {
      return { ok: false, error: { kind: 'transpile', message: error.message } };
    }
    throw error;
  }
}

/** Rebuilds the typed error the Lambda serialized, or null when the body is not one. */
export function deserializeReactBundleError(error: unknown): Error | null {
  if (!isObject(error)) return null;
  if (error.kind === 'unsupported_dependency' && typeof error.dependency === 'string') {
    return new UnsupportedReactDependencyError(error.dependency);
  }
  if (error.kind === 'transpile' && typeof error.message === 'string') {
    return new ReactArtifactTranspileError(error.message);
  }
  return null;
}
