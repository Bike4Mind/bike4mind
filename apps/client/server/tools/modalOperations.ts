import { AsyncLocalStorage } from 'node:async_hooks';
import { ModalModel } from '@bike4mind/database/social';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { ModalImageHandler } from './modalImageHandler';
import { cacheExternalImage } from '@server/utils/cacheExternalImage';
import { extractModalImageKey, resolveModalImageUrl, withSignedModalImage } from './modalImageUrls';

export type ModalChange = {
  kind: 'created' | 'updated' | 'deleted';
  id: string;
  title: string;
  fields?: string[];
};

// Lets a route audit the modal writes that a tool or LLM-parsed query performed on its behalf.
const modalChangeStore = new AsyncLocalStorage<ModalChange[]>();

// If run throws, changes already made go to onThrow before the error propagates.
// A nested call hides its changes from the outer collector.
export async function collectModalChanges<T>(
  run: () => Promise<T>,
  onThrow?: (changes: ModalChange[]) => Promise<void>
): Promise<{ result: T; changes: ModalChange[] }> {
  const changes: ModalChange[] = [];
  try {
    const result = await modalChangeStore.run(changes, run);
    return { result, changes };
  } catch (error) {
    if (changes.length > 0) await onThrow?.(changes);
    throw error;
  }
}

const MODAL_AUDIT_TITLE_MAX = 80;

// Banners have no title, so the fallback is the full body text; cap it for the audit list view.
export const modalAuditTitle = (modal: { title?: string | null; textMessage?: string | null }): string => {
  const name = modal.title || modal.textMessage || 'Untitled';
  return name.length > MODAL_AUDIT_TITLE_MAX ? `${name.slice(0, MODAL_AUDIT_TITLE_MAX - 3)}...` : name;
};

const noteModalChange = (
  kind: ModalChange['kind'],
  id: unknown,
  modal: { title?: string | null; textMessage?: string | null }
) => {
  modalChangeStore.getStore()?.push({ kind, id: String(id), title: modalAuditTitle(modal) });
};

/** Normalizes a client-supplied image URL for storage: S3 images become a bare key, external URLs are cached. */
export async function storableModalImageUrl(imageUrl: string, actorUserId: string): Promise<string> {
  const key = extractModalImageKey(imageUrl);
  if (key) return key;
  if (!imageUrl.includes('amazonaws.com')) return cacheExternalImage(imageUrl);
  return ModalImageHandler.processModalImageUrl(imageUrl, actorUserId);
}

// Modal operation functions that can be shared between server and API
export async function createModal(params: any, actorUserId: string) {
  try {
    const isBanner = params.type === 'banner';

    const modalData: any = {
      isBanner,
      title: isBanner ? undefined : params.title || 'New Announcement',
      textMessage: isBanner ? params.message || params.description || 'Important update' : undefined,
      description: params.description || '',
      priority: params.priority || 5,
      enabled: params.enabled || false,
      tags: params.tags || [],
      closeButton: true,
      agreeButton: !isBanner,
      startDate: params.startDate || new Date().toISOString().split('T')[0],
      endDate: params.endDate || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
      imageUrl: params.imageUrl || null, // Add support for image URL
      numberOfViews: {
        type: 'standardView',
        value: 0,
        threshold: 3,
        tags: [],
      },
      numberOfAgrees: {
        type: 'standardAgree',
        value: 0,
        threshold: 1,
        tags: [],
      },
    };

    if (modalData.imageUrl) {
      modalData.imageUrl = await storableModalImageUrl(modalData.imageUrl, actorUserId);
    }

    const modal = await ModalModel.create(modalData);
    noteModalChange('created', modal._id, modal);

    return {
      success: true,
      message: `${isBanner ? 'Banner' : 'Modal'} created successfully`,
      data: {
        id: modal._id,
        title: modal.title || modal.textMessage,
        type: isBanner ? 'banner' : 'modal',
        enabled: modal.enabled,
        imageUrl: await resolveModalImageUrl(modal.imageUrl),
      },
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to create modal',
    };
  }
}

export async function listModals(filter?: any) {
  try {
    const query: any = {};

    if (filter?.enabled !== undefined) {
      query.enabled = filter.enabled;
    }

    if (filter?.type) {
      query.isBanner = filter.type === 'banner';
    }

    if (filter?.tags && filter.tags.length > 0) {
      query.tags = { $in: filter.tags };
    }

    // Priority filtering
    if (filter?.minPriority !== undefined || filter?.maxPriority !== undefined) {
      query.priority = {};
      if (filter.minPriority !== undefined) {
        query.priority.$gte = filter.minPriority;
      }
      if (filter.maxPriority !== undefined) {
        query.priority.$lte = filter.maxPriority;
      }
    }

    // Date range filtering
    if (filter?.dateRange) {
      if (filter.dateRange.activeOn) {
        // Modal should be active on a specific date
        const targetDate = filter.dateRange.activeOn;
        query.$and = [
          { $or: [{ startDate: { $lte: targetDate } }, { startDate: null }] },
          { $or: [{ endDate: { $gte: targetDate } }, { endDate: null }] },
        ];
      }
      if (filter.dateRange.startBefore) {
        query.startDate = { $lte: filter.dateRange.startBefore };
      }
      if (filter.dateRange.endAfter) {
        query.endDate = { $gte: filter.dateRange.endAfter };
      }
    }

    const modals = await ModalModel.find(query).sort({ createdAt: -1 }).lean();

    const formattedRows = modals.map((modal: any) => ({
      id: modal._id,
      title: modal.title || modal.textMessage || 'Untitled',
      type: modal.isBanner ? 'banner' : 'modal',
      isBanner: modal.isBanner,
      enabled: modal.enabled,
      priority: modal.priority,
      tags: modal.tags || [],
      startDate: modal.startDate,
      endDate: modal.endDate,
      description: modal.description || '',
      content: modal.description || '',
      textMessage: modal.textMessage,
      subtitle: modal.subtitle,
      imageUrl: modal.imageUrl,
      closeButton: modal.closeButton,
      agreeButton: modal.agreeButton,
      dismissible: modal.closeButton,
    }));
    const formattedModals = await Promise.all(formattedRows.map(withSignedModalImage));

    return {
      success: true,
      message: `Found ${modals.length} modal(s)`,
      data: formattedModals,
      type: 'list' as const,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to list modals',
    };
  }
}

const isModalId = (v: string | undefined): v is string => !!v && /^[0-9a-fA-F]{24}$/.test(v);

const MAX_DELETE_CANDIDATES = 10;

async function findModalCandidates(modalId: string | undefined, title: unknown, limit: number) {
  if (isModalId(modalId)) {
    const modal = await ModalModel.findById(modalId);
    return modal ? [modal] : [];
  }
  if (!title && !modalId) return [];

  // `title` is untyped model output (can be a number or boolean); escapeRegex needs a string.
  const searchTerm = String(title || modalId);
  // Escape: the term is tool/LLM-supplied, and raw metacharacters can cause catastrophic backtracking.
  const re = new RegExp(escapeRegex(searchTerm), 'i');
  // Title or textMessage (for banners)
  return ModalModel.find({ $or: [{ title: re }, { textMessage: re }] }, null, { limit });
}

export async function updateModal(modalId: string | undefined, params: any, actorUserId: string) {
  try {
    const modal = (await findModalCandidates(modalId, params.title, 1))[0];

    if (!modal) {
      return {
        success: false,
        error: `Modal not found. Please check the title or ID. Search term: "${params.title || modalId}"`,
      };
    }

    const updates: any = {};

    // Only update fields that are explicitly provided
    if (params.enabled !== undefined) updates.enabled = params.enabled;
    if (params.message !== undefined) updates.textMessage = params.message;
    if (params.description !== undefined) updates.description = params.description;
    if (params.priority !== undefined) updates.priority = params.priority;
    if (params.tags !== undefined) updates.tags = params.tags;
    if (params.startDate !== undefined) updates.startDate = params.startDate;
    if (params.endDate !== undefined) updates.endDate = params.endDate;
    // An unchanged image is not re-checked, so re-saving another admin's modal keeps working.
    if (params.imageUrl !== undefined && params.imageUrl !== modal.imageUrl) {
      if (params.imageUrl) {
        updates.imageUrl = await storableModalImageUrl(params.imageUrl, actorUserId);
      } else {
        updates.imageUrl = null;
      }
    }

    // Handle tag operations
    if (params.addTags || params.removeTags) {
      // Get current tags
      const currentTags = modal.tags || [];
      let newTags = [...currentTags];

      // Add tags
      if (params.addTags && params.addTags.length > 0) {
        params.addTags.forEach((tag: string) => {
          if (!newTags.includes(tag)) {
            newTags.push(tag);
          }
        });
      }

      // Remove tags
      if (params.removeTags && params.removeTags.length > 0) {
        newTags = newTags.filter((tag: string) => !params.removeTags.includes(tag));
      }

      updates.tags = newTags;
    }

    // Don't update title if it was used for searching
    if (params.title !== undefined && modalId && modalId.match(/^[0-9a-fA-F]{24}$/)) {
      updates.title = params.title;
    }

    const updatedModal = await ModalModel.findByIdAndUpdate(modal._id, updates, { returnDocument: 'after' });

    if (!updatedModal) {
      return { success: false, error: 'Failed to update modal' };
    }
    noteModalChange('updated', updatedModal._id, updatedModal);

    // Build descriptive message based on what was updated
    let actionDescription = 'updated';
    const updateDetails = [];

    if (params.enabled !== undefined) {
      actionDescription = params.enabled ? 'enabled' : 'disabled';
    } else {
      if (params.priority !== undefined) updateDetails.push(`priority set to ${params.priority}`);
      if (params.startDate !== undefined) updateDetails.push(`start date set to ${params.startDate}`);
      if (params.endDate !== undefined) updateDetails.push(`end date set to ${params.endDate}`);
      if (params.addTags && params.addTags.length > 0) updateDetails.push(`tags added: ${params.addTags.join(', ')}`);
      if (params.removeTags && params.removeTags.length > 0)
        updateDetails.push(`tags removed: ${params.removeTags.join(', ')}`);
      if (params.message !== undefined) updateDetails.push('message updated');
      if (params.description !== undefined) updateDetails.push('description updated');

      if (updateDetails.length > 0) {
        actionDescription = `updated (${updateDetails.join(', ')})`;
      }
    }

    return {
      success: true,
      message: `Modal "${updatedModal.title || updatedModal.textMessage}" ${actionDescription} successfully`,
      data: {
        id: updatedModal._id,
        title: updatedModal.title || updatedModal.textMessage,
        type: updatedModal.isBanner ? 'banner' : 'modal',
        enabled: updatedModal.enabled,
        priority: updatedModal.priority,
        tags: updatedModal.tags,
        startDate: updatedModal.startDate,
        endDate: updatedModal.endDate,
        imageUrl: await resolveModalImageUrl(updatedModal.imageUrl),
      },
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to update modal',
    };
  }
}

export async function deleteModal(modalId: string | undefined, params?: { title?: unknown }) {
  if (!modalId && !params?.title) {
    return { success: false, error: 'Modal ID required for deletion' };
  }

  try {
    // One past the cap, so a truncated list is detected rather than tiebroken.
    let candidates = await findModalCandidates(modalId, params?.title, MAX_DELETE_CANDIDATES + 1);
    const term = String(params?.title || modalId);

    // A title-based delete needs exactly one exact match; a contains-match alone is too loose to delete.
    if (!isModalId(modalId) && candidates.length > 0) {
      const norm = (v?: string | null) => (v ?? '').trim().toLowerCase();
      const exact = candidates.filter(m => norm(m.title) === norm(term) || norm(m.textMessage) === norm(term));
      if (exact.length !== 1 || candidates.length > MAX_DELETE_CANDIDATES) {
        return {
          success: false,
          error:
            candidates.length > 1
              ? `Multiple modals match "${term}"; specify one by ID`
              : `No modal matches "${term}" exactly; specify one by ID`,
          data: {
            candidates: candidates
              .slice(0, MAX_DELETE_CANDIDATES)
              .map(m => ({ id: m._id, title: m.title || m.textMessage })),
          },
        };
      }
      candidates = exact;
    }

    const modal = candidates[0] && (await ModalModel.findByIdAndDelete(candidates[0]._id));

    if (!modal) {
      return { success: false, error: 'Modal not found' };
    }
    noteModalChange('deleted', modal._id, modal);

    return {
      success: true,
      message: 'Modal deleted successfully',
      data: {
        id: modal._id,
        title: modal.title || modal.textMessage,
      },
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to delete modal',
    };
  }
}
