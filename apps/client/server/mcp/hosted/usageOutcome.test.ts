import { describe, expect, it } from 'vitest';
import { causeOf, classifyToolCall, traceDispatch, type DispatchTrace } from './usageOutcome';

const answer = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, result });
const structured = (body: Record<string, unknown>) => answer({ structuredContent: body, content: [] });
const toolError = answer({ isError: true, content: [{ type: 'text', text: 'no' }] });
const PUBLIC_ID = 'aB3dE5gH7jK9';

describe('causeOf', () => {
  it.each([
    [{ status: 403, json: { required_scopes: ['me:read'] } }, 'missing_scope'],
    [{ status: 403, json: { also_required_scopes: ['artifacts:publish'] } }, 'missing_scope'],
    [{ status: 403, json: { code: 'missing_scope', error: 'no' } }, 'missing_scope'],
    [{ status: 403, json: { code: 'forbidden' } }, 'unauthorized'],
    [{ status: 403, json: { error: 'no' } }, 'unauthorized'],
    [{ status: 401 }, 'unauthorized'],
    [{ status: 404 }, 'not_found'],
    [{ status: 409 }, 'conflict'],
    [{ status: 422 }, 'invalid'],
    [{ status: 429 }, 'rate_limited'],
    [{ status: 502 }, 'upstream'],
    [{ aborted: true }, 'upstream'],
  ] as const)('%j -> %s', (failure, cause) => {
    expect(causeOf(failure)).toBe(cause);
  });
});

describe('classifyToolCall', () => {
  const base = { args: {}, liveArtifact: false };

  it('reads done, pending and needs_confirmation from the envelope', () => {
    expect(classifyToolCall(structured({ status: 'done' }), base)).toEqual({ outcome: 'ok' });
    expect(classifyToolCall(structured({ status: 'pending', job: 'j' }), base)).toEqual({ outcome: 'pending' });
    expect(classifyToolCall(structured({ status: 'needs_confirmation', job: 'c' }), base)).toEqual({
      outcome: 'needs_confirmation',
    });
  });

  it('names a tool error after the last failing dispatch, or tool_refusal when none failed', () => {
    const trace = { failure: { status: 403, json: { required_scopes: ['artifacts:publish'] } } };
    expect(classifyToolCall(toolError, { ...base, trace })).toEqual({
      outcome: 'tool_error',
      cause: 'missing_scope',
    });
    expect(classifyToolCall(toolError, base)).toEqual({ outcome: 'tool_error', cause: 'tool_refusal' });
  });

  it('ignores a failed dispatch when the tool still succeeded', () => {
    expect(classifyToolCall(structured({ status: 'done' }), { ...base, trace: { failure: { status: 404 } } })).toEqual({
      outcome: 'ok',
    });
  });

  it('answers protocol_error for a JSON-RPC error or an unreadable body', () => {
    const rpcError = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad' } });
    expect(classifyToolCall(rpcError, base)).toEqual({ outcome: 'protocol_error', cause: 'invalid' });
    expect(classifyToolCall('', base)).toEqual({ outcome: 'protocol_error', cause: 'invalid' });
  });

  it("takes a live-artifact call's page from the answer, else from a public-id page argument", () => {
    const live = { args: { page: 'https://app.example/p/u/me/notes' }, liveArtifact: true };
    expect(classifyToolCall(structured({ status: 'done', result: { public_id: PUBLIC_ID } }), live).page).toBe(
      PUBLIC_ID
    );
    expect(classifyToolCall(toolError, { args: { page: PUBLIC_ID }, liveArtifact: true }).page).toBe(PUBLIC_ID);
    // A /p/ URL is resolved by the tool; with no answer or dispatch to read, the row carries no page.
    expect(classifyToolCall(toolError, live).page).toBeUndefined();
  });

  it('takes the page a dispatch named for a needs_confirmation republish given a /p/ URL', () => {
    const trace: DispatchTrace = {};
    traceDispatch(trace, { params: { id: 'art1' }, query: { public_id: PUBLIC_ID } }, { status: 202 });
    const live = { args: { page: 'https://app.example/p/u/me/notes' }, liveArtifact: true, trace };
    expect(classifyToolCall(structured({ status: 'needs_confirmation', job: 'confirmation:c1' }), live)).toEqual({
      outcome: 'needs_confirmation',
      page: PUBLIC_ID,
    });
  });

  it('names a tool hidden by the key scopes as missing_scope', () => {
    expect(classifyToolCall(toolError, { ...base, scopeHidden: true })).toEqual({
      outcome: 'tool_error',
      cause: 'missing_scope',
    });
    const unknownTool = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Tool not found' } });
    expect(classifyToolCall(unknownTool, { ...base, scopeHidden: true })).toEqual({
      outcome: 'protocol_error',
      cause: 'missing_scope',
    });
  });

  it("reads a Tasks client's task handle as pending", () => {
    expect(classifyToolCall(answer({ taskId: 't1', status: 'working', resultType: 'task' }), base)).toEqual({
      outcome: 'pending',
    });
  });

  it('stamps no page outside the live_artifacts toolset', () => {
    const body = structured({ status: 'done', result: { public_id: PUBLIC_ID } });
    expect(classifyToolCall(body, { args: { page: PUBLIC_ID }, liveArtifact: false }).page).toBeUndefined();
  });
});

describe('traceDispatch', () => {
  it('clears a failure once a later dispatch answers below 400, so the tool error is its own', () => {
    const trace: DispatchTrace = {};
    traceDispatch(trace, {}, { status: 503 });
    expect(trace.failure).toEqual({ status: 503, json: undefined });
    traceDispatch(trace, {}, { status: 200 });
    expect(trace.failure).toBeUndefined();
    expect(classifyToolCall(toolError, { args: {}, liveArtifact: false, trace })).toEqual({
      outcome: 'tool_error',
      cause: 'tool_refusal',
    });
  });

  it('records a dispatch that threw as an upstream failure', () => {
    const trace: DispatchTrace = {};
    traceDispatch(trace, {}, null);
    expect(classifyToolCall(toolError, { args: {}, liveArtifact: false, trace }).cause).toBe('upstream');
  });

  it('keeps the last public id a dispatch named, from params or query', () => {
    const trace: DispatchTrace = {};
    traceDispatch(trace, { params: { public_id: 'one' } }, { status: 200 });
    traceDispatch(trace, { query: { page: 2 } }, { status: 200 });
    expect(trace.page).toBe('one');
    traceDispatch(trace, { query: { public_id: 'two' } }, { status: 200 });
    expect(trace.page).toBe('two');
  });
});
