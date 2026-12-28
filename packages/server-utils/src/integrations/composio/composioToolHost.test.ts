// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateCustomMcpTools, type CustomMcpToolHost } from '@bike4mind/services/llm';
import { getComposioIntegration } from '@bike4mind/common';
import type { ComposioTool } from './composioClient';

const mocks = vi.hoisted(() => ({
  getComposioConfig: vi.fn(),
  resolveCustomMcpContext: vi.fn(),
  listConnectedAccounts: vi.fn(),
  createSession: vi.fn(),
  listSessionTools: vi.fn(),
  executeInSession: vi.fn(),
}));

vi.mock('./composioConfig', () => ({ getComposioConfig: mocks.getComposioConfig }));
vi.mock('../../mcpConnections/customMcpAccess', () => ({ resolveCustomMcpContext: mocks.resolveCustomMcpContext }));
vi.mock('./composioClient', () => ({
  ComposioClient: class {
    listConnectedAccounts = mocks.listConnectedAccounts;
    createSession = mocks.createSession;
    listSessionTools = mocks.listSessionTools;
    executeInSession = mocks.executeInSession;
  },
}));

import { composeToolHosts } from '../../callableFunctions/composeToolHosts';
import { composioToolHost, isComposioToolStillOffered } from './composioToolHost';

const tool = (slug: string, tags: string[], toolkit = 'gmail'): ComposioTool => ({
  slug,
  name: slug,
  description: `${slug} description`,
  toolkit,
  inputParameters: { type: 'object', properties: {} },
  tags,
});

const enabled = (...ids: string[]) =>
  ids.flatMap(id => {
    const integration = getComposioIntegration(id);
    return integration ? [integration] : [];
  });

const policy = { mode: 'any', allowWriteTools: true, requireApprovalForAll: false };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getComposioConfig.mockResolvedValue({ apiKey: 'k', enabledIntegrations: enabled('gmail', 'asana') });
  mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [policy] });
  mocks.listConnectedAccounts.mockResolvedValue([{ id: 'ca_1', status: 'ACTIVE', toolkit: 'gmail' }]);
  mocks.createSession.mockResolvedValue('sess_1');
  mocks.listSessionTools.mockResolvedValue([
    tool('GMAIL_FETCH_EMAILS', ['readOnlyHint']),
    tool('GMAIL_CREATE_EMAIL_DRAFT', []),
    tool('GMAIL_DELETE_MESSAGE', ['destructiveHint']),
    tool('COMPOSIO_SEARCH_TOOLS', ['readOnlyHint'], 'composio'),
  ]);
  mocks.executeInSession.mockResolvedValue({ outcome: 'completed', data: { messages: [] } });
});

describe('composioToolHost.listConnections', () => {
  it('offers nothing when Composio is off, without calling Composio', async () => {
    mocks.getComposioConfig.mockResolvedValue(null);
    expect(await composioToolHost.listConnections('user-1')).toEqual([]);
    expect(mocks.listConnectedAccounts).not.toHaveBeenCalled();
  });

  it('offers nothing, without calling Composio, when no app is enabled', async () => {
    mocks.getComposioConfig.mockResolvedValue({ apiKey: 'k', enabledIntegrations: [] });
    expect(await composioToolHost.listConnections('user-1')).toEqual([]);
    expect(mocks.listConnectedAccounts).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('offers only the enabled app, even when another app is connected', async () => {
    mocks.getComposioConfig.mockResolvedValue({ apiKey: 'k', enabledIntegrations: enabled('asana') });
    mocks.listConnectedAccounts.mockResolvedValue([{ id: 'ca_1', status: 'ACTIVE', toolkit: 'gmail' }]);
    expect(await composioToolHost.listConnections('user-1')).toEqual([]);
    expect(mocks.listConnectedAccounts).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ toolkits: ['asana'] })
    );
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('offers nothing when an org policy is off', async () => {
    mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [policy, { ...policy, mode: 'off' }] });
    expect(await composioToolHost.listConnections('user-1')).toEqual([]);
  });

  it.each(['off', 'presets_only', 'allowlist'])('offers nothing when an org policy is %s', async mode => {
    mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [{ ...policy, mode }] });
    expect(await composioToolHost.listConnections('user-1')).toEqual([]);
    expect(mocks.listConnectedAccounts).not.toHaveBeenCalled();
  });

  it('offers nothing when any one of several org policies is restrictive', async () => {
    mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [policy, { ...policy, mode: 'allowlist' }] });
    expect(await composioToolHost.listConnections('user-1')).toEqual([]);
  });

  it('offers tools when the user is in no org and the platform policy is open', async () => {
    mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [policy], organizationIds: [] });
    expect((await composioToolHost.listConnections('user-1')).length).toBe(1);
  });

  it('offers nothing when the org policy is unreadable', async () => {
    mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [policy], disabledReason: 'org_policy_invalid' });
    expect(await composioToolHost.listConnections('user-1')).toEqual([]);
  });

  it('offers nothing when the user has no ACTIVE account', async () => {
    mocks.listConnectedAccounts.mockResolvedValue([]);
    expect(await composioToolHost.listConnections('user-1')).toEqual([]);
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('offers only allowlisted tools of toolkits with an ACTIVE account, in a session scoped to them', async () => {
    const offers = await composioToolHost.listConnections('user-1');
    expect(mocks.listConnectedAccounts).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ statuses: ['ACTIVE'], toolkits: expect.arrayContaining(['gmail', 'asana']) })
    );
    const [, scope] = mocks.createSession.mock.calls[0];
    expect(scope.toolkits).toEqual(['gmail']);
    expect(scope.tools.gmail).toContain('GMAIL_FETCH_EMAILS');
    expect(scope.tools.gmail).not.toContain('GMAIL_DELETE_MESSAGE');

    expect(offers.map(o => o.connectionId)).toEqual(['_composio_gmail']);
    expect(offers[0].tools.map(t => t.name)).toEqual(['GMAIL_FETCH_EMAILS', 'GMAIL_CREATE_EMAIL_DRAFT']);
  });

  it('namespaces tools under a prefix user connectors cannot take, and gates unhinted tools behind approval', async () => {
    const [offer] = await composioToolHost.listConnections('user-1');
    const requestApproval = vi.fn();
    const tools = generateCustomMcpTools(offer, { userId: 'user-1', host: composioToolHost, requestApproval });
    expect(tools.map(t => t.name)).toEqual([
      '_composio_gmail__GMAIL_FETCH_EMAILS',
      '_composio_gmail__GMAIL_CREATE_EMAIL_DRAFT',
    ]);

    const draft = tools.find(t => t.name.endsWith('GMAIL_CREATE_EMAIL_DRAFT'))!;
    const reply = await draft.toolFn!({ to: 'a@example.com' });
    expect(String(reply)).toContain('Awaiting your approval');
    expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'GMAIL_CREATE_EMAIL_DRAFT' }));
    expect(mocks.executeInSession).not.toHaveBeenCalled();

    const read = tools.find(t => t.name.endsWith('GMAIL_FETCH_EMAILS'))!;
    await read.toolFn!({});
    expect(mocks.executeInSession).toHaveBeenCalledWith('sess_1', 'GMAIL_FETCH_EMAILS', {});
  });

  it('drops write tools when an org policy allows read-only tools only', async () => {
    mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [{ ...policy, allowWriteTools: false }] });
    const [offer] = await composioToolHost.listConnections('user-1');
    const tools = generateCustomMcpTools(offer, { userId: 'user-1', host: composioToolHost, requestApproval: vi.fn() });
    expect(tools.map(t => t.name)).toEqual(['_composio_gmail__GMAIL_FETCH_EMAILS']);
  });

  it('keeps other hosts working when Composio fails to load', async () => {
    mocks.listConnectedAccounts.mockRejectedValue(new Error('network down'));
    const other: CustomMcpToolHost = {
      listConnections: vi.fn(async () => [
        {
          connectionId: 'conn-1',
          slug: 'mine',
          displayName: 'Mine',
          urlHost: 'mcp.example.com',
          allowWriteTools: true,
          requireApprovalForAll: false,
          tools: [],
        },
      ]),
      callTool: vi.fn(),
    };
    const offers = await composeToolHosts(other, composioToolHost).listConnections('user-1');
    expect(offers.map(o => o.connectionId)).toEqual(['conn-1']);
  });
});

describe('composioToolHost.callTool', () => {
  const call = (toolName: string, approved: boolean, connectionId = '_composio_gmail') =>
    composioToolHost.callTool({ connectionId, userId: 'user-1', toolName, args: {}, approved });

  it('refuses an unhinted tool that was not approved', async () => {
    const { result } = await call('GMAIL_CREATE_EMAIL_DRAFT', false);
    expect(result.isError).toBe(true);
    expect(mocks.executeInSession).not.toHaveBeenCalled();
  });

  it('runs an approved write in a session for the calling user', async () => {
    const { result } = await call('GMAIL_CREATE_EMAIL_DRAFT', true);
    expect(result.isError).toBeUndefined();
    expect(mocks.listConnectedAccounts).toHaveBeenCalledWith('user-1', expect.anything());
    expect(mocks.createSession).toHaveBeenCalledWith('user-1', expect.anything());
  });

  it('refuses a tool outside the allowlist, even approved', async () => {
    const { result } = await call('GMAIL_DELETE_MESSAGE', true);
    expect(result.isError).toBe(true);
    expect(mocks.executeInSession).not.toHaveBeenCalled();
  });

  it.each(['off', 'presets_only', 'allowlist'])('refuses execution when an org policy is %s', async mode => {
    mocks.resolveCustomMcpContext.mockResolvedValue({ policies: [{ ...policy, mode }] });
    expect((await call('GMAIL_FETCH_EMAILS', true)).result.isError).toBe(true);
    expect(await isComposioToolStillOffered('user-1', '_composio_gmail', 'GMAIL_FETCH_EMAILS')).toBe(false);
    expect(mocks.executeInSession).not.toHaveBeenCalled();
  });

  it('refuses a connected app that is no longer enabled', async () => {
    mocks.getComposioConfig.mockResolvedValue({ apiKey: 'k', enabledIntegrations: [] });
    expect((await call('GMAIL_FETCH_EMAILS', true)).result.isError).toBe(true);
    expect(await isComposioToolStillOffered('user-1', '_composio_gmail', 'GMAIL_FETCH_EMAILS')).toBe(false);
    expect(mocks.executeInSession).not.toHaveBeenCalled();
  });

  it('refuses when the account is no longer ACTIVE', async () => {
    mocks.listConnectedAccounts.mockResolvedValue([]);
    expect((await call('GMAIL_FETCH_EMAILS', true)).result.isError).toBe(true);
    expect(await isComposioToolStillOffered('user-1', '_composio_gmail', 'GMAIL_FETCH_EMAILS')).toBe(false);
  });

  it('returns an error result instead of throwing when Composio fails', async () => {
    mocks.executeInSession.mockRejectedValue(new Error('boom'));
    const { result } = await call('GMAIL_FETCH_EMAILS', false);
    expect(result.isError).toBe(true);
  });
});
