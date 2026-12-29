import { z } from 'zod';
import { ReleaseNoteCategorySchema, type ReleaseNoteCategory } from '@bike4mind/common';

export const WhatsNewCategorySchema = ReleaseNoteCategorySchema;
export const WHATS_NEW_CATEGORIES = WhatsNewCategorySchema.options;
export type WhatsNewCategory = ReleaseNoteCategory;

export const WhatsNewEntrySchema = z.object({
  category: WhatsNewCategorySchema,
  text: z.string().min(1),
});
export type WhatsNewEntry = z.infer<typeof WhatsNewEntrySchema>;

export const WhatsNewVersionSchema = z.object({
  version: z.string().min(1),
  /** ISO calendar date, YYYY-MM-DD. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  entries: z.array(WhatsNewEntrySchema),
});
export type WhatsNewVersion = z.infer<typeof WhatsNewVersionSchema>;

/**
 * The notes bundled into a build (`whats-new.json`), newest version first. Written at release
 * time by scripts/desktop_whats_new.py; the committed copy is an empty placeholder.
 */
export const WhatsNewFileSchema = z.object({ versions: z.array(WhatsNewVersionSchema) });
export type WhatsNewFile = z.infer<typeof WhatsNewFileSchema>;
