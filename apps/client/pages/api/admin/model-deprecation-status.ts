import type { Request, Response } from 'express';
import { z } from 'zod';
import { adminApi } from '@server/middlewares/adminApi';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  modelCatalogRepository,
  modelDiscoveryStateRepository,
  modelPriceRepository,
  readModelListRevision,
} from '@bike4mind/database';
import {
  catalogLifecycles,
  classifyModelReference,
  getAvailableModels,
  getExpiredCatalogModels,
  getExpiringModels,
  resolveCatalogRecords,
  seededModelIds,
} from '@bike4mind/llm-adapters';
import { modelDiscoveryService } from '@bike4mind/services';
import { modelReferenceReport } from '@bike4mind/server-utils/modelDiscovery/modelReferenceReport';
import { bumpModelListRevision } from '@bike4mind/server-utils/modelDiscovery/modelListRevision';
import { ApiKeyScope, LIFECYCLE_STATUSES, toPerMTokRate, type IModelPrice, type PerMTokRate } from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { requireFullAdmin } from '@server/admin/models/requireFullAdmin';

/**
 * Deprecation queue and lifecycle report (spec sec 5.10 / 7).
 *
 * GET  -> the horizon (expiring), the catalog's EXPIRED view, the operator
 *         queue of unresolved discovery suggestions, and the stale-reference
 *         report over the hardcoded model-id surfaces. `?view=queue` answers
 *         only the queue and the rates that price it, read from the database
 *         alone: no provider is asked.
 * POST -> settle one queue item: 'dismiss' records the verdict, 'accept'
 *         appends an operator lifecycle row and then records it. 'edit' appends
 *         an operator lifecycle row at any time, suggestion or not. An accept or
 *         edit whose successor fails the auto-remap constraints answers 409 with
 *         the blocker list until the operator re-sends acknowledgeBlockers.
 *
 * The expired view reads catalog lifecycle rather than getAvailableModels,
 * whose deprecation filter is precisely what hides these models - which is why
 * the old version of this endpoint could never show one.
 */

/** Lifecycle statuses a row may carry; a suggestion outside them cannot be appended. */
/** The catalog's date format. A docs parser can produce anything, and the append throws on it. */
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The shape check passes 2026-13-45 and 2026-02-31; only a real calendar day survives a round trip. */
function isCalendarDate(value: string): boolean {
  if (!CALENDAR_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * The rates the queue prices successors against, per MTok for display. Read
 * through the discovery service's own accessor so the delta an operator sees is
 * computed from the same rows the auto-remap cost clause refuses on.
 */
function perMTokRatesInForce(priceRows: readonly IModelPrice[]): Record<string, PerMTokRate> {
  const rates: Record<string, PerMTokRate> = {};
  for (const [modelId, rate] of modelDiscoveryService.perTokenRatesInForce(priceRows)) {
    rates[modelId] = toPerMTokRate(rate);
  }
  return rates;
}

/**
 * The serving backend for a queue model: the live list first, then the
 * catalog's own identity group. Most queued models are already hidden from the
 * live list, so the catalog is the usual answer; a curated-only model has
 * neither, and the client falls back to its id.
 */
function queueBackendResolver(
  liveModels: readonly { id: string; backend?: string }[],
  rows: Parameters<typeof resolveCatalogRecords>[0]
): (modelId: string) => string | undefined {
  const live = new Map(liveModels.map(model => [model.id, model.backend]));
  const resolved = resolveCatalogRecords(rows);
  return modelId => {
    const fromLive = live.get(modelId);
    if (fromLive) return fromLive;
    const fromCatalog = resolved.get(modelId)?.record.backend;
    return typeof fromCatalog === 'string' ? fromCatalog : undefined;
  };
}

/**
 * One queue item. backend and missCount feed the accept reason's evidence line: which vendor page
 * confirms the change, and how long an absence-raised model has been missing.
 */
function queueItem(
  state: Awaited<ReturnType<typeof modelDiscoveryStateRepository.pendingSuggestions>>[number],
  backend: string | undefined
) {
  return {
    modelId: state.modelId,
    suggestion: state.suggestion,
    ...(backend ? { backend } : {}),
    ...(state.suggestion?.source === 'absence' ? { missCount: state.missCount } : {}),
  };
}

const ResolveBody = z.object({
  modelId: z.string().min(1),
  action: z.enum(['accept', 'dismiss']),
  note: z.string().optional(),
  /** Overrides the suggested successor; validated like any other reference below. */
  replacedBy: z.string().min(1).optional(),
  /**
   * Proceed even though the successor fails auto-remap clauses. The first
   * request never carries it: the 409 is what shows the operator what the
   * automation refused before they overrule it.
   */
  acknowledgeBlockers: z.boolean().optional(),
});

type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number];
type CatalogRows = Awaited<ReturnType<typeof modelCatalogRepository.rowsInForce>>;

/** What an operator lifecycle write is checked against: the merged list, the catalog and prices in force. */
async function lifecycleInputs() {
  const [live, rows, priceRows] = await Promise.all([
    getAvailableModels(null, { includePrivate: true }),
    modelCatalogRepository.rowsInForce(),
    modelPriceRepository.rowsInForce(),
  ]);
  return { live, rows, priceRows };
}

/**
 * The write shared by accept and edit: validates the dates and the successor, answers the 409 when the successor
 * fails the auto-remap clauses (and returns null), else appends the operator row and refreshes model lists.
 */
async function writeOperatorLifecycle(
  req: Request,
  res: Response,
  {
    modelId,
    status,
    deprecationDate,
    retirementDate,
    replacedBy,
    note,
    acknowledgeBlockers,
    checkBlockers,
    current,
    live,
    rows,
    priceRows,
  }: {
    modelId: string;
    status: LifecycleStatus;
    deprecationDate: string | undefined;
    retirementDate: string | undefined;
    replacedBy: string | undefined;
    note: string;
    acknowledgeBlockers: boolean | undefined;
    /** False skips verifyReplacement; the reference check still runs on any successor. */
    checkBlockers: boolean;
    current: ReturnType<ReturnType<typeof catalogLifecycles>['get']>;
    live: Awaited<ReturnType<typeof getAvailableModels>>;
    rows: CatalogRows;
    priceRows: Awaited<ReturnType<typeof modelPriceRepository.rowsInForce>>;
  }
) {
  const lifecycles = catalogLifecycles(rows);
  for (const [field, value] of [
    ['deprecationDate', deprecationDate],
    ['retirementDate', retirementDate],
  ] as const) {
    if (value !== undefined && !isCalendarDate(value)) {
      throw new BadRequestError(`${field} '${value}' is not a YYYY-MM-DD calendar date`);
    }
  }

  if (replacedBy) {
    // Checked through the report's own predicate so the queue cannot accept
    // what it would flag.
    const problem = classifyModelReference(replacedBy, { models: live, lifecycles });
    if (problem === 'unknown') {
      throw new BadRequestError(`replacedBy ${replacedBy} is unknown to the merged model list`);
    }
    // 'not-invocable' (the catalog knows the id but no configured key lists
    // it) passes the gate: an operator may accept a successor before its key
    // exists. The GET report still surfaces it as a stale reference.
    if (problem && problem !== 'not-invocable') {
      throw new BadRequestError(`replacedBy ${replacedBy} is ${problem} and cannot replace ${modelId}`);
    }
  }

  // The same clauses the automated remap must pass with zero blockers. The
  // default replacedBy here is whatever a docs parser scraped, so without this
  // the human path would write - as a sovereign operator row that outranks
  // every later discovery correction - a successor the automation refused.
  // Sovereign, but not blind: an override needs the blockers acknowledged.
  const blockers =
    replacedBy && checkBlockers
      ? modelDiscoveryService.verifyReplacement(replacedBy, modelId, {
          resolvedInForce: resolveCatalogRecords(rows),
          ratesInForce: modelDiscoveryService.perTokenRatesInForce(priceRows),
          // One write sunsets one model, and the identity clause
          // inside verifyReplacement already covers it.
          sunsetting: new Set([modelId]),
        })
      : [];
  if (blockers.length > 0 && !acknowledgeBlockers) {
    res.status(409).json({
      code: 'replacement-blocked',
      modelId,
      replacedBy,
      blockers,
      details: modelDiscoveryService.describeBlockers(blockers),
      message: `${replacedBy} fails the auto-remap constraints for ${modelId}; re-submit with acknowledgeBlockers to override.`,
    });
    return null;
  }

  // The override is only auditable if the row itself says what was overruled.
  const auditNote = blockers.length > 0 ? `${note} [override; acknowledged blockers: ${blockers.join(', ')}]` : note;

  const lifecycle = {
    status,
    ...(current?.isSuperseded !== undefined ? { isSuperseded: current.isSuperseded } : {}),
    ...(deprecationDate ? { deprecationDate } : {}),
    ...(retirementDate ? { retirementDate } : {}),
    ...(replacedBy ? { replacedBy } : {}),
  };
  const row = await modelCatalogRepository.append({
    modelId,
    source: 'operator',
    patch: { lifecycle },
    ownedGroups: ['lifecycle'],
    effectiveFrom: new Date(),
    // The admin id is the contributor: this row is their decision. An accepted
    // suggestion's own source is recorded on the discovery state.
    contributors: [{ group: 'lifecycle', source: req.user.id }],
    note: auditNote,
  });
  // The row is already in force; a failed bump leaves model lists on their TTLs and must not fail the write.
  await bumpModelListRevision().catch((error: unknown) =>
    req.logger.warn('[model-deprecation-status] model-list refresh failed', {
      error: error instanceof Error ? error.message : String(error),
    })
  );
  return { row, blockers, lifecycle };
}

const EditBody = z.object({
  modelId: z.string().min(1),
  action: z.literal('edit'),
  note: z.string().optional(),
  status: z.enum(LIFECYCLE_STATUSES),
  /** null or empty clears the field: the row restates the whole lifecycle. */
  deprecationDate: z.string().nullable().optional(),
  retirementDate: z.string().nullable().optional(),
  replacedBy: z.string().nullable().optional(),
  acknowledgeBlockers: z.boolean().optional(),
  /**
   * The lifecycle the client loaded, as the admin model list showed it. The row restates the whole lifecycle, so a
   * stale client would silently undo a newer change; any difference from what is in force answers 409.
   */
  expected: z.object({
    status: z.string().nullable().optional(),
    deprecationDate: z.string().nullable().optional(),
    retirementDate: z.string().nullable().optional(),
    replacedBy: z.string().nullable().optional(),
  }),
});

const LIFECYCLE_FIELDS = ['status', 'deprecationDate', 'retirementDate', 'replacedBy'] as const;

/**
 * An operator edit of the lifecycle in force, with or without a discovery suggestion. The client sends the whole
 * lifecycle prefilled from what is in force, so an untouched field is restated; it is refused when what the client
 * loaded is no longer in force. A pending suggestion is left alone.
 */
async function editLifecycle(req: Request, res: Response) {
  const parsed = EditBody.safeParse(req.body);
  if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'invalid request');
  const { modelId, status } = parsed.data;
  const note = parsed.data.note?.trim() ?? '';
  if (!note) throw new BadRequestError('note is required: it is the audit trail for this lifecycle change');

  const { live, rows, priceRows } = await lifecycleInputs();
  // An operator row for an id nothing knows would invent a model.
  // Adapter literals too: the admin list shows a hidden hardcoded model (past its date, no key here) with Edit enabled.
  if (
    !live.some(model => model.id === modelId) &&
    !resolveCatalogRecords(rows).has(modelId) &&
    !(await seededModelIds()).has(modelId)
  ) {
    throw new BadRequestError(`${modelId} is unknown to the merged model list`);
  }
  const current = catalogLifecycles(rows).get(modelId);
  const cleared = (value: string | null | undefined) => value?.trim() || undefined;
  const deprecationDate = cleared(parsed.data.deprecationDate);
  const retirementDate = cleared(parsed.data.retirementDate);
  const replacedBy = cleared(parsed.data.replacedBy);
  // What the dialog showed: the admin list prefers the served model's date and successor, which can come from
  // adapter code with no catalog row (adminModelList.ts). Blockers and the audit diff read the same view.
  const served = live.find(model => model.id === modelId);
  // A served model's missing or 'discovered' status reads as active, as in the admin list.
  const shownStatus =
    served && (current?.status === undefined || current.status === 'discovered') ? 'active' : current?.status;
  const shown =
    current || served
      ? {
          ...current,
          ...(shownStatus ? { status: shownStatus } : {}),
          ...(served?.deprecationDate ? { deprecationDate: served.deprecationDate } : {}),
          ...(served?.replacedBy ? { replacedBy: served.replacedBy } : {}),
        }
      : undefined;

  const { expected } = parsed.data;
  if (LIFECYCLE_FIELDS.some(field => cleared(expected[field]) !== (shown?.[field] || undefined))) {
    return res.status(409).json({
      code: 'lifecycle-changed',
      modelId,
      lifecycle: shown ?? null,
      message: `${modelId}'s lifecycle changed since it was loaded; reload it and try again.`,
    });
  }

  const written = await writeOperatorLifecycle(req, res, {
    modelId,
    status,
    deprecationDate,
    retirementDate,
    replacedBy,
    note,
    acknowledgeBlockers: parsed.data.acknowledgeBlockers,
    // A successor already in force was settled when it was set; re-checking it would 409 every date fix.
    checkBlockers: replacedBy !== shown?.replacedBy,
    current,
    live,
    rows,
    priceRows,
  });
  if (!written) return;

  await recordAdminActionFromRequest(req, {
    action: 'settings.model_lifecycle.edited',
    target: { kind: 'settings', id: modelId, displayName: `${modelId} lifecycle` },
    summary: `edited lifecycle for ${modelId}`,
    changes: (['status', 'deprecationDate', 'retirementDate', 'replacedBy'] as const)
      .filter(field => shown?.[field] !== written.lifecycle[field])
      .map(field => ({
        field: `lifecycle.${field}`,
        before: shown?.[field] ?? null,
        after: written.lifecycle[field] ?? null,
      })),
    details: {
      modelId,
      before: shown ?? null,
      after: written.lifecycle,
      note,
      acknowledgedBlockers: written.blockers,
    },
  });
  return res.json({ modelId, lifecycle: written.lifecycle });
}

const handler = adminApi({
  // GET fans out to every provider on platform credentials (modelReferenceReport), so it is not a support read.
  adminPermissions: { GET: 'settings:manage', POST: 'settings:manage' },
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .get(async (req, res) => {
    if (req.query.view === 'queue') {
      const [pending, priceRows] = await Promise.all([
        modelDiscoveryStateRepository.pendingSuggestions(),
        modelPriceRepository.rowsInForce(),
      ]);
      return res.json({
        // No backend: resolving it reads the catalog, and the client takes it from the admin model list.
        queue: pending.map(state => queueItem(state, undefined)),
        perMTokRates: perMTokRatesInForce(priceRows),
      });
    }

    const daysAhead = parseInt(req.query.daysAhead as string) || 90;
    // Read here rather than through the process memo: the tab reloads this the moment a run it watched finishes.
    const catalogRevision = (await readModelListRevision()) ?? undefined;

    const [liveModels, rows, pending, priceRows, staleReport] = await Promise.all([
      // Private included: this is an operator view, not the picker.
      getAvailableModels(null, { includePrivate: true, catalogRevision }),
      modelCatalogRepository.rowsInForce(),
      modelDiscoveryStateRepository.pendingSuggestions(),
      modelPriceRepository.rowsInForce(),
      modelReferenceReport().then(
        references => ({ references, error: undefined }),
        (error: unknown) => {
          req.logger?.error('[model-deprecation-status] stale reference report failed', {
            error: error instanceof Error ? error.message : String(error),
          });
          return { references: null, error: 'Stale reference report is unavailable' };
        }
      ),
    ]);

    const lifecycles = catalogLifecycles(rows);
    const backendOf = queueBackendResolver(liveModels, rows);

    res.json({
      daysAhead,
      totalModels: liveModels.length,
      // Every model's rate, not just the queue's: the accept modal recomputes
      // the delta for whatever successor the operator types over the suggested
      // one, and that override is exactly the decision worth pricing.
      perMTokRates: perMTokRatesInForce(priceRows),
      expiringOrExpired: getExpiringModels(liveModels, daysAhead),
      expired: getExpiredCatalogModels(lifecycles),
      // Older active rows may carry dates from before the discovery trust gate.
      // Group-level provenance cannot prove their origin, so operators review them.
      activeModelDates: [...lifecycles]
        .filter(([, lifecycle]) => lifecycle.status === 'active' && lifecycle.deprecationDate !== undefined)
        .map(([modelId, lifecycle]) => ({ modelId, deprecationDate: lifecycle.deprecationDate }))
        .sort((left, right) => (left.deprecationDate ?? '').localeCompare(right.deprecationDate ?? '')),
      queue: pending.map(state => queueItem(state, backendOf(state.modelId))),
      // The shared watchdog report uses deployment credentials and catalog lifecycle,
      // so hidden pins remain classifiable even when they have no successor.
      staleReferences: staleReport.references,
      ...(staleReport.error ? { staleReferencesError: staleReport.error } : {}),
    });
  })
  .post(async (req, res) => {
    requireFullAdmin(req);
    if (req.body?.action === 'edit') return editLifecycle(req, res);
    const parsed = ResolveBody.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'invalid request');
    const { modelId, action } = parsed.data;

    const state = await modelDiscoveryStateRepository.findByModelId(modelId);
    const suggestion = state?.suggestion;
    if (!suggestion) throw new BadRequestError(`${modelId} has no lifecycle suggestion to settle`);
    if (suggestion.resolution) {
      throw new BadRequestError(`${modelId}'s suggestion was already ${suggestion.resolution}`);
    }

    const recordResolution = (details: Record<string, unknown>) =>
      recordAdminActionFromRequest(req, {
        action: 'settings.model_lifecycle.suggestion_resolved',
        target: { kind: 'settings', id: modelId, displayName: `${modelId} lifecycle suggestion` },
        summary: `${action === 'accept' ? 'accepted' : 'dismissed'} lifecycle suggestion for ${modelId}`,
        details: { modelId, resolution: action, ...details },
      });

    if (action === 'dismiss') {
      const dismissed = await modelDiscoveryStateRepository.resolveSuggestion(modelId, 'dismissed');
      // Optional on a dismiss, but kept when given: a bulk dismiss states its reason once for every row.
      const dismissNote = parsed.data.note?.trim();
      await recordResolution(dismissNote ? { note: dismissNote } : {});
      return res.json({ state: dismissed });
    }

    const note = parsed.data.note?.trim() ?? '';
    if (!note) throw new BadRequestError('note is required: it is the audit trail for this lifecycle change');

    const { live, rows, priceRows } = await lifecycleInputs();
    const lifecycles = catalogLifecycles(rows);
    // This row owns the whole lifecycle group and the merge swaps the object
    // wholesale, so every field the suggestion is silent about has to be
    // restated: accepting a remap-only suggestion must not drop the dates that
    // hide the model. The view is operator-inclusive, i.e. what is in force now.
    const current = lifecycles.get(modelId);

    const status = suggestion.status ?? current?.status ?? 'deprecated';
    if (!(LIFECYCLE_STATUSES as readonly string[]).includes(status)) {
      throw new BadRequestError(`suggested status '${status}' is not a lifecycle status this build can write`);
    }

    const deprecationDate = suggestion.deprecationDate ?? current?.deprecationDate;
    const retirementDate = suggestion.retirementDate ?? current?.retirementDate;
    const replacedBy = parsed.data.replacedBy ?? suggestion.replacedBy ?? current?.replacedBy;
    const written = await writeOperatorLifecycle(req, res, {
      modelId,
      status: status as LifecycleStatus,
      deprecationDate,
      retirementDate,
      replacedBy,
      note,
      acknowledgeBlockers: parsed.data.acknowledgeBlockers,
      checkBlockers: true,
      current,
      live,
      rows,
      priceRows,
    });
    if (!written) return;
    const { row, blockers } = written;

    const resolved = await modelDiscoveryStateRepository.resolveSuggestion(modelId, 'accepted');
    await recordResolution({
      status,
      deprecationDate,
      retirementDate,
      replacedBy,
      note,
      acknowledgedBlockers: blockers,
    });
    return res.json({ row, state: resolved });
  });

export default handler;
