import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvokeCommand } from '@aws-sdk/client-lambda';

const state = vi.hoisted(() => ({ resource: {} as Record<string, unknown>, inProcess: vi.fn() }));

vi.mock('sst', () => ({ Resource: new Proxy({}, { get: (_t, key: string) => state.resource[key] }) }));
vi.mock('./transpileReactArtifact', () => ({ buildReactArtifactBundle: state.inProcess }));

const { buildReactArtifactBundle, invokeReactArtifactTranspiler, MAX_REACT_BUNDLE_PAYLOAD_BYTES } =
  await import('./reactBundleRunner');
const { ReactArtifactTranspileError, UnsupportedReactDependencyError } = await import('./reactArtifactErrors');
const { runReactBundleForLambda, MAX_REACT_BUNDLE_RESPONSE_BYTES } = await import('./reactBundleProtocol');

const input = { source: 'export default function App() { return null; }', title: 'App' };
const reply = (body: unknown) => async () => ({ Payload: new TextEncoder().encode(JSON.stringify(body)) });

describe('invokeReactArtifactTranspiler', () => {
  it('invokes synchronously and returns the bundle', async () => {
    const respond = reply({ ok: true, indexHtml: '<html></html>' });
    const send = vi.fn((_command: InvokeCommand) => respond());
    await expect(invokeReactArtifactTranspiler('fn', input, send)).resolves.toEqual({ indexHtml: '<html></html>' });
    const command = send.mock.calls[0][0];
    expect(command.input).toMatchObject({ FunctionName: 'fn', InvocationType: 'RequestResponse' });
    expect(JSON.parse(Buffer.from(command.input.Payload as Uint8Array).toString('utf8'))).toEqual(input);
  });

  it.each([
    [new UnsupportedReactDependencyError('three'), UnsupportedReactDependencyError],
    [new ReactArtifactTranspileError('Unexpected token (1:4)'), ReactArtifactTranspileError],
  ])('rebuilds the typed rejection %s', async (thrown, type) => {
    const body = await runReactBundleForLambda(() => Promise.reject(thrown), input);
    const error = await invokeReactArtifactTranspiler('fn', input, reply(body)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(type);
    expect((error as Error).message).toBe(thrown.message);
  });

  it.each([
    ['a function error', async () => ({ FunctionError: 'Unhandled' })],
    ['a missing payload', async () => ({})],
    ['a malformed body', reply({ ok: false, error: { kind: 'other' } })],
    ['a send failure', () => Promise.reject(new Error('network'))],
  ])('fails with a plain error on %s', async (_name, send) => {
    const error = await invokeReactArtifactTranspiler('fn', input, send).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ReactArtifactTranspileError);
    expect((error as Error).message).toBe('React artifact transpiler invocation failed');
  });

  it('turns a reply over the synchronous response cap into a typed rejection', async () => {
    // Quotes double under JSON encoding, so this is under the cap raw and over it serialized.
    const indexHtml = '"'.repeat(Math.ceil(MAX_REACT_BUNDLE_RESPONSE_BYTES / 2) + 1);
    const body = await runReactBundleForLambda(() => Promise.resolve({ indexHtml }), input);
    expect(body).toMatchObject({ ok: false, error: { kind: 'transpile' } });
    const error = await invokeReactArtifactTranspiler('fn', input, reply(body)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReactArtifactTranspileError);
  });

  it('rejects a payload over the synchronous invoke cap before sending', async () => {
    const send = vi.fn();
    const big = { ...input, source: 'x'.repeat(MAX_REACT_BUNDLE_PAYLOAD_BYTES) };
    await expect(invokeReactArtifactTranspiler('fn', big, send)).rejects.toBeInstanceOf(ReactArtifactTranspileError);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('buildReactArtifactBundle', () => {
  beforeEach(() => {
    state.resource = {};
    state.inProcess.mockReset().mockResolvedValue({ indexHtml: 'in-process' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('runs in-process outside production when the Lambda is not named', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    await expect(buildReactArtifactBundle(input)).resolves.toEqual({ indexHtml: 'in-process' });
  });

  it('runs in-process on self-host', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('B4M_SELF_HOST', 'true');
    await expect(buildReactArtifactBundle(input)).resolves.toEqual({ indexHtml: 'in-process' });
  });

  it('fails closed on a hosted runtime without the Lambda', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('B4M_SELF_HOST', '');
    vi.stubEnv('IS_LOCAL', '');
    await expect(buildReactArtifactBundle(input)).rejects.toThrow('reactArtifactTranspiler is not linked');
    expect(state.inProcess).not.toHaveBeenCalled();
  });
});
