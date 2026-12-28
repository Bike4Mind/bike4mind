// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { ComposioApiError, ComposioClient, type FetchLike } from './composioClient';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const account = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  status: 'ACTIVE',
  toolkit: { slug: 'gmail' },
  ...overrides,
});

function clientWith(...responses: Response[]) {
  const fetchImpl = vi.fn<FetchLike>();
  for (const response of responses) fetchImpl.mockResolvedValueOnce(response);
  return { client: new ComposioClient('api-key', fetchImpl, 'https://composio.test'), fetchImpl };
}

describe('ComposioClient', () => {
  it('sends the API key in x-api-key and filters accounts by the given user id', async () => {
    const { client, fetchImpl } = clientWith(json({ items: [account('ca_1')] }));
    await client.listConnectedAccounts('user-1', { toolkits: ['gmail'], statuses: ['ACTIVE'] });
    const [url, init] = fetchImpl.mock.calls[0];
    const params = new URL(url).searchParams;
    expect(params.getAll('user_ids')).toEqual(['user-1']);
    expect(params.getAll('toolkit_slugs')).toEqual(['gmail']);
    expect(params.getAll('statuses')).toEqual(['ACTIVE']);
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('api-key');
  });

  describe('findUserAccount', () => {
    it('returns an ACTIVE account the user owns', async () => {
      const { client } = clientWith(json({ items: [account('ca_1', { user_id: 'user-1' })] }));
      expect(await client.findUserAccount('user-1', 'ca_1', { toolkit: 'gmail', statuses: ['ACTIVE'] })).toEqual({
        id: 'ca_1',
        status: 'ACTIVE',
        toolkit: 'gmail',
      });
    });

    it('rejects an account that names another user', async () => {
      const { client } = clientWith(json({ items: [account('ca_1', { user_id: 'user-2' })] }));
      expect(await client.findUserAccount('user-1', 'ca_1')).toBeNull();
    });

    it('rejects an account that is not ACTIVE, is another id or is in another toolkit', async () => {
      const filter = { toolkit: 'gmail', statuses: ['ACTIVE'] };
      expect(
        await clientWith(json({ items: [account('ca_1', { status: 'INITIATED' })] })).client.findUserAccount(
          'user-1',
          'ca_1',
          filter
        )
      ).toBeNull();
      expect(
        await clientWith(json({ items: [account('ca_2')] })).client.findUserAccount('user-1', 'ca_1', filter)
      ).toBeNull();
      expect(
        await clientWith(json({ items: [account('ca_1', { toolkit: { slug: 'asana' } })] })).client.findUserAccount(
          'user-1',
          'ca_1',
          filter
        )
      ).toBeNull();
    });

    it('never asks Composio about a malformed id', async () => {
      const { client, fetchImpl } = clientWith();
      expect(await client.findUserAccount('user-1', '../x?y')).toBeNull();
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  it('disconnects with provider revocation only after the ownership check', async () => {
    const { client, fetchImpl } = clientWith(json({ items: [account('ca_1')] }), json({ success: true }));
    expect(await client.disconnect('user-1', 'ca_1')).toBe(true);
    const [url, init] = fetchImpl.mock.calls[1];
    expect(init.method).toBe('DELETE');
    expect(url).toBe('https://composio.test/connected_accounts/ca_1?revoke_on_delete=true');
  });

  it('does not delete an account the user does not own', async () => {
    const { client, fetchImpl } = clientWith(json({ items: [] }));
    expect(await client.disconnect('user-1', 'ca_1')).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('creates a session restricted to the given toolkits and tools', async () => {
    const { client, fetchImpl } = clientWith(json({ session_id: 'sess_1' }));
    await client.createSession('user-1', { toolkits: ['gmail'], tools: { gmail: ['GMAIL_FETCH_EMAILS'] } });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body as string)).toEqual({
      user_id: 'user-1',
      toolkits: { enable: ['gmail'] },
      tools: { gmail: { enable: ['GMAIL_FETCH_EMAILS'] } },
    });
  });

  it('returns the hosted connect link for a toolkit', async () => {
    const { client, fetchImpl } = clientWith(
      json({ session_id: 'sess_1' }),
      json({ redirect_url: 'https://connect.composio.dev/link/x', connected_account_id: 'ca_9' })
    );
    expect(await client.createConnectLink('user-1', 'gmail', 'https://app.test/cb')).toEqual({
      redirectUrl: 'https://connect.composio.dev/link/x',
      connectedAccountId: 'ca_9',
    });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body as string)).toEqual({
      toolkit: 'gmail',
      callback_url: 'https://app.test/cb',
    });
  });

  it('raises an error carrying only the status and path', async () => {
    const { client } = clientWith(json({ error: { message: 'secret detail' } }, 401));
    const error = await client.listConnectedAccounts('user-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ComposioApiError);
    expect((error as Error).message).toBe('Composio request /connected_accounts failed with HTTP 401');
  });
});
