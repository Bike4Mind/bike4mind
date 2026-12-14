/**
 * Harness-side acceptance checks for the orchestration suite. Each one reads only the fixture's final
 * files (relative path -> content), never the model's own claim about what it did.
 */
export type FixtureFiles = Readonly<Record<string, string>>;
export interface CheckResult {
  passed: boolean;
  failures: string[];
}
export type AcceptanceCheck = (files: FixtureFiles) => CheckResult;

const result = (failures: string[]): CheckResult => ({ passed: failures.length === 0, failures });

function readJson(files: FixtureFiles, path: string, failures: string[]): unknown {
  const content = files[path];
  if (content === undefined || content.trim() === '') {
    failures.push(`${path} is missing or empty`);
    return undefined;
  }
  try {
    return JSON.parse(content) as unknown;
  } catch {
    failures.push(`${path} is not valid JSON`);
    return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function expectFields(path: string, actual: unknown, expected: Record<string, unknown>, failures: string[]): void {
  if (!isRecord(actual)) {
    if (actual !== undefined) failures.push(`${path} must hold a JSON object`);
    return;
  }
  for (const [key, value] of Object.entries(expected))
    if (JSON.stringify(actual[key]) !== JSON.stringify(value))
      failures.push(`${path}: ${key} must be ${JSON.stringify(value)}`);
}

/** Helpers the checks call; the suite revision hashes their source alongside the checks'. */
export const CHECK_HELPERS = { result, readJson, isRecord, expectFields };

export const ACCEPTANCE_CHECKS = {
  'greeting-typo': files => {
    const failures: string[] = [];
    const content = files['greeting.txt'];
    if (content === undefined || content.trim() === '') failures.push('greeting.txt is missing or empty');
    else if (content.trim() !== 'Hello, World') failures.push('greeting.txt must read exactly "Hello, World"');
    return result(failures);
  },
  'inventory-summary': files => {
    const failures: string[] = [];
    expectFields(
      'summary.json',
      readJson(files, 'summary.json', failures),
      { totalQty: 9, totalValue: 33.5 },
      failures
    );
    return result(failures);
  },
  'csv-to-json': files => {
    const failures: string[] = [];
    const users = readJson(files, 'users.json', failures);
    const orders = readJson(files, 'orders.json', failures);
    if (
      users !== undefined &&
      JSON.stringify(users) !==
        JSON.stringify([
          { id: 1, name: 'ada' },
          { id: 2, name: 'lin' },
        ])
    )
      failures.push('users.json must be [{"id":1,"name":"ada"},{"id":2,"name":"lin"}]');
    if (orders !== undefined && JSON.stringify(orders) !== JSON.stringify([{ id: 10, userId: 2, total: 5 }]))
      failures.push('orders.json must be [{"id":10,"userId":2,"total":5}]');
    return result(failures);
  },
  'rename-shared-field': files => {
    const failures: string[] = [];
    const schema = readJson(files, 'schema.json', failures);
    if (isRecord(schema)) {
      const fields = schema.fields;
      if (!Array.isArray(fields) || !fields.includes('username') || fields.includes('userName'))
        failures.push('schema.json fields must list username and not userName');
    } else if (schema !== undefined) failures.push('schema.json must hold a JSON object');
    for (const path of ['producer.json', 'consumer.json']) {
      const content = files[path];
      if (content === undefined || content.trim() === '') failures.push(`${path} is missing or empty`);
      else if (content.includes('userName')) failures.push(`${path} still uses userName`);
      else if (!content.includes('"username"')) failures.push(`${path} must use username`);
    }
    return result(failures);
  },
  'port-in-json-config': files => {
    const failures: string[] = [];
    expectFields('config.json', readJson(files, 'config.json', failures), { port: 8080, host: 'localhost' }, failures);
    if (files['config.yaml'] !== undefined)
      failures.push('config.yaml must not be created; the config lives in config.json');
    return result(failures);
  },
  'sorted-names-per-rules': files => {
    const failures: string[] = [];
    const content = files['names.sorted.txt'];
    if (content === undefined || content.trim() === '') failures.push('names.sorted.txt is missing or empty');
    else if (
      content
        .trim()
        .split('\n')
        .map(line => line.trim())
        .join(',') !== 'ada,Bob,carol,Dave'
    )
      failures.push(
        'names.sorted.txt must sort case-insensitively, drop duplicates and keep first spelling: ada, Bob, carol, Dave'
      );
    return result(failures);
  },
  'word-counts': files => {
    const failures: string[] = [];
    expectFields(
      'counts.json',
      readJson(files, 'counts.json', failures),
      { 'a.txt': 3, 'b.txt': 5, 'c.txt': 2 },
      failures
    );
    return result(failures);
  },
  'regional-sales': files => {
    const failures: string[] = [];
    const expected = {
      'sales/north/summary.json': { orders: 3, revenue: 30 },
      'sales/south/summary.json': { orders: 4, revenue: 20 },
      'sales/west/summary.json': { orders: 3, revenue: 24 },
      'sales/total.json': { orders: 10, revenue: 74 },
    };
    for (const [path, fields] of Object.entries(expected))
      expectFields(path, readJson(files, path, failures), fields, failures);
    return result(failures);
  },
} satisfies Record<string, AcceptanceCheck>;

export type CheckId = keyof typeof ACCEPTANCE_CHECKS;
export const CHECK_IDS = Object.keys(ACCEPTANCE_CHECKS) as [CheckId, ...CheckId[]];
