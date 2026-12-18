export const TOOLSETS = {
  about: { description: 'Keyless product information: what Bike4Mind is, public models, release notes.' },
  account: { description: "The caller's own account and what this credential can do." },
  jobs: { description: 'Wait on or stop long-running work. Always on.' },
  lakes: { description: 'List data lakes and search their passages.' },
  live_artifacts: {
    description:
      'Publish, read, update, share and unpublish Live Artifacts (published pages), and triage their comments.',
  },
  notebooks: { description: 'Search and read notebooks, and list and read their artifacts.' },
  search_fetch: { description: 'search and fetch over notebooks and artifacts, in the shape ChatGPT connectors call.' },
  generate: { description: 'Generate images. Spends credits; needs the ai:generate scope.' },
  chat: { description: 'Chat with Bike4Mind AI models. Spends credits; needs the ai:chat scope.' },
  skills: {
    description:
      'Read and update your skills, and submit them as new Skill Market versions. Needs the skills:write scope.',
  },
  create: {
    description: 'Edit images, synthesize speech and generate sound effects. Spends credits; needs ai:generate.',
  },
  artifacts_write: { description: 'Create and update artifacts. Needs notebooks:write.' },
  notebook_admin: {
    description:
      "Read a notebook's details (notebooks:read); create, rename, clone and delete notebooks (notebooks:write; an MCP key deletes one notebook at a time, each approved by the owner; a connector cannot delete).",
  },
  files: {
    description:
      'List and read your files (files:read), upload new ones (files:write), and add files to a data lake you own ' +
      "(datalake:write); an add to a lake others can read waits for the owner's approval.",
  },
  projects: { description: 'List and read projects (projects:read), and create them (projects:write).' },
  functions: { description: 'List and call your live functions. Needs functions:invoke.' },
  functions_author: {
    description:
      "Write, test, promote and share your own functions. Needs functions:author; a delete waits for the owner's " +
      'approval, and a connector cannot delete.',
  },
  research: {
    description:
      'Data lake research: read configs, runs, proposals and history (datalake:read, :write or :query); ' +
      'configure and run research, decide proposals and undo changes (datalake:write). Runs spend credits.',
  },
  agents: {
    description:
      'List your agents (agents:read) and run them (ai:chat or ai:generate). Runs spend credits; outbound tools need the owner to ' +
      'approve each run.',
  },
  bob: {
    description:
      'Bob site reads: read your reports and runs left (bob:read); read a site, compare two and re-check a finding ' +
      '(bob:run). A read spends credits and publishes its report as you. Not every deployment serves Bob.',
  },
} as const;

export type ToolsetId = keyof typeof TOOLSETS;

export const TOOLSET_IDS = Object.keys(TOOLSETS) as ToolsetId[];

/**
 * The toolsets a caller gets without `?toolsets=`. `generate`, `chat` and `skills` are listed only to keys holding
 * their scope, which a minter opts into. The rest of TOOLSETS ({@link OPT_IN_TOOLSETS}) is enabled only when named
 * or with `all`, so a default listing stays small.
 */
export const DEFAULT_TOOLSETS: readonly ToolsetId[] = [
  'about',
  'account',
  'jobs',
  'lakes',
  'live_artifacts',
  'notebooks',
  'search_fetch',
  'generate',
  'chat',
  'skills',
];

export const OPT_IN_TOOLSETS: readonly ToolsetId[] = TOOLSET_IDS.filter(id => !DEFAULT_TOOLSETS.includes(id));

/** Enabled regardless of what the caller asks for: a client that started a job must always be able to wait on it. */
export const ALWAYS_ON_TOOLSETS: readonly ToolsetId[] = ['jobs'];

export class UnknownToolsetError extends Error {
  constructor(
    readonly invalid: readonly string[],
    readonly valid: readonly string[] = [...TOOLSET_IDS, 'all', 'default']
  ) {
    super(`Unknown toolset(s): ${invalid.join(', ')}. Valid: ${valid.join(', ')}.`);
    this.name = 'UnknownToolsetError';
  }
}

/**
 * Parses `?toolsets=` and `--toolsets`: comma or space separated, case-insensitive, deduped. `all` enables every
 * toolset and `default` the default set; an empty value means `default`. `defaults` is injectable so tests can tell the two apart. Unknown ids throw UnknownToolsetError.
 */
export function parseToolsets(
  raw: string | readonly string[] | undefined,
  defaults: readonly ToolsetId[] = DEFAULT_TOOLSETS
): ReadonlySet<ToolsetId> {
  const text = typeof raw === 'string' ? raw : (raw ?? []).join(',');
  const tokens = [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map(t => t.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  const valid = new Set<string>([...TOOLSET_IDS, 'all', 'default']);
  const invalid = tokens.filter(t => !valid.has(t));
  if (invalid.length) throw new UnknownToolsetError(invalid);

  const out = new Set<ToolsetId>(ALWAYS_ON_TOOLSETS);
  if (tokens.length === 0) tokens.push('default');
  for (const token of tokens) {
    if (token === 'all') TOOLSET_IDS.forEach(id => out.add(id));
    else if (token === 'default') defaults.forEach(id => out.add(id));
    else out.add(token as ToolsetId);
  }
  return out;
}
