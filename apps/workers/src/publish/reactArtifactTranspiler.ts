import { buildReactArtifactBundle } from '@bike4mind/server-utils/services/publish/transpileReactArtifact';
import {
  isReactBundleInput,
  runReactBundleForLambda,
  type ReactBundleLambdaResponse,
} from '@bike4mind/server-utils/services/publish/reactBundleProtocol';

// Lambda entry for reactArtifactTranspiler (infra/reactArtifactTranspiler.ts): pure computation over
// the payload, so it stays free of the DB, Config and secrets.
export async function handler(event: unknown): Promise<ReactBundleLambdaResponse> {
  if (!isReactBundleInput(event)) throw new Error('Invalid React artifact transpile payload');
  return runReactBundleForLambda(buildReactArtifactBundle, event);
}
