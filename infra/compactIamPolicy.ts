/**
 * AWS caps a role's inline policies at 10,240 bytes (whitespace excluded). SST emits one statement per
 * `link:` and `permissions:` entry with the stage spelled out in every ARN, so a long stage name
 * pushes the frontend server role over. Merging statements that grant the same thing in the same
 * shape leaves the set of allowed (action, resource) pairs unchanged and cuts the size.
 */

interface PolicyStatement {
  Effect?: string;
  Action?: string | string[];
  Resource?: string | string[];
  [key: string]: unknown;
}

interface PolicyDocument {
  Version?: string;
  Statement?: PolicyStatement | PolicyStatement[];
  [key: string]: unknown;
}

const asArray = (value: string | string[] | undefined): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

const sortedUnique = (values: string[]): string[] => [...new Set(values)].sort();

const collapse = (values: string[]): string | string[] => (values.length === 1 ? values[0] : values);

// Only a plain Allow with Action and Resource is safe to regroup; anything with a Sid, Condition,
// NotAction, NotResource or Principal stays exactly as SST wrote it.
const isMergeable = (statement: PolicyStatement): boolean =>
  statement.Effect === 'Allow' &&
  statement.Action !== undefined &&
  statement.Resource !== undefined &&
  Object.keys(statement).every(key => key === 'Effect' || key === 'Action' || key === 'Resource');

export function compactIamPolicy(policy: PolicyDocument): PolicyDocument {
  if (!policy.Statement) return policy;
  const statements = Array.isArray(policy.Statement) ? policy.Statement : [policy.Statement];

  const wildcardKey = '*';
  const groups = new Map<string, { verbs: string[]; resources: string[] }>();
  const output: Array<PolicyStatement | { group: string }> = [];

  for (const statement of statements) {
    if (!isMergeable(statement)) {
      output.push(statement);
      continue;
    }
    const verbs = asArray(statement.Action);
    const resources = asArray(statement.Resource);
    const key = resources.length === 1 && resources[0] === '*' ? wildcardKey : `verbs:${sortedUnique(verbs).join(',')}`;
    const existing = groups.get(key);
    if (existing) {
      existing.verbs.push(...verbs);
      existing.resources.push(...resources);
    } else {
      groups.set(key, { verbs: [...verbs], resources: [...resources] });
      output.push({ group: key });
    }
  }

  const compacted = output.map(entry => {
    if (!('group' in entry) || typeof entry.group !== 'string' || !groups.has(entry.group)) return entry;
    const merged = groups.get(entry.group)!;
    return {
      Effect: 'Allow',
      Action: collapse(sortedUnique(merged.verbs)),
      Resource: collapse(sortedUnique(merged.resources)),
    };
  });

  const result = { ...policy, Statement: compacted as PolicyStatement[] };
  assertNoNewVerbs(statements, result.Statement);
  return result;
}

const verbsOf = (list: PolicyStatement[]): Set<string> => new Set(list.flatMap(item => asArray(item.Action)));

// The helper must never introduce a verb its input did not already carry.
export function assertNoNewVerbs(before: PolicyStatement[], after: PolicyStatement[]): void {
  const allowed = verbsOf(before);
  const added = [...verbsOf(after)].filter(verb => !allowed.has(verb));
  if (added.length > 0)
    throw new Error(`compactIamPolicy introduced actions absent from its input: ${added.join(', ')}`);
}

/** Compacts a policy document held as a JSON string, as SST passes it to the role. */
export function compactIamPolicyJson(policyJson: string): string {
  return JSON.stringify(compactIamPolicy(JSON.parse(policyJson) as PolicyDocument));
}
