import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockWarn, contributed } = vi.hoisted(() => ({
  mockWarn: vi.fn(),
  contributed: { names: [] as readonly string[] },
}));

vi.mock('@bike4mind/observability', () => ({
  Logger: { warn: mockWarn },
}));

vi.mock('../premium-generated/premiumIntegrationAuditNames.generated', () => ({
  get premiumIntegrationAuditNames() {
    return contributed.names;
  },
}));

async function loadRegistration() {
  vi.resetModules();
  // The model may be externalized (Node's cache survives resetModules), so clear its registry explicitly.
  const model = await import('@bike4mind/database/models/infra/integrations/IntegrationAuditLogModel');
  model.resetContributedIntegrationAuditNames();
  await import('./registerContributedIntegrationAuditNames');
  return model;
}

describe('registerContributedIntegrationAuditNames', () => {
  afterEach(() => {
    mockWarn.mockClear();
  });

  it('registers contributed names on import without warning', async () => {
    contributed.names = ['acme_webhook'];

    const model = await loadRegistration();

    expect(model.isIntegrationAuditName('acme_webhook')).toBe(true);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('warns with the invalid count and still registers the valid names', async () => {
    contributed.names = ['acme_webhook', 'Not Valid', ''];

    const model = await loadRegistration();

    expect(model.isIntegrationAuditName('acme_webhook')).toBe(true);
    expect(model.isIntegrationAuditName('Not Valid')).toBe(false);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      expect.stringContaining('not valid names'),
      expect.objectContaining({ invalid: 2, added: ['acme_webhook'] })
    );
  });
});
