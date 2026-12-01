import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { Resource } from 'sst';
import { ReactArtifactTranspileError } from './reactArtifactErrors';
import {
  deserializeReactBundleError,
  type ReactBundleInput,
  type ReactBundleLambdaResponse,
} from './reactBundleProtocol';

// Lambda's synchronous invoke caps request and response at 6 MB each. The output is the input plus
// a small fixed shell, so capping the request well under that keeps the response in bounds too.
export const MAX_REACT_BUNDLE_PAYLOAD_BYTES = 4 * 1024 * 1024;

const FAILED_MESSAGE = 'React artifact transpiler invocation failed';

let lambdaClient: LambdaClient | undefined;
const sendWithDefaultClient = (command: InvokeCommand) => (lambdaClient ??= new LambdaClient({})).send(command);

type Send = (command: InvokeCommand) => Promise<{ FunctionError?: string; Payload?: Uint8Array }>;

function transpilerFunctionName(): string | undefined {
  try {
    // The generated SST types learn this Linkable key on the next deploy.
    return (Resource as unknown as { lambdaFunctionNames?: Record<string, string | undefined> }).lambdaFunctionNames
      ?.reactArtifactTranspiler;
  } catch {
    return undefined;
  }
}

// The hosted Next server function does not ship @babel/standalone (apps/client/scripts/pruneServerTrace.mjs),
// so only runtimes that keep the full dependency tree may transpile in-process.
function inProcessAllowed(): boolean {
  return (
    process.env.B4M_SELF_HOST === 'true' || process.env.IS_LOCAL === 'true' || process.env.NODE_ENV !== 'production'
  );
}

export async function invokeReactArtifactTranspiler(
  functionName: string,
  input: ReactBundleInput,
  send: Send = sendWithDefaultClient
): Promise<{ indexHtml: string }> {
  const payload = Buffer.from(JSON.stringify(input));
  if (payload.length > MAX_REACT_BUNDLE_PAYLOAD_BYTES) {
    throw new ReactArtifactTranspileError(
      `React artifact source is too large to publish (${payload.length} bytes; max ${MAX_REACT_BUNDLE_PAYLOAD_BYTES}).`
    );
  }
  const failed = (cause: string) => new Error(FAILED_MESSAGE, { cause });
  let reply: { FunctionError?: string; Payload?: Uint8Array };
  try {
    reply = await send(
      new InvokeCommand({ FunctionName: functionName, InvocationType: 'RequestResponse', Payload: payload })
    );
  } catch (error) {
    throw failed(error instanceof Error ? error.name : 'unknown');
  }
  if (reply.FunctionError) throw failed(`FunctionError: ${reply.FunctionError}`);
  if (!reply.Payload) throw failed('no payload');
  let body: Partial<ReactBundleLambdaResponse> | null;
  try {
    body = JSON.parse(Buffer.from(reply.Payload).toString('utf8'));
  } catch (error) {
    throw failed(error instanceof Error ? error.name : 'unknown');
  }
  if (body?.ok === true && typeof body.indexHtml === 'string') return { indexHtml: body.indexHtml };
  if (body?.ok === false) {
    const typed = deserializeReactBundleError(body.error);
    if (typed) throw typed;
  }
  throw failed('malformed response');
}

/**
 * Validates, transpiles and assembles a React artifact's inert HTML bundle. Runs in the
 * reactArtifactTranspiler Lambda when it is linked; self-host and local development run the same
 * code in-process. Throws UnsupportedReactDependencyError / ReactArtifactTranspileError on
 * rejectable input either way.
 */
export async function buildReactArtifactBundle(input: ReactBundleInput): Promise<{ indexHtml: string }> {
  const functionName = transpilerFunctionName();
  if (functionName) return invokeReactArtifactTranspiler(functionName, input);
  if (!inProcessAllowed()) throw new Error('reactArtifactTranspiler is not linked on this runtime');
  const { buildReactArtifactBundle: buildInProcess } = await import('./transpileReactArtifact');
  return buildInProcess(input);
}
