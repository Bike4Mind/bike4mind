import fs from 'fs';
import path from 'path';
import {
  NOTEBOOK_EXPORT_IMPORTER_KEY,
  SKILL_MARKET_IMPORTER_KEY,
  SKILL_MARKET_OWNER_KEY,
  SKILLS_MEMBER_KEY,
  TEAMS_INVITEE_KEY,
  TEAMS_MANAGER_KEY,
  TEAMS_MEMBER_KEY,
} from '../constants';

export interface TestUser {
  userId: string;
  email: string;
  password: string;
  accessToken: string;
  refreshToken: string;
}

interface TestInviteCode {
  id: string;
  code: string;
}

interface CoreData {
  admin: TestUser;
  manager: TestUser;
  inviteCode?: TestInviteCode;
}

interface TestUsers {
  admin: TestUser;
  user: TestUser;
  manager: TestUser;
  specUsers: Record<string, TestUser>;
  inviteCode?: TestInviteCode;
}

export const AUTH_DIR = path.resolve(__dirname, '../.auth');
const CORE_DATA_PATH = path.resolve(AUTH_DIR, 'core-data.json');
const TEST_RUN_ID_PATH = path.resolve(AUTH_DIR, 'test-run-id');

const SPEC_KEYS = [
  'prompts',
  'notebook',
  'notebookFiles',
  'projects',
  'agents',
  'imageGen',
  'profile',
  'tavern',
  'search',
  'chatHistory',
  'share',
  'chatTools',
  'dataLake',
  'skills',
  'credits',
  'notebookExportBytes',
  // The notebook-export-bytes importer: no project authenticates as it, but it is loaded here so
  // the spec can reach its token through getTestUsers like every other identity.
  NOTEBOOK_EXPORT_IMPORTER_KEY,
  // The skills suite's non-admin user, same arrangement as the importer above.
  SKILLS_MEMBER_KEY,
  'skillMarket',
  // The Skill Market suite's team owner and importer, same arrangement as the importer above.
  SKILL_MARKET_OWNER_KEY,
  SKILL_MARKET_IMPORTER_KEY,
  'teams',
  // The teams suite's member, manager and invitee, same arrangement as the importer above.
  TEAMS_MEMBER_KEY,
  TEAMS_MANAGER_KEY,
  TEAMS_INVITEE_KEY,
  'studio',
  // AI-latency suites (only seeded when AI_LATENCY_RUN=true; getTestUsers skips absent files).
  // Listed here so getTestUsers loads their spec users, which lets specAuthForProject resolve
  // real auth and route their navigations through /auth/success like every other authed suite -
  // otherwise they fall back to cold-loading the single-use refresh cookie and get revoked.
  'aiLatencyShortAnswers',
  'aiLatencyLongAnswers',
  'aiLatencyToolPrompts',
  'aiLatencyIntermediateTools',
];

/**
 * E2E test ID from env, sanitized to alphanumeric. Empty string if unset.
 * Used to isolate test data between multiple testers on shared preview builds.
 */
export function getE2ETestId(): string {
  const id = process.env.E2E_TEST_ID?.replace(/[^a-zA-Z0-9]/g, '') ?? '';
  return id;
}

function ensureAuthDir() {
  if (!fs.existsSync(AUTH_DIR)) {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
  }
}

export function saveTestRunId(id: string): void {
  ensureAuthDir();
  fs.writeFileSync(TEST_RUN_ID_PATH, id);
}

export function getTestRunId(): string {
  if (!fs.existsSync(TEST_RUN_ID_PATH)) {
    throw new Error('Test run ID file not found — core.setup.ts must run first');
  }
  return fs.readFileSync(TEST_RUN_ID_PATH, 'utf-8').trim();
}

// Write-then-rename so parallel projects reading these files never see a truncated file.
function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureAuthDir();
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  fs.renameSync(tmpPath, filePath);
}

export function saveCoreData(data: CoreData): void {
  writeJsonAtomic(CORE_DATA_PATH, data);
}

export function saveSpecUser(key: string, user: TestUser): void {
  writeJsonAtomic(path.resolve(AUTH_DIR, `${key}-data.json`), user);
}

export function getTestUsers(): TestUsers {
  if (!fs.existsSync(CORE_DATA_PATH)) {
    throw new Error('Core data file not found — core.setup.ts must run first');
  }
  const core: CoreData = JSON.parse(fs.readFileSync(CORE_DATA_PATH, 'utf-8'));

  const specUsers: Record<string, TestUser> = {};
  for (const key of SPEC_KEYS) {
    const filePath = path.resolve(AUTH_DIR, `${key}-data.json`);
    if (fs.existsSync(filePath)) {
      specUsers[key] = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    }
  }

  // Backward-compat: 'user' aliases the projects spec user
  const user = specUsers.projects || Object.values(specUsers)[0];

  return {
    admin: core.admin,
    user,
    manager: core.manager,
    specUsers,
    inviteCode: core.inviteCode,
  };
}
