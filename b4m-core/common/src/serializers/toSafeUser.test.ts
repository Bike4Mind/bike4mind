import { describe, it, expect } from 'vitest';
import type { IUser } from '../types/entities/UserTypes';
import {
  organizationRosterScope,
  toSafeUser,
  toSafeUsers,
  redactUserSecretsForSelf,
  USER_SECRET_FIELDS,
  USER_SECRET_SUBFIELD_PATHS,
  USER_SUBFIELD_REDACTED_FIELDS,
} from './toSafeUser';
import {
  safeUserResponseSchema,
  safeUsersResponseSchema,
  selfUserProfileResponseSchema,
  selfUserResponseSchema,
} from '../schemas/user';

// A user carrying every category of secret. Not every required nested field is
// populated, so cast once here rather than fighting the type in a fixture.
const fullUser = {
  id: 'u1',
  name: 'Jane Doe',
  username: 'jane',
  email: 'jane@example.com',
  photoUrl: 'https://cdn/x.png',
  phone: '+15551234567',
  isOnline: true,
  lastActiveAt: new Date('2026-01-01'),
  password: 'BCRYPT-HASH',
  mfa: { totpEnabled: true, totpSecret: 'TOTP-SECRET', backupCodes: ['BK1', 'BK2'], setupAt: new Date() },
  oauthCredentials: { strategy: 'google', accessToken: 'OAUTH-ACCESS', refreshToken: 'OAUTH-REFRESH' },
  authProviders: [{ id: 'p', strategy: 'saml', accessToken: 'AP-ACCESS', refreshToken: 'AP-REFRESH' }],
  googleDrive: { accessToken: 'GD-ACCESS', refreshToken: 'GD-REFRESH', expiresAt: new Date() },
  atlassianConnect: {
    accessToken: 'ATL-ACCESS',
    refreshToken: 'ATL-REFRESH',
    expiresAt: new Date(),
    siteName: 'acme',
    resources: [],
    connectedAt: new Date(),
    status: 'connected',
  },
  notionConnect: {
    accessToken: 'NOTION-ACCESS',
    workspaceId: 'w',
    workspaceName: 'WS',
    botId: 'b',
    allowedPages: [{ id: 'p1', title: 'Page 1' }],
    excludedPageIds: ['ex1', 'ex2'],
    connectedAt: new Date(),
  },
  slackSettings: { slackUserId: 'U1', slackTeamId: 'T1', slackUserToken: 'SLACK-TOKEN', defaultNotebookId: 'n1' },
  blogIntegration: { apiKey: 'BLOG-KEY', baseUrl: 'https://blog', defaultAuthor: 'Jane' },
  totpLastStep: 56789,
  resetPasswordToken: 'RESET-TOKEN',
  emailVerificationToken: 'EMAILVERIFY-TOKEN',
  pendingEmailToken: 'PENDING-TOKEN',
  pendingEmail: 'new@example.com',
  securityQuestions: [{ question: 'q', answer: 'ANSWER-SECRET' }],
  stripeCustomerId: 'cus_SECRET',
  loginRecords: [{ ip: 'LOGINREC-SECRET', userAgent: 'ua', loginTime: new Date() }],
  userNotes: [{ timestamp: 't', note: 'USERNOTE-SECRET', userName: 'admin' }],
} as unknown as IUser;

// Every secret VALUE that must never appear in any serialized output.
const SECRET_VALUES = [
  'BCRYPT-HASH',
  'TOTP-SECRET',
  'BK1',
  'BK2',
  'OAUTH-ACCESS',
  'OAUTH-REFRESH',
  'AP-ACCESS',
  'AP-REFRESH',
  'GD-ACCESS',
  'GD-REFRESH',
  'ATL-ACCESS',
  'ATL-REFRESH',
  'NOTION-ACCESS',
  'SLACK-TOKEN',
  'BLOG-KEY',
  'RESET-TOKEN',
  'EMAILVERIFY-TOKEN',
  'PENDING-TOKEN',
  'ANSWER-SECRET',
  'cus_SECRET',
  'LOGINREC-SECRET',
  'USERNOTE-SECRET',
];

const expectNoSecretValues = (value: unknown) => {
  const json = JSON.stringify(value);
  for (const secret of SECRET_VALUES) {
    expect(json).not.toContain(secret);
  }
};

describe('toSafeUser', () => {
  it('public scope returns only the public fields, no email, no secrets', () => {
    const safe = toSafeUser(fullUser, 'public');
    expect(safe).toEqual({
      id: 'u1',
      name: 'Jane Doe',
      username: 'jane',
      photoUrl: 'https://cdn/x.png',
      isOnline: true,
      lastActiveAt: fullUser.lastActiveAt,
    });
    expect('email' in safe!).toBe(false);
    expectNoSecretValues(safe);
  });

  it('self scope adds email but nothing else', () => {
    const safe = toSafeUser(fullUser, 'self');
    expect(safe!.email).toBe('jane@example.com');
    expect(Object.keys(safe!).sort()).toEqual(
      ['email', 'id', 'isOnline', 'lastActiveAt', 'name', 'photoUrl', 'username'].sort()
    );
    expectNoSecretValues(safe);
  });

  it('same-org scope adds email + isBanned (org-member "Deactivated" chip) but no secrets', () => {
    const safe = toSafeUser(fullUser, 'same-org');
    expect(safe!.email).toBe('jane@example.com');
    expect('isBanned' in safe!).toBe(true);
    expect(Object.keys(safe!).sort()).toEqual(
      ['email', 'id', 'isBanned', 'isOnline', 'lastActiveAt', 'name', 'photoUrl', 'username'].sort()
    );
    // a banned member's flag propagates so the chip can render
    expect(toSafeUser({ ...fullUser, isBanned: true }, 'same-org')!.isBanned).toBe(true);
    expectNoSecretValues(safe);
  });

  it('org-member scope keeps isBanned but drops email (names-only roster)', () => {
    const safe = toSafeUser({ ...fullUser, isBanned: true }, 'org-member');
    expect(Object.keys(safe!).sort()).toEqual(
      ['id', 'isBanned', 'isOnline', 'lastActiveAt', 'name', 'photoUrl', 'username'].sort()
    );
    expect(safe!.isBanned).toBe(true);
    expect(safe!.name).toBe(fullUser.name);
    expectNoSecretValues(safe);
  });

  it('defaults to public scope', () => {
    expect('email' in toSafeUser(fullUser)!).toBe(false);
  });

  it('maps _id to id when id is absent', () => {
    const safe = toSafeUser({ _id: { toString: () => 'oid-1' }, name: 'X', username: 'x' } as never);
    expect(safe!.id).toBe('oid-1');
  });

  it('returns null for null/undefined input', () => {
    expect(toSafeUser(null)).toBeNull();
    expect(toSafeUser(undefined)).toBeNull();
  });

  it('toSafeUsers drops null entries', () => {
    const out = toSafeUsers([fullUser, null, undefined], 'public');
    expect(out).toHaveLength(1);
    expectNoSecretValues(out);
  });
});

describe('redactUserSecretsForSelf', () => {
  it('withholds private grant assessments from self and public views', () => {
    const user = {
      ...fullUser,
      signupGrantAssessment: {
        band: 'review',
        credits: 0,
        score: 8,
        reasons: ['datacenter'],
        missing: [],
        policyVersion: 'private',
        status: 'evaluated',
      },
    } as IUser;
    expect(redactUserSecretsForSelf(user)).not.toHaveProperty('signupGrantAssessment');
    expect(toSafeUser(user)).not.toHaveProperty('signupGrantAssessment');
    expect(redactUserSecretsForSelf(user, { keepAdminOnly: ['signupGrantAssessment'] })).toHaveProperty(
      'signupGrantAssessment'
    );
  });
  it('keeps the signup grant for its holder but not an admin block on it', () => {
    const grant = {
      stage: 'signup',
      signupCredits: 10,
      unlockCredits: 40,
      creditsReleased: 10,
      nextCondition: 'verification',
    };
    const blocked = { ...fullUser, signupGrant: { ...grant, blocked: { at: new Date() } } } as IUser;
    const out = redactUserSecretsForSelf(blocked) as { signupGrant: Record<string, unknown> };
    expect(out.signupGrant).toEqual(grant);
    expect(out.signupGrant).not.toHaveProperty('blocked');
    const unblocked = redactUserSecretsForSelf({ ...fullUser, signupGrant: grant } as IUser) as {
      signupGrant: unknown;
    };
    expect(unblocked.signupGrant).toEqual(grant);
  });
  it('drops pure-secret fields entirely', () => {
    const self = redactUserSecretsForSelf(fullUser)!;
    // `authProviders` is NOT here: it moved to USER_SUBFIELD_REDACTED_FIELDS, since the
    // settings UI needs its strategy names. Its token subfields are covered below.
    for (const f of [
      'password',
      'oauthCredentials',
      'totpLastStep',
      'resetPasswordToken',
      'emailVerificationToken',
      'pendingEmailToken',
      'securityQuestions',
      'stripeCustomerId',
      'loginRecords',
      'userNotes',
    ]) {
      expect(f in self).toBe(false);
    }
  });

  it('hides throttle and riskSignals from self views unless re-included via keepAdminOnly', () => {
    const flagged = {
      ...fullUser,
      throttle: { tier: 'shadow', reason: 'r', source: 'admin', changedAt: new Date() },
      riskSignals: [{ type: 'signup_honeypot', at: new Date() }],
    } as unknown as IUser;
    const self = redactUserSecretsForSelf(flagged)!;
    expect('throttle' in self).toBe(false);
    expect('riskSignals' in self).toBe(false);
    const admin = redactUserSecretsForSelf(flagged, { keepAdminOnly: ['throttle', 'riskSignals'] })!;
    expect(admin.throttle).toBeDefined();
    expect(admin.riskSignals).toBeDefined();
  });

  it('keeps non-secret profile fields', () => {
    const self = redactUserSecretsForSelf(fullUser)!;
    expect(self.name).toBe('Jane Doe');
    expect(self.email).toBe('jane@example.com');
    expect(self.phone).toBe('+15551234567');
  });

  it('redacts integration TOKEN subfields but keeps status the settings UI needs', () => {
    const self = redactUserSecretsForSelf(fullUser)!;

    const mfa = self.mfa as Record<string, unknown>;
    expect(mfa.totpEnabled).toBe(true);
    expect('totpSecret' in mfa).toBe(false);
    expect('backupCodes' in mfa).toBe(false);

    const gd = self.googleDrive as Record<string, unknown>;
    expect(gd.expiresAt).toBeDefined();
    expect('accessToken' in gd).toBe(false);
    expect('refreshToken' in gd).toBe(false);

    const atl = self.atlassianConnect as Record<string, unknown>;
    expect(atl.siteName).toBe('acme');
    expect(atl.status).toBe('connected');
    expect('accessToken' in atl).toBe(false);
    expect('refreshToken' in atl).toBe(false);

    const notion = self.notionConnect as Record<string, unknown>;
    expect(notion.workspaceName).toBe('WS');
    expect('accessToken' in notion).toBe(false);
    // Page-scoping config (not a token) must survive: the settings UI reads these back
    // and PATCHes them on save, so redacting them wipes the user's exclusions.
    expect(notion.allowedPages).toEqual([{ id: 'p1', title: 'Page 1' }]);
    expect(notion.excludedPageIds).toEqual(['ex1', 'ex2']);

    const slack = self.slackSettings as Record<string, unknown>;
    expect(slack.slackUserId).toBe('U1');
    expect(slack.slackTeamId).toBe('T1');
    expect('slackUserToken' in slack).toBe(false);

    const blog = self.blogIntegration as Record<string, unknown>;
    expect(blog.baseUrl).toBe('https://blog');
    expect('apiKey' in blog).toBe(false);
  });

  it('excludes every secret value from the serialized self-view', () => {
    expectNoSecretValues(redactUserSecretsForSelf(fullUser));
  });

  it('re-includes fields listed in the keep option (for tightly-scoped callers)', () => {
    const kept = redactUserSecretsForSelf(fullUser, { keep: ['securityQuestions'] })!;
    expect(kept.securityQuestions).toEqual([{ question: 'q', answer: '' }]);
    expect(JSON.stringify(kept)).not.toContain('ANSWER-SECRET');
    // credentials are still stripped even with a keep list
    expect('password' in kept).toBe(false);
    expect('resetPasswordToken' in kept).toBe(false);
    expect('stripeCustomerId' in kept).toBe(false);
  });

  it('does not let keep re-admit an admin-only field', () => {
    // The subject of a profile must not get the admin's notes about them back. `keep` is
    // chosen from the subject's point of view, so admin-only fields live behind their own
    // option; the cast is what a caller would have to write to get past the type.
    const kept = redactUserSecretsForSelf(fullUser, {
      keep: ['userNotes'] as unknown as ['securityQuestions'],
    })!;
    expect('userNotes' in kept).toBe(false);
  });

  it('re-includes admin-only fields only via keepAdminOnly', () => {
    const adminView = redactUserSecretsForSelf(fullUser, {
      keep: ['securityQuestions'],
      keepAdminOnly: ['userNotes'],
    })!;
    expect(adminView.userNotes).toBeDefined();
    expect(adminView.securityQuestions).toBeDefined();
    // still not a back door for credentials
    expect('password' in adminView).toBe(false);
  });

  it('returns null for null/undefined input', () => {
    expect(redactUserSecretsForSelf(null)).toBeNull();
    expect(redactUserSecretsForSelf(undefined)).toBeNull();
  });

  it('normalizes a Mongoose-style document via toJSON before redacting', () => {
    const doc = { toJSON: () => fullUser };
    const self = redactUserSecretsForSelf(doc as never)!;
    expect(self.name).toBe('Jane Doe');
    expect('password' in self).toBe(false);
    expectNoSecretValues(self);
  });

  // Invariants that keep the drop-all-then-rebuild guarantee honest: any secret that
  // is NOT a rebuilt integration object must be dropped whole, so a future secret
  // added to USER_SECRET_FIELDS without a rebuild block can never pass through.
  it('USER_SUBFIELD_REDACTED_FIELDS is a strict subset of USER_SECRET_FIELDS', () => {
    const secrets = new Set<string>(USER_SECRET_FIELDS);
    for (const f of USER_SUBFIELD_REDACTED_FIELDS) {
      expect(secrets.has(f)).toBe(true);
    }
  });

  // The signals and reasons say how the score is built, so the scored user must never see them.
  it('never shows a user their own risk score, in any view', () => {
    const scored = {
      ...fullUser,
      riskScore: { score: 70, signals: [], computedAt: new Date(), reviewState: 'pending' },
    } as unknown as IUser;

    expect('riskScore' in redactUserSecretsForSelf(scored)!).toBe(false);
    expect('riskScore' in toSafeUser(scored, 'self')!).toBe(false);
  });

  it('drops a field no list classifies, without relying on the response schema', () => {
    const self = redactUserSecretsForSelf({ ...fullUser, futureCredential: 'x' } as Partial<IUser>)!;
    expect(self).not.toHaveProperty('futureCredential');
  });

  it("keeps toJSON()'s _id and id, drops __v", () => {
    const self = redactUserSecretsForSelf({ _id: 'oid', id: 'oid', __v: 3 } as Partial<IUser>)!;
    expect(self).toEqual({ _id: 'oid', id: 'oid' });
  });

  it('drops every non-rebuilt USER_SECRET_FIELDS entry present on the input', () => {
    const self = redactUserSecretsForSelf(fullUser)!;
    const rebuilt = new Set<string>(USER_SUBFIELD_REDACTED_FIELDS);
    for (const f of USER_SECRET_FIELDS) {
      if (!rebuilt.has(f)) expect(f in self).toBe(false);
    }
  });
});

// RFC #483: toSafeUser is the serializer; safeUserResponseSchema is the response
// contract respond() enforces. These must stay in lockstep -- every serializer
// output must satisfy the schema, so a schema that's too strict can't silently 500
// a live endpoint.
describe('toSafeUser <-> safeUserResponseSchema contract', () => {
  it.each(['public', 'same-org', 'org-member', 'self'] as const)('%s scope output parses against the schema', scope => {
    const safe = toSafeUser(fullUser, scope);
    expect(() => safeUserResponseSchema.parse(safe)).not.toThrow();
  });

  it('the array schema accepts toSafeUsers output', () => {
    const safe = toSafeUsers([fullUser, fullUser], 'same-org');
    expect(() => safeUsersResponseSchema.parse(safe)).not.toThrow();
  });

  it('strips fields not in the schema (defense-in-depth for a raw doc)', () => {
    // Feed the schema a raw-ish object carrying a secret; parse must drop it.
    const parsed = safeUserResponseSchema.parse({
      id: 'u1',
      name: 'Jane Doe',
      username: 'jane',
      photoUrl: null,
      password: 'BCRYPT-HASH',
      stripeCustomerId: 'cus_SECRET',
    });
    expect(parsed).not.toHaveProperty('password');
    expect(parsed).not.toHaveProperty('stripeCustomerId');
    expect(JSON.stringify(parsed)).not.toContain('cus_SECRET');
  });

  it('fails loud when a required field is missing or the wrong type', () => {
    expect(() => safeUserResponseSchema.parse({ id: 'u1', username: 'jane' })).toThrow();
    expect(() => safeUserResponseSchema.parse({ id: 1, name: 'J', username: 'j', photoUrl: null })).toThrow();
  });
});

describe('redactUserSecretsForSelf - authProviders', () => {
  const providers = [
    {
      id: 'okta-sub-1',
      strategy: 'okta',
      accessToken: 'at-secret',
      refreshToken: 'rt-secret',
      oktaIdentityProviderId: 'idp-1',
    },
    { id: 'local-1', strategy: 'local' },
  ];

  it('keeps the linked strategies the settings UI reads', () => {
    // Dropping the array whole made the Okta-linked indicator read false for everyone.
    const out = redactUserSecretsForSelf({ authProviders: providers } as never);

    expect(out?.authProviders).toHaveLength(2);
    expect((out?.authProviders as Array<{ strategy: string }>).map(p => p.strategy)).toEqual(['okta', 'local']);
  });

  it('drops the tokens off every provider', () => {
    const out = redactUserSecretsForSelf({ authProviders: providers } as never);

    for (const provider of out?.authProviders as Array<Record<string, unknown>>) {
      expect(provider).not.toHaveProperty('accessToken');
      expect(provider).not.toHaveProperty('refreshToken');
    }
    expect(JSON.stringify(out)).not.toContain('at-secret');
    expect(JSON.stringify(out)).not.toContain('rt-secret');
  });

  it('allowlists id and strategy only, dropping provider-growth metadata', () => {
    const out = redactUserSecretsForSelf({ authProviders: providers } as never);
    const okta = (out?.authProviders as Array<Record<string, unknown>>)[0];

    // Allowlist like every other block in the serializer: a field added to the provider
    // type does not reach the browser until named here. oktaIdentityProviderId (and the
    // SAML metadata) are no longer serialized.
    expect(okta).toEqual({ id: 'okta-sub-1', strategy: 'okta' });
    expect(okta).not.toHaveProperty('oktaIdentityProviderId');
  });

  it('stays a strict subset of USER_SECRET_FIELDS', () => {
    for (const f of USER_SUBFIELD_REDACTED_FIELDS) {
      expect(USER_SECRET_FIELDS).toContain(f);
    }
  });
});

describe('redactUserSecretsForSelf - slackSettings', () => {
  const slackSettings = {
    slackUserId: 'U1',
    slackTeamId: 'T1',
    slackUserToken: 'slack-secret-token',
    slackUserScopes: ['identity.basic', 'reminders:write'],
    defaultNotebookId: 'nb-1',
    autoCreateNotebook: true,
    notebookNamePrefix: 'daily-',
    lastUsedAgent: 'dev',
    defaultProjectId: 'proj-1',
    agentNotebookRouting: { dev: 'nb-dev' },
    keywordRouting: [{ keyword: 'standup', notebookId: 'nb-standup' }],
    customAgentId: 'agent-1',
    githubNotifications: { enabled: true, githubUsername: 'jane' },
  };

  it('keeps every field the settings UI reads', () => {
    // Dropping any of these breaks SlackIntegrationSection/GitHubNotificationsSection,
    // which read them straight off currentUser.slackSettings.
    const out = redactUserSecretsForSelf({ slackSettings } as never);
    const slack = out?.slackSettings as Record<string, unknown>;

    expect(slack.slackUserId).toBe('U1');
    expect(slack.slackTeamId).toBe('T1');
    expect(slack.defaultNotebookId).toBe('nb-1');
    expect(slack.autoCreateNotebook).toBe(true);
    expect(slack.notebookNamePrefix).toBe('daily-');
    expect(slack.defaultProjectId).toBe('proj-1');
    expect(slack.agentNotebookRouting).toEqual({ dev: 'nb-dev' });
    expect(slack.keywordRouting).toEqual(slackSettings.keywordRouting);
    expect(slack.customAgentId).toBe('agent-1');
    expect(slack.githubNotifications).toEqual({ enabled: true, githubUsername: 'jane' });
  });

  it('drops the token and the fields the settings UI never reads', () => {
    const out = redactUserSecretsForSelf({ slackSettings } as never);
    const slack = out?.slackSettings as Record<string, unknown>;

    expect(slack).not.toHaveProperty('slackUserToken');
    expect(slack).not.toHaveProperty('slackUserScopes');
    expect(slack).not.toHaveProperty('lastUsedAgent');
    expect(JSON.stringify(out)).not.toContain('slack-secret-token');
  });

  it('allowlists exactly the named fields, dropping settings-growth metadata', () => {
    // Allowlist like every other block in the serializer: a field added to the
    // slackSettings type does not reach the browser until named here.
    const out = redactUserSecretsForSelf({ slackSettings } as never);

    expect(out?.slackSettings).toEqual({
      slackUserId: 'U1',
      slackTeamId: 'T1',
      defaultNotebookId: 'nb-1',
      autoCreateNotebook: true,
      notebookNamePrefix: 'daily-',
      defaultProjectId: 'proj-1',
      agentNotebookRouting: { dev: 'nb-dev' },
      keywordRouting: slackSettings.keywordRouting,
      customAgentId: 'agent-1',
      githubNotifications: { enabled: true, githubUsername: 'jane' },
    });
  });
});

// The structural tests above pin block MEMBERSHIP (which top-level fields get
// rebuilt vs. dropped whole); they say nothing about which SUBFIELDS a rebuild block
// keeps. Each case below feeds its block a superset input (allowed fields + token
// fields + one made-up growth field) so this fails the moment a rebuild block starts
// passing through something not on its allowlist.
describe('redactUserSecretsForSelf - rebuild-block allowlists stay pinned', () => {
  const CASES: Array<{ field: string; input: Record<string, unknown>; allowed: string[] }> = [
    {
      field: 'mfa',
      input: {
        totpEnabled: true,
        passkeyEnabled: true,
        setupAt: new Date(),
        lastUsedAt: new Date(),
        totpSecret: 'x',
        backupCodes: ['x'],
        pendingBackupCodes: 'x',
        failedAttempts: 1,
        lastFailedAttempt: new Date(),
        lockedUntil: new Date(),
        futureField: 'x',
      },
      allowed: ['totpEnabled', 'passkeyEnabled', 'setupAt', 'lastUsedAt'],
    },
    {
      field: 'googleDrive',
      input: { expiresAt: new Date(), accessToken: 'x', refreshToken: 'x', futureField: 'x' },
      allowed: ['expiresAt'],
    },
    {
      field: 'atlassianConnect',
      input: {
        siteName: 'acme',
        resources: [],
        status: 'connected',
        connectedAt: new Date(),
        selectedResourceId: 'r1',
        disconnectReason: null,
        accessToken: 'x',
        refreshToken: 'x',
        expiresAt: new Date(),
        pendingSelectionExpiresAt: new Date(),
        futureField: 'x',
      },
      allowed: ['siteName', 'resources', 'status', 'connectedAt', 'selectedResourceId', 'disconnectReason'],
    },
    {
      field: 'notionConnect',
      input: {
        workspaceId: 'w',
        workspaceName: 'WS',
        workspaceIcon: 'icon',
        status: 'connected',
        writeEnabled: true,
        accessMode: 'all',
        allowedPages: [],
        excludedPageIds: [],
        rootPageId: 'r1',
        connectedAt: new Date(),
        disconnectReason: null,
        accessToken: 'x',
        botId: 'x',
        owner: { type: 'user' },
        futureField: 'x',
      },
      allowed: [
        'workspaceId',
        'workspaceName',
        'workspaceIcon',
        'status',
        'writeEnabled',
        'accessMode',
        'allowedPages',
        'excludedPageIds',
        'rootPageId',
        'connectedAt',
        'disconnectReason',
      ],
    },
    {
      field: 'blogIntegration',
      input: {
        baseUrl: 'https://b',
        defaultAuthor: 'Jane',
        defaultTags: ['a'],
        connectedAt: new Date(),
        apiKey: 'x',
        futureField: 'x',
      },
      allowed: ['baseUrl', 'defaultAuthor', 'defaultTags', 'connectedAt'],
    },
    {
      field: 'slackSettings',
      input: {
        slackUserId: 'U1',
        slackTeamId: 'T1',
        defaultNotebookId: 'nb-1',
        autoCreateNotebook: true,
        notebookNamePrefix: 'daily-',
        defaultProjectId: 'proj-1',
        agentNotebookRouting: { dev: 'nb-dev' },
        keywordRouting: [],
        customAgentId: 'agent-1',
        githubNotifications: { enabled: true },
        slackUserToken: 'x',
        slackUserScopes: ['x'],
        slackTeamDomain: 'acme',
        slackDisplayName: 'x',
        slackLinkedAt: new Date(),
        lastUsedAgent: 'x',
        futureField: 'x',
      },
      allowed: [
        'slackUserId',
        'slackTeamId',
        'defaultNotebookId',
        'autoCreateNotebook',
        'notebookNamePrefix',
        'defaultProjectId',
        'agentNotebookRouting',
        'keywordRouting',
        'customAgentId',
        'githubNotifications',
      ],
    },
  ];

  it.each(CASES)('$field rebuild keeps exactly its allowed subfields', ({ field, input, allowed }) => {
    const out = redactUserSecretsForSelf({ [field]: input } as never)!;
    const rebuilt = out[field] as Record<string, unknown>;
    expect(Object.keys(rebuilt).sort()).toEqual([...allowed].sort());
  });

  // The response schema is the second line of defense behind the redactor: fed the
  // RAW integration object, it must strip down to the same allowlist on its own.
  it.each(CASES)(
    'selfUserResponseSchema strips raw $field to the same allowed subfields',
    ({ field, input, allowed }) => {
      const parsed = selfUserResponseSchema.parse({ [field]: input }) as Record<string, unknown>;
      expect(Object.keys(parsed[field] as Record<string, unknown>).sort()).toEqual([...allowed].sort());
    }
  );

  // The same drops, expressed as dotted paths for the users WebSocket projection, which cannot rebuild an object.
  it.each(CASES)(
    'USER_SECRET_SUBFIELD_PATHS lists exactly the $field subfields the rebuild drops',
    ({ field, input, allowed }) => {
      const dropped = Object.keys(input)
        .filter(key => key !== 'futureField' && !allowed.includes(key))
        .map(key => `${field}.${key}`);
      const listed = USER_SECRET_SUBFIELD_PATHS.filter(path => path.startsWith(`${field}.`));
      expect([...listed].sort()).toEqual(dropped.sort());
    }
  );

  it('USER_SECRET_SUBFIELD_PATHS lists exactly the authProviders subfields the per-element rebuild drops', () => {
    const provider = {
      id: 'p1',
      strategy: 'okta',
      accessToken: 'x',
      refreshToken: 'x',
      samlNameId: 'x',
      samlSessionIndex: 'x',
      samlIdentityProviderId: 'x',
      oktaIdentityProviderId: 'x',
      encrypted: true,
    };
    const out = redactUserSecretsForSelf({ authProviders: [provider] } as never)!;
    const kept = Object.keys((out.authProviders as Array<Record<string, unknown>>)[0]);
    const dropped = Object.keys(provider)
      .filter(key => !kept.includes(key))
      .map(key => `authProviders.${key}`);
    const listed = USER_SECRET_SUBFIELD_PATHS.filter(path => path.startsWith('authProviders.'));
    expect([...listed].sort()).toEqual(dropped.sort());
  });

  it('every USER_SECRET_SUBFIELD_PATHS entry sits under a USER_SUBFIELD_REDACTED_FIELDS object', () => {
    const rebuilt: readonly string[] = USER_SUBFIELD_REDACTED_FIELDS;
    for (const path of USER_SECRET_SUBFIELD_PATHS) expect(rebuilt).toContain(path.split('.')[0]);
  });

  // authProviders rebuilds an array, not an object, so it needs its own shape checks rather than a CASES entry.
  // The redactor's per-element rebuild is checked here; the schema's own strip is checked in the next test.
  it('authProviders array elements keep exactly id and strategy', () => {
    const out = redactUserSecretsForSelf({
      authProviders: [
        { id: 'p1', strategy: 'okta', accessToken: 'x', oktaIdentityProviderId: 'idp', futureField: 'x' },
      ],
    } as never)!;
    const provider = (out.authProviders as Array<Record<string, unknown>>)[0];
    expect(Object.keys(provider).sort()).toEqual(['id', 'strategy']);
  });

  it('selfUserResponseSchema strips raw authProviders elements to id and strategy', () => {
    const parsed = selfUserResponseSchema.parse({
      authProviders: [
        { id: 'p1', strategy: 'okta', accessToken: 'x', oktaIdentityProviderId: 'idp', futureField: 'x' },
      ],
    });
    expect(parsed).toEqual({ authProviders: [{ id: 'p1', strategy: 'okta' }] });
  });
});

describe('redactUserSecretsForSelf <-> selfUserResponseSchema contract', () => {
  it('passes the full redacted self-view through unchanged', () => {
    const redacted = redactUserSecretsForSelf(fullUser)!;
    expect(selfUserResponseSchema.parse(redacted)).toEqual(redacted);
  });

  it('the profile schema passes the opted-in profile-edit view through unchanged', () => {
    const redacted = redactUserSecretsForSelf(fullUser, {
      keep: ['securityQuestions'],
      keepAdminOnly: ['userNotes'],
    })!;
    expect(selfUserProfileResponseSchema.parse(redacted)).toEqual(redacted);
  });

  it('the profile schema still never admits loginRecords', () => {
    expect(selfUserProfileResponseSchema.parse(redactUserSecretsForSelf(fullUser))).not.toHaveProperty('loginRecords');
  });

  it('the profile schema rejects stored security answers', () => {
    expect(
      selfUserProfileResponseSchema.safeParse({ securityQuestions: [{ question: 'Pet?', answer: 'secret' }] }).success
    ).toBe(false);
  });

  it('keeps toJSON() identity and timestamp keys, drops __v', () => {
    const parsed = selfUserResponseSchema.parse({
      _id: 'oid',
      id: 'oid',
      __v: 3,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect(Object.keys(parsed).sort()).toEqual(['_id', 'createdAt', 'id', 'updatedAt']);
  });

  it('strips every non-rebuilt secret field, opt-ins included, from a RAW user on its own', () => {
    const parsed = selfUserResponseSchema.parse(fullUser) as Record<string, unknown>;
    for (const field of USER_SECRET_FIELDS) {
      if ((USER_SUBFIELD_REDACTED_FIELDS as readonly string[]).includes(field)) continue;
      expect(parsed).not.toHaveProperty(field);
    }
  });

  it('strips a field IUser does not declare', () => {
    expect(selfUserResponseSchema.parse({ id: 'u1', notAUserField: 'x' })).toEqual({ id: 'u1' });
  });
});

describe('organizationRosterScope', () => {
  const org = {
    userId: 'owner1',
    adminUserIds: ['manager1', 'former-manager'],
    users: [
      { userId: 'manager1', permissions: ['read'] },
      { userId: 'member2', permissions: ['read'] },
    ],
  };

  it.each([
    ['owner', { id: 'owner1' }],
    ['current manager', { id: 'manager1' }],
    ['site admin (staff)', { id: 'staff1', isAdmin: true }],
  ])('gives the %s the full roster with emails', (_role, actor) => {
    expect(organizationRosterScope(actor, org)).toBe('same-org');
  });

  it.each([
    ['plain member', { id: 'member2' }],
    ['stale manager without a users row', { id: 'former-manager' }],
    ['non-admin user flagged isAdmin false', { id: 'member2', isAdmin: false }],
  ])('gives a %s names only', (_role, actor) => {
    expect(organizationRosterScope(actor, org)).toBe('org-member');
  });
});
