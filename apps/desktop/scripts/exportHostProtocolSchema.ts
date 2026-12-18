import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeHostProtocolSchema } from '../src/shared/hostProtocol/schemaExport';

// Writes protocol/host-protocol.schema.json from the host protocol's Zod schemas.
// `--check` writes nothing and exits 1 when the checked-in file is out of date.
const outputPath = resolve(dirname(fileURLToPath(import.meta.url)), '../protocol/host-protocol.schema.json');
const fresh = serializeHostProtocolSchema();

if (process.argv.includes('--check')) {
  const current = (() => {
    try {
      return readFileSync(outputPath, 'utf8');
    } catch {
      return null;
    }
  })();
  if (current !== fresh) {
    process.stderr.write(
      'host-protocol.schema.json is out of date: run `pnpm --filter @bike4mind/desktop protocol:schema`\n'
    );
    process.exit(1);
  }
} else {
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, fresh);
  process.stdout.write(`wrote ${outputPath}\n`);
}
