import { HELP_TEXT, parseRuntimePauseArgs } from './args';
import { createAwsGateway } from './awsGateway';
import { runRuntimePause } from './run';

async function main(): Promise<void> {
  const parsed = parseRuntimePauseArgs(process.argv.slice(2), new Date());
  if (parsed.help) {
    console.log(HELP_TEXT);
    return;
  }
  const gateway = createAwsGateway({ app: parsed.app, stage: parsed.stage, region: parsed.region });
  const result = await runRuntimePause(parsed.run, gateway);
  console.log(`Stage ${parsed.stage} (${parsed.region})`);
  for (const line of result.lines) console.log(line);
  if (!result.ok) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  console.error('Run with --help for usage.');
  process.exitCode = 1;
});
