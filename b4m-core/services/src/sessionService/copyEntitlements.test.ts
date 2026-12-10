import { describe, expect, it, vi } from 'vitest';
import { buildWorkspaceSurfaces, ForbiddenError, type SurfaceAccessUser } from '@bike4mind/common';
import { cloneSession } from './clone';
import { forkSession } from './fork';
import { snipSession } from './snip';
import { resolveCopySurface } from './surfaceTransition';

const GATED = 'acme';
const REQUIRED = 'acme:pro';
const workspaceSurfaces = buildWorkspaceSurfaces([
  {
    id: GATED,
    label: 'Acme',
    iconKey: 'acme',
    routePrefix: '/acme',
    sessionHref: '/acme?session={sessionId}',
    requiredEntitlement: REQUIRED,
    movable: true,
    hideable: true,
  },
]);
const GRANTED = 'acme-lite:pro';
const copyEntitlements = { [GATED]: [GRANTED] };

const access = (user: SurfaceAccessUser) => async () => user;
const grantHolder = access({ entitlements: [GRANTED], copyEntitlements });
const requiredHolder = access({ entitlements: [REQUIRED], copyEntitlements });
const neither = access({ entitlements: ['some-other:pro'], copyEntitlements });

const sourceSession = {
  id: 'session-1',
  userId: 'caller-1',
  name: 'Original',
  knowledgeIds: [],
  tags: [],
  surface: GATED,
};

function forkAdapters() {
  return {
    workspaceSurfaces,
    db: {
      users: { findById: vi.fn().mockResolvedValue({ id: 'caller-1' }) },
      sessions: {
        findByIdAndUserId: vi.fn().mockResolvedValue(sourceSession),
        create: vi.fn().mockResolvedValue({ id: 'copy-1' }),
      },
      projects: {},
      fabFiles: {},
      chatHistories: {
        findBySessionIdAndId: vi.fn().mockResolvedValue({ id: 'm1', timestamp: new Date(10) }),
        findAllBySessionIdAndLessThanOrEqualToTimestamp: vi.fn().mockResolvedValue([]),
        findAllBySessionIdAndGreaterThanOrEqualToTimestamp: vi.fn().mockResolvedValue([]),
        create: vi.fn(async chat => ({ id: 'new-msg-1', ...chat })),
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape for this unit test
    } as any,
  };
}

function cloneAdapters() {
  return {
    workspaceSurfaces,
    db: {
      users: { findById: vi.fn().mockResolvedValue({ id: 'caller-1' }) },
      sessions: {
        shareable: { findAccessibleById: vi.fn().mockResolvedValue({ ...sourceSession, userId: 'owner-1' }) },
        create: vi.fn().mockResolvedValue({ id: 'copy-1' }),
      },
      projects: {},
      fabFiles: {
        shareable: { findAllAccessibleByIds: vi.fn().mockResolvedValue([]) },
        search: vi.fn().mockResolvedValue({ data: [] }),
        findAccessibleInIds: vi.fn().mockResolvedValue([]),
      },
      chatHistories: {
        findAllBySessionId: vi.fn().mockResolvedValue([]),
        create: vi.fn(async chat => ({ id: 'new-msg-1', ...chat })),
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape for this unit test
    } as any,
  };
}

const copies = {
  fork: async (resolveSurfaceAccess: () => Promise<SurfaceAccessUser>) => {
    const { db } = forkAdapters();
    await forkSession(
      'caller-1',
      { sessionId: 'session-1', messageId: 'm1' },
      { workspaceSurfaces, db, resolveSurfaceAccess, workspaceSessionSettings: {} }
    );
    return db.sessions.create.mock.calls[0][0].surface;
  },
  snip: async (resolveSurfaceAccess: () => Promise<SurfaceAccessUser>) => {
    const { db } = forkAdapters();
    await snipSession(
      'caller-1',
      { sessionId: 'session-1', messageId: 'm1' },
      { workspaceSurfaces, db, resolveSurfaceAccess, workspaceSessionSettings: {} }
    );
    return db.sessions.create.mock.calls[0][0].surface;
  },
  // A share holder (the session's owner is someone else): clone is the copy a non-owner can make.
  clone: async (resolveSurfaceAccess: () => Promise<SurfaceAccessUser>) => {
    const { db } = cloneAdapters();
    await cloneSession(
      'caller-1',
      { id: 'session-1' },
      { workspaceSurfaces, db, resolveSurfaceAccess, workspaceSessionSettings: {} }
    );
    return db.sessions.create.mock.calls[0][0].surface;
  },
};

describe.each(Object.entries(copies))('%s inside an entitlement-gated workspace', (_name, copy) => {
  it('keeps the copy in the workspace for a holder of a granted key', async () => {
    expect(await copy(grantHolder)).toBe(GATED);
  });

  it('keeps the copy in the workspace for a holder of its own entitlement', async () => {
    expect(await copy(requiredHolder)).toBe(GATED);
  });

  it('lands the copy in the main list for a user with neither', async () => {
    expect(await copy(neither)).toBeUndefined();
  });

  it('lands the copy in the main list when the granted key comes with no grant table', async () => {
    expect(await copy(access({ entitlements: [GRANTED] }))).toBeUndefined();
  });
});

describe('resolveCopySurface with copy grants', () => {
  it('refuses an explicit target to a grant-only holder, since a target is a transition', async () => {
    await expect(resolveCopySurface(GATED, GATED, grantHolder, workspaceSurfaces)).rejects.toBeInstanceOf(
      ForbiddenError
    );
    await expect(resolveCopySurface(null, GATED, grantHolder, workspaceSurfaces)).rejects.toBeInstanceOf(
      ForbiddenError
    );
  });

  it('ignores a grant listed for a different workspace', async () => {
    const elsewhere = access({ entitlements: [GRANTED], copyEntitlements: { 'some-other-surface': [GRANTED] } });
    expect(await resolveCopySurface(GATED, undefined, elsewhere, workspaceSurfaces)).toBeUndefined();
  });

  it('falls back to the main list when no access resolver is supplied', async () => {
    expect(await resolveCopySurface(GATED, undefined, undefined, workspaceSurfaces)).toBeUndefined();
  });
});
