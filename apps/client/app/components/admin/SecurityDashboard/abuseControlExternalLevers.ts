import type { AbuseControlGroup } from '@bike4mind/common';

export type ExternalLeverKind = 'secret' | 'env' | 'waf' | 'alarm';

export type ExternalLever = {
  group: AbuseControlGroup;
  name: string;
  kind: ExternalLeverKind;
  /** Where it is changed; never its value. */
  where: string;
};

export const EXTERNAL_LEVER_KIND_LABELS: Record<ExternalLeverKind, string> = {
  secret: 'Secret',
  env: 'Deploy variable',
  waf: 'Firewall',
  alarm: 'Alarm threshold',
};

/** Abuse levers that are not admin settings. Values are deliberately absent: only where each one is set. */
export const ABUSE_CONTROL_EXTERNAL_LEVERS: readonly ExternalLever[] = [
  {
    group: 'signup',
    name: 'TURNSTILE_SECRET_KEY',
    kind: 'secret',
    where: 'SST secret declared in infra/secrets.ts. The site key and the on and off switches are settings above.',
  },
  {
    group: 'signup',
    name: 'SIGNUP_CODE_SEND_ALARM_PER_5MIN, SIGNUP_CODE_SEND_ALARM_PER_HOUR',
    kind: 'alarm',
    where: 'Deploy variables read by infra/signupAlarms.ts.',
  },
  {
    group: 'signup',
    name: 'SIGNUP_GRANT_REVIEW_ALARM_PER_5MIN',
    kind: 'alarm',
    where: 'Deploy variable read by infra/signupAlarms.ts.',
  },
  {
    group: 'spend',
    name: 'YOUNG_ACCOUNT_SPEND_ALERT_CREDITS, YOUNG_ACCOUNT_SPEND_ALERT_ACCOUNTS',
    kind: 'env',
    where: 'Deploy variables read by infra/youngAccountSpendAlert.ts.',
  },
  {
    group: 'spend',
    name: 'PROVIDER_SPEND_ALARM_USD_PER_HOUR, PROVIDER_SPEND_ALARM_USD_PER_HOUR_ANTHROPIC',
    kind: 'alarm',
    where: 'Deploy variables read by infra/providerSpend.ts.',
  },
  {
    group: 'spend',
    name: 'PROVIDER_UNPRICED_TOKENS_ALARM_FLOOR, PROVIDER_UNPRICED_TOKENS_ALARM_SHARE_PCT',
    kind: 'alarm',
    where: 'Deploy variables read by infra/providerSpend.ts.',
  },
  {
    group: 'traffic',
    name: 'WAF rate-limit rules',
    kind: 'waf',
    where:
      'Rule definitions in infra/waf.ts and infra/waf/bike4mind-api-protection-dev.json. The production web ACL is named by WAF_WEB_ACL_NAME (infra/wafAssociation.ts).',
  },
  {
    group: 'traffic',
    name: 'emergency-ip-block',
    kind: 'waf',
    where:
      'On a stage with its own web ACL, the rule and IP set come from infra/waf.ts. Stages that attach an external ACL (WAF_WEB_ACL_NAME, including production) define it on that ACL.',
  },
  {
    group: 'traffic',
    name: 'WAF_BLOCKED_IPS',
    kind: 'env',
    where:
      'Deploy variable that only seeds the emergency block set on first create (infra/waf.ts). Stage-owned ACLs only: it has no effect where WAF_WEB_ACL_NAME is set; edit the external ACL there.',
  },
  {
    group: 'traffic',
    name: 'WAF_RATE_EXEMPT_IPS',
    kind: 'env',
    where:
      'Deploy variable applied to the rate-limit exempt set on every deploy (infra/waf.ts), so edits made on the web ACL are overwritten. Stage-owned ACLs only: it has no effect where WAF_WEB_ACL_NAME is set.',
  },
  {
    group: 'traffic',
    name: 'API_KEY_CREATE_ALARM_PER_5MIN',
    kind: 'alarm',
    where: 'Deploy variable read by infra/signupAlarms.ts.',
  },
];
