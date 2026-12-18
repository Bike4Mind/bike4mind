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

// Lambda's synchronous invoke caps the response at 6 MB (6,291,456 bytes); the margin covers the
// runtime's own envelope around the returned value.
export const MAX_REACT_BUNDLE_RESPONSE_BYTES = 6_000_000;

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
    const response: ReactBundleLambdaResponse = { ok: true, indexHtml: (await build(input)).indexHtml };
    // Transpiled JSX and JSON escaping both grow the output, so an in-bounds request can still
    // produce a reply Lambda would refuse with a generic FunctionError.
    const bytes = Buffer.byteLength(JSON.stringify(response));
    if (bytes > MAX_REACT_BUNDLE_RESPONSE_BYTES) {
      return {
        ok: false,
        error: {
          kind: 'transpile',
          message: `Published React bundle is too large (${bytes} bytes; max ${MAX_REACT_BUNDLE_RESPONSE_BYTES}).`,
        },
      };
    }
    return response;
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
