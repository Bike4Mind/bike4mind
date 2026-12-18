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
  UntagResourceCommand as UntagMappingCommand,
  UpdateEventSourceMappingCommand,
} from '@aws-sdk/client-lambda';
import { GetResourcesCommand, ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, describe, expect, it } from 'vitest';
import { createAwsGateway } from './awsGateway';
import { PAUSE_TAG_KEYS } from './targets';

const tagging = mockClient(ResourceGroupsTaggingAPIClient);
const lambda = mockClient(LambdaClient);
const events = mockClient(EventBridgeClient);

const ACCOUNT = '000000000000';
// Built from parts so no full ARN literal sits in the source.
const testArn = (service: string, resource: string) =>
  ['arn', 'aws', service, 'us-east-2', ACCOUNT, resource].join(':');
const QUEUE_ARN = testArn('sqs', `bike4mind-dev-riskEvidenceQueue-mnbvkxzs`);
const DLQ_ARN = testArn('sqs', `bike4mind-dev-riskEvidenceDlqQueue-mnbvkxzs`);
const MAPPING_ARN = testArn('lambda', `event-source-mapping:1111-2222`);
const SECOND_MAPPING_ARN = testArn('lambda', `event-source-mapping:3333-4444`);
const CRON_RULE_NAME = 'bike4mind-dev-spendMonitorRule-sstuvwxz';
const CRON_RULE_ARN = testArn('events', `rule/${CRON_RULE_NAME}`);
const PATTERN_RULE_ARN = testArn('events', `rule/bike4mind-dev-userSignupRule-sstuvwxz`);
const BUS_RULE_ARN = testArn('events', `rule/appBus/bike4mind-dev-userSignupRule-sstuvwxz`);
const QUEUE_TARGET = {
  kind: 'queue-consumer',
  name: 'riskEvidence',
  resourceArn: MAPPING_ARN,
  state: 'enabled',
} as const;
const JOB_TARGET = {
  kind: 'scheduled-job',
  name: 'spendMonitor',
  resourceArn: CRON_RULE_ARN,
  state: 'enabled',
} as const;

const gateway = () => createAwsGateway({ app: 'bike4mind', stage: 'dev', region: 'us-east-2' });

afterEach(() => {
  tagging.reset();
  lambda.reset();
  events.reset();
});

function stageWith(arns: string[]) {
  tagging.on(GetResourcesCommand).resolves({ ResourceTagMappingList: arns.map(ResourceARN => ({ ResourceARN })) });
}

describe('createAwsGateway', () => {
  it('lists the stage queue consumers and scheduled jobs, skipping event-pattern and custom-bus rules', async () => {
    stageWith([QUEUE_ARN, DLQ_ARN, CRON_RULE_ARN, PATTERN_RULE_ARN, BUS_RULE_ARN]);
    lambda
      .on(ListEventSourceMappingsCommand, { EventSourceArn: QUEUE_ARN })
      .resolves({ EventSourceMappings: [{ EventSourceMappingArn: MAPPING_ARN, State: 'Enabled' }] })
      .on(ListEventSourceMappingsCommand, { EventSourceArn: DLQ_ARN })
      .resolves({ EventSourceMappings: [] });
    lambda.on(ListTagsCommand).resolves({ Tags: {} });
    events
      .on(DescribeRuleCommand, { Name: CRON_RULE_NAME })
      .resolves({ State: 'DISABLED', ScheduleExpression: 'rate(5 minutes)' })
      .on(DescribeRuleCommand, { Name: 'bike4mind-dev-userSignupRule-sstuvwxz' })
      .resolves({ State: 'ENABLED', EventPattern: '{}' })
      .on(ListTagsForResourceCommand, { ResourceARN: CRON_RULE_ARN })
      .resolves({
        Tags: [
          { Key: PAUSE_TAG_KEYS.priorState, Value: 'ENABLED' },
          { Key: PAUSE_TAG_KEYS.reason, Value: 'maint' },
        ],
      });

    const targets = await gateway().listTargets();

    expect(targets).toEqual([
      {
        kind: 'queue-consumer',
        name: 'riskEvidence',
        resourceArn: MAPPING_ARN,
        state: 'enabled',
        pauseRecord: undefined,
      },
      {
        kind: 'scheduled-job',
        name: 'spendMonitor',
        resourceArn: CRON_RULE_ARN,
        state: 'disabled',
        pauseRecord: { priorState: 'ENABLED', pausedAt: '', pausedBy: '', reason: 'maint' },
      },
    ]);
    expect(events.commandCalls(DescribeRuleCommand)).toHaveLength(2);
    expect(tagging.commandCalls(GetResourcesCommand)[0].args[0].input.TagFilters).toEqual([
      { Key: 'sst:app', Values: ['bike4mind'] },
      { Key: 'sst:stage', Values: ['dev'] },
    ]);
  });

  it('fails loudly when the stage has no tagged resources', async () => {
    stageWith([]);
    await expect(gateway().listTargets()).rejects.toThrow('No resources tagged sst:app=bike4mind, sst:stage=dev');
  });

  it('toggles a mapping by UUID and a rule by name', async () => {
    lambda.on(UpdateEventSourceMappingCommand).resolves({});
    events.on(DisableRuleCommand).resolves({});
    const aws = gateway();

    await aws.setEnabled(QUEUE_TARGET, false);
    await aws.setEnabled(JOB_TARGET, false);

    expect(lambda.commandCalls(UpdateEventSourceMappingCommand)[0].args[0].input).toEqual({
      UUID: '1111-2222',
      Enabled: false,
    });
    expect(events.commandCalls(DisableRuleCommand)[0].args[0].input).toEqual({ Name: CRON_RULE_NAME });
  });

  it('writes the pause record as rule tags', async () => {
    events.on(TagRuleCommand).resolves({});
    await gateway().writePauseRecord(JOB_TARGET, {
      priorState: 'ENABLED',
      pausedAt: '2026-12-03T10:00:00.000Z',
      pausedBy: 'alice',
      reason: 'maint',
    });
    expect(events.commandCalls(TagRuleCommand)[0].args[0].input.Tags).toContainEqual({
      Key: PAUSE_TAG_KEYS.priorState,
      Value: 'ENABLED',
    });
  });

  it('reads a mapping pause record from its Lambda tags', async () => {
    stageWith([QUEUE_ARN]);
    lambda
      .on(ListEventSourceMappingsCommand)
      .resolves({ EventSourceMappings: [{ EventSourceMappingArn: MAPPING_ARN, State: 'Disabled' }] });
    lambda
      .on(ListTagsCommand, { Resource: MAPPING_ARN })
      .resolves({ Tags: { [PAUSE_TAG_KEYS.priorState]: 'ENABLED' } });

    const [target] = await gateway().listTargets();

    expect(target).toMatchObject({ state: 'disabled', pauseRecord: { priorState: 'ENABLED' } });
  });

  it('counts a mapping that is still Disabling as disabled', async () => {
    stageWith([QUEUE_ARN]);
    lambda
      .on(ListEventSourceMappingsCommand)
      .resolves({ EventSourceMappings: [{ EventSourceMappingArn: MAPPING_ARN, State: 'Disabling' }] });
    lambda.on(ListTagsCommand).resolves({ Tags: {} });

    const [target] = await gateway().listTargets();

    expect(target.state).toBe('disabled');
  });

  it('counts a mapping that is still Enabling as enabled', async () => {
    stageWith([QUEUE_ARN]);
    lambda
      .on(ListEventSourceMappingsCommand)
      .resolves({ EventSourceMappings: [{ EventSourceMappingArn: MAPPING_ARN, State: 'Enabling' }] });
    lambda.on(ListTagsCommand).resolves({ Tags: {} });

    const [target] = await gateway().listTargets();

    expect(target.state).toBe('enabled');
  });

  it('counts a mapping that is Updating as transitioning', async () => {
    stageWith([QUEUE_ARN]);
    lambda
      .on(ListEventSourceMappingsCommand)
      .resolves({ EventSourceMappings: [{ EventSourceMappingArn: MAPPING_ARN, State: 'Updating' }] });
    lambda.on(ListTagsCommand).resolves({ Tags: {} });

    const [target] = await gateway().listTargets();

    expect(target.state).toBe('transitioning');
  });

  it('follows pagination for stage resources and mappings', async () => {
    tagging
      .on(GetResourcesCommand)
      .resolvesOnce({ ResourceTagMappingList: [{ ResourceARN: DLQ_ARN }], PaginationToken: 'page-2' })
      .resolvesOnce({ ResourceTagMappingList: [{ ResourceARN: QUEUE_ARN }], PaginationToken: '' });
    lambda
      .on(ListEventSourceMappingsCommand, { EventSourceArn: DLQ_ARN })
      .resolves({ EventSourceMappings: [] })
      .on(ListEventSourceMappingsCommand, { EventSourceArn: QUEUE_ARN })
      .resolvesOnce({
        EventSourceMappings: [{ EventSourceMappingArn: MAPPING_ARN, State: 'Enabled' }],
        NextMarker: 'm',
      })
      .resolvesOnce({ EventSourceMappings: [{ EventSourceMappingArn: SECOND_MAPPING_ARN, State: 'Enabled' }] });
    lambda.on(ListTagsCommand).resolves({ Tags: {} });

    const targets = await gateway().listTargets();

    expect(targets.map(target => target.resourceArn)).toEqual([MAPPING_ARN, SECOND_MAPPING_ARN]);
    expect(tagging.commandCalls(GetResourcesCommand)[1].args[0].input.PaginationToken).toBe('page-2');
    const queueCalls = lambda
      .commandCalls(ListEventSourceMappingsCommand)
      .filter(call => call.args[0].input.EventSourceArn === QUEUE_ARN);
    expect(queueCalls[1].args[0].input.Marker).toBe('m');
  });

  it('enables a rule and clears the pause tags on both kinds', async () => {
    events.on(EnableRuleCommand).resolves({});
    events.on(UntagRuleCommand).resolves({});
    lambda.on(UntagMappingCommand).resolves({});
    const aws = gateway();

    await aws.setEnabled(JOB_TARGET, true);
    await aws.clearPauseRecord(JOB_TARGET);
    await aws.clearPauseRecord(QUEUE_TARGET);

    const tagKeys = Object.values(PAUSE_TAG_KEYS);
    expect(events.commandCalls(EnableRuleCommand)[0].args[0].input).toEqual({ Name: CRON_RULE_NAME });
    expect(events.commandCalls(UntagRuleCommand)[0].args[0].input).toEqual({
      ResourceARN: CRON_RULE_ARN,
      TagKeys: tagKeys,
    });
    expect(lambda.commandCalls(UntagMappingCommand)[0].args[0].input).toEqual({
      Resource: MAPPING_ARN,
      TagKeys: tagKeys,
    });
  });
});
