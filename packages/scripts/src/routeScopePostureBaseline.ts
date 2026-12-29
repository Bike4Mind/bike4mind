import type { ScopeBaseline } from './routeScopePosture';

// Never add to this: an entry missing here is how an added legacyUnscoped route is caught.
const LEGACY_SEED = `
0014144d7a31 00459418c5d4 0082e20e5e16 012943bc9f1f 015fe5574654 019613c66472 01e76397a5b1 025026e73656
02a9a8784972 02db23b9c09d 02eb81a2d4be 03ae80759d70 0499f2fb2938 04c2eb056241 059f95b85ce8
069c0fd3979b 0788614b3938 07c79827305e 07dcf88475fe 085a16311592 085f7b671c0e 08e7e98a46ea
0c88b6367241 0d6ae17c640a 0e4aea3f65e2 0f41949eaec1
1072c65e46a4 10dbc40ebbe9 10f24ae25362 115f3f769671 12482b7e1ad0 129566209214 1321a72682a9
1684e10bfdb3 17e8900be450 194285aca1ba 1aaca6dce28e 1bb806fd997f
1bc6f6451909 206ac1b5c273 23c5dbe38c62
243cad0a8ac5 25067d35251b 258fbe859b6d 25bcdf101b50 25ce8ddf9d2b
29051873ed26 2920ec150470 2a04f7bff6fe 2bf7b61bed84 2bff116a55f5 2c025eb3b73c
2c901735a4cb 2d305da3cdc4 2d3670ecd606 2e37fbac941b
2ef37c2e2c94 2f0ab631adc3 2f234de390db 2f91883ed973
32f2089e6d27 3463552d7759 350efa8ccb14 35884ed714cb 3781b2e67763
37a70e432b71 37cba665495b 3979778768d8 3a6efe7298ed 3aa0321b6274
3df999299a2d 3e3eaf9cd77c 3e4176be1c48 3effb03d9325
40f556547602 413f7c8082e4 419f21991350 41a8f5c2b662 41f918864b1c 42e07254368d 434a8e4932ed
43d112295f48 46bd586deb06 49bddae03ab9 4b1fbd0505df 4b38e95bd3e3 4b56c2365175
4bd858496fa6 4be8154314f1 5086931d9a00
51423d9e0878 51947f2b1cdb 51cf666f59e7 53d06dab635c
545593ba3989 548b1206f618 55b27aa4d619 5605b2684050 58e7cd021cb6 5a5583cb1274
5d5074ebd89b 60ffb54be1c8 64bf2def6df8 65a4fc3788a6
66a1f13bee09 66b8806c19b4 694c40e91bf8 6a032237a84b 6cc07f5224fa 6d4d6131f033
6e4748fb4c51 6e5c5d7e8628 6ed0cb009120 6f6415cc0c9e 704dec55a202
71962a5dc759 747dbc66d426 759e9e7d0711
76467e0ca19b 777dd2c3b707 77d0050dc89d 793331087f34 795061ea8886
79ea94f9b88b 7a0b85223940 7a50ea2ea194 7ce094888133
80c347fac5c3 87151090a57a 887df910134d 8a6e6e9471e0 8ad42d260760
8cba600510be 9010936ef52e 9055466fcd66 915da41cefea 915f3bafe4aa
9254086e6ed4 94bbfbdc2d93 964d26f17aa0
9753176e5bb6 979461b1272f 98fb4183f353 994a7f7c9794
99fa0c084e36 9a1ff7e1d12e 9a4341780250 9cfe2eb5678c 9e33e2f983fb 9edad7f1553a
9f37736e6fd4 9f3c722a7f67 9f3d3f1ad7fd 9fe9a48f4854 a16323739af9 a18d2ff783bc a280c00afed4 a2a7c12f14d5
a3f668fd4337 a506d4524398 a55e1ffa0a01 a5c186a4566f a60937820a10 a71db4c94101
a72eeda922cd a83f1d351296 a85ea22e23aa a8d5a258a0c1 a9971548b046 aada9ea4dafb ab12e849ff49
ab42063db17b acd55bc542a0 adacd7acc19b ae16bf8273b5 b1697044be20 b23231a84d81
b40ffa3a1dbf b41b44ce4353 b4a4a2b7ffc8 b6b845a3bc97 b7b736e1f21b b82d70b355a2
baf01b51e4b7 bb2d0b43d52a beef1bc8cb2d c0adb9f551c2
c4fae3cb4fe3 c540d14fc295
c9e85a6882b7 cb023f64b05c cd0d66e9428d
cf3724707a21 cf69d9fa323d d044ae74b577 d1700eeb02c3
d312a05b0b11 d3e467aeaff4 d3eaab3ea5bc d62a191ecb73 d6ea87dfd1f3 d72c4c7fb8cb d7d544e14816
d8960e4f9824 d935bc3fc33f d9ef50186023 db2f2ec79ba9 db38b5af6ebf dba77c4f75e1 decee2b17e42
e1f44ac43bb5 e23d092bb96b e45612c7685b e46ab1a21ce4
e57e7baff157 e595cbe31df0 e5b445a66b3b ea1c26f079c0 ea47451367b2 eb064860e4cb eb393164d18a
eb489128dd54 eb8ffcc904f4 ec21ea5d7155 ee1a91584891 f01fbbb5a514
f077a8409874 f2a758fff8dc f2b0a5d37469 f3eaddde86e8 f582657aa6d2
f7b1abb973f8 f87ac4f79b9c f968e17e377e f9b399174d48
fab5d2fb8c6e fad1aeec6013 fbb811957a79 fc6ae97a0af2 ff38b81ff8b8
`;

/** Checked by checkRouteScopePosture.test.ts; see routeScopePosture.ts for what each list means. */
export const ROUTE_SCOPE_BASELINE: ScopeBaseline = {
  legacyUnscoped: [
    '/api/[type]/[id]',
    '/api/[type]/[id]/invites',
    '/api/[type]/[id]/revokeSharing',
    '/api/[type]/[id]/updateSharing',
    '/api/activities',
    '/api/agent-executions',
    '/api/ai/classify-intent',
    '/api/ai/test-realtime-voice',
    '/api/ai/voice-sessions',
    '/api/analytics/log-event',
    '/api/api-keys/[id]/delete',
    '/api/api-keys/[id]/set-active',
    '/api/api-keys/create',
    '/api/app-files/[id]/upload',
    '/api/app-files/delete',
    '/api/app-files/generate-presigned-url',
    '/api/app-files/get-file-url',
    '/api/app-files/update-tags',
    '/api/auth/github/authorize',
    '/api/auth/github/disconnect',
    '/api/auth/mfa/status',
    '/api/auth/trusted-devices',
    '/api/auth/trusted-devices/[id]',
    '/api/auth/unlink',
    '/api/blog-integration',
    '/api/blog/enhance',
    '/api/blog/generate-image-prompt',
    '/api/blog/presign-image-upload',
    '/api/blog/proxy-fabfile-image',
    '/api/blog/publish',
    '/api/briefcase/prompts',
    '/api/briefcase/prompts/[id]',
    '/api/business-links',
    '/api/business-links/[id]',
    '/api/business-links/category',
    '/api/business-links/category/[id]',
    '/api/business-links/import',
    '/api/cc-bridge/command',
    '/api/cc-bridge/download',
    '/api/cc-bridge/events',
    '/api/cc-bridge/pair',
    '/api/chat-completion-status',
    '/api/deep-agent/agents',
    '/api/deep-agent/agents/[agentId]',
    '/api/deep-agent/mission-counts',
    '/api/elabs/ready',
    '/api/elabs/voice',
    '/api/elabs/voice/[id]',
    '/api/elabs/voice/[id]/set-active',
    '/api/email/cancel-change',
    '/api/email/resend-verification',
    '/api/email/send',
    '/api/email/send-verification',
    '/api/entitlements',
    '/api/external-image',
    '/api/fabfiles/[id]/apply-auto-rename',
    '/api/fabfiles/[id]/apply-edit',
    '/api/fabfiles/[id]/auto-rename',
    '/api/fabfiles/[id]/edit',
    '/api/favorites/check',
    '/api/feedback',
    '/api/feedback/[id]/delete',
    '/api/feedback/[id]/read',
    '/api/feedback/[id]/update',
    '/api/friends',
    '/api/friends/[id]',
    '/api/friends/[id]/respond',
    '/api/friends/by-user/[id]',
    '/api/gears/stamp',
    '/api/google-drive/callback',
    '/api/google-drive/connect',
    '/api/google-drive/disconnect',
    '/api/groups',
    '/api/help',
    '/api/help/chat',
    '/api/help/chat-feedback',
    '/api/help/event',
    '/api/help/feedback',
    '/api/help/my-feedback',
    '/api/help/recently-viewed',
    '/api/image-templates',
    '/api/image-templates/[id]',
    '/api/image-templates/[id]/use',
    '/api/import-history-jobs',
    '/api/import-history-jobs/[id]',
    '/api/import-history-jobs/[id]/retry',
    '/api/import-history/upload',
    '/api/inbox',
    '/api/inbox/[id]/delete',
    '/api/inbox/create',
    '/api/inbox/read',
    '/api/integrations/[integration]/rotate-token',
    '/api/invites',
    '/api/invites/[id]',
    '/api/invites/[id]/accept',
    '/api/invites/[id]/refuse',
    '/api/lattice/chat',
    '/api/lattice/models',
    '/api/lattice/models/[id]',
    '/api/lattice/models/[id]/entities',
    '/api/lattice/models/[id]/hydrate',
    '/api/lattice/models/[id]/rules',
    '/api/lattice/models/[id]/values',
    '/api/logout',
    '/api/mcp-servers',
    '/api/mcp-servers/[id]',
    '/api/mcp-servers/[id]/connect',
    '/api/mcp-servers/[id]/disconnect',
    '/api/mcp-servers/atlassian/cancel-selection',
    '/api/mcp-servers/atlassian/connect',
    '/api/mcp-servers/atlassian/disconnect',
    '/api/mcp-servers/atlassian/finalize',
    '/api/mcp-servers/atlassian/pending-resources',
    '/api/mcp-servers/notion/connect',
    '/api/mcp-servers/notion/disconnect',
    '/api/mcp-servers/notion/pages',
    '/api/mcp-servers/notion/settings',
    '/api/mcp/delete-attachment',
    '/api/mcp/download-attachment',
    '/api/mcp/github/repositories',
    '/api/mcp/github/status',
    '/api/mementos/[id]/delete',
    '/api/mementos/[id]/update',
    '/api/mementos/create-batch',
    '/api/mementos/delete-all',
    '/api/mementos/groom',
    '/api/memory/[kind]/[id]',
    '/api/memory/[kind]/[id]/events',
    '/api/modals',
    '/api/modals/[id]/delete',
    '/api/modals/[id]/update',
    '/api/modals/create',
    '/api/models/stats',
    '/api/notebooks/curate',
    '/api/notebooks/curate/[sessionId]',
    '/api/notebooks/download',
    '/api/notebooks/export',
    '/api/notebooks/import',
    '/api/notebooks/import/upload',
    '/api/organizations/[id]/addUser',
    '/api/organizations/[id]/admins',
    '/api/organizations/[id]/feedback-report',
    '/api/organizations/[id]/feedback-report/[feedbackId]',
    '/api/organizations/[id]/feedback-report/items',
    '/api/organizations/[id]/feedback-summary',
    '/api/organizations/[id]/groups',
    '/api/organizations/[id]/groups/[groupId]',
    '/api/organizations/[id]/groups/[groupId]/members',
    '/api/organizations/[id]/groups/[groupId]/members/[userId]',
    '/api/organizations/[id]/integrations/slack',
    '/api/organizations/[id]/integrations/slack/connect',
    '/api/organizations/[id]/members',
    '/api/organizations/[id]/pendingUsers',
    '/api/organizations/[id]/upload-logo',
    '/api/organizations/create-dev',
    '/api/organizations/stats',
    '/api/organizations/subscriptions/subscribe',
    '/api/organizations/subscriptions/update-seats',
    '/api/organizations/users',
    '/api/prompts/[id]/delete',
    '/api/prompts/[id]/update',
    '/api/prompts/get-by-name',
    '/api/publish/[publicId]/restore',
    '/api/publish/[publicId]/revise',
    '/api/publish/annotations/[publicId]/[id]',
    '/api/publish/annotations/[publicId]/can-comment',
    '/api/publish/artifacts/[id]/report',
    '/api/publish/fabfile',
    '/api/publish/reply',
    '/api/publish/tags',
    '/api/publish/view',
    '/api/quests/[id]/check-timeout',
    '/api/quests/[id]/client-timing',
    '/api/reg-invites/delete',
    '/api/research/agents/[id]',
    '/api/research/agents/[id]/files',
    '/api/research/agents/[id]/tasks/[taskId]',
    '/api/research/agents/[id]/tasks/[taskId]/data/[dataId]',
    '/api/research/agents/[id]/tasks/[taskId]/retry',
    '/api/research/data/files',
    '/api/roll',
    '/api/security/api-usage',
    '/api/security/user-recent',
    '/api/sessions/[id]/agents',
    '/api/sessions/[id]/agents/[agentId]/config',
    '/api/sessions/[id]/agents/configs',
    '/api/sessions/[id]/agents/trigger-proactive-messages',
    '/api/sessions/[id]/auto-rename',
    '/api/sessions/[id]/chat/[messageId]/fork',
    '/api/sessions/[id]/chat/[messageId]/snip',
    '/api/sessions/[id]/chat/stop-reply',
    '/api/sessions/[id]/favorite',
    '/api/sessions/[id]/summary',
    '/api/sessions/[id]/tag',
    '/api/sessions/[id]/tool-approvals',
    '/api/sessions/count',
    '/api/sessions/download',
    '/api/sessions/favorites',
    '/api/sessions/recent-proactive-messages',
    '/api/sessions/shared',
    '/api/slack/oauth/user-link/initiate',
    '/api/slack/oauth/workspaces',
    '/api/slack/workspace/[workspaceId]',
    '/api/stripe/portal',
    '/api/stripe/start-payment',
    '/api/subscriptions/[ownerType]/[ownerId]',
    '/api/subscriptions/checkout-session',
    '/api/subscriptions/own',
    '/api/subscriptions/subscribe',
    '/api/system-prompts/activatable',
    '/api/users/[id]/activities',
    '/api/users/[id]/agents',
    '/api/users/[id]/collections',
    '/api/users/[id]/docx-template',
    '/api/users/[id]/email-settings',
    '/api/users/[id]/friend-requests',
    '/api/users/[id]/friends',
    '/api/users/[id]/ingested-emails',
    '/api/users/[id]/moderation-appeal',
    '/api/users/[id]/organization',
    '/api/users/[id]/organizations',
    '/api/users/[id]/projects',
    '/api/users/[id]/slack-settings',
    '/api/users/[id]/telemetry-export',
    '/api/users/[id]/userInvites',
    '/api/users/activities/recent',
    '/api/users/by-email/[email]',
    '/api/users/me/sessions',
    '/api/users/me/sessions/revoke-others',
    '/api/users/tags',
    '/api/webhooks/deliveries',
    '/api/webhooks/deliveries/[id]/retry',
    '/api/webhooks/github/subscriptions',
    '/api/webhooks/github/subscriptions/[id]',
    '/api/webhooks/jira/subscriptions',
    '/api/webhooks/jira/subscriptions/[id]',
    '/api/work-items',
    '/api/work-items/[id]',
    '/api/work-items/graph',
    '/api/work-items/ready',
  ],
  legacySeed: new Set(LEGACY_SEED.split(/\s+/).filter(Boolean)),
  reviewedUnscoped: {
    '/api/analytics/desktop-download':
      'Anonymous by design: optionalJwtAuth reads a Bearer JWT only to attribute the click, and never an API key.',
    '/api/publish/event':
      'Anonymous by design: optionalJwtAuth reads a Bearer JWT only to leave the owner out, and never an API key.',
  },
  unclassified: {
    '/api/mcp': 'several baseApi routers in one file; scopes are read as their union',
  },
};
