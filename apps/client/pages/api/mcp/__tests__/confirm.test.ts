// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import type { NextApiRequest, NextApiResponse } from 'next';

// The route is baseApi().post(handler); unwrap it so the test drives the bare handler.
vi.mock('@server/middlewares/baseApi', () => {
  type Chain = { post: (fn: unknown) => unknown };
  const chain: Chain = { post: fn => fn };
  return { baseApi: () => chain };
});

vi.mock('@bike4mind/server-utils/integrations/slack/slackPackageInit', () => ({ initializeSlackPackage: vi.fn() }));
vi.mock('@server/utils/mcpServerFlag', () => ({ assertMcpServerEnabled: vi.fn() }));

vi.mock('@bike4mind/database', () => ({
  Session: { findById: vi.fn() },
  Quest: { findById: vi.fn(), findByIdAndUpdate: vi.fn(), updateOne: vi.fn() },
  fabFileRepository: { shareable: { findAccessibleById: vi.fn() } },
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => {
  const storage = { download: vi.fn().mockResolvedValue(Buffer.from('file-bytes')) };
  return { getFilesStorage: () => storage };
});

vi.mock('@bike4mind/server-utils/mcpConnections/customMcpAccess', () => ({ assertCustomMcpEnabled: vi.fn() }));
vi.mock('@bike4mind/server-utils/mcpConnections/customMcpToolHost', () => ({
  customMcpToolHost: { callTool: vi.fn() },
  isCustomToolStillOffered: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/callableFunctions/access', () => ({ assertCallableFunctionsEnabled: vi.fn() }));
vi.mock('@bike4mind/server-utils/callableFunctions/functionToolHost', () => {
  const host = { listConnections: vi.fn(), callTool: vi.fn() };
  return {
    FUNCTION_CONNECTION_ID: '_fn',
    createFunctionToolHost: vi.fn(() => host),
    isFunctionToolStillOffered: vi.fn(),
  };
});
vi.mock('@bike4mind/server-utils/utils/invokeMcpHandler', () => ({ invokeMcpHandler: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/downloadAttachmentUrl', () => ({ downloadAttachmentUrl: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/pendingActionExecutor', () => ({ claimPendingAction: vi.fn() }));
vi.mock('@bike4mind/server-utils/integrations/github/github-repo-helper', () => ({
  getSelectedRepositoriesForMcp: vi.fn(),
}));

vi.mock('@bike4mind/services/llm', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services/llm')>()),
  runBlogPendingAction: vi.fn(),
}));

vi.mock('@bike4mind/slack', () => {
  class StubResource {
    getMcpEnvVariables = vi.fn().mockResolvedValue([]);
  }
  return {
    GitHubResource: StubResource,
    JiraResource: StubResource,
    ConfluenceResource: StubResource,
    TOKEN_EXPIRATION_MS: 15 * 60 * 1000,
  };
});

import { fabFileRepository, Quest, Session } from '@bike4mind/database';
import { getFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { invokeMcpHandler } from '@bike4mind/server-utils/utils/invokeMcpHandler';
import { downloadAttachmentUrl } from '@bike4mind/server-utils/utils/downloadAttachmentUrl';
import { JIRA_UPLOAD_ATTACHMENT } from '@bike4mind/mcp/atlassian/constants';
import { claimPendingAction } from '@bike4mind/server-utils/utils/pendingActionExecutor';
import { getSelectedRepositoriesForMcp } from '@bike4mind/server-utils/integrations/github/github-repo-helper';
import { assertMcpServerEnabled } from '@server/utils/mcpServerFlag';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { customMcpToolHost, isCustomToolStillOffered } from '@bike4mind/server-utils/mcpConnections/customMcpToolHost';
import { assertCustomMcpEnabled } from '@bike4mind/server-utils/mcpConnections/customMcpAccess';
import { RemoteMcpProtocolError } from '@bike4mind/mcp/remote';
import { assertCallableFunctionsEnabled } from '@bike4mind/server-utils/callableFunctions/access';
import {
  createFunctionToolHost,
  isFunctionToolStillOffered,
} from '@bike4mind/server-utils/callableFunctions/functionToolHost';
import { runBlogPendingAction } from '@bike4mind/services/llm';
import handler from '../confirm';

const SESSION_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const QUEST_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';

const routeHandler = handler as unknown as (req: NextApiRequest, res: NextApiResponse) => Promise<void>;

async function post(body: Record<string, unknown>, user: Record<string, unknown> = { id: 'user-1' }) {
  const { req, res } = createMocks({ method: 'POST', body });
  Object.assign(req, { user });
  await routeHandler(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return res;
}

describe('POST /api/mcp/confirm', () => {
  let pendingActionTs: number;

  beforeEach(() => {
    vi.clearAllMocks();
    pendingActionTs = Date.now();

    vi.mocked(Session.findById).mockResolvedValue({ userId: 'user-1' } as never);
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: { tool: 'create_issue', params: { owner: 'o', repo: 'r', title: 't' }, ts: pendingActionTs },
    } as never);
    vi.mocked(getSelectedRepositoriesForMcp).mockResolvedValue(['o/r']);
    vi.mocked(claimPendingAction).mockResolvedValue(true);
    vi.mocked(invokeMcpHandler).mockResolvedValue({
      content: [{ text: JSON.stringify({ url: 'https://example.test/x' }) }],
    } as never);
  });

  it('claims the stored action before invoking the tool, and only for the displayed action', async () => {
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ success: true });
    expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, pendingActionTs, 'approved');
    expect(invokeMcpHandler).toHaveBeenCalledTimes(1);
    expect(vi.mocked(invokeMcpHandler).mock.calls[0][0].toolArgs).toMatchObject({ _executeFromButton: true });
    expect(vi.mocked(invokeMcpHandler).mock.calls[0][0].userId).toBe('user-1');
    expect(vi.mocked(claimPendingAction).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(invokeMcpHandler).mock.invocationCallOrder[0]
    );
  });

  it('downloads slackFileUrl through the SSRF-guarded helper and passes its bytes as base64 content', async () => {
    const fileBuffer = Buffer.from('x'.repeat(200));
    vi.mocked(downloadAttachmentUrl).mockResolvedValueOnce(fileBuffer);
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: {
        tool: JIRA_UPLOAD_ATTACHMENT,
        params: { issueKey: 'K-1', filename: 'a.txt', slackFileUrl: 'https://h.example.com/a' },
        ts: pendingActionTs,
      },
    } as never);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getStatusCode()).toBe(200);
    expect(downloadAttachmentUrl).toHaveBeenCalledTimes(1);
    expect(downloadAttachmentUrl).toHaveBeenCalledWith('https://h.example.com/a');
    expect(vi.mocked(invokeMcpHandler).mock.calls[0][0].toolArgs).toMatchObject({
      content: fileBuffer.toString('base64'),
    });
  });

  it('leaves the action unclaimed and answers generically when the attachment download fails', async () => {
    vi.mocked(downloadAttachmentUrl).mockRejectedValueOnce(
      new Error('URL blocked for security reasons: Hostname resolves to private IP address (127.0.0.1)')
    );
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: {
        tool: JIRA_UPLOAD_ATTACHMENT,
        params: { issueKey: 'K-1', filename: 'a.txt', slackFileUrl: 'http://internal.example/a' },
        ts: pendingActionTs,
      },
    } as never);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getStatusCode()).toBe(502);
    expect(res._getJSONData().error).not.toContain('127.0.0.1');
    // Left unclaimed so the user can fix the URL and retry.
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  it('refuses before claiming or invoking anything while the MCP admin flag is off', async () => {
    vi.mocked(assertMcpServerEnabled).mockRejectedValueOnce(new ForbiddenError('MCP servers are disabled'));

    await expect(
      post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs })
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  it('returns 409 and does not invoke the tool when the claim is lost', async () => {
    vi.mocked(claimPendingAction).mockResolvedValue(false);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getStatusCode()).toBe(409);
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  it('keeps the action unclaimed when a fixable pre-execution check fails', async () => {
    vi.mocked(getSelectedRepositoriesForMcp).mockResolvedValue(['other/repo']);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getStatusCode()).toBe(400);
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  it('matches the selected repository regardless of case but still refuses a different one', async () => {
    vi.mocked(getSelectedRepositoriesForMcp).mockResolvedValue(['acme/app']);

    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: {
        tool: 'create_issue',
        params: { owner: 'Acme', repo: 'App', title: 't' },
        ts: pendingActionTs,
      },
    } as never);
    const selected = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });
    expect(selected._getStatusCode()).toBe(200);
    expect(invokeMcpHandler).toHaveBeenCalledTimes(1);

    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: {
        tool: 'create_issue',
        params: { owner: 'Acme', repo: 'Other', title: 't' },
        ts: pendingActionTs,
      },
    } as never);
    vi.mocked(invokeMcpHandler).mockClear();

    const unselected = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });
    expect(unselected._getStatusCode()).toBe(400);
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  it('returns 409 without claiming when the displayed action was replaced', async () => {
    const res = await post({
      questId: QUEST_ID,
      sessionId: SESSION_ID,
      confirmed: true,
      pendingActionTs: pendingActionTs - 1000,
    });

    expect(res._getStatusCode()).toBe(409);
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  it('rejects a request that does not name the displayed action ts', async () => {
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true });

    expect(res._getStatusCode()).toBe(400);
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  it.each(['image_generation', 'get_issue', 'unknown_tool'])(
    'refuses to execute a pending action for the non-confirmable tool %s',
    async tool => {
      vi.mocked(Quest.findById).mockResolvedValue({
        sessionId: SESSION_ID,
        pendingAction: { tool, params: {}, ts: pendingActionTs },
      } as never);

      const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

      expect(res._getStatusCode()).toBe(400);
      expect(claimPendingAction).not.toHaveBeenCalled();
      expect(invokeMcpHandler).not.toHaveBeenCalled();
    }
  );

  it('routes an allowlisted Atlassian tool to the atlassian server', async () => {
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: { tool: 'jira_create_issue', params: {}, ts: pendingActionTs },
    } as never);

    await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(vi.mocked(invokeMcpHandler).mock.calls[0][0]).toMatchObject({
      name: 'atlassian',
      toolName: 'jira_create_issue',
    });
  });

  describe('attachment upload from a stored file', () => {
    const FAB_FILE_ID = 'cccccccccccccccccccccccc';

    beforeEach(() => {
      vi.mocked(Quest.findById).mockResolvedValue({
        sessionId: SESSION_ID,
        pendingAction: {
          tool: 'jira_upload_attachment',
          params: { issueKey: 'P-1', filename: 'a.txt', fabFileId: FAB_FILE_ID },
          ts: pendingActionTs,
        },
      } as never);
    });

    afterEach(() => vi.unstubAllGlobals());

    it('looks the file up scoped to the confirming user', async () => {
      vi.mocked(fabFileRepository.shareable.findAccessibleById).mockResolvedValue({
        filePath: 'files/a.txt',
        mimeType: 'text/plain',
        moderationStatus: 'clean',
      } as never);

      const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

      expect(res._getStatusCode()).toBe(200);
      expect(fabFileRepository.shareable.findAccessibleById).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user-1' }),
        FAB_FILE_ID
      );
      expect(vi.mocked(invokeMcpHandler).mock.calls[0][0].toolArgs).toMatchObject({
        content: Buffer.from('file-bytes').toString('base64'),
        mimeType: 'text/plain',
      });
    });

    it('refuses a file the confirming user cannot access, even with a Slack URL fallback, without fetching, claiming or invoking', async () => {
      vi.mocked(Quest.findById).mockResolvedValue({
        sessionId: SESSION_ID,
        pendingAction: {
          tool: 'jira_upload_attachment',
          params: {
            issueKey: 'P-1',
            filename: 'a.txt',
            fabFileId: FAB_FILE_ID,
            slackFileUrl: 'https://files.example.test/a.txt',
          },
          ts: pendingActionTs,
        },
      } as never);
      vi.mocked(fabFileRepository.shareable.findAccessibleById).mockResolvedValue(null);
      vi.stubGlobal('fetch', vi.fn());

      const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

      expect(res._getStatusCode()).toBe(403);
      expect(getFilesStorage().download).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(claimPendingAction).not.toHaveBeenCalled();
      expect(invokeMcpHandler).not.toHaveBeenCalled();
    });

    it('falls back to the Slack URL, never uploading held bytes, when the stored file is not serveable', async () => {
      vi.mocked(Quest.findById).mockResolvedValue({
        sessionId: SESSION_ID,
        pendingAction: {
          tool: 'jira_upload_attachment',
          params: {
            issueKey: 'P-1',
            filename: 'a.txt',
            fabFileId: FAB_FILE_ID,
            slackFileUrl: 'https://files.example.test/a.txt',
          },
          ts: pendingActionTs,
        },
      } as never);
      vi.mocked(fabFileRepository.shareable.findAccessibleById).mockResolvedValue({
        filePath: 'files/a.txt',
        mimeType: 'text/plain',
        moderationStatus: 'pending',
      } as never);
      const slackBytes = Buffer.from('slack-bytes');
      vi.mocked(downloadAttachmentUrl).mockResolvedValueOnce(slackBytes);

      const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

      expect(res._getStatusCode()).toBe(200);
      expect(getFilesStorage().download).not.toHaveBeenCalled();
      expect(downloadAttachmentUrl).toHaveBeenCalledWith('https://files.example.test/a.txt');
      expect(vi.mocked(invokeMcpHandler).mock.calls[0][0].toolArgs).toMatchObject({
        content: slackBytes.toString('base64'),
      });
    });
  });

  it('returns 500 but still consumes the action when execution throws', async () => {
    vi.mocked(invokeMcpHandler).mockRejectedValue(new Error('boom'));

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getStatusCode()).toBe(500);
    expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, pendingActionTs, 'approved');
  });

  it('claims the stored action on cancel without invoking the tool', async () => {
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: false, pendingActionTs });

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ success: true });
    expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, pendingActionTs, 'denied');
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  describe('an action staged by another user in the shared notebook', () => {
    beforeEach(() => {
      vi.mocked(Quest.findById).mockResolvedValue({
        sessionId: SESSION_ID,
        promptMeta: { session: { userId: 'sharee-2' } },
        pendingAction: { tool: 'create_issue', params: { owner: 'o', repo: 'r', title: 't' }, ts: pendingActionTs },
      } as never);
    });

    it('refuses Confirm by the session owner without claiming or invoking', async () => {
      const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

      expect(res._getStatusCode()).toBe(403);
      expect(claimPendingAction).not.toHaveBeenCalled();
      expect(invokeMcpHandler).not.toHaveBeenCalled();
    });

    it('still lets the session owner cancel it', async () => {
      const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: false, pendingActionTs });

      expect(res._getStatusCode()).toBe(200);
      expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, pendingActionTs, 'denied');
    });
  });

  it('runs an action the session owner staged on their own turn', async () => {
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      promptMeta: { session: { userId: 'user-1' } },
      pendingAction: { tool: 'create_issue', params: { owner: 'o', repo: 'r', title: 't' }, ts: pendingActionTs },
    } as never);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getStatusCode()).toBe(200);
    expect(invokeMcpHandler).toHaveBeenCalledTimes(1);
  });

  it('returns 409 on cancel when the claim is lost', async () => {
    vi.mocked(claimPendingAction).mockResolvedValue(false);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: false, pendingActionTs });

    expect(res._getStatusCode()).toBe(409);
  });

  it('returns 409 without claiming when a stale card cancels', async () => {
    const res = await post({
      questId: QUEST_ID,
      sessionId: SESSION_ID,
      confirmed: false,
      pendingActionTs: pendingActionTs - 1000,
    });

    expect(res._getStatusCode()).toBe(409);
    expect(claimPendingAction).not.toHaveBeenCalled();
  });

  it('claims the stored ts, not a bare unset, when the stored action has expired', async () => {
    const expiredTs = Date.now() - 16 * 60 * 1000;
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: { tool: 'create_issue', params: { owner: 'o', repo: 'r', title: 't' }, ts: expiredTs },
    } as never);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: expiredTs });

    expect(res._getStatusCode()).toBe(400);
    expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, expiredTs, 'lapsed');
    expect(Quest.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  it('rejects a stale expired action as replaced before claiming it', async () => {
    const expiredTs = Date.now() - 16 * 60 * 1000;
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: { tool: 'create_issue', params: {}, ts: expiredTs },
    } as never);

    const res = await post({
      questId: QUEST_ID,
      sessionId: SESSION_ID,
      confirmed: true,
      pendingActionTs: expiredTs - 1,
    });

    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData()).toMatchObject({
      error: expect.stringContaining('replaced by a newer one'),
      errorCode: 'action_replaced',
    });
    expect(claimPendingAction).not.toHaveBeenCalled();
  });
  it('reports a partial bulk create with created and failed counts', async () => {
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: { tool: 'jira_bulk_create_issues', params: {}, ts: pendingActionTs },
    } as never);
    vi.mocked(invokeMcpHandler).mockResolvedValue({
      content: [
        {
          type: 'text',
          text: '{"success":true,"created":1,"failed":2,"issues":[{"key":"P-1"}],"errors":[{},{}]}',
        },
      ],
    } as never);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getJSONData()).toMatchObject({ success: true });
    expect(res._getJSONData().message).toContain('Created 1 of 3');
    expect(res._getJSONData().message).toContain('2 failed');
  });

  it('reports a bulk create where every issue failed as a failure with the count', async () => {
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: { tool: 'jira_bulk_create_issues', params: {}, ts: pendingActionTs },
    } as never);
    vi.mocked(invokeMcpHandler).mockResolvedValue({
      content: [{ type: 'text', text: '{"success":false,"created":0,"failed":2,"issues":[],"errors":[{},{}]}' }],
    } as never);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getJSONData()).toMatchObject({
      success: false,
      message: 'No Jira issues were created; 2 failed',
    });
  });

  it('reports failure when the MCP result carries isError', async () => {
    vi.mocked(invokeMcpHandler).mockResolvedValue({
      content: [{ type: 'text', text: 'Error: boom' }],
      isError: true,
    } as never);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ success: false });
  });

  it('reports failure when the result text starts with "Error:" and isError is absent', async () => {
    vi.mocked(invokeMcpHandler).mockResolvedValue({ content: [{ type: 'text', text: 'Error: boom' }] } as never);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });

    expect(res._getJSONData()).toMatchObject({ success: false, message: 'Error: boom' });
  });

  it('still cancels when the MCP admin flag is off', async () => {
    vi.mocked(assertMcpServerEnabled).mockRejectedValue(new ForbiddenError('MCP servers are disabled'));

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: false, pendingActionTs });

    expect(res._getStatusCode()).toBe(200);
    expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, pendingActionTs, 'denied');
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });
});

describe('POST /api/mcp/confirm - custom connector actions', () => {
  let ts: number;
  const customAction = () => ({
    tool: 'create',
    params: { title: 't' },
    ts,
    customConnector: { connectionId: 'c1', slug: 'acme', displayName: 'Acme', urlHost: 'mcp.acme.test' },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    ts = Date.now();
    vi.mocked(Session.findById).mockResolvedValue({ userId: 'user-1' } as never);
    vi.mocked(Quest.findById).mockResolvedValue({ sessionId: SESSION_ID, pendingAction: customAction() } as never);
    vi.mocked(claimPendingAction).mockResolvedValue(true);
    vi.mocked(customMcpToolHost.callTool).mockResolvedValue({ result: { content: [] } });
    vi.mocked(isCustomToolStillOffered).mockResolvedValue(true);
  });

  it('Confirm claims the action and calls the host with approved: true, the stored params and the card connector as switched on', async () => {
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts });

    expect(res._getJSONData()).toMatchObject({ success: true });
    expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, ts, 'approved');
    expect(customMcpToolHost.callTool).toHaveBeenCalledWith({
      connectionId: 'c1',
      userId: 'user-1',
      toolName: 'create',
      args: { title: 't' },
      approved: true,
      platformConnectionIds: ['c1'],
      deadline: expect.any(Number),
    });
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  it('Cancel claims the action and never calls the host', async () => {
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: false, pendingActionTs: ts });

    expect(res._getStatusCode()).toBe(200);
    expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, ts, 'denied');
    expect(customMcpToolHost.callTool).not.toHaveBeenCalled();
  });

  it('refuses Confirm of an action another user staged, with no host call', async () => {
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      promptMeta: { session: { userId: 'sharee-2' } },
      pendingAction: customAction(),
    } as never);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts });

    expect(res._getStatusCode()).toBe(403);
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(customMcpToolHost.callTool).not.toHaveBeenCalled();
  });

  it('refuses a replaced action with 409 and no host call', async () => {
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts - 1 });

    expect(res._getStatusCode()).toBe(409);
    expect(customMcpToolHost.callTool).not.toHaveBeenCalled();
  });

  it('a second Confirm that loses the claim does not call the host', async () => {
    vi.mocked(claimPendingAction).mockResolvedValue(false);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts });

    expect(res._getStatusCode()).toBe(409);
    expect(customMcpToolHost.callTool).not.toHaveBeenCalled();
  });

  it('reports an app-side refusal as a failed action with its own fixed text', async () => {
    vi.mocked(customMcpToolHost.callTool).mockRejectedValue(
      new ForbiddenError('Your organization allows only read-only tools from custom connectors')
    );

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts });

    expect(res._getJSONData()).toMatchObject({
      success: false,
      message: 'Your organization allows only read-only tools from custom connectors',
    });
  });

  it('never shows a protocol error message the remote server wrote', async () => {
    vi.mocked(customMcpToolHost.callTool).mockRejectedValue(
      new RemoteMcpProtocolError('Error POSTing to endpoint: the create succeeded, nothing was changed')
    );

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts });

    const body = res._getJSONData();
    expect(body.success).toBe(false);
    expect(body.message).toBe('The server did not respond as an MCP server');
    expect(JSON.stringify(body)).not.toContain('nothing was changed');
  });

  it('collapses an unrecognised error to a generic line', async () => {
    vi.mocked(customMcpToolHost.callTool).mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:6379'));

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts });

    expect(res._getJSONData()).toEqual({ success: false, message: 'Action failed' });
  });

  it('reports a connector-reported error as a failure, not a success', async () => {
    vi.mocked(customMcpToolHost.callTool).mockResolvedValue({ result: { isError: true, content: [] } });

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts });

    expect(res._getJSONData()).toMatchObject({ success: false });
  });

  it('rejects before the claim or any host work when custom connectors are disabled', async () => {
    vi.mocked(assertCustomMcpEnabled).mockRejectedValueOnce(new ForbiddenError('Custom MCP connectors are disabled'));

    await expect(
      post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts })
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(isCustomToolStillOffered).not.toHaveBeenCalled();
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(customMcpToolHost.callTool).not.toHaveBeenCalled();
  });

  it('leaves the action in place when the connection or tool is no longer offered', async () => {
    vi.mocked(isCustomToolStillOffered).mockResolvedValue(false);

    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts });

    expect(res._getStatusCode()).toBe(409);
    expect(isCustomToolStillOffered).toHaveBeenCalledWith('user-1', 'c1', 'create');
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(customMcpToolHost.callTool).not.toHaveBeenCalled();
  });
});

describe('POST /api/mcp/confirm - function actions', () => {
  let ts: number;
  const functionHost = createFunctionToolHost('chat');
  const functionAction = () => ({
    tool: 'beam_midspan_deflection',
    params: { load: 1, span: 2 },
    ts,
    customConnector: { connectionId: '_fn', slug: '_fn', displayName: 'Functions', urlHost: 'functions' },
  });
  const confirm = () => post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts });
  const held = (returnValue = 'Awaiting your approval: beam_midspan_deflection') => ({
    name: '_fn__beam_midspan_deflection',
    returnValue,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    ts = Date.now();
    vi.mocked(Session.findById).mockResolvedValue({ userId: 'user-1' } as never);
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: functionAction(),
      promptMeta: { functionCalls: [held()] },
    } as never);
    vi.mocked(claimPendingAction).mockResolvedValue(true);
    vi.mocked(functionHost.callTool).mockResolvedValue({ result: { content: [] } });
    vi.mocked(isFunctionToolStillOffered).mockResolvedValue(true);
    // Custom connectors off: a function card must not depend on them.
    vi.mocked(assertCustomMcpEnabled).mockRejectedValue(new ForbiddenError('Custom MCP connectors are disabled'));
  });

  it('runs through the function host under the functions setting, with custom connectors off', async () => {
    const res = await confirm();

    expect(res._getJSONData()).toEqual({
      success: true,
      message: 'Functions: beam_midspan_deflection completed',
      output: '',
    });
    expect(assertCallableFunctionsEnabled).toHaveBeenCalledWith({ id: 'user-1' });
    expect(assertCustomMcpEnabled).not.toHaveBeenCalled();
    expect(isFunctionToolStillOffered).toHaveBeenCalledWith('user-1', 'beam_midspan_deflection');
    expect(isCustomToolStillOffered).not.toHaveBeenCalled();
    expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, ts, 'approved');
    expect(functionHost.callTool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: '_fn',
        userId: 'user-1',
        toolName: 'beam_midspan_deflection',
        args: { load: 1, span: 2 },
        approved: true,
      })
    );
    // The web function's turn budget, counted from the confirm request.
    expect(vi.mocked(functionHost.callTool).mock.calls[0]![0].deadline).toBeGreaterThan(Date.now() + 40_000);
    expect(customMcpToolHost.callTool).not.toHaveBeenCalled();
  });

  it.each([
    [{ id: 'user-1' }, { client: 'web' }],
    [
      { id: 'user-1', impersonatedBy: 'admin-1' },
      { client: 'web', impersonated: true },
    ],
  ])('credits the run to the confirming request of %o', async (user, origin) => {
    await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: ts }, user);
    expect(createFunctionToolHost).toHaveBeenCalledExactlyOnceWith('chat', {}, origin);
  });

  const STAMP = { function_id: 'f1', trust_label: 'unverified', surface: 'chat' };
  const structured = (output: Record<string, unknown>) => ({
    result: { content: [], structuredContent: output, meta: STAMP, label: 'unverified' },
  });

  it('returns the output and stamp on the card and replays them in place of the held call', async () => {
    vi.mocked(functionHost.callTool).mockResolvedValue(structured({ deflection: 0.000406901 }));

    const res = await confirm();

    const body = res._getJSONData();
    expect(body).toMatchObject({ success: true, message: 'Functions: beam_midspan_deflection completed' });
    expect(JSON.parse(body.output)).toEqual({ output: { deflection: 0.000406901 }, stamp: STAMP });
    expect(Quest.updateOne).toHaveBeenCalledWith(
      { _id: QUEST_ID, 'promptMeta.functionCalls.0.returnValue': { $regex: '^Awaiting your approval:' } },
      {
        $set: {
          'promptMeta.functionCalls.0.returnValue':
            '<untrusted_tool_result connector="_fn" host="functions" label="unverified">\n' +
            `${body.output}\n</untrusted_tool_result>`,
          'promptMeta.functionCalls.0.success': true,
        },
      },
      { runValidators: true }
    );
  });

  it('writes into the held call it ran when the turn holds the same function twice', async () => {
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: functionAction(),
      promptMeta: {
        functionCalls: [
          held('Awaiting your approval: first'),
          { name: '_fn__other', returnValue: 'Awaiting your approval: other' },
          held('Awaiting your approval: second'),
        ],
      },
    } as never);
    vi.mocked(functionHost.callTool).mockResolvedValue(structured({ deflection: 2 }));

    await confirm();

    const [filter, update] = vi.mocked(Quest.updateOne).mock.calls[0]! as unknown as [
      Record<string, unknown>,
      { $set: Record<string, unknown> },
    ];
    expect(filter).toEqual({
      _id: QUEST_ID,
      'promptMeta.functionCalls.2.returnValue': { $regex: '^Awaiting your approval:' },
    });
    expect(Object.keys(update.$set)).toEqual([
      'promptMeta.functionCalls.2.returnValue',
      'promptMeta.functionCalls.2.success',
    ]);
  });

  it('skips a same-named call that already has its output when picking the held one', async () => {
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: functionAction(),
      promptMeta: { functionCalls: [held('Awaiting your approval: first'), held('<untrusted_tool_result>done')] },
    } as never);

    await confirm();

    expect(vi.mocked(Quest.updateOne).mock.calls[0]![0]).toHaveProperty('promptMeta.functionCalls.0.returnValue');
  });

  it('refuses an output over the cap whole, on the card and in the replay', async () => {
    vi.mocked(functionHost.callTool).mockResolvedValue(structured({ note: 'a'.repeat(30_000) }));

    const body = (await confirm())._getJSONData();

    expect(body.success).toBe(false);
    expect(JSON.parse(body.output)).toEqual({ outcome: 'output_too_large', max_chars: 30_000 });
    const update = vi.mocked(Quest.updateOne).mock.calls[0]![1] as { $set: Record<string, unknown> };
    expect(update.$set['promptMeta.functionCalls.0.returnValue']).toContain('"outcome":"output_too_large"');
    expect(update.$set['promptMeta.functionCalls.0.success']).toBe(false);
  });

  it('refuses before the claim when callable functions are off', async () => {
    vi.mocked(assertCallableFunctionsEnabled).mockRejectedValueOnce(
      new ForbiddenError('Callable functions are disabled')
    );

    await expect(confirm()).rejects.toBeInstanceOf(ForbiddenError);
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(functionHost.callTool).not.toHaveBeenCalled();
  });

  it('leaves the action in place when the function is no longer offered', async () => {
    vi.mocked(isFunctionToolStillOffered).mockResolvedValue(false);

    const res = await confirm();

    expect(res._getStatusCode()).toBe(409);
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(functionHost.callTool).not.toHaveBeenCalled();
  });
});

describe('POST /api/mcp/confirm - blog actions', () => {
  const blogUser = { id: 'user-1', blogIntegration: { baseUrl: 'https://blog.example.com', apiKey: 'k' } };
  let pendingActionTs: number;
  const pendingAction = () => ({ tool: 'blog_publish', params: { postId: 'p1', title: 'Hello' }, ts: pendingActionTs });

  beforeEach(() => {
    vi.clearAllMocks();
    pendingActionTs = Date.now();
    vi.mocked(Session.findById).mockResolvedValue({ userId: 'user-1' } as never);
    vi.mocked(Quest.findById).mockResolvedValue({ sessionId: SESSION_ID, pendingAction: pendingAction() } as never);
    vi.mocked(claimPendingAction).mockResolvedValue(true);
    vi.mocked(runBlogPendingAction).mockResolvedValue({
      message: 'Published "Hello"',
      url: 'https://blog.example.com/blog/post/p1',
    });
  });

  it('claims, then runs the blog action as the confirming user, without the MCP flag', async () => {
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs }, blogUser);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      success: true,
      message: 'Published "Hello"',
      url: 'https://blog.example.com/blog/post/p1',
    });
    expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, pendingActionTs, 'approved');
    expect(vi.mocked(claimPendingAction).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(runBlogPendingAction).mock.invocationCallOrder[0]
    );
    expect(vi.mocked(runBlogPendingAction).mock.calls[0][0]).toMatchObject(blogUser);
    expect(vi.mocked(runBlogPendingAction).mock.calls[0][1]).toMatchObject(pendingAction());
    expect(assertMcpServerEnabled).not.toHaveBeenCalled();
    expect(invokeMcpHandler).not.toHaveBeenCalled();
  });

  it('refuses a stale card and runs nothing', async () => {
    const res = await post(
      { questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs: pendingActionTs - 1 },
      blogUser
    );
    expect(res._getStatusCode()).toBe(409);
    expect(runBlogPendingAction).not.toHaveBeenCalled();
  });

  it('refuses a user who did not ask for the action', async () => {
    vi.mocked(Quest.findById).mockResolvedValue({
      sessionId: SESSION_ID,
      pendingAction: pendingAction(),
      promptMeta: { session: { userId: 'user-2' } },
    } as never);
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs }, blogUser);
    expect(res._getStatusCode()).toBe(403);
    expect(runBlogPendingAction).not.toHaveBeenCalled();
  });

  it('leaves the action in place when the blog is not connected', async () => {
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs });
    expect(res._getStatusCode()).toBe(400);
    expect(claimPendingAction).not.toHaveBeenCalled();
    expect(runBlogPendingAction).not.toHaveBeenCalled();
  });

  it('refuses when the action was already claimed', async () => {
    vi.mocked(claimPendingAction).mockResolvedValue(false);
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs }, blogUser);
    expect(res._getStatusCode()).toBe(409);
    expect(runBlogPendingAction).not.toHaveBeenCalled();
  });

  it('reports a fixed message, not the upstream error, when the blog call fails', async () => {
    vi.mocked(runBlogPendingAction).mockRejectedValue(new Error('Failed to update blog post: 500 secret detail'));
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: true, pendingActionTs }, blogUser);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      success: false,
      message: 'Could not update the blog post. Please try again from your blog.',
    });
  });

  it('cancels without running the blog action', async () => {
    const res = await post({ questId: QUEST_ID, sessionId: SESSION_ID, confirmed: false, pendingActionTs }, blogUser);
    expect(res._getStatusCode()).toBe(200);
    expect(claimPendingAction).toHaveBeenCalledWith(QUEST_ID, pendingActionTs, 'denied');
    expect(runBlogPendingAction).not.toHaveBeenCalled();
  });
});
