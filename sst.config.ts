/// <reference path="./.sst/platform/config.d.ts" />

export default $config({
  app(input) {
    // `production` and `shared-dev` are the permanent stages: state is retained and
    // `sst remove` is blocked.
    const permanent = ['production', 'shared-dev'].includes(input?.stage);
    // Purge is narrower than `permanent` on purpose. It runs SST's Purge() on a
    // successful `sst remove`, which deletes the stage's secrets AND its encryption
    // passphrase - unrecoverable (sst/sst#6593).
    //
    // This is an ALLOWLIST of stages that are genuinely disposable, not a
    // denylist of the ones we remembered to protect. Only preview stages
    // (`pr####` or `pr-<tag>-####`) qualify: CI creates and destroys those per pull request. The
    // pattern below is pinned to the shared preview rule by a test. Written as a
    // denylist, every stage was purgeable unless somebody thought to exclude it,
    // so the blast radius grew silently as stages were added - a future `qa` or
    // `demo`, a second staging box, or a typo like `--stage de` would each have
    // destroyed secrets on `sst remove`.
    //
    // Deliberately NOT purgeable: the permanent stages, the shared STAGING box
    // `dev` (see isStagingStage / PRODUCTION_STAGES in infra/constants.ts), the
    // long-dormant `bike4mind` stage, and every personal stage. Personal stages
    // WERE purgeable under the denylist; that is an intentional change, and it
    // means removing one now leaves its secrets and passphrase in SSM rather
    // than destroying them. Narrowing that back to a maintained roster of
    // developer stage names is a separate decision.
    const purgeable = /^pr(?:\d+|-[a-z]+-\d+)$/.test(input?.stage ?? '');
    return {
      name: process.env.SEED_APP_NAME || 'bike4mind',
      removal: permanent ? 'retain' : 'remove',
      protect: permanent,
      home: 'aws',
      // Without this SST keeps every completed snapshot forever AND every
      // noncurrent version of the mutable current-state object. On 2026-08-04
      // `app/bike4mind/dev.json` alone held 621,505 noncurrent versions /
      // 8.51 TiB — 31% of the whole state bucket. Pruning runs after each
      // successful update for that stage only. See sst/sst#6925.
      state: {
        retention: 30,
        purge: purgeable,
      },
      watch: ['infra', 'apps', 'packages', 'b4m-core'],
      providers: {
        aws: {
          region: 'us-east-2',
        },
        random: '4.18.3',
        // Same version SST's own platform depends on; infra/nextServerImage.ts runs docker through it.
        command: '1.0.1',
      },
    };
  },
  async run() {
    // Registered ahead of every resource so the transform reaches all roles; a role that sets its own boundary keeps it.
    const { workloadBoundaryEnabled, workloadBoundaryArn } = await import('./infra/workloadBoundary');
    if (workloadBoundaryEnabled()) {
      const callerIdentity = aws.getCallerIdentityOutput({});
      $transform(aws.iam.Role, args => {
        args.permissionsBoundary =
          args.permissionsBoundary ??
          $util
            .all([aws.getPartitionOutput().partition, callerIdentity.accountId])
            .apply(([partition, accountId]) => workloadBoundaryArn(partition, accountId));
      });
    }
    // Optional native/heavy peer deps that libraries lazy-import but which no
    // runtime path exercises today — marked external for EVERY Lambda Function
    // so esbuild never tries to bundle/resolve them (external-only, no
    // `install`; if a runtime path is later activated, the specific Function
    // must add `install: [...]` to ship the prebuild — pattern: infra/mcp.ts):
    //  - isolated-vm: @bike4mind/agents native addon, imported transitively via
    //    packages/database into nearly every Function. Loaded lazily
    //    (createRequire) only when an IsolatedVmExecutor is constructed, which
    //    no runtime path does today; an eager bundle broke DatabaseMigrator/
    //    Seeder at cold start with `No native build was found` (#8113).
    //  - @huggingface/transformers / onnxruntime-node: voyageai's optional
    //    local tokenizer/embedder peers (peerDependenciesMeta.optional). We only
    //    use the hosted VoyageAIClient.embed() API, so voyageai's guarded
    //    `await import('@huggingface/transformers')` never runs. Without this,
    //    esbuild fails every voyageai-bundling Function with
    //    `Could not resolve "@huggingface/transformers"`.
    //  - playwright-core: only the PublishThumbnailRenderer Function imports it,
    //    and that Function `install`s it (infra/queues.ts). Listed here because its
    //    core bundle requires chromium-bidi lazily, which does not resolve when
    //    bundled, and scripts/check-lambda-bundle.mjs reads only this list.
    // (Registered before any Function is created so the transform applies to all.)
    const ALWAYS_EXTERNAL = ['isolated-vm', '@huggingface/transformers', 'onnxruntime-node', 'playwright-core'];
    // SST rejects top-level imports in sst.config.ts, so load the helper at run() time.
    const { resolveDefaultLogging } = await import('@bike4mind/infra');
    // Runs ahead of every Function's handler module so raw console output is redacted like Logger output.
    const { consoleRedactionBanner, withBundleMark } = await import('./infra/consoleRedactionBanner');
    const CONSOLE_REDACTION_BANNER = withBundleMark(consoleRedactionBanner($cli.paths.root));
    // Loaded here so the grant below exists before any Function is declared; undefined where the stage has no key.
    const { secretsAtRestKey, secretsAtRestDecryptPermission, secretsAtRestRoleTags } =
      await import('./infra/secretsAtRestKey');
    // Marks every role but the sandbox one as this stage's, which is what the key policy's Decrypt deny checks.
    if (secretsAtRestKey) {
      // The sandbox role runs user-supplied code and stays untagged: nothing it holds may reach the key.
      $transform(aws.iam.Role, (args, _opts, name) => {
        if (name === 'CallableFunctionRuntimeRole') return;
        args.tags = $output(args.tags).apply(tags => secretsAtRestRoleTags(tags ?? undefined, $app.stage));
      });
    }
    const { resolveDeployCommit } = await import('./infra/deployCommit');
    const { DEPLOY_COMMIT_ENV } = await import('./packages/server-utils/src/utils/deployCommit');
    const DEPLOY_COMMIT = resolveDeployCommit($cli.paths.root);
    $transform(sst.aws.Function, args => {
      if (secretsAtRestKey) {
        const grant = secretsAtRestDecryptPermission(secretsAtRestKey.arn, $app.stage);
        args.permissions = $output(args.permissions).apply(permissions => [...(permissions ?? []), grant]);
      }
      args.nodejs = $output(args.nodejs).apply(nodejs => {
        const esbuild = { ...(nodejs?.esbuild ?? {}) };
        const external = Array.isArray(esbuild.external) ? [...esbuild.external] : [];
        for (const dep of ALWAYS_EXTERNAL) {
          if (!external.includes(dep)) external.push(dep);
        }
        const banner = nodejs?.banner ? `${CONSOLE_REDACTION_BANNER}\n${nodejs.banner}` : CONSOLE_REDACTION_BANNER;
        // No function runs with source maps enabled, so skip generating one per function.
        // This has to be the esbuild option: `nodejs.sourcemap: false` packs the map into the code zip instead.
        const sourcemap = esbuild.sourcemap ?? false;
        return { ...nodejs, banner, esbuild: { ...esbuild, external, sourcemap } };
      });
      // Default log retention where a Function sets none (SST's own default is "1 month").
      // dev and every other non-production stage deliberately get 1 week, so this is a
      // `production` check rather than PRODUCTION_STAGES.
      args.logging = $output(args.logging).apply(logging => resolveDefaultLogging(logging, $app.stage));
      // Dead-letter failure records store this so a fix can be checked against the running code.
      args.environment = $output(args.environment).apply(environment => ({
        ...environment,
        [DEPLOY_COMMIT_ENV]: DEPLOY_COMMIT,
      }));
    });

    // Fail fast when an ACM certificate cannot validate (today only the Router's; usually a DNS
    // validation record deleted outside SST, which scripts/check-acm-validation-records.mjs
    // catches before deploy). The provider default wait is 75 minutes of a stuck deploy before any
    // error; DNS validation normally completes in minutes, so 20 surfaces the ACM error almost an
    // hour sooner. Keep it below the deploy step's timeout. customTimeouts is a resource option,
    // not an input, so it causes no diff or replacement.
    $transform(aws.acm.CertificateValidation, (_args, opts) => {
      opts.customTimeouts = { ...opts.customTimeouts, create: '20m' };
    });

    // Route 53 records normally reach INSYNC in seconds, but a rare AWS-side lag has outlasted the
    // provider's 30m default and failed a deploy. 60m still fits under the deploy step's timeout.
    // Also a resource option, so no diff or replacement.
    $transform(aws.route53.Record, (_args, opts) => {
      opts.customTimeouts = { ...opts.customTimeouts, create: '60m', update: '60m', delete: '60m' };
    });

    // Watch for changes in the core packages and rebuild them.
    // This only runs in dev mode.
    // Note: Ensure that the core packages are built(pnpm core:build) before starting the dev command.
    new sst.x.DevCommand('core', {
      link: [],
      dev: {
        autostart: true,
        command: 'pnpm core:dev',
      },
    });

    // Must run before ./infra loads: infra/mailTransport.ts reads the mail env at module top.
    const { applyPersonalMailDefaults } = await import('./infra/personalMailDefaults');
    await applyPersonalMailDefaults({
      stage: $app.stage,
      env: process.env,
      appName: $app.name,
      lookup: name => aws.ssm.getParameter({ name }).then(result => result.value),
    });

    // Where the deploy runs the DatabaseMigrator, it builds every collection and index, so connectDB
    // (b4m-core/db-core mongo.ts) skips mongoose's on-connect builds. Must register before ./infra loads.
    const { migratorRunsOnDeploy } = await import('./infra/constants');
    if (migratorRunsOnDeploy) {
      $transform(sst.aws.Function, args => {
        args.environment = $output(args.environment).apply(environment => ({
          ...environment,
          MONGODB_MIGRATOR_BUILDS_INDEXES: 'true',
        }));
      });
    }

    const {
      fabFileBucket,
      generatedImagesBucket,
      appFilesBucket,
      routePrefix,
      isSharedRouterConsumer,
      historyImportBucket,
      emailIngestionBucket,
      emailIngestionQueue,
      slackExportBucket,
      slackExportQueue,
      githubWebhookQueue,
      vpc,
      vpcId,
      mcpHandler,
      remoteMcpHandler,
      cliToolHandler,
      router,
      web,
      websocketApi,
      eventBus,
      secrets,
      subscriberFanout,
      relay,
      scheduleTaskCron,
      allSecrets,
      contributedSecrets,
      lambdaVpc,
      DEFAULT_LAMBDA_ENVIRONMENT,
      tavernHeartbeatQueue,
      bobRunQueueSubscription,
      cluster,
      resolvedVpcId,
      appSecurityGroup,
      PRODUCTION_STAGES,
      wafReadPermissions,
      wafWebAclArn,
      contributedQueues,
      dlqAlarmTopic,
      forwardErrorLogs,
      callableFunctionSubnetIds,
      callableFunctionDataEndpointId,
    } = await import('./infra');
    const { registerDlqConsumer, grantContributedConsumerLogs } = await import('./infra/dlqConsumerLogs');

    // Contribute premium package infra (crons, alarms, Slack fan-out, EventBridge
    // subscriptions). Imported from generated glue files under infra/premium-generated/
    // so this path is stable whether or not the overlay is present (open-core fork).
    //
    // The glue files are generated by `pnpm codegen` (scripts/generate-premium-glue.mjs):
    //   overlay PRESENT → re-exports contributeInfra from the source via a relative import
    //   overlay ABSENT  → exports a no-op stub (open-core fork / CI fork simulation)
    //
    // Why relative (not bare @bike4mind/premium-* specifier): esbuild treats symlinked
    // workspace packages as EXTERNAL (evanw/esbuild#2483), so a bare specifier fails at
    // runtime from .sst/platform/. A relative .ts import is bundled+transpiled inline.
    // The generated file uses the same relative pattern for the same reason.
    const { contributeInfra } = await import('./infra/premium-generated/overwatch-infra.generated');
    // A variable, not an inline literal: an overlay whose params type does not declare appFilesBucket yet
    // would reject the extra key on a fresh object literal (excess-property check).
    const overwatchInfraContext = {
      lambdaVpc,
      allSecrets,
      contributedSecrets,
      defaultLambdaEnvironment: DEFAULT_LAMBDA_ENVIRONMENT,
      slackErrorWebhookUrl: secrets.SLACK_ERROR_REPORTING_WEBHOOK_URL,
      // The same WAF log read grant the web function gets, and the web ACL link (undefined on a
      // stage without WAF), for overlay functions that read the WAF logs.
      wafReadPermissions,
      wafWebAclArn,
      // For overlay functions that read or write app files.
      appFilesBucket,
    };
    contributeInfra(overwatchInfraContext);

    // Bob premium infra. Same generated-glue pattern as the overlays above: a no-op when the
    // overlay is absent. Bob's infra uses the cluster, its run worker and the alarm topic (undefined on a
    // stage without monitoring).
    const { contributeInfra: contributeBobInfra } = await import('./infra/premium-generated/bob-infra.generated');
    contributeBobInfra({
      lambdaVpc,
      allSecrets,
      contributedSecrets,
      defaultLambdaEnvironment: DEFAULT_LAMBDA_ENVIRONMENT,
      cluster,
      runWorker: bobRunQueueSubscription,
      alarmTopic: dlqAlarmTopic,
    });

    const { contributeInfra: contributePiInfra } = await import('./infra/premium-generated/pi-infra.generated');
    contributePiInfra({
      lambdaVpc,
      allSecrets,
      contributedSecrets,
      defaultLambdaEnvironment: DEFAULT_LAMBDA_ENVIRONMENT,
      eventBus,
      websocketApi,
    });

    // Tavern premium infra: heartbeat subscription Lambda, heartbeat cron,
    // tavern_scene_command websocket route, /tavern-sounds and /tavern-icons bucket routes.
    // Queue and DLQ resources stay in infra/queues.ts so web.ts Linkables and dlqAlarms.ts
    // can reference them at module-level. The subscription handler path points to the
    // generated server/premium-generated/ stub. Imported from the generated infra glue
    // (infra/premium-generated/tavern-infra.generated) so this path is stable whether or
    // not the overlay is present — same pattern as Overwatch/Pi above.
    //
    // NOTE (observability): unlike core queue subscriptions, the tavern heartbeat Lambda
    // is NOT wired into infra/logMonitor.ts (CloudWatch-log-line → Slack forwarding).
    // That forwarding can't see overlay-created Lambdas fork-safely, and no overlay
    // (overwatch/pi) wires its Lambdas into logMonitor either — this conforms to the
    // overlay pattern. Retry-exhaustion failures are still alarmed to Slack via the
    // retained tavern-heartbeat DLQ alarm (infra/dlqAlarms.ts).
    const { contributeInfra: contributeTavernInfra } = await import('./infra/premium-generated/tavern-infra.generated');
    // A variable, not an inline literal: an overlay whose params type does not declare eventBus yet
    // would reject the extra key on a fresh object literal (excess-property check).
    const tavernInfraContext = {
      lambdaVpc,
      allSecrets,
      contributedSecrets,
      defaultLambdaEnvironment: DEFAULT_LAMBDA_ENVIRONMENT,
      websocketApi,
      fabFileBucket,
      generatedImagesBucket,
      tavernHeartbeatQueue,
      router,
      routePrefix,
      appFilesBucket,
      isSharedRouterConsumer,
      eventBus,
    };
    contributeTavernInfra(tavernInfraContext);

    // Compute premium infra: alarm topics, MetricAlarms, run-poller cron.
    // Handler path uses a generated stub so the Lambda URN is stable even as the source
    // moves between core and the package. The cluster wiring is always threaded; the
    // package decides whether it needs it.
    const { contributeInfra: contributeOptiInfra } =
      await import('./infra/premium-generated/overlay-a-infra.generated');
    const optiInfraContext = {
      lambdaVpc,
      allSecrets,
      contributedSecrets,
      defaultLambdaEnvironment: DEFAULT_LAMBDA_ENVIRONMENT,
      websocketApi,
      contributedQueues,
      registerDlqConsumer,
      cluster,
      resolvedVpcId,
      appSecurityGroupId: appSecurityGroup?.id,
      isProductionScaleStage: PRODUCTION_STAGES.includes($app.stage),
    };
    contributeOptiInfra(optiInfraContext);

    // Same generated-glue pattern as the overlays above: a no-op when the overlay is absent.
    // Also handed the shared resources and core wiring a package's own functions need: the bus, the
    // package-declared queue pairs (infra/queues.ts), buckets, mail body grants, the alarm topic
    // (undefined on a stage without monitoring) and ERROR log forwarding (infra/logMonitor.ts).
    const { contributeInfra: contributeSentinelInfra } =
      await import('./infra/premium-generated/sentinel-infra.generated');
    const { mailBodyEnvironment, mailBodyPutPermission } = await import('./infra/mailBodyOffload');
    const infrastructureContext = {
      lambdaVpc,
      allSecrets,
      contributedSecrets,
      defaultLambdaEnvironment: DEFAULT_LAMBDA_ENVIRONMENT,
      eventBus,
      contributedQueues,
      registerDlqConsumer,
      alarmTopic: dlqAlarmTopic,
      websocketApi,
      fabFileBucket,
      generatedImagesBucket,
      appFilesBucket,
      mcpHandler,
      mailBody: {
        environment: mailBodyEnvironment(appFilesBucket),
        permission: mailBodyPutPermission(appFilesBucket),
      },
      forwardErrorLogs,
    };
    contributeSentinelInfra(infrastructureContext);
    grantContributedConsumerLogs();

    return {
      appName: $app.name,
      stage: $app.stage,
      vpc: vpc?.id || vpcId,
      router: router?.distributionID,
      routerUrl: router?.url,
      // CloudFront distribution hostname for External DNS CNAME setup (e.g., d1234abc.cloudfront.net)
      routerDistributionDomain: router?.nodes.cdn.nodes.distribution.domainName,
      web: web.url,
      fabFileBucket: fabFileBucket.name,
      generatedImagesBucket: generatedImagesBucket.name,
      appFilesBucket: appFilesBucket.name,
      historyImportBucket: historyImportBucket.name,
      emailIngestionBucket: emailIngestionBucket.name,
      emailIngestionQueue: emailIngestionQueue.url,
      slackExportBucket: slackExportBucket.name,
      slackExportQueue: slackExportQueue.url,
      githubWebhookQueue: githubWebhookQueue.url,
      mcpHandler: mcpHandler.name,
      remoteMcpHandler: remoteMcpHandler.name,
      cliToolHandler: cliToolHandler.name,
      websocket: websocketApi.url,
      websocketEndpoint: websocketApi.managementEndpoint,
      subscriberFanout: subscriberFanout.urn,
      // Relay ALB hostname, for the DNS record when RELAY_CERT_ARN means DNS is managed outside SST.
      relayLoadBalancerDomain: relay?.service.nodes.loadBalancer.dnsName,
      scheduleTaskCron: scheduleTaskCron.urn,
      callableFunctionSubnetIds,
      callableFunctionDataEndpointId,
    };
  },
});
