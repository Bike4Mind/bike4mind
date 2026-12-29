// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { SLACK_ASSISTANT_READ_TOOL_NAMES } from '@bike4mind/common';

const { executeToolWithLogging, route } = vi.hoisted(() => ({
  executeToolWithLogging: vi.fn(),
  route: { handler: undefined as undefined | ((req: unknown, res: unknown) => Promise<unknown>) },
}));

vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: () => ({
    post: (handler: typeof route.handler) => {
      route.handler = handler;
      return handler;
    },
  }),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: () => vi.fn() }));
vi.mock('@bike4mind/server-utils/cli/toolsHandler.shared', () => ({
  executeToolWithLogging,
  toolResultStatus: () => 200,
}));

await import('../tools');

describe('POST /api/ai/v1/tools (Next.js)', () => {
  it('runs the Slack read tools as the signed-in caller', async () => {
    executeToolWithLogging.mockResolvedValue({ success: true, content: 'found' });
    const json = vi.fn();
    await route.handler?.(
      {
        validated: { toolName: 'search_messages', input: { query: 'x' } },
        user: { id: 'u1' },
        requestId: 'r1',
        logger: { info: vi.fn(), error: vi.fn() },
      },
      { status: () => ({ json }) }
    );

    const context = executeToolWithLogging.mock.calls[0][1];
    expect(context.userId).toBe('u1');
    expect(Object.keys(context.executors)).toEqual(expect.arrayContaining([...SLACK_ASSISTANT_READ_TOOL_NAMES]));
    expect(json).toHaveBeenCalledWith({ success: true, content: 'found', request_id: 'r1' });
  });
});
