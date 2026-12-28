import { z } from 'zod';
import { ORG_ARTIFACT_EVERYONE_ROLES, ORG_ARTIFACT_ROLES } from './constants/orgArtifactRoles';
import type { OrgArtifactEveryoneRole, OrgArtifactRole } from './constants/orgArtifactRoles';

/** A deleted copy can be restored for this long, then it is erased. */
export const ORG_ARTIFACT_RESTORE_DAYS = 30;
/** Versions kept per artifact, the current one included. */
export const ORG_ARTIFACT_MAX_VERSIONS = 20;
/** How long an earlier version is kept after it was replaced. */
export const ORG_ARTIFACT_VERSION_DAYS = 90;
export const ORG_ARTIFACT_PAGE_SIZE = 50;

const recordId = z.string().regex(/^[a-f\d]{24}$/i);
const version = z.number().int().min(1);

/** One of the caller's own artifacts; without a version, the latest. */
const source = { artifactId: z.string().min(1).max(128), version: version.optional() };

export const orgArtifactShareSchema = z.strictObject({
  ...source,
  organizationId: recordId,
  everyoneRole: z.enum(ORG_ARTIFACT_EVERYONE_ROLES).nullable().default(null),
});
export const orgArtifactPreviewSchema = z.strictObject({ ...source, organizationId: recordId });
export const orgArtifactUpdateSchema = z.strictObject({
  artifactId: source.artifactId,
  version,
  /** The version the caller was looking at. The update is refused if it has been replaced. */
  baseVersion: version,
});
/** `version` is the update to undo, which must still be the current one. */
export const orgArtifactUndoSchema = z.strictObject({ version });
export const orgArtifactAccessChangeSchema = z.discriminatedUnion('target', [
  z.strictObject({ target: z.literal('everyone'), role: z.enum(ORG_ARTIFACT_EVERYONE_ROLES).nullable() }),
  z.strictObject({ target: z.literal('member'), userId: recordId, role: z.enum(ORG_ARTIFACT_ROLES).nullable() }),
]);

export type OrgArtifactShareRequest = z.input<typeof orgArtifactShareSchema>;
export type OrgArtifactPreviewRequest = z.input<typeof orgArtifactPreviewSchema>;
export type OrgArtifactUpdateRequest = z.input<typeof orgArtifactUpdateSchema>;
export type OrgArtifactUndoRequest = z.input<typeof orgArtifactUndoSchema>;
export type OrgArtifactAccessChange = z.infer<typeof orgArtifactAccessChangeSchema>;

export type OrgArtifactPerson = { id: string; name: string };

export type OrgArtifactSummary = {
  id: string;
  title: string;
  organization: { id: string; name: string };
  role: OrgArtifactRole;
  currentVersion: number;
  /** When the current version was saved. Access changes do not move it. */
  updatedAt: string;
  updatedBy: OrgArtifactPerson | null;
  deletedAt: string | null;
};

/** `links` holds the address of each numbered link; the frame only ever reports the number. */
export type OrgArtifactDocument = { html: string; links: string[] };

/** What cleaning left out of the copy. */
export type OrgArtifactNotes = {
  interactive: boolean;
  missingImages: number;
  missingStyles: number;
  oversizedStyles: number;
};

export type OrgArtifactListResponse = {
  /** Organizations the caller can share with now. */
  organizations: { id: string; name: string }[];
  items: OrgArtifactSummary[];
  hasMore: boolean;
};
export type OrgArtifactReadResponse = {
  artifact: OrgArtifactSummary;
  /** False when sharing was turned off after this copy was made, so it is read-only. */
  isSharingOn: boolean;
  version: number;
  document: OrgArtifactDocument;
};
export type OrgArtifactPreviewResponse = { document: OrgArtifactDocument; notes: OrgArtifactNotes };
export type OrgArtifactChangeResponse = { id: string; currentVersion: number };
export type OrgArtifactAccessResponse = {
  everyoneRole: OrgArtifactEveryoneRole | null;
  /** Every current member. Owners and managers always manage, whatever their own role. */
  members: (OrgArtifactPerson & { role: OrgArtifactRole | null; alwaysManages: boolean })[];
};
