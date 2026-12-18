# Runtime pause: queue consumers and scheduled jobs

Pause and resume background work on a deployed stage without a deploy, for example around
database maintenance. The tool is `packages/scripts/src/runtimePause`.

## How it pauses

| What           | Paused by                                              | While paused                                                                                                           |
| -------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Queue consumer | Disabling the Lambda event source mapping on the queue | Messages stay on the queue. Nothing receives them, so their receive count does not move and they do not reach the DLQ. |
| Scheduled job  | Disabling the job's EventBridge schedule rule          | The job does not fire.                                                                                                 |

Both are changes to AWS control-plane state. They do not read MongoDB, so a pause holds while the
database is unavailable.

The pause is not a setting checked inside each handler, for two reasons:

- A handler has to receive a message before it can read a flag, and each receive counts toward
  the DLQ (`retry: 3` on most queues). A paused queue would drain into its DLQ.
- A flag stored in MongoDB cannot be read during MongoDB maintenance, and a read that fails has to
  either run the job anyway or stop all work.

## Commands

Run these from the repo root with AWS credentials for the stage's account. Every command needs
`--stage`. `pause` and `resume` print a plan and change nothing unless you pass `--apply`. Applying
to `production` also needs `--confirm-production`.

```bash
pnpm --filter @bike4mind/scripts runtime-pause status --stage dev
pnpm --filter @bike4mind/scripts runtime-pause pause --stage dev --queue fabFileVectorize --reason "db maintenance" --apply
pnpm --filter @bike4mind/scripts runtime-pause pause --stage dev --all-jobs --reason "db maintenance" --apply
pnpm --filter @bike4mind/scripts runtime-pause resume --stage dev --queue fabFileVectorize --apply
pnpm --filter @bike4mind/scripts runtime-pause resume --stage dev --all-jobs --apply
```

- Names are the SST component names from `infra/` (`new sst.aws.Queue('fabFileVectorize', ...)`
  and `new sst.aws.Cron('spendMonitor', ...)`), matched without regard to case. Use `status` to
  list them, since SST may truncate a very long name. A name that matches nothing fails the whole command before anything changes.
- `--queue` and `--job` can be repeated. `--all-queues` and `--all-jobs` select everything of
  that kind on the stage.
- Re-running the same command is safe, including while a mapping is still settling into its new
  state. Running the opposite command while a mapping is still `Enabling` or `Disabling` can fail
  partway; wait about a minute and re-run, and `status` shows any half-applied state as drift.

## What resume restores

`pause` tags each resource it disables (`b4m:runtime-pause:prior-state=ENABLED`, plus who paused
it, when and why). `resume` re-enables only resources carrying that tag, and then removes the tag.
A mapping or rule that was already disabled before the pause, such as a cron that is off on a
non-production stage, is never tagged, so it stays disabled after resume.

`pause` writes the tag before it disables, and `resume` enables before it removes the tag. A run
that fails halfway therefore leaves a tagged resource that is still enabled. `status` reports that
as drift, and re-running the same command repairs it.

## Deploys re-enable paused resources

A deploy that updates a paused mapping or rule, for example a changed batch size or schedule,
writes its declared state back. That turns it on again and may remove the pause tags. While work
is paused, either freeze deploys to the stage, or run `status` after each deploy and re-run
`pause`.

A deploy that switches a paused cron off (`enabled: false`) can leave the pause tags in place,
and a later `resume` would then turn it back on. Check `status` before resuming after such a
deploy.

`status` exits non-zero when a resource tagged as paused is enabled. It cannot see a resource
whose tags the deploy removed, so after a deploy compare its output with the list you paused.

## Before and after a pause

- In-flight work finishes. A batch that was already being processed when the mapping was disabled
  completes normally, so allow a minute (or the consumer's timeout) before maintenance starts.
- Messages keep aging. SQS deletes a message after the queue's retention period (four days by
  default) whether or not it was paused. Resume before that.
- Event-bus subscribers (rules with an event pattern, including `eventBus.subscribe` in
  `infra/eventBus.ts`) are not pausable. Disabling one drops its events, since EventBridge does
  not hold them, so the tool skips them.
- Self-host deployments do not use Lambda event sources and are not covered.
- `renderJobQueue` is not covered on hosted stages either. The `RenderWorker` Fargate service
  long-polls it (no Lambda event source mapping), so `status` does not list it and `--all-queues`
  does not pause it. Before maintenance that touches MongoDB, scale the `RenderWorker` ECS
  service's desired count to 0, and restore it after. Its failed receives otherwise count toward
  the queue's `retry: 3` and land in `renderJobDLQ`.

## IAM

The operator's role needs:

- `tag:GetResources`
- `lambda:ListEventSourceMappings`, `lambda:UpdateEventSourceMapping`, `lambda:ListTags`,
  `lambda:TagResource` and `lambda:UntagResource`
- `events:DescribeRule`, `events:ListTagsForResource`, `events:EnableRule`,
  `events:DisableRule`, `events:TagResource` and `events:UntagResource`
- `sts:GetCallerIdentity`

`status` and a dry run need only the read actions.
