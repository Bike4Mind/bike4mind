import { main } from './cli';

main(process.argv.slice(2), {
  env: process.env,
  stdout: line => process.stdout.write(`${line}\n`),
  stderr: line => process.stderr.write(`${line}\n`),
}).then(
  code => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`b4m-status-kit-conformance: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
);
