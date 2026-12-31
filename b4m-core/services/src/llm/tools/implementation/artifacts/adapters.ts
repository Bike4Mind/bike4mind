import type { IArtifactContentRepository, IArtifactRepository, IArtifactVersionRepository } from '@bike4mind/common';
import type { ArtifactSourceReader } from '../../../../artifactService/list';

/**
 * What the artifact read tools need on ToolContext.db. Every field is optional so a host that does
 * not wire them still type-checks; without the three repositories the tools are not offered
 * (hasArtifactToolDb, read by buildSharedTools).
 */
export interface ArtifactToolDb {
  artifacts?: Pick<IArtifactRepository, 'find' | 'count' | 'findOne'>;
  artifactContents?: Pick<IArtifactContentRepository, 'findByArtifactVersion' | 'findLatestContent'>;
  artifactVersions?: Pick<IArtifactVersionRepository, 'findByArtifactId'>;
  /**
   * Names each artifact's notebook or project for list_artifacts, and only one the caller can open
   * (the library's artifactSourceReader). Absent, the names come back null.
   */
  artifactSources?: ArtifactSourceReader;
}

export type ReadyArtifactToolDb = Required<
  Pick<ArtifactToolDb, 'artifacts' | 'artifactContents' | 'artifactVersions'>
> &
  Pick<ArtifactToolDb, 'artifactSources'>;

/** True when the host wired every repository the artifact tools read. */
export function hasArtifactToolDb(db: ArtifactToolDb | undefined): db is ReadyArtifactToolDb {
  return Boolean(db?.artifacts && db.artifactContents && db.artifactVersions);
}
