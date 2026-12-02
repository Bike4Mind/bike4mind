/**
 * @vitest-environment node
 *
 * Secrets delivered through ECS task secrets must not also be linked or set as plain task
 * environment, and the injected names must match what the app reads (SST_RESOURCE_<Name> via the
 * sst Resource module, or the exact env var for the direct reader).
 *
 * Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readInfra = (file: string) =>
  readFileSync(path.join(REPO_ROOT, 'infra', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const cut = (source: string, start: string, end: string) => {
  const from = source.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from);
  expect(to).toBeGreaterThan(from);
  return source.slice(from, to);
};

const RESOURCE_NAMES = [
  'MONGODB_URI',
  'JWT_SECRET',
  'SESSION_SECRET',
  'SECRET_ENCRYPTION_KEY',
  'SECRET_ENCRYPTION_KEY_PREVIOUS',
  'SECRET_DATA_KEY_WRAPPED',
  'HMAC_SIGNING_SECRET',
  'HMAC_SIGNING_SECRET_PREVIOUS',
  'MEMORY_KEY_SECRET',
  'MEMORY_KEY_SECRET_PREVIOUS',
  'OAUTH_RSA_PRIVATE_KEY',
  'APNS_KEY',
  'FCM_SERVICE_ACCOUNT',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'CHAT_COMPLETION_INTERNAL_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'GITHUB_CLIENT_SECRET',
  'APPLE_PRIVATE_KEY',
  'GITHUB_LAKE_APP_CLIENT_SECRET',
  'GITHUB_LAKE_APP_PRIVATE_KEY',
  'GITHUB_LAKE_APP_WEBHOOK_SECRET',
  'MAIL_PASSWORD',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_ADMIN_API_KEY',
  'TURNSTILE_SECRET_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_ADMIN_API_KEY',
  'XAI_API_KEY',
  'MOONSHOT_API_KEY',
  'DEEPSEEK_API_KEY',
  'OKTA_CLIENT_SECRET',
  'NPM_TOKEN',
  'SLACK_SIGNING_SECRET',
  'SLACK_CLIENT_SECRET',
  'SECOPS_ZAP_DISPATCH_TOKEN',
  'SECOPS_ZAP_INGEST_TOKEN',
  'SECOPS_PROWLER_INGEST_TOKEN',
  'SECOPS_PROWLER_WORKFLOW_TOKEN',
  'SECOPS_ATTACK_SIMULATION_INGEST_TOKEN',
  'RATE_LIMIT_INGEST_TOKEN',
  'NCMEC_API_KEY',
  'E2E_CLEANUP_SECRET',
  'GA_SERVICE_ACCOUNT_KEY',
  'YOUTUBE_API_KEY',
  'LINKEDIN_CLIENT_SECRET',
  'OPTIHASHI_API_TOKEN',
  'OPTIHASHI_WEBHOOK_SECRET',
  'OPTIHASHI_WEBHOOK_SECRET_PREVIOUS',
  'OPTIHASHI_INSTANCE_SERVICE_TOKEN_PREVIOUS',
  'OVERWATCH_INGEST_KEY',
  'SLACK_WEBHOOK_URL',
  'SLACK_ERROR_REPORTING_WEBHOOK_URL',
  'SLACK_ALARMS_WEBHOOK_URL',
  'SLACK_COST_ALARMS_WEBHOOK_URL',
  'OVERWATCH_PRODUCT_INGEST_KEYS',
  'OVERWATCH_PSEUDONYM_SALT',
  'QA_ALARM_SLACK_WEBHOOKS',
];
const ADVANCED_NAMES = [
  'OAUTH_RSA_PRIVATE_KEY',
  'APPLE_PRIVATE_KEY',
  'GITHUB_LAKE_APP_PRIVATE_KEY',
  'GA_SERVICE_ACCOUNT_KEY',
];
const ENV_NAME = 'OPTIHASHI_INSTANCE_SERVICE_TOKEN';
const ORIGIN_ENV_NAME = 'ORIGIN_VERIFY_SECRET';
const SEARXNG_ENV_NAME = 'SEARXNG_SECRET';

const chatCompletion = readInfra('chatCompletion.ts');
const service = cut(chatCompletion, "new sst.aws.Service('ChatCompletion'", '\n});');
const fanout = cut(readInfra('subscriberFanout.ts'), "new sst.aws.Service('subscriberFanoutV2'", '\n});');
const helper = readInfra('ecsSecrets.ts');
const searxng = readInfra('searxng.ts');
const searxngService = cut(searxng, "new sst.aws.Service('Searxng'", '\n  });');

describe('ChatCompletion ECS secrets', () => {
  const nameList = cut(chatCompletion, 'const ecsSecretNames = [', '] as const;');

  it('moves exactly the expected resource names', () => {
    const names = [...nameList.matchAll(/'([A-Z0-9_]+)'/g)].map(m => m[1]);
    expect(names.sort()).toEqual([...RESOURCE_NAMES].sort());
  });

  it('links the remaining secrets and passes the ssm map', () => {
    const link = cut(service, '\n  link: [', '\n  ],');
    expect(link).toMatch(/^\s+\.\.\.linkedSecrets,$/m);
    expect(link).not.toContain('allSecrets');
    expect(service).toMatch(/^\s+ssm: ecsSecretParameters,$/m);
    expect(chatCompletion).toContain('...Object.fromEntries(ecsSecretNames.map(n => [n, secrets[n]])),');
    expect(chatCompletion).toContain('{ advanced: ecsAdvancedSecretNames }');
    const advanced = cut(chatCompletion, 'const ecsAdvancedSecretNames = [', '];');
    const advancedNames = [...advanced.matchAll(/'([A-Z0-9_]+)'/g)].map(m => m[1]);
    expect([...advancedNames].sort()).toEqual([...ADVANCED_NAMES].sort());
    const movedNames = [...nameList.matchAll(/'([A-Z0-9_]+)'/g)].map(m => m[1]);
    expect(advancedNames.filter(n => !movedNames.includes(n))).toEqual([]);
    expect(chatCompletion).toContain(
      'const ecsSecretParameters = ecsSecretGroups && Object.assign({}, ...ecsSecretGroups.map(g => g.ssm));'
    );
  });

  it('sets the parameter version fingerprint as plain environment only when secrets are moved', () => {
    expect(service).toContain(
      '...(ecsSecretGroups ? { ECS_SECRETS_VERSION: ecsSecretsVersion(...ecsSecretGroups) } : {}),'
    );
    expect(chatCompletion).toMatch(/const ecsSecretGroups = \$dev\s+\? undefined/);
  });

  it('excludes the moved secrets from link and keeps the plain link under sst dev', () => {
    expect(chatCompletion).toMatch(/const linkedSecrets = \$dev \? allSecrets : allSecrets\.filter\(/);
    expect(chatCompletion).toContain('...ecsSecretNames.map(n => secrets[n])');
    expect(chatCompletion).toMatch(
      /ecsSecretResources: sst\.Secret\[\] = \[[\s\S]*?secrets\.OPTIHASHI_INSTANCE_SERVICE_TOKEN/
    );
  });

  it('sets the direct-read token as plain environment only under sst dev', () => {
    const env = cut(service, '\n  environment: {', '\n  },');
    const lines = env.split('\n').filter(l => l.includes(ENV_NAME));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/\$dev \?/);
    expect(chatCompletion).toMatch(
      new RegExp(`ecsEnvSecret\\(\\s*'ChatCompletion',\\s*'${ENV_NAME}',\\s*secrets\\.${ENV_NAME}\\.value`)
    );
  });

  it('does not set any moved resource name as plain environment', () => {
    const env = cut(service, '\n  environment: {', '\n  },');
    for (const name of RESOURCE_NAMES) {
      expect(env).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  it('delivers the origin-verify secret as a raw env secret under the same gate as the frontend', () => {
    const env = cut(service, '\n  environment: {', '\n  },');
    expect(env).not.toMatch(new RegExp(`\\b${ORIGIN_ENV_NAME}\\b`));
    expect(chatCompletion).toContain(
      "const originVerifyEnabled = !$dev && process.env.DISABLE_ORIGIN_VERIFY !== 'true';"
    );
    expect(chatCompletion).toMatch(
      new RegExp(
        `\\.\\.\\.\\(originVerifyEnabled\\s*\\?\\s*\\[ecsEnvSecret\\('ChatCompletion', '${ORIGIN_ENV_NAME}', originVerifySecret\\.result\\)\\]\\s*:\\s*\\[\\]\\)`
      )
    );
  });
});

describe('ChatCompletion contributed ECS secrets', () => {
  const env = cut(service, '\n  environment: {', '\n  },');

  it('delivers plain contributed secrets through the same resource-secret group as the moved names', () => {
    expect(chatCompletion).toContain(
      '...Object.fromEntries(contributedSecretRouting.plain.map(n => [n, contributedSecrets[n]])),'
    );
  });

  it('delivers env contributed secrets only as raw env secrets, never also as resource secrets', () => {
    expect(chatCompletion).toMatch(
      /\.\.\.contributedSecretRouting\.env\.map\(\(?n\)? =>\s*ecsEnvSecret\(\s*'ChatCompletion',\s*n,\s*contributedSecrets\[n\]\.value\.apply\(v => v \|\| 'not-configured'\)/
    );
    expect(chatCompletion).not.toMatch(/contributedSecretRouting\.env\.map\(n => \[n, contributedSecrets/);
  });

  it('never hands the env-routed names to ecsResourceSecrets under any spelling', () => {
    const resourceCall = cut(chatCompletion, "ecsResourceSecrets(\n        'ChatCompletion'", '{ advanced:');
    expect(resourceCall.match(/contributedSecrets/g)).toHaveLength(1);
    expect(resourceCall).toContain('contributedSecretRouting.plain.map(n => [n, contributedSecrets[n]])');
    expect(resourceCall).not.toContain('contributedSecretRouting.env');
    expect(resourceCall).not.toMatch(/Object\.(values|entries)\(contributedSecrets\)/);
  });

  it('drops the env-routed names from plain environment outside sst dev', () => {
    expect(env).toContain('...contributedSecretEnvironment({ except: $dev ? [] : contributedSecretRouting.env }),');
  });

  it('excludes every contributed secret from link outside sst dev', () => {
    expect(chatCompletion).toMatch(
      /ecsSecretResources: sst\.Secret\[\] = \[[\s\S]*?\.\.\.Object\.values\(contributedSecrets\),\s*\];/
    );
  });

  it('checks contract levels before contributed secrets are registered', () => {
    const secretsSrc = readFileSync(path.join(REPO_ROOT, 'infra', 'secrets.ts'), 'utf8');
    const gate = secretsSrc.indexOf('assertContractLevels(contributedContractLevels);');
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(gate).toBeLessThan(secretsSrc.indexOf('contributedSecrets', gate + 1));
  });

  it('feeds every group, contributed ones included, into the version fingerprint', () => {
    expect(service).toContain(
      '...(ecsSecretGroups ? { ECS_SECRETS_VERSION: ecsSecretsVersion(...ecsSecretGroups) } : {}),'
    );
    expect(cut(chatCompletion, 'const ecsSecretGroups = $dev', 'const ecsSecretParameters')).toContain(
      'contributedSecretRouting.env.map'
    );
  });
});

describe('contributed secret delivery', () => {
  const sstConfig = readFileSync(path.join(REPO_ROOT, 'sst.config.ts'), 'utf8');
  const generic = readInfra('contributedSecretRouting.ts');

  it('hands every contributeInfra context that receives allSecrets the by-name map', () => {
    const withAll = [...sstConfig.matchAll(/^\s+allSecrets,$/gm)].length;
    const withNamed = [...sstConfig.matchAll(/^\s+allSecrets,\n\s+contributedSecrets,$/gm)].length;
    expect(withAll).toBeGreaterThan(1);
    expect(withNamed).toBe(withAll);
  });

  it('routes through generic registries with no package or product names', () => {
    expect(chatCompletion).toContain('contributedSecretRouting');
    expect(generic).not.toMatch(/premium|optihashi|overwatch|tavern|sentinel/i);
  });
});

describe('Searxng ECS secrets', () => {
  it('delivers the generated secret as a raw env secret instead of plain environment', () => {
    const env = cut(searxngService, '\n    environment: {', '\n    },');
    expect(env).not.toMatch(new RegExp(`\\b${SEARXNG_ENV_NAME}\\b`));
    expect(searxng).toMatch(
      new RegExp(
        `ecsEnvSecret\\(\\s*'Searxng',\\s*'${SEARXNG_ENV_NAME}',\\s*new random\\.RandomPassword\\('SearxngSecret'`
      )
    );
    expect(searxngService).toMatch(/^\s+ssm: secretKey\.ssm,$/m);
  });

  it('sets the parameter version fingerprint as plain environment', () => {
    expect(searxngService).toContain('ECS_SECRETS_VERSION: ecsSecretsVersion(secretKey),');
  });
});

describe('subscriberFanout ECS secrets', () => {
  it('moves MONGODB_URI out of link, with the plain link kept under sst dev', () => {
    expect(fanout).toMatch(/link: \$dev \? \[secrets\.MONGODB_URI, websocketApi\] : \[websocketApi\],/);
    expect(readInfra('subscriberFanout.ts')).toMatch(
      /const fanoutSecrets = \$dev \? undefined : ecsResourceSecrets\('subscriberFanoutV2', \{ MONGODB_URI: secrets\.MONGODB_URI \}\)/
    );
    expect(readInfra('subscriberFanout.ts')).toContain('ssm: fanoutSecrets?.ssm,');
  });

  it('sets the parameter version fingerprint as plain environment only when secrets are moved', () => {
    expect(fanout).toContain('...(fanoutSecrets ? { ECS_SECRETS_VERSION: ecsSecretsVersion(fanoutSecrets) } : {}),');
  });
});

describe('ecsSecrets helper', () => {
  it('exposes parameter versions and builds the fingerprint from versions only', () => {
    expect(helper).toContain('versions.push(parameter.version);');
    expect(helper).toContain('versions: [parameter.version]');
    const fn = cut(helper, 'export function ecsSecretsVersion', '\n}');
    expect(fn).toContain('$interpolate');
    expect(fn).not.toContain('.value');
  });

  it('stores resource secrets as {"value": ...} under SST_RESOURCE_<Name> keyed to the parameter ARN', () => {
    expect(helper).toContain('$jsonStringify({ value: secret.value })');
    expect(helper).toContain('`SST_RESOURCE_${name}`, parameter.arn');
    expect(helper).toContain("type: 'SecureString'");
  });

  it('stores the direct-read env secret raw under its exact env name', () => {
    const fn = cut(helper, 'export function ecsEnvSecret', '\n}');
    expect(fn).toMatch(/^\s+value,$/m);
    expect(fn).not.toContain('sst.Secret');
    expect(fn).toContain('{ [envName]: parameter.arn }');
  });
});
