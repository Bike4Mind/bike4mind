import {
  DescribeRuleCommand,
  DisableRuleCommand,
  EnableRuleCommand,
  EventBridgeClient,
  ListTagsForResourceCommand,
  TagResourceCommand as TagRuleCommand,
  UntagResourceCommand as UntagRuleCommand,
} from '@aws-sdk/client-eventbridge';
import {
  LambdaClient,
  ListEventSourceMappingsCommand,
  ListTagsCommand,
  TagResourceCommand as TagMappingCommand,
  UntagResourceCommand as UntagMappingCommand,
  UpdateEventSourceMappingCommand,
  type EventSourceMappingConfiguration,
} from '@aws-sdk/client-lambda';
import { GetResourcesCommand, ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import type { RuntimePauseGateway } from './run';
import {
  PAUSE_TAG_KEYS,
  pauseRecordFromTags,
  pauseRecordToTags,
  queueNameFromArn,
  ruleNameFromPhysicalName,
  type ActivationState,
  type PauseTarget,
} from './targets';

export type AwsGatewayConfig = { app: string; stage: string; region: string };

function arnService(arn: string): string | undefined {
  return arn.split(':')[2];
}

function lastArnSegment(arn: string, separator: string): string {
  return arn.split(separator).at(-1) ?? arn;
}

// Disabling and Enabling settle within about a minute; counting them as their destination keeps a
// re-run straight after pause or resume a no-op instead of a BLOCKED exit.
function mappingState(state: string | undefined): ActivationState {
  if (state === 'Enabled' || state === 'Enabling') return 'enabled';
  if (state === 'Disabled' || state === 'Disabling') return 'disabled';
  return 'transitioning';
}

// Discovery makes a few hundred sequential calls; ride out control-plane throttling.
const MAX_ATTEMPTS = 10;

/** Default-bus rules are `rule/<name>`; a custom bus adds a segment, and only default-bus rules carry schedules. */
function defaultBusRuleName(ruleArn: string): string | undefined {
  const path = ruleArn.split(':rule/')[1];
  return path && !path.includes('/') ? path : undefined;
}

export function createAwsGateway(config: AwsGatewayConfig): RuntimePauseGateway {
  const clientConfig = { region: config.region, maxAttempts: MAX_ATTEMPTS };
  const tagging = new ResourceGroupsTaggingAPIClient(clientConfig);
  const lambda = new LambdaClient(clientConfig);
  const events = new EventBridgeClient(clientConfig);
  const sts = new STSClient(clientConfig);

  // SST stamps every resource with sst:app and sst:stage, so one tag query scopes discovery to the stage.
  async function listStageResourceArns(): Promise<string[]> {
    const arns: string[] = [];
    let paginationToken: string | undefined;
    do {
      const page = await tagging.send(
        new GetResourcesCommand({
          TagFilters: [
            { Key: 'sst:app', Values: [config.app] },
            { Key: 'sst:stage', Values: [config.stage] },
          ],
          ResourceTypeFilters: ['sqs', 'events:rule'],
          PaginationToken: paginationToken,
        })
      );
      for (const mapping of page.ResourceTagMappingList ?? []) {
        if (mapping.ResourceARN) arns.push(mapping.ResourceARN);
      }
      paginationToken = page.PaginationToken || undefined;
    } while (paginationToken);
    return arns;
  }

  async function listMappings(queueArn: string): Promise<EventSourceMappingConfiguration[]> {
    const mappings: EventSourceMappingConfiguration[] = [];
    let marker: string | undefined;
    do {
      const page = await lambda.send(new ListEventSourceMappingsCommand({ EventSourceArn: queueArn, Marker: marker }));
      mappings.push(...(page.EventSourceMappings ?? []));
      marker = page.NextMarker;
    } while (marker);
    return mappings;
  }

  async function queueConsumers(queueArn: string): Promise<PauseTarget[]> {
    const targets: PauseTarget[] = [];
    for (const mapping of await listMappings(queueArn)) {
      const mappingArn = mapping.EventSourceMappingArn;
      if (!mappingArn) continue;
      const { Tags = {} } = await lambda.send(new ListTagsCommand({ Resource: mappingArn }));
      targets.push({
        kind: 'queue-consumer',
        name: queueNameFromArn(queueArn),
        resourceArn: mappingArn,
        state: mappingState(mapping.State),
        pauseRecord: pauseRecordFromTags(Tags),
      });
    }
    return targets;
  }

  async function scheduledJob(ruleArn: string): Promise<PauseTarget | undefined> {
    const ruleName = defaultBusRuleName(ruleArn);
    if (!ruleName) return undefined;
    const description = await events.send(new DescribeRuleCommand({ Name: ruleName }));
    // Event-pattern rules are skipped: disabling one drops its events, since EventBridge does not queue them.
    if (!description.ScheduleExpression) return undefined;
    // Read tags from EventBridge itself: the tagging API is an index that can lag a fresh tag write.
    const { Tags = [] } = await events.send(new ListTagsForResourceCommand({ ResourceARN: ruleArn }));
    const tags = Object.fromEntries(Tags.map(tag => [tag.Key ?? '', tag.Value ?? '']));
    return {
      kind: 'scheduled-job',
      name: ruleNameFromPhysicalName(ruleName),
      resourceArn: ruleArn,
      state: description.State === 'DISABLED' ? 'disabled' : 'enabled',
      pauseRecord: pauseRecordFromTags(tags),
    };
  }

  return {
    async listTargets() {
      const arns = await listStageResourceArns();
      if (arns.length === 0) {
        throw new Error(
          `No resources tagged sst:app=${config.app}, sst:stage=${config.stage} in ${config.region}. Check --stage, --region and your AWS credentials.`
        );
      }
      const targets: PauseTarget[] = [];
      for (const arn of arns) {
        if (arnService(arn) === 'sqs') {
          targets.push(...(await queueConsumers(arn)));
        } else {
          const job = await scheduledJob(arn);
          if (job) targets.push(job);
        }
      }
      return targets.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    },

    async setEnabled(target, enabled) {
      if (target.kind === 'queue-consumer') {
        await lambda.send(
          new UpdateEventSourceMappingCommand({ UUID: lastArnSegment(target.resourceArn, ':'), Enabled: enabled })
        );
        return;
      }
      const name = lastArnSegment(target.resourceArn, '/');
      await events.send(enabled ? new EnableRuleCommand({ Name: name }) : new DisableRuleCommand({ Name: name }));
    },

    async writePauseRecord(target, record) {
      const tags = pauseRecordToTags(record);
      if (target.kind === 'queue-consumer') {
        await lambda.send(new TagMappingCommand({ Resource: target.resourceArn, Tags: tags }));
        return;
      }
      await events.send(
        new TagRuleCommand({
          ResourceARN: target.resourceArn,
          Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
        })
      );
    },

    async clearPauseRecord(target) {
      const tagKeys = Object.values(PAUSE_TAG_KEYS);
      if (target.kind === 'queue-consumer') {
        await lambda.send(new UntagMappingCommand({ Resource: target.resourceArn, TagKeys: tagKeys }));
        return;
      }
      await events.send(new UntagRuleCommand({ ResourceARN: target.resourceArn, TagKeys: tagKeys }));
    },

    async callerIdentity() {
      const identity = await sts.send(new GetCallerIdentityCommand({}));
      return identity.Arn ?? 'unknown';
    },
  };
}
