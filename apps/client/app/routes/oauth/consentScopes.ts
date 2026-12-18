import { FEDERATED_ADMIN_STATUS_SCOPE } from '@bike4mind/common';

/**
 * Human-readable labels for the OAuth scopes shown on the consent screen.
 *
 * The scope list on that screen comes from the server (`/api/oauth/code` returns the client's
 * requested scopes, already validated against what the client is registered for), so this map
 * can never be exhaustive: registering a client with a new scope must not require a client
 * release. An unmapped scope is therefore rendered as its raw id with no description - NEVER
 * hidden. Dropping a scope we cannot name would understate what the user is about to grant,
 * which is the one failure mode a consent screen must not have.
 */
export interface ConsentScope {
  /** The raw scope id, always shown so the grant stays auditable. */
  id: string;
  /** Plain-language description, or null when this scope has no mapping yet. */
  label: string | null;
}

const SCOPE_LABELS: Readonly<Record<string, string>> = {
  openid: 'Confirm who you are',
  profile: 'See your name and profile details',
  email: 'See your email address',
  offline_access: 'Stay connected to your account when you are not using the app',
  roles: 'See your roles in this app',
  'ai:chat': 'Use your Bike4Mind credits to generate AI responses',
  'ai:generate': 'Use your Bike4Mind credits to generate AI responses, images, video and audio',
  'ai:decide': 'Use your Bike4Mind credits to answer yes/no, pick-one and rating questions',
  // Keep in sync with the ME_READ description in @bike4mind/server-utils/app/constants/apiKeyScopes.ts.
  'me:read': 'See your name, plan, subscription, credit balance and feature access',
  [FEDERATED_ADMIN_STATUS_SCOPE]: 'See whether you are a Bike4Mind administrator',
  'functions:invoke': 'List and run your functions, and see, allow, and run the functions shared with you',
  'functions:author':
    'Create, read, change, test, and delete your functions, including their code and recent calls, and share them with people found by email address',
  'notebooks:read': 'View your notebooks and sessions',
  'notebooks:write': 'Create and modify your notebooks',
  'files:read': 'View your uploaded files',
  'files:write': 'Upload and modify your files',
  // The MCP connector scopes below: keep in sync with their descriptions in
  // @bike4mind/server-utils/app/constants/apiKeyScopes.ts (consentScopes.test.ts asserts each has a label).
  'datalake:read': 'List and browse the data lakes you can already reach',
  'datalake:query': 'Search your data lakes (uses your Bike4Mind credits)',
  'datalake:write': 'Create and update data lakes, and add, retag or remove their files',
  'artifacts:publish': 'Publish, republish and unpublish your artifacts as web pages',
  'skills:write': 'Create, update and read your skills, and publish them to the Skill Market',
  'projects:read': 'View your projects',
  'projects:write': 'Create, modify, share and delete your projects',
  'agents:read': 'View your agents',
  'bob:read': 'Read your Bob reports and the runs you have left',
  'bob:run': 'Start Bob site reads, comparisons and re-checks (uses your Bike4Mind credits)',
};

/**
 * Maps requested scope ids to display rows, preserving the order the server sent them.
 * `openid` and `profile` are both mapped rather than merged: they are separate grants, and
 * collapsing them would show the user fewer permissions than the client actually receives.
 */
export function toConsentScopes(scopes: readonly string[]): ConsentScope[] {
  return scopes.map(id => ({ id, label: SCOPE_LABELS[id] ?? null }));
}
