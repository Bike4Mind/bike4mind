/**
 * @vitest-environment node
 *
 * Every CloudWatch alarm must reach a topic that something reads. An email subscription delivers
 * nothing until someone clicks its confirmation link, and SNS drops an unconfirmed one after a few
 * days, so a topic whose only subscriber in code is an email address can sit empty in AWS with no
 * deploy-time signal. An alarm routed only to such a topic notifies nobody. This guard requires
 * every literal `alarmActions` list to name at least one topic that is not email-only.
 *
 * Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 * `alarmActions` built from a variable (llmSpend.ts, providerSpend.ts, turnstileAlarms.ts) is not
 * read here; those lists start from dlqAlarmTopic in their own modules and have their own tests.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { balanced, stripComments } from './helpers/infraSource';

const INFRA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIPPED_DIRS = new Set(['__tests__', 'premium-generated', 'node_modules']);

/**
 * Alarms allowed to route only to an email-only topic, keyed `<file>:<topic>`. The WAF handler-DLQ
 * alarms live in us-east-1, where the only Slack-subscribed topic feeds the very Lambda whose DLQ
 * they watch; that topic's email subscription is confirmed. infra/waf.ts is owned outside this repo's
 * alarm pipeline.
 */
const EMAIL_ONLY_EXEMPTIONS = new Set(['waf.ts:wafOobAlarmTopic']);

function infraSources(dir: string = INFRA_DIR): { file: string; source: string }[] {
  return readdirSync(dir).flatMap(entry => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return SKIPPED_DIRS.has(entry) ? [] : infraSources(full);
    if (!entry.endsWith('.ts') || entry.endsWith('.d.ts')) return [];
    return [{ file: path.relative(INFRA_DIR, full), source: stripComments(readFileSync(full, 'utf8')) }];
  });
}

const SOURCES = infraSources();

/** Topic identifiers whose only subscription in code is an email address. */
function emailOnlyTopics(): Set<string> {
  const emailTopics = new Set<string>();
  const otherwiseSubscribed = new Set<string>();
  for (const { source } of SOURCES) {
    for (const match of source.matchAll(/new aws\.sns\.TopicSubscription\(/g)) {
      const call = balanced(source, match.index, '(', ')');
      // `topic: x.arn` or a bare ARN variable (`topic: someTopicArn`).
      const topic = /\btopic:\s*(\w+)(?:!?\.arn)?\s*,/.exec(call)?.[1];
      if (!topic) throw new Error(`Cannot read the topic of a TopicSubscription: ${call.slice(0, 120)}`);
      if (/\bprotocol:\s*['"]email['"]/.test(call)) emailTopics.add(topic);
      else otherwiseSubscribed.add(topic);
    }
    for (const match of source.matchAll(/\b(\w+)!?\.subscribe\(/g)) otherwiseSubscribed.add(match[1]);
  }
  return new Set([...emailTopics].filter(topic => !otherwiseSubscribed.has(topic)));
}

type AlarmRoute = { file: string; topics: string[] };

/** Topic identifiers of every literal `alarmActions: [...]` list. */
function literalAlarmRoutes(): AlarmRoute[] {
  return SOURCES.flatMap(({ file, source }) =>
    [...source.matchAll(/\balarmActions:\s*\[/g)].map(match => {
      const list = balanced(source, match.index, '[', ']');
      const entries = list
        .slice(1, -1)
        .split(',')
        .map(entry => entry.trim())
        .filter(Boolean);
      const topics = entries.map(entry => {
        const topic = /^(\w+)!?\.arn$/.exec(entry)?.[1];
        if (!topic) throw new Error(`${file}: cannot read alarm action "${entry}". Point this guard at the new shape.`);
        return topic;
      });
      return { file, topics };
    })
  );
}

describe('alarm routing', () => {
  const emailOnly = emailOnlyTopics();
  const routes = literalAlarmRoutes();

  it('finds the email-only out-of-band topics and the alarms routed to them', () => {
    // Pins the scanner: if a rename hides these, every assertion below would pass vacuously.
    expect(emailOnly).toContain('oobAlarmTopic');
    expect(emailOnly).toContain('wafOobAlarmTopic');
    expect(routes.some(route => route.topics.includes('oobAlarmTopic'))).toBe(true);
  });

  it('routes no alarm only to email-only topics', () => {
    const silent = routes.filter(
      ({ file, topics }) =>
        topics.every(topic => emailOnly.has(topic)) &&
        !topics.every(topic => EMAIL_ONLY_EXEMPTIONS.has(`${path.basename(file)}:${topic}`))
    );
    expect(silent).toEqual([]);
  });

  it('routes the alarm-relay DLQ alarms to the service-health relay and the email topic', () => {
    const relayDlqRoutes = routes.filter(
      route => route.file === 'dlqAlarms.ts' && route.topics.includes('oobAlarmTopic')
    );
    expect(relayDlqRoutes).toHaveLength(2);
    for (const route of relayDlqRoutes) {
      expect(route.topics).toEqual(['serviceHealthAlarmTopic', 'oobAlarmTopic']);
    }
  });

  it('lets CloudWatch alarms publish to the service-health topic, whose policy replaces the default', () => {
    const source = SOURCES.find(({ file }) => file === 'serviceHealthAlarms.ts')!.source;
    const policy = source.slice(source.indexOf("new aws.sns.TopicPolicy('ServiceHealthAlarmTopicPolicy'"));
    expect(policy).toContain("Principal: { Service: 'events.amazonaws.com' }");
    expect(policy).toContain("Principal: { Service: 'cloudwatch.amazonaws.com' }");
  });

  it('gives every service-health topic policy statement a unique Sid, which SNS requires', () => {
    const source = SOURCES.find(({ file }) => file === 'serviceHealthAlarms.ts')!.source;
    const start = source.indexOf("new aws.sns.TopicPolicy('ServiceHealthAlarmTopicPolicy'");
    const policy = source.slice(start, source.indexOf('\n  });', start));
    const statementCount = policy.match(/Effect: 'Allow'/g)?.length ?? 0;
    const sids = [...policy.matchAll(/Sid: '([^']+)'/g)].map(([, sid]) => sid);
    expect(statementCount).toBeGreaterThan(1);
    expect(sids).toHaveLength(statementCount);
    expect(new Set(sids).size).toBe(sids.length);
  });

  it('fails a production deploy that has no OPS_ALERT_EMAIL instead of leaving the topic empty', () => {
    const source = SOURCES.find(({ file }) => file === 'dlqAlarms.ts')!.source;
    expect(source).toMatch(
      /\} else if \(\$app\.stage === 'production'\) \{\s*throw new Error\(\s*'OPS_ALERT_EMAIL is unset on production/
    );
  });
});
