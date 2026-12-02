export interface ContributedSecretRouting {
  /** Delivered as a resource secret (SST_RESOURCE_<NAME>). */
  plain: string[];
  /** Delivered as a raw env var, so the value is stored under its own name. */
  env: string[];
}

/** Splits specs by how an ECS task receives them: env:true names are read from process.env, the rest via Resource. */
export function splitContributedForEcs(
  specs: ReadonlyArray<{ name: string; env?: boolean }>
): ContributedSecretRouting {
  return {
    plain: specs.filter(spec => !spec.env).map(spec => spec.name),
    env: specs.filter(spec => spec.env).map(spec => spec.name),
  };
}
