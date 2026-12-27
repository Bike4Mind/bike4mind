import { z } from 'zod';
import type { OrgArtifactRole } from './constants/orgArtifactRoles';
import { orgArtifactAccessChangeSchema, type OrgArtifactAccessResponse } from './orgArtifacts';

/** A deleted document can be restored for this long, then it is erased. */
export const LIVE_DOCUMENT_RESTORE_DAYS = 30;
export const LIVE_DOCUMENT_PAGE_SIZE = 50;

const title = z.string().trim().min(1).max(255);

/** A new document starts with no access for everyone else, so there is no role to pass here. */
export const liveDocumentCreateSchema = z.strictObject({
  organizationId: z.string().regex(/^[a-f\d]{24}$/i),
  title,
});
export const liveDocumentRenameSchema = z.strictObject({ title });
/** Documents use the same roles and the same access choices as an organization's artifacts. */
export const liveDocumentAccessChangeSchema = orgArtifactAccessChangeSchema;

export type LiveDocumentCreateRequest = z.input<typeof liveDocumentCreateSchema>;
export type LiveDocumentRenameRequest = z.input<typeof liveDocumentRenameSchema>;
export type LiveDocumentAccessChange = z.infer<typeof liveDocumentAccessChangeSchema>;

/**
 * Why a document can or cannot change now. `turned_off`: the setting is off. `plan_required`: the
 * organization has no active paid plan. Either way it stays readable.
 */
export type LiveDocumentStatus = 'on' | 'turned_off' | 'plan_required';

export type LiveDocumentSummary = {
  id: string;
  title: string;
  organization: { id: string; name: string };
  role: OrgArtifactRole;
  /** When the title or content last changed. Access changes do not move it. */
  updatedAt: string;
  deletedAt: string | null;
};

export type LiveDocumentListResponse = {
  /** Organizations the caller can create a document in, or could once it has a paid plan. */
  organizations: { id: string; name: string; status: Exclude<LiveDocumentStatus, 'turned_off'> }[];
  items: LiveDocumentSummary[];
  hasMore: boolean;
};
export type LiveDocumentReadResponse = { document: LiveDocumentSummary; status: LiveDocumentStatus };
export type LiveDocumentCreateResponse = { id: string };
export type LiveDocumentAccessResponse = OrgArtifactAccessResponse;
