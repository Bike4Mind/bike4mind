# Constrained paths written by update calls

Mongoose runs schema validators (`enum`, `maxlength`, `minlength`, `min`, `max`, `match`) on `create` and
`save` only. An update (`findOneAndUpdate`, `updateOne`, `updateMany`, `findByIdAndUpdate`) reaches them only
when the call passes `runValidators`, or when the model gates the path in a pre-update hook. This file records the gate for each
literal update listed below.

This file lists every constrained schema path that a literal update call under `src/models` writes, and the
gate that actually protects it. `src/__test__/unvalidatedUpdatePaths/unvalidatedUpdatePaths.test.ts`
re-derives the list from source on every run and fails when:

- a writer of a constrained path appears with no row here, or a row no longer matches a writer;
- a writer the table gates with `runValidators` drops it (or one starts passing it);
- a writer the table gates with `literal` starts storing a runtime value, or a literal falls outside the schema;
- a pre-update hook gate stops rejecting an out-of-constraint value;
- an in-package `ref` stops naming a symbol that exists.

When the test fails, it prints the row to add; set its gate as below.

## Gates

| Gate | Meaning | Ref |
|---|---|---|
| `schema` | Mongoose itself rejects the value on this write. | `runValidators`, or the pre-update hook that gates the path |
| `repository-check` | The writer only stores allowed values: source literals, a clamp, a slice, a constant map, a `$cond` between literals, a `$pull`/`$pop` that adds nothing. | `literal` when every stored value is a source literal (checked against the schema), else the writer or helper |
| `route-schema` | The writer passes the value through, but every production caller derives it from a request schema or from constants. | The schema or constant at the caller |
| `none` | At least one caller can store a value that only a TypeScript type checks, or the writer has no production caller to rely on. | (empty) |

`route-schema` and non-literal `repository-check` rows record a reading of the callers at the time of the
audit; the test checks only that an in-package ref still exists. A new caller of a `route-schema` writer
can silently turn it into `none`.

## Scope

- Literal update calls made through Mongoose models under `packages/database/src/models`.
- Writers under `packages/database/src/models` only. Direct model writes in `apps/*` and `b4m-core/*` are
  not scanned.
- Mongoose never runs update validators on an aggregation-pipeline update (an array update document), so such a
  call is scanned as unvalidated even when it passes `runValidators`.
- `$unset`, `$rename`, `$currentDate`, `$pull`, `$pullAll` and `$pop` store no caller-chosen value, so they
  are not counted. `$inc` and `$mul` are, with a computed (non-literal) result, as is a pipeline `'$field'`
  reference.

## Inventory

### Focused follow-up: FabFile tag rename

This pass inspected the two positional tag-name writers in `content/FabFileModel.ts`, the
`tagService/update.ts` caller, its rename tests, and the existing inventory and gate tests.
It does not constitute a fresh audit of every caller represented in the table below.

| Entity | Path | Constraint | Writer | Load-bearing gate |
|---|---|---|---|---|
| FabFile | `tags.$[elem].name` | shared name-length cap, not a schema validator | `claimTagRewriteByUserId` | `assertTagRenameLength` before the claim |
| FabFile | `tags.$[elem].name`, `primaryTag` | shared name-length cap, not a schema validator | `updateTagsByUserId` | `assertTagRenameLength` before either bulk write |

`tags` is `[Object]`, not a typed subdocument with `tags.name.maxlength`. These writes therefore do
not appear in the mechanically derived constrained-schema intersection. Adding `runValidators`
would not enforce a tag-name limit. The service already rejects an overlong destination on a real
rename before its writes; it allows metadata-only edits of legacy overlong names. The repositories
now reject overlong destinations too, without rejecting an overlong source being repaired or deleted.
The claim feeds membership before/after events; the bulk rewrite also changes `primaryTag` and reaches
soft-deleted files. These values feed membership and tag-count readers, not just logs.

`content/FabFileModel.tagRenameLength.test.ts` covers both repository writers against Mongo: limit + 1
and 10,000-character destinations reject without changing stored tags or `primaryTag`, the exact cap
is accepted, and a legacy overlong source can be repaired. Existing service tests cover its separate
caller gate. Existing `FabFileModel.statusEnumGate.test.ts` and the inventory hook-gate test cover the
previously added status-family protections; this pass does not replace those gates.

The table below remains the literal-update inventory, not proof that all database updates are gated.

| Model | Path | Constraint | Writer | Gate | Ref | Note |
|---|---|---|---|---|---|---|
| AbuseAssessment | `decisionModel` | enum | `infra/security/AbuseAssessmentModel.ts#AbuseAssessmentRepository.save` | route-schema | `b4m-core/common/src/schemas/settings.ts#AbuseAssessmentConfigSchema` | Sole caller passes config.model, z.enum(DECISION_MODEL_IDS), plus registry check in callablePlatformModel |
| AbuseAssessment | `reasons.key` | enum | `infra/security/AbuseAssessmentModel.ts#AbuseAssessmentRepository.save` | route-schema | `apps/client/server/security/abuseAssessment/abuseAssessment.ts#readReasons` | Keys come only from ABUSE_ASSESSMENT_REASON_KEYS constant, never from model text |
| AbuseEvalSet | `examples.verdicts.verdict` | enum | `infra/security/AbuseEvalSetModel.ts#AbuseEvalSetRepository.addExampleVerdict` | route-schema | `apps/client/app/utils/verdictEvalSets.ts#evalSetExampleVerdictRequestSchema` | Only caller eval-sets/[id]/verdict.ts parses z.enum(SHADOW_DETECTION_VERDICTS) |
| ActiveCodeAgent | `capabilities` | enum | `ai/ActiveCodeAgentModel.ts#upsertOnRegister` | route-schema | `apps/client/server/websocket/ccAgentRegister.ts#normalizeSourceAndCapabilities` | Sole caller: zod CcAgentRegisterAction enum, then filtered by source allowlist |
| ActiveCodeAgent | `source` | enum | `ai/ActiveCodeAgentModel.ts#upsertOnRegister` | route-schema | `b4m-core/common/src/schemas/actions.ts#CcAgentRegisterAction` | Sole caller parses source with zod CcAgentSource enum; writer defaults to claude |
| ActiveCodeAgent | `status` | enum | `ai/ActiveCodeAgentModel.ts#upsertOnRegister` | repository-check | `literal` | writes "running" |
| AdminAccessReview | `decisions.decision` | enum | `infra/admin/AdminAccessReviewModel.ts#AdminAccessReviewRepository.recordDecision` | schema | `runValidators` | update call passes runValidators |
| AdminAccessReview | `decisions.decision` | enum | `infra/admin/AdminAccessReviewModel.ts#AdminAccessReviewRepository.upsert` | schema | `runValidators` | update call passes runValidators |
| AdminMorningBrief | `delivery` | enum | `infra/admin/AdminMorningBriefModel.ts#claimDelivery` | repository-check | `literal` | writes "sending" |
| AdminMorningBrief | `delivery` | enum | `infra/admin/AdminMorningBriefModel.ts#finishDelivery` | route-schema | `apps/workers/src/admin/morningBrief.ts#outcome` | Only caller sets literal union; Slack helper returns sent/unconfigured/failed literals only |
| AssistantBrief | `status` | enum | `content/AssistantBriefModel.ts#markFailed` | schema | `runValidators` | update call passes runValidators |
| AssistantBrief | `status` | enum | `content/AssistantBriefModel.ts#markReady` | schema | `runValidators` | update call passes runValidators |
| AssistantBrief | `decisions.followUp.state` | enum | `content/AssistantBriefModel.ts#resolveFollowUpDecision` | schema | `runValidators` | update call passes runValidators |
| Artifact | `lastVersionNumber` | min | `content/ArtifactModel.ts#ArtifactRepository.claimNextVersionNumber` | schema | `runValidators` | update call passes runValidators |
| Artifact | `lastVersionNumber` | min | `content/ArtifactModel.ts#ArtifactRepository.seedVersionCounter` | schema | `runValidators` | update call passes runValidators |
| AdminMorningBrief | `delivery` | enum | `infra/admin/AdminMorningBriefModel.ts#saveOnce` | repository-check | `literal` | writes "ready" |
| Agent | `memoryJournal.content` | maxlength | `ai/AgentModel.ts#AgentRepository.appendMemory` | repository-check | `packages/database/src/models/ai/AgentModel.ts#clampMemoryContent` | Writer slices content to the schema maxlength before the $push; tavern-conversation.ts appends LLM-extracted content via String(item.content) |
| Agent | `memoryJournal.importance` | min,max | `ai/AgentModel.ts#AgentRepository.appendMemory` | route-schema | `b4m-core/services/src/agentMemoryService/index.ts#clampImportance` | Sole caller's entries come from extractMemoriesFromConversation, clamped to 1-5 |
| Agent | `memoryJournal.source` | enum | `ai/AgentModel.ts#AgentRepository.appendMemory` | route-schema | `b4m-core/services/src/agentMemoryService/index.ts#extractMemoriesFromConversation` | Source hardcoded to literal 'conversation' by the extraction service |
| Agent | `pendingMessages.text` | maxlength | `ai/AgentModel.ts#AgentRepository.consumePendingMessages` | repository-check | `packages/database/src/models/ai/AgentModel.ts#AgentRepository.consumePendingMessages` | Writes literal empty array; no text value is ever written |
| AgentExecution | `confidenceGate.mode` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.persistConfidenceGate` | route-schema | `apps/client/server/utils/agentValidation.ts#validateConfidenceGateMode` | Agent or admin profile value, checked by OrchestrationDefaultsSchema; otherwise fallback constant |
| AgentExecution | `confidenceGate.threshold` | min,max | `billing/AgentExecutionModel.ts#AgentExecutionRepository.persistConfidenceGate` | route-schema | `apps/client/server/utils/agentValidation.ts#validateConfidenceGateThreshold` | Agent or admin profile value, checked 0..1 by OrchestrationDefaultsSchema; otherwise fallback constant |
| AgentExecution | `dagSpec.tasks.agentType` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.setDagSpec` | route-schema | `b4m-core/agents/src/dag/schemas.ts#DecomposedTaskSchema` | LLM decomposition goes through DecomposeTaskInputSchema.safeParse in coordinateTask before handoff |
| AgentExecution | `dagSpec.tasks.onFailure` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.setDagSpec` | route-schema | `b4m-core/agents/src/dag/schemas.ts#FailurePolicySchema` | LLM decomposition goes through DecomposeTaskInputSchema.safeParse in coordinateTask before handoff |
| AgentExecution | `gateHistory.resolution` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.clearPendingGate` | route-schema | `apps/client/server/websocket/agentExecute.ts#handleGateResponse` | Only callers pass the literals "resumed" or "rejected" |
| AgentExecution | `loopOutcome` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.setLoopOutcome` | schema | `runValidators` | update call passes runValidators |
| AgentExecution | `status` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.cleanupStaleActive` | repository-check | `literal` | writes "aborted" |
| AgentExecution | `status` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.clearWaitingOnChild` | repository-check | `literal` | writes "running" |
| AgentExecution | `status` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.clearWaitingOnDagChildren` | repository-check | `literal` | writes "running" |
| AgentExecution | `status` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.markAbandoned` | repository-check | `literal` | writes "failed" |
| AgentExecution | `status` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.markComplete` | repository-check | `literal` | writes "completed" |
| AgentExecution | `status` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.markFailed` | repository-check | `literal` | writes "failed" |
| AgentExecution | `status` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.markFailedIfActive` | schema | `runValidators` | update call passes runValidators |
| AgentExecution | `status` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.markAbortedIfStatus` | schema | `runValidators` | writes "aborted" |
| DlqFixLink | `check.status` | enum | `infra/webhooks/DlqFixLinkModel.ts#recordCheck` | schema | `runValidators` | update call passes runValidators |
| AgentExecution | `status` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.setPendingGate` | repository-check | `literal` | writes "paused" |
| AgentExecution | `status` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.setWaitingOnChild` | repository-check | `literal` | writes "awaiting_subagent" |
| AgentExecution | `subagentConfig.thoroughness` | enum | `billing/AgentExecutionModel.ts#AgentExecutionRepository.setSubagentConfig` | route-schema | `b4m-core/services/src/llm/tools/implementation/delegateToAgent.ts#createDelegateToAgentTool` | Tool rejects out-of-enum thoroughness before foreground or background delegation; omitted values use the agent default |
| AnalyticsDaily | `day` | match | `analytics/AnalyticsDailyModel.ts#AnalyticsDailyRepository.upsertDay` | route-schema | `apps/client/server/analytics/analyticsRollup.ts#dayBounds` | Sole caller rollupDay checks YYYY-MM-DD regex via dayBounds and throws first |
| ArenaVote | `status` | enum | `social/ArenaVoteModel.ts#ArenaVoteRepository.recordVote` | repository-check | `literal` | writes "voted" |
| AutoContainmentDecision | `mode` | enum | `infra/security/AutoContainmentDecisionModel.ts#AutoContainmentDecisionRepository.reclaim` | route-schema | `b4m-core/common/src/schemas/settings.ts#AutoContainmentConfigSchema` | mode comes from admin setting safeParsed by zod enum, else default |
| AutoContainmentDecision | `outcome` | enum | `infra/security/AutoContainmentDecisionModel.ts#AutoContainmentDecisionRepository.reclaim` | repository-check | `literal` | writes "pending" |
| AutoContainmentDecision | `outcome` | enum | `infra/security/AutoContainmentDecisionModel.ts#AutoContainmentDecisionRepository.markExpired` | schema | `runValidators` | writes "expired" |
| AutoContainmentDecision | `outcome` | enum | `infra/security/AutoContainmentDecisionModel.ts#AutoContainmentDecisionRepository.release` | schema | `runValidators` | writes "released" |
| AutoContainmentDecision | `releaseCondition` | enum | `infra/security/AutoContainmentDecisionModel.ts#AutoContainmentDecisionRepository.markExpired` | schema | `runValidators` | writes "expiry" |
| AutoContainmentDecision | `releaseCondition` | enum | `infra/security/AutoContainmentDecisionModel.ts#AutoContainmentDecisionRepository.release` | schema | `runValidators` | caller passes a typed InterventionReleaseCondition |
| AutoContainmentDecision | `outcome` | enum | `auth/UserModel.ts#UserRepository.releaseContainedInterventionHolds` | schema | `runValidators` | writes "released" after all committed receipts and account holds are settled |
| AutoContainmentDecision | `releaseCondition` | enum | `auth/UserModel.ts#UserRepository.releaseContainedInterventionHolds` | schema | `runValidators` | writes "contained" in the receipt transaction |
| BillingMismatch | `resolvedBy` | enum | `billing/BillingMismatchModel.ts#BillingMismatchRepository.resolveForSubscription` | route-schema | `apps/client/pages/api/admin/subscriptions/[id]/sync.ts#handler` | Only caller passes the literal 'sync' |
| BillingMismatch | `resolvedBy` | enum | `billing/BillingMismatchModel.ts#BillingMismatchRepository.resolveMissing` | repository-check | `literal` | writes "reconciliation" |
| BillingMismatch | `status` | enum | `billing/BillingMismatchModel.ts#BillingMismatchRepository.resolveForSubscription` | repository-check | `literal` | writes "resolved" |
| BillingMismatch | `status` | enum | `billing/BillingMismatchModel.ts#BillingMismatchRepository.resolveMissing` | repository-check | `literal` | writes "resolved" |
| CallableFunction | `approval` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setApproval` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `description` | maxlength | `ai/CallableFunctionModel.ts#CallableFunctionRepository.repin` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.contentHash` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.repin` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.version` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.repin` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `examples.citation` | maxlength | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setExamples` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `examples.name` | maxlength | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setExamples` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `examples.tolerance.abs` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setExamples` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `examples.tolerance.rel` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setExamples` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `grants.visibility` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setGrants` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `platform.audience` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setPlatformAudience` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.runtime.kind` | maxlength | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.runtime.lockHash` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.runtime.version` | maxlength | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.seq` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.seq` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.description` | maxlength | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.contentHash` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.dataPins.bytes` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.dataPins.name` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.dataPins.sha256` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.runtime.kind` | maxlength | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.runtime.lockHash` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.runtime.version` | maxlength | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.seq` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.sourcePins.bytes` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.sourcePins.name` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.sourcePins.sha256` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.pin.version` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.sources.mode` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.sources.name` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.sources.url` | maxlength,match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `promoted.trustLabel` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `state` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `state` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.repin` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.dataPins.bytes` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setDataPins` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.dataPins.name` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setDataPins` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.dataPins.sha256` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setDataPins` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `state` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setDataPins` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.sourcePins.bytes` | min | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.sourcePins.name` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `pin.sourcePins.sha256` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `sources.mode` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setSources` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `sources.name` | match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setSources` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `sources.url` | maxlength,match | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setSources` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `state` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.setSources` | schema | `runValidators` | update call passes runValidators |
| CallableFunction | `trustLabel` | enum | `ai/CallableFunctionModel.ts#CallableFunctionRepository.promote` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionResult | `outcome` | enum | `ai/CallableFunctionResultModel.ts#CallableFunctionResultRepository.cancel` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionResult | `outcome` | enum | `ai/CallableFunctionResultModel.ts#CallableFunctionResultRepository.endLost` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionResult | `outcome` | enum | `ai/CallableFunctionResultModel.ts#CallableFunctionResultRepository.endUnclaimed` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionResult | `reason` | match | `ai/CallableFunctionResultModel.ts#CallableFunctionResultRepository.endLost` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionResult | `reason` | match | `ai/CallableFunctionResultModel.ts#CallableFunctionResultRepository.endUnclaimed` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionResult | `state` | enum | `ai/CallableFunctionResultModel.ts#CallableFunctionResultRepository.cancel` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionResult | `state` | enum | `ai/CallableFunctionResultModel.ts#CallableFunctionResultRepository.claim` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionResult | `state` | enum | `ai/CallableFunctionResultModel.ts#CallableFunctionResultRepository.endLost` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionResult | `state` | enum | `ai/CallableFunctionResultModel.ts#CallableFunctionResultRepository.endUnclaimed` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionResult | `state` | enum | `ai/CallableFunctionResultModel.ts#CallableFunctionResultRepository.finish` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionReview | `approval` | enum | `ai/CallableFunctionReviewModel.ts#CallableFunctionReviewRepository.save` | schema | `runValidators` | update call passes runValidators |
| CallableFunctionReview | `reviewHash` | match | `ai/CallableFunctionReviewModel.ts#CallableFunctionReviewRepository.save` | schema | `runValidators` | update call passes runValidators |
| CompletionRun | `budgetCredits` | min | `billing/CompletionRunModel.ts#CompletionRunRepository.raiseBudget` | schema | `runValidators` | Passes runValidators; the sole caller (POST completion-runs/{runId}/budget) also validates the body as an int of at least 1. |
| CreditTransaction | `reversalReason` | enum | `billing/CreditTransactionModel.ts#CreditTransactionRepository.markPurchaseReversed` | route-schema | `apps/client/pages/api/stripe/webhook.ts#reversePurchaseStanding` | Webhook and reconcile script pass literals refunded or dispute_lost only |
| CreditTransaction | `status` | enum | `billing/CreditTransactionModel.ts#CreditTransactionRepository.updateTransactionStatus` | route-schema | `apps/client/pages/api/stripe/webhook.ts#CreditPurchaseStatus.Failed` | Sole caller passes enum constant CreditPurchaseStatus.Failed |
| DataLake | `status` | enum | `ai/DataLakeModel.ts#DataLakeRepository.activateIfDraft` | repository-check | `literal` | writes "active" |
| DataLake | `status` | enum | `ai/DataLakeModel.ts#DataLakeRepository.beginPurgeExecution` | repository-check | `literal` | writes "purging" |
| DataLake | `status` | enum | `ai/DataLakeModel.ts#DataLakeRepository.claimLifecycleStatus` | repository-check | `packages/database/src/models/ai/DataLakeModel.ts#DataLakeRepository.claimDeleting` | Private; only called by claimArchiving/claimDeleting/claimUnarchiving with literal targets |
| DataLake | `status` | enum | `ai/DataLakeModel.ts#DataLakeRepository.claimPurging` | repository-check | `literal` | writes "purging" |
| DataLake | `status` | enum | `ai/DataLakeModel.ts#DataLakeRepository.claimRestoring` | repository-check | `literal` | writes "restoring" |
| DataLake | `status` | enum | `ai/DataLakeModel.ts#DataLakeRepository.demoteToDraft` | repository-check | `literal` | writes "draft" |
| DataLake | `status` | enum | `ai/DataLakeModel.ts#DataLakeRepository.releasePurgingToDeleted` | repository-check | `literal` | writes "deleted" |
| DataLakeBatch | `files.status` | enum | `ai/DataLakeModel.ts#DataLakeBatchRepository.appendFiles` | route-schema | `apps/workers/src/queueHandlers/lakeIngestShared.ts#appendFiles` | Both callers set the literal status 'pending' (lakeIngestShared, generate-presigned-urls-batch) |
| DataLakeBatch | `files.status` | enum | `ai/DataLakeModel.ts#DataLakeBatchRepository.claimFileStatus` | route-schema | `apps/workers/src/s3/objectCreated.ts#claimFileStatus` | All five callers pass literal targets: uploaded, skipped, chunking, complete |
| DataLakeBatch | `files.status` | enum | `ai/DataLakeModel.ts#DataLakeBatchRepository.rejectPendingUpload` | repository-check | `literal` | writes "failed" |
| DataLakeBatch | `status` | enum | `ai/DataLakeModel.ts#DataLakeBatchRepository.reopenFinalizedWithErrors` | repository-check | `literal` | writes "processing" |
| DataLakeBatch | `taxonomyStatus` | enum | `ai/DataLakeModel.ts#DataLakeBatchRepository.forceFailStuckTaxonomy` | repository-check | `literal` | writes "failed" |
| DataLakeBatch | `taxonomyStatus` | enum | `ai/DataLakeModel.ts#DataLakeBatchRepository.setTaxonomyStatusIfActive` | route-schema | `b4m-core/services/src/dataLakeService/applyTaxonomySuggestions.ts#applyTaxonomySuggestions` | Every caller passes a literal 'to' value |
| DataLakeFinding | `status` | enum | `ai/DataLakeFindingModel.ts#DataLakeFindingRepository.resolveFinding` | route-schema | `apps/client/pages/api/data-lakes/[id]/findings/[findingId].ts#handler` | Route sets status by ternary: resolved or dismissed from parsed action |
| DataLakeFinding | `status` | enum | `ai/DataLakeFindingModel.ts#DataLakeFindingRepository.upsert` | repository-check | `literal` | writes "open" |
| DataLakeGrantOffer | `status` | enum | `ai/DataLakeGrantOfferModel.ts#DataLakeGrantOfferRepository.expirePendingFor` | schema | `runValidators` | writes "expired" |
| DataLakeGrantOffer | `status` | enum | `ai/DataLakeGrantOfferModel.ts#DataLakeGrantOfferRepository.resolve` | schema | `runValidators` | Callers pass literals accepted, declined, cancelled only |
| DataLakeOwnershipOffer | `status` | enum | `ai/DataLakeOwnershipOfferModel.ts#DataLakeOwnershipOfferRepository.expirePendingForLake` | repository-check | `literal` | writes "expired" |
| DataLakeOwnershipOffer | `status` | enum | `ai/DataLakeOwnershipOfferModel.ts#DataLakeOwnershipOfferRepository.resolve` | route-schema | `b4m-core/services/src/dataLakeService/lakeOwnershipOffer.ts#resolve` | Callers pass literals accepted, declined, cancelled only |
| DataLakeProposal | `priorDisposition` | enum | `ai/DataLakeProposalModel.ts#DataLakeProposalRepository.restoreDeclined` | repository-check | `packages/database/src/models/ai/DataLakeProposalModel.ts#DataLakeProposalRepository.restoreDeclined` | Uses $ifNull of the stored value, else the literal 'declined' |
| DataLakeProposal | `priorDisposition` | enum | `ai/DataLakeProposalModel.ts#DataLakeProposalRepository.rollbackUnapprove` | schema | `runValidators` | Restores the value read before unapprove |
| DataLakeProposal | `priorDisposition` | enum | `ai/DataLakeProposalModel.ts#DataLakeProposalRepository.unapprove` | repository-check | `packages/database/src/models/ai/DataLakeProposalModel.ts#DataLakeProposalRepository.unapprove` | Uses $ifNull of the stored value, else the literal 'approved' |
| DataLakeProposal | `status` | enum | `ai/DataLakeProposalModel.ts#DataLakeProposalRepository.claimForReview` | route-schema | `b4m-core/services/src/dataLakeService/reviewDataLakeProposal.ts#reviewDataLakeProposal` | Both callers pass the literals 'approved' or 'declined' |
| DataLakeProposal | `status` | enum | `ai/DataLakeProposalModel.ts#DataLakeProposalRepository.releaseClaim` | repository-check | `literal` | writes "pending" |
| DataLakeProposal | `status` | enum | `ai/DataLakeProposalModel.ts#DataLakeProposalRepository.restoreDeclined` | repository-check | `literal` | writes "pending" |
| DataLakeProposal | `status` | enum | `ai/DataLakeProposalModel.ts#DataLakeProposalRepository.rollbackUnapprove` | schema | `runValidators` | writes "approved" |
| DataLakeProposal | `status` | enum | `ai/DataLakeProposalModel.ts#DataLakeProposalRepository.unapprove` | repository-check | `literal` | writes "pending" |
| DataLakeResearchConfig | `lastScheduledOutcome.outcome` | enum | `ai/DataLakeResearchConfigModel.ts#DataLakeResearchConfigRepository.recordScheduleOutcome` | route-schema | `b4m-core/services/src/dataLakeResearchService/researchSchedule.ts#fireScheduledConfig` | Outcome objects built from literals skipped, started, failed only |
| DataLakeResearchConfig | `lastScheduledOutcome.reason` | enum | `ai/DataLakeResearchConfigModel.ts#DataLakeResearchConfigRepository.recordScheduleOutcome` | route-schema | `b4m-core/services/src/dataLakeResearchService/startResearchRun.ts#isResearchRunRefusal` | Literal reasons; error.reason only accepted when in REFUSAL_REASONS set |
| DataLakeResearchRun | `status` | enum | `ai/DataLakeResearchRunModel.ts#DataLakeResearchRunRepository.claimForExecution` | repository-check | `literal` | writes "running" |
| DataLakeSpendNotification | `kind` | enum | `ai/DataLakeSpendNotificationModel.ts#DataLakeSpendNotificationRepository.claimNotification` | route-schema | `b4m-core/services/src/dataLakeService/renderSpendNotificationEmail.ts#renderSpendNotificationEmail` | Sole caller renders first; the renderer throws on an unhandled kind/scope pair |
| DataLakeSpendNotification | `scope` | enum | `ai/DataLakeSpendNotificationModel.ts#DataLakeSpendNotificationRepository.claimNotification` | route-schema | `b4m-core/services/src/dataLakeService/renderSpendNotificationEmail.ts#renderSpendNotificationEmail` | Sole caller renders first; the renderer throws on an unhandled kind/scope pair |
| DelegatedItem | `status` | enum | `content/DelegatedItemModel.ts#failStale` | schema | `runValidators` | writes "failed" |
| DelegatedItem | `status` | enum | `content/DelegatedItemModel.ts#markFailed` | schema | `runValidators` | writes "failed" |
| DelegatedItem | `status` | enum | `content/DelegatedItemModel.ts#markFailedOwned` | schema | `runValidators` | writes "failed" |
| DeviceAuthorization | `status` | enum | `auth/DeviceAuthorizationModel.ts#DeviceAuthorizationRepository.claimApproved` | repository-check | `literal` | writes "consumed" |
| DlqReplayLog | `status` | enum | `infra/webhooks/DlqReplayLogModel.ts#DlqReplayLogRepository.finalizeDiscard` | route-schema | `apps/client/pages/api/admin/dlq/discard.ts#handler` | Caller uses a ternary between the literals 'discarded' and 'failed' |
| DlqTriageDelivery | `state` | enum | `infra/webhooks/DlqTriageDeliveryModel.ts#delivered` | repository-check | `literal` | writes "delivered" |
| DungeonInstance | `status` | enum | `content/DungeonInstanceModel.ts#markExpired` | repository-check | `literal` | writes "expired" |
| DungeonInstance | `status` | enum | `content/DungeonInstanceModel.ts#markExpiring` | repository-check | `literal` | writes "expiring" |
| EmailJob | `status` | enum | `infra/email/EmailJobModel.ts#EmailJobRepository.claimForSchedule` | schema | `runValidators` | Writer sets SCHEDULED constant; updates are scheduledAt and confirmedRecipientCount |
| EmailJob | `overallStatus` | enum | `infra/email/EmailJobModel.ts#EmailJobRepository.claimForSending` | route-schema | `apps/client/pages/api/admin/email/jobs/[id]/send.ts#claimForSending` | Writer sets SENDING constant; sole caller's updates spread has no status |
| EmailJob | `status` | enum | `infra/email/EmailJobModel.ts#EmailJobRepository.claimForStart` | route-schema | `apps/client/pages/api/admin/email/jobs/[id]/start.ts#claimForStart` | Writer sets QUEUED constant; sole caller spreads only startedBy |
| EmailJob | `status` | enum | `infra/email/EmailJobModel.ts#EmailJobRepository.claimScheduledForQueue` | schema | `runValidators` | Writer sets QUEUED constant and startedBy scheduler |
| EmailJob | `status` | enum | `infra/email/EmailJobModel.ts#EmailJobRepository.completeRun` | schema | `runValidators` | Writer sets constant EmailJobStatus.COMPLETED |
| EmailJob | `overallStatus` | enum | `infra/email/EmailJobModel.ts#EmailJobRepository.failOrchestration` | schema | `runValidators` | Writer sets constant EmailJobOverallStatus.FAILED |
| EmailJob | `status` | enum | `infra/email/EmailJobModel.ts#EmailJobRepository.failOrchestration` | schema | `runValidators` | Writer sets constant EmailJobStatus.FAILED |
| EmailJob | `status` | enum | `infra/email/EmailJobModel.ts#EmailJobRepository.failRefusedSchedule` | schema | `runValidators` | Writer sets constant EmailJobStatus.FAILED |
| EmailJob | `status` | enum | `infra/email/EmailJobModel.ts#EmailJobRepository.markOrchestrationProcessing` | schema | `runValidators` | Writer sets constant EmailJobStatus.PROCESSING |
| EmailJob | `status` | enum | `infra/email/EmailJobModel.ts#EmailJobRepository.transitionStatus` | schema | `runValidators` | Caller passes EmailJobStatus constants for from and to |
| EmailPreferences | `suppressionReason` | enum | `infra/email/EmailPreferencesModel.ts#EmailPreferencesRepository.suppress` | schema | `runValidators` | Reason comes from the SES feedback handler |
| EmailPreferences | `unsubscribedCategories` | enum | `infra/email/EmailPreferencesModel.ts#EmailPreferencesRepository.suppress` | schema | `runValidators` | Inserts an empty list on upsert |
| EmailPreferences | `unsubscribedCategories` | enum | `infra/email/EmailPreferencesModel.ts#EmailPreferencesRepository.unsubscribeFromCategory` | schema | `runValidators` | Body category parsed with z.nativeEnum(EmailCategory) |
| EmailSendAttempt | `feedback.kind` | enum | `infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.recordFeedback` | schema | `runValidators` | Kind comes from the SES feedback handler |
| EmailSendAttempt | `status` | enum | `infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.cancelPendingAttempts` | repository-check | `packages/database/src/models/infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.cancelPendingAttempts` | Writer sets constant EmailSendStatus.CANCELLED |
| EmailSendAttempt | `status` | enum | `infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.claimForSend` | schema | `runValidators` | Writer sets constant EmailSendStatus.PROCESSING |
| EmailSendAttempt | `status` | enum | `infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.cancelPendingTests` | schema | `runValidators` | Writer sets constant EmailSendStatus.CANCELLED |
| EmailSendAttempt | `status` | enum | `infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.failSendBeforeClaim` | schema | `runValidators` | Writer sets constant EmailSendStatus.FAILED |
| EmailSendAttempt | `status` | enum | `infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.markOpened` | repository-check | `packages/database/src/models/infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.markOpened` | Writer sets constant EmailSendStatus.OPENED |
| EmailSendAttempt | `status` | enum | `infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.markQueued` | schema | `runValidators` | Writer sets constant EmailSendStatus.QUEUED |
| EmailSendAttempt | `status` | enum | `infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.markSendFailed` | schema | `runValidators` | Writer sets constant EmailSendStatus.FAILED |
| EmailSendAttempt | `status` | enum | `infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.recordClick` | repository-check | `packages/database/src/models/infra/email/EmailSendAttemptModel.ts#EmailSendAttemptRepository.recordClick` | Writer sets constant EmailSendStatus.CLICKED |
| EmbedConversation | `messages.role` | enum | `ai/EmbedConversationModel.ts#EmbedConversationRepository.appendMessages` | route-schema | `apps/client/server/chatCompletion/external/embedRoute.ts#appendMessages` | Sole caller passes literal roles 'user' and 'assistant' |
| FabFile | `chunkStallReason` | enum | `content/FabFileModel.ts#FabFileRepository.markConvergencePaused` | schema | `packages/database/src/models/content/FabFileModel.ts#rejectOutOfEnumStatusUpdate` | pre-update hook rejects out-of-enum values on every writer |
| FabFile | `chunkStallReason` | enum | `content/FabFileModel.ts#FabFileRepository.resetChunkStateByIds` | schema | `packages/database/src/models/content/FabFileModel.ts#rejectOutOfEnumStatusUpdate` | pre-update hook rejects out-of-enum values on every writer |
| FabFile | `extractionRefusalReason` | enum | `content/FabFileModel.ts#FabFileRepository.resetChunkStateByIds` | schema | `packages/database/src/models/content/FabFileModel.ts#rejectOutOfEnumStatusUpdate` | pre-update hook rejects out-of-enum values on every writer |
| FabFile | `status` | enum | `content/FabFileModel.ts#FabFileRepository.markUploaded` | schema | `packages/database/src/models/content/FabFileModel.ts#rejectOutOfEnumStatusUpdate` | pre-update hook rejects out-of-enum values on every writer |
| FabFile | `vectorizeFailureCause` | enum | `content/FabFileModel.ts#FabFileRepository.recordVectorizeFailure` | repository-check | `apps/workers/src/queueHandlers/fabFileVectorize.ts#classifyVectorizeFailure` | Worker returns enum literals before the guarded pipeline update. |
| FabFile | `vectorizeFailureCause` | enum | `content/FabFileModel.ts#FabFileRepository.resetChunkStateByIds` | repository-check | `literal` | writes null |
| Friendship | `status` | enum | `social/FriendshipModel.ts#FriendshipRepository.updateStatus` | route-schema | `b4m-core/services/src/friendshipService/respondToFriendRequest.ts#respondToFriendRequest` | Only caller picks the ACCEPTED or REJECTED enum constant from a boolean |
| GearStamp | `key` | maxlength | `content/GearStampModel.ts#GearStampRepository.stamp` | route-schema | `apps/client/pages/api/gears/stamp.ts#BodySchema` | API key is zod enum; stampGear callers pass short literal keys |
| GearPromotion | `granted.claims` | min | `content/GearPromotionModel.ts#GearPromotionRepository.release` | repository-check | `packages/database/src/models/content/GearPromotionModel.ts#release` | Pipeline update; $max floors the lowered counter at 0 |
| GearPromotion | `granted.claims` | min | `content/GearPromotionModel.ts#GearPromotionRepository.reserve` | schema | `runValidators` | update call passes runValidators |
| GearPromotion | `granted.credits` | min | `content/GearPromotionModel.ts#GearPromotionRepository.release` | repository-check | `packages/database/src/models/content/GearPromotionModel.ts#release` | Pipeline update; $max floors the lowered counter at 0 |
| GearPromotion | `granted.credits` | min | `content/GearPromotionModel.ts#GearPromotionRepository.reserve` | schema | `runValidators` | update call passes runValidators |
| GearPromotion | `pool.maxCredits` | min | `content/GearPromotionModel.ts#GearPromotionRepository.setPoolCap` | repository-check | `content/GearPromotionModel.ts#computePoolMaxCredits` | Pipeline update; the caller computes it with computePoolMaxCredits (at least the bonus amount) and the pipeline keeps it at least granted.credits |
| GearPromotion | `pool.recipients` | min | `content/GearPromotionModel.ts#GearPromotionRepository.setPoolCap` | route-schema | `packages/server-utils/src/gearPromotions/campaignPools.ts#recomputeCampaignPools` | Pipeline update; the sole caller passes a countDocuments result, never negative |
| GearPromotion | `status` | enum | `content/GearPromotionModel.ts#GearPromotionRepository.transition` | schema | `runValidators` | update call passes runValidators |
| GearPromotionCampaign | `campaignRef.channel` | enum | `content/GearPromotionCampaignModel.ts#GearPromotionCampaignRepository.setPerPersonMaxCredits` | schema | `runValidators` | update call passes runValidators |
| GearPromotionCampaign | `perPersonMaxCredits` | min,max | `content/GearPromotionCampaignModel.ts#GearPromotionCampaignRepository.setPerPersonMaxCredits` | schema | `runValidators` | update call passes runValidators |
| GearPromotionEarning | `campaignRef.channel` | enum | `content/GearPromotionEarningModel.ts#GearPromotionEarningRepository.reserve` | schema | `runValidators` | update call passes runValidators |
| GearPromotionEarning | `credits` | min | `content/GearPromotionEarningModel.ts#GearPromotionEarningRepository.release` | repository-check | `packages/database/src/models/content/GearPromotionEarningModel.ts#release` | Pipeline update; $max floors the lowered counter at 0 |
| GearPromotionEarning | `credits` | min | `content/GearPromotionEarningModel.ts#GearPromotionEarningRepository.reserve` | schema | `runValidators` | update call passes runValidators |
| HeldCreditReward | `status` | enum | `billing/HeldCreditRewardModel.ts#hold` | repository-check | `literal` | writes "held" |
| HeldCreditReward | `status` | enum | `billing/HeldCreditRewardModel.ts#pauseForUser` | repository-check | `literal` | writes "paused" |
| HeldCreditReward | `status` | enum | `billing/HeldCreditRewardModel.ts#pauseOne` | repository-check | `literal` | writes "paused" |
| HeldCreditReward | `status` | enum | `billing/HeldCreditRewardModel.ts#rekeyForReset` | repository-check | `packages/database/src/models/billing/HeldCreditRewardModel.ts#rekeyForReset` | Pipeline $cond between the literal "void" and the row's own stored status |
| HeldCreditReward | `status` | enum | `billing/HeldCreditRewardModel.ts#resumeForUser` | repository-check | `literal` | writes "held" |
| HeldCreditReward | `status` | enum | `billing/HeldCreditRewardModel.ts#settle` | route-schema | `b4m-core/services/src/creditService/payCreditReward.ts#payCreditReward` | All callers pass literal 'paid' or 'void' |
| ImageModerationIncident | `escalationTrigger` | enum | `content/ImageModerationIncidentModel.ts#ImageModerationIncidentRepository.escalate` | schema | `runValidators` | update call passes runValidators |
| ImageModerationIncident | `previousReviewStatus` | enum | `content/ImageModerationIncidentModel.ts#ImageModerationIncidentRepository.recordManualReport` | repository-check | `packages/database/src/models/content/ImageModerationIncidentModel.ts#ImageModerationIncidentRepository.recordManualReport` | Loops over the INCIDENT_OVERRIDABLE_REVIEW_STATUSES constant, which is the schema enum |
| ImageModerationIncident | `reviewStatus` | enum | `content/ImageModerationIncidentModel.ts#ImageModerationIncidentRepository.claimForNcmecSubmission` | repository-check | `literal` | writes "confirmed_csam" |
| ImageModerationIncident | `reviewStatus` | enum | `content/ImageModerationIncidentModel.ts#ImageModerationIncidentRepository.markNoAction` | repository-check | `literal` | writes "no_action" |
| ImportHistoryJob | `status` | enum | `content/ImportHistoryJobModel.ts#ImportHistoryJobRepository.markComplete` | repository-check | `literal` | writes "completed" |
| ImportHistoryJob | `status` | enum | `content/ImportHistoryJobModel.ts#ImportHistoryJobRepository.markFailed` | repository-check | `literal` | writes "failed" |
| ImportHistoryJob | `status` | enum | `content/ImportHistoryJobModel.ts#ImportHistoryJobRepository.updateProgress` | repository-check | `literal` | writes "processing" |
| IngestedEmail | `visibilityLevel` | enum | `infra/email/IngestedEmailModel.ts#IngestedEmailRepository.releaseEmbargo` | repository-check | `literal` | writes "team" |
| InstalledAppBundle | `state` | enum | `content/InstalledAppBundleModel.ts#claim` | schema | `runValidators` | writes "releasing" |
| IntegrationCircuitOverride | `mode` | enum | `infra/integrations/IntegrationHealthCheckModel.ts#IntegrationCircuitOverrideRepository.setOverride` | route-schema | `apps/client/pages/api/admin/system-health/integration-health.ts#validModes` | Sole PUT route checks mode against validModes list, throws BadRequest |
| IntegrationRequest | `integrationId` | maxlength | `infra/integrations/IntegrationRequestModel.ts#IntegrationRequestRepository.request` | route-schema | `apps/client/pages/api/integrations/requests.ts#IntegrationIdSchema` | Sole caller route parses z.string().max(64) and requires a planned integration id |
| LakeConnectorClaim | `kind` | enum | `infra/integrations/LakeConnectorClaimModel.ts#LakeConnectorClaimRepository.takeOver` | route-schema | `packages/server-utils/src/dataLakes/assertLakeConnectorFree.ts#withLakeConnectorClaim` | Callers of withLakeConnectorClaim pass the literals 'googleDrive' or 'github' |
| LakeDigestSubscription | `cadence` | enum | `ai/LakeDigestSubscriptionModel.ts#LakeDigestSubscriptionRepository.subscribe` | schema | `runValidators` | writes "daily" |
| LakeFollow | `source` | enum | `ai/LakeFollowModel.ts#LakeFollowRepository.follow` | schema | `runValidators` | update call passes runValidators |
| LakeMembershipDecision | `decision` | enum | `ai/LakeMembershipDecisionModel.ts#LakeMembershipDecisionRepository.upsertDecision` | schema | `runValidators` | update call passes runValidators |
| LakeMembershipDecision | `source` | enum | `ai/LakeMembershipDecisionModel.ts#LakeMembershipDecisionRepository.upsertDecision` | schema | `runValidators` | update call passes runValidators |
| Loop | `alarm.kind` | enum | `ai/LoopModel.ts#LoopRepository.foldRun` | repository-check | `packages/database/src/models/ai/LoopModel.ts#LoopRepository.foldRun` | Pipeline update (no validators): $cond keeps the stored alarm or removes it; stores no new value |
| Loop | `alarm.kind` | enum | `ai/LoopModel.ts#LoopRepository.markDispatched` | repository-check | `packages/database/src/models/ai/LoopModel.ts#LoopRepository.markDispatched` | Pipeline update (no validators): $cond keeps the stored alarm or removes it; stores no new value |
| Loop | `alarm.kind` | enum | `ai/LoopModel.ts#LoopRepository.setAlarm` | route-schema | `apps/workers/src/cron/loopScheduler.ts#raiseIdleAlarms` | Pipeline update (no validators); both callers, raiseIdleAlarms and raiseLongRun, pass the literals idle_with_work or long_run |
| Loop | `hold.kind` | enum | `ai/LoopModel.ts#LoopRepository.deferUntil` | schema | `runValidators` | update call passes runValidators |
| Loop | `hold.kind` | enum | `ai/LoopModel.ts#LoopRepository.foldRun` | repository-check | `packages/database/src/models/ai/LoopModel.ts#LoopRepository.foldRun` | Pipeline update (no validators): $cond keeps the stored hold or removes it; stores no new value |
| Loop | `hold.kind` | enum | `ai/LoopModel.ts#LoopRepository.holdForCapacity` | schema | `runValidators` | update call passes runValidators |
| Loop | `hold.kind` | enum | `ai/LoopModel.ts#LoopRepository.markDispatched` | repository-check | `packages/database/src/models/ai/LoopModel.ts#LoopRepository.markDispatched` | Pipeline update (no validators): stores the $literal 'capacity' hold or $$REMOVE |
| Loop | `hold.kind` | enum | `ai/LoopModel.ts#LoopRepository.setCapacityHolds` | schema | `runValidators` | update call passes runValidators |
| Loop | `hold.limit` | enum | `ai/LoopModel.ts#LoopRepository.deferUntil` | schema | `runValidators` | update call passes runValidators |
| Loop | `hold.limit` | enum | `ai/LoopModel.ts#LoopRepository.foldRun` | repository-check | `packages/database/src/models/ai/LoopModel.ts#LoopRepository.foldRun` | Pipeline update (no validators): $cond keeps the stored hold or removes it; stores no new value |
| Loop | `hold.limit` | enum | `ai/LoopModel.ts#LoopRepository.holdForCapacity` | schema | `runValidators` | update call passes runValidators |
| Loop | `hold.limit` | enum | `ai/LoopModel.ts#LoopRepository.markDispatched` | repository-check | `packages/database/src/models/ai/LoopModel.ts#LoopRepository.markDispatched` | Pipeline update (no validators): stores the $literal 'loop' hold or $$REMOVE |
| Loop | `hold.limit` | enum | `ai/LoopModel.ts#LoopRepository.setCapacityHolds` | schema | `runValidators` | update call passes runValidators |
| Loop | `status` | enum | `ai/LoopModel.ts#LoopRepository.markErroredIfFailing` | schema | `runValidators` | update call passes runValidators |
| Loop | `status` | enum | `ai/LoopModel.ts#LoopRepository.pauseAllLiveForUser` | schema | `runValidators` | update call passes runValidators |
| Loop | `status` | enum | `ai/LoopModel.ts#LoopRepository.resumeAutoPaused` | schema | `runValidators` | update call passes runValidators |
| LoopDirective | `replies.by` | enum | `ai/LoopDirectiveModel.ts#LoopDirectiveRepository.transition` | schema | `runValidators` | update call passes runValidators |
| LoopDirective | `replies.note` | maxlength | `ai/LoopDirectiveModel.ts#LoopDirectiveRepository.transition` | schema | `runValidators` | update call passes runValidators |
| LoopDirective | `replies.outcome` | enum | `ai/LoopDirectiveModel.ts#LoopDirectiveRepository.transition` | schema | `runValidators` | update call passes runValidators |
| LoopDirective | `state` | enum | `ai/LoopDirectiveModel.ts#LoopDirectiveRepository.transition` | schema | `runValidators` | update call passes runValidators |
| LoopEvent | `kind` | enum | `ai/LoopEventModel.ts#LoopEventRepository.recordUnsure` | schema | `runValidators` | update call passes runValidators |
| LoopEvent | `resolution.outcome` | enum | `ai/LoopEventModel.ts#LoopEventRepository.closeAskedForHandoff` | schema | `runValidators` | update call passes runValidators |
| LoopEvent | `resolution.outcome` | enum | `ai/LoopEventModel.ts#LoopEventRepository.resolveAsked` | schema | `runValidators` | update call passes runValidators |
| LoopEvent | `resolution.outcome` | enum | `ai/LoopEventModel.ts#LoopEventRepository.resolveUnsure` | schema | `runValidators` | update call passes runValidators |
| McpConfirmation | `status` | enum | `content/McpConfirmationModel.ts#claim` | schema | `runValidators` | writes "executing" |
| McpConfirmation | `status` | enum | `content/McpConfirmationModel.ts#decline` | schema | `runValidators` | writes "declined" |
| McpConfirmation | `status` | enum | `content/McpConfirmationModel.ts#expireIfDue` | schema | `runValidators` | writes "expired" |
| McpConfirmation | `status` | enum | `content/McpConfirmationModel.ts#failIfStuck` | schema | `runValidators` | writes "failed" |
| McpConfirmation | `status` | enum | `content/McpConfirmationModel.ts#withdraw` | schema | `runValidators` | writes "withdrawn" |
| McpConnection | `auth.apiKey.scheme` | enum | `ai/McpConnectionModel.ts#McpConnectionRepository.setApiKey` | schema | `runValidators` | update call passes runValidators |
| McpConnection | `authChallenge.resourceMetadataUrl` | maxlength | `ai/McpConnectionModel.ts#McpConnectionRepository.setPendingAuth` | schema | `runValidators` | update call passes runValidators |
| McpConnection | `authChallenge.scope` | maxlength | `ai/McpConnectionModel.ts#McpConnectionRepository.setPendingAuth` | schema | `runValidators` | update call passes runValidators |
| McpConnection | `lastError.code` | enum | `ai/McpConnectionModel.ts#McpConnectionRepository.setNeedsReconnectIfHolder` | route-schema | `apps/client/server/mcpConnections/oauth/tokenManager.ts#refresh` | Both callers pass literal codes invalid_grant / auth_failed |
| McpConnection | `lastError.code` | enum | `ai/McpConnectionModel.ts#McpConnectionRepository.setPendingAuth` | schema | `runValidators` | update call passes runValidators |
| McpConnection | `lastError.message` | maxlength | `ai/McpConnectionModel.ts#McpConnectionRepository.setNeedsReconnectIfHolder` | repository-check | `packages/database/src/models/ai/McpConnectionModel.ts#McpConnectionRepository.setNeedsReconnectIfHolder` | Writer slices message to MCP_CONNECTION_LIMITS.lastErrorMessageLength |
| McpConnection | `lastError.message` | maxlength | `ai/McpConnectionModel.ts#McpConnectionRepository.setPendingAuth` | schema | `runValidators` | update call passes runValidators |
| McpConnection | `lastError.requiredScope` | maxlength | `ai/McpConnectionModel.ts#McpConnectionRepository.setNeedsReconnectIfHolder` | route-schema | `apps/client/server/mcpConnections/oauth/tokenManager.ts#refresh` | No caller supplies requiredScope; only literal code/message passed |
| McpConnection | `lastError.requiredScope` | maxlength | `ai/McpConnectionModel.ts#McpConnectionRepository.setPendingAuth` | schema | `runValidators` | update call passes runValidators |
| McpConnection | `status` | enum | `ai/McpConnectionModel.ts#McpConnectionRepository.clearOAuthTokens` | repository-check | `literal` | writes "pending_auth" |
| McpConnection | `status` | enum | `ai/McpConnectionModel.ts#McpConnectionRepository.setNeedsReconnectIfHolder` | repository-check | `literal` | writes "needs_reconnect" |
| McpConnection | `status` | enum | `ai/McpConnectionModel.ts#McpConnectionRepository.setOAuthConfig` | repository-check | `literal` | writes "pending_auth" |
| McpConnection | `status` | enum | `ai/McpConnectionModel.ts#McpConnectionRepository.setPendingAuth` | schema | `runValidators` | update call passes runValidators |
| LakeMemorySourceCoverage | `status` | enum | `ai/LakeMemorySourceCoverageModel.ts#claim` | schema | `runValidators` | writes "pending" |
| LakeMemorySourceCoverage | `status` | enum | `ai/LakeMemorySourceCoverageModel.ts#complete` | schema | `runValidators` | writes "covered" |
| LakeMemorySourceCoverage | `status` | enum | `ai/LakeMemorySourceCoverageModel.ts#fail` | schema | `runValidators` | writes "failed" |
| MemoryPrincipalKey | `principalKind` | enum | `ai/MemoryPrincipalKeyModel.ts#MemoryPrincipalKeyRepository.getOrCreate` | schema | `runValidators` | update call passes runValidators |
| ModelDiscoveryState | `suggestion.resolution` | enum | `ai/ModelDiscoveryStateModel.ts#ModelDiscoveryStateRepository.recordSuggestion` | route-schema | `b4m-core/services/src/modelDiscoveryService/runModelDiscovery.ts#recordSuggestions` | Sole caller builds the suggestion object with no resolution field |
| ModelDiscoveryState | `suggestion.resolution` | enum | `ai/ModelDiscoveryStateModel.ts#ModelDiscoveryStateRepository.resolveSuggestion` | route-schema | `apps/client/pages/api/admin/model-deprecation-status.ts#resolveSuggestion` | Both callers pass literal 'dismissed' or 'accepted' |
| OrgAlertNotification | `kind` | enum | `infra/admin/OrgAlertNotificationModel.ts#OrgAlertNotificationRepository.writeClaim` | route-schema | `packages/server-utils/src/organizations/orgAlertDispatcher.ts#dispatchOrgAlert` | Sole caller passes kind through; every dispatchOrgAlert caller passes a literal OrgAlertKind |
| OrgDomainClaim | `policy` | enum | `infra/admin/OrgDomainClaimModel.ts#OrgDomainClaimRepository.updatePolicy` | route-schema | `b4m-core/common/src/schemas/orgDomainClaim.ts#updateOrgDomainPolicySchema` | Sole production PATCH validates ORG_DOMAIN_JOIN_POLICIES before the service passes policy through |
| OrgDomainClaim | `policy` | enum | `infra/admin/OrgDomainClaimModel.ts#OrgDomainClaimRepository.updatePolicyForSpace` | route-schema | `b4m-core/common/src/schemas/orgDomainClaim.ts#updateSpaceDomainPolicySchema` | Sole production PATCH validates SPACE_DOMAIN_JOIN_POLICIES before the service passes policy through |
| OrgDomainClaim | `status` | enum | `infra/admin/OrgDomainClaimModel.ts#OrgDomainClaimRepository.markVerified` | repository-check | `literal` | Both ordinary conditional updates write only verified |
| Organization | `currentStorageSize` | min | `infra/admin/OrganizationModel.ts#OrganizationRepository.incrementCurrentStorage` | repository-check | `packages/database/src/models/infra/admin/OrganizationModel.ts#OrganizationRepository.incrementCurrentStorage` | Pipeline clamps the result with $max [0, ...] |
| Organization | `currentStorageSize` | min | `infra/admin/OrganizationModel.ts#OrganizationRepository.setCurrentStorageIfUnchanged` | repository-check | `packages/database/src/models/infra/admin/OrganizationModel.ts#OrganizationRepository.setCurrentStorageIfUnchanged` | reconcileOrganizationStorage passes a sum of FabFile fileSize, which has no min; the writer clamps it with Math.max(0, next) |
| Organization | `planStorageLimit` | min | `infra/admin/OrganizationModel.ts#OrganizationRepository.setPlanStorageLimit` | schema | `runValidators` | update call passes runValidators |
| Organization | `storageLimit` | min | `infra/admin/OrganizationModel.ts#OrganizationRepository.setPlanStorageLimit` | schema | `runValidators` | update call passes runValidators |
| Organization | `storageLimit` | min | `infra/admin/OrganizationModel.ts#OrganizationRepository.setStorageLimitOverride` | schema | `runValidators` | update call passes runValidators |
| Organization | `storageLimitOverride` | min | `infra/admin/OrganizationModel.ts#OrganizationRepository.setPlanStorageLimit` | schema | `runValidators` | update call passes runValidators |
| Organization | `storageLimitOverride` | min | `infra/admin/OrganizationModel.ts#OrganizationRepository.setStorageLimitOverride` | schema | `runValidators` | update call passes runValidators |
| Organization | `users.permissions` | enum | `infra/admin/OrganizationModel.ts#OrganizationRepository.addMemberIfUnderCeiling` | route-schema | `b4m-core/services/src/organizationService/applyPartnerRuleMembership.ts#applyPartnerRuleMembership` | Only caller builds the member with permissions [Permission.read] |
| Organization | `users.permissions` | enum | `infra/admin/OrganizationModel.ts#OrganizationRepository.addMemberRaisingSeats` | route-schema | `b4m-core/services/src/organizationService/applyPartnerRuleMembership.ts#applyPartnerRuleMembership` | Only caller builds the member with permissions [Permission.read] |
| Organization | `users.permissions` | enum | `infra/admin/OrganizationModel.ts#OrganizationRepository.removeMember` | repository-check | `packages/database/src/models/infra/admin/OrganizationModel.ts#OrganizationRepository.removeMember` | $filter only drops existing entries; writes no new permissions |
| OrgGitHubLakeConnection | `status` | enum | `infra/integrations/OrgGitHubLakeConnectionModel.ts#OrgGitHubLakeConnectionRepository.claimForSync` | repository-check | `literal` | writes "syncing" |
| OrgGitHubLakeConnection | `status` | enum | `infra/integrations/OrgGitHubLakeConnectionModel.ts#OrgGitHubLakeConnectionRepository.recordSynced` | repository-check | `literal` | writes "connected" |
| OrgGitHubLakeConnection | `status` | enum | `infra/integrations/OrgGitHubLakeConnectionModel.ts#OrgGitHubLakeConnectionRepository.releaseSyncClaim` | route-schema | `apps/workers/src/queueHandlers/githubLakeIngest.ts#release` | Worker passes literals, or a stored status gated by isGitHubLakeFailureStatus |
| OrgGoogleDriveConnection | `status` | enum | `infra/integrations/OrgGoogleDriveConnectionModel.ts#OrgGoogleDriveConnectionRepository.claimForSync` | repository-check | `literal` | writes "syncing" |
| OrgGoogleDriveConnection | `status` | enum | `infra/integrations/OrgGoogleDriveConnectionModel.ts#OrgGoogleDriveConnectionRepository.releaseSyncClaim` | route-schema | `apps/workers/src/queueHandlers/driveLakeIngest.ts#releaseSyncClaim` | Callers use default connected or literal needs_reconnect |
| OrgGoogleDriveConnection | `status` | enum | `infra/integrations/OrgGoogleDriveConnectionModel.ts#OrgGoogleDriveConnectionRepository.updateCredential` | repository-check | `packages/database/src/models/infra/integrations/OrgGoogleDriveConnectionModel.ts#updateCredential` | $cond keeps existing syncing or sets literal connected |
| OverwatchSocialConnection | `status` | enum | `social/OverwatchSocialConnectionModel.ts#OverwatchSocialConnectionRepository.revokeConnection` | repository-check | `literal` | writes "revoked" |
| PaymentAttempt | `kind` | enum | `billing/PaymentAttemptModel.ts#PaymentAttemptRepository.recordCheckoutStart` | repository-check | `literal` | writes "subscription" |
| PaymentAttempt | `kind` | enum | `billing/PaymentAttemptModel.ts#PaymentAttemptRepository.recordOutcome` | route-schema | `apps/client/pages/api/stripe/webhook.ts#screenPaymentOutcome` | Webhook passes literal subscription/credits or ternary between them |
| PaymentAttempt | `outcome` | enum | `billing/PaymentAttemptModel.ts#PaymentAttemptRepository.recordCheckoutStart` | repository-check | `literal` | writes "started" |
| PaymentAttempt | `outcome` | enum | `billing/PaymentAttemptModel.ts#PaymentAttemptRepository.recordOutcome` | route-schema | `apps/client/pages/api/stripe/webhook.ts#screenPaymentOutcome` | Webhook passes literals succeeded or failed only |
| PaymentAttempt | `outcome` | enum | `billing/PaymentAttemptModel.ts#PaymentAttemptRepository.recordStart` | repository-check | `literal` | writes "started" |
| PlatformAttempt | `state` | enum | `billing/PlatformAttemptModel.ts#PlatformAttemptRepository.claimDispatch` | schema | `runValidators` | writes "dispatched" |
| PlatformAttempt | `state` | enum | `billing/PlatformAttemptModel.ts#PlatformAttemptRepository.markRecorded` | schema | `runValidators` | writes "recorded" |
| PlatformAttempt | `state` | enum | `billing/PlatformAttemptModel.ts#PlatformAttemptRepository.markUnresolved` | schema | `runValidators` | writes "unresolved" |
| PlatformAttempt | `state` | enum | `billing/PlatformAttemptModel.ts#PlatformAttemptRepository.stageUsage` | schema | `runValidators` | writes "usage_known" |
| PlatformAttempt | `unresolvedReason` | enum | `billing/PlatformAttemptModel.ts#PlatformAttemptRepository.markUnresolved` | schema | `runValidators` | validates the runtime unresolved reason |
| Project | `groups.permissions` | enum | `content/ProjectModel.ts#ProjectRepository.setOwnedGroupReadAccess` | repository-check | `packages/database/src/models/content/ProjectModel.ts#ProjectRepository.setOwnedGroupReadAccess` | Snapshot-checked ordinary updates preserve or remove stored grants; new grants contain only the literal permission 'read' |
| PublishedArtifact | `dailyViews.count` | min | `content/recordPublishedArtifactView.ts#bumpToday` | schema | `runValidators` | increments today's count by 1 |
| PublishedArtifact | `dailyViews.count` | min | `content/recordPublishedArtifactView.ts#recordPublishedArtifactView` | schema | `runValidators` | appends today's bucket with count 1 |
| PublishedArtifactReport | `status` | enum | `content/purgeOwnerPublishedArtifacts.ts#purgeMatchingPublishedArtifacts` | repository-check | `literal` | writes "actioned" |
| Quest | `callback.state` | enum | `content/QuestModel.ts#QuestRepository.armCallback` | repository-check | `packages/database/src/models/content/QuestModel.ts#QuestRepository.armCallback` | Writer hardcodes state 'pending' |
| Quest | `callback.state` | enum | `content/QuestModel.ts#QuestRepository.claimCallbackDispatch` | repository-check | `literal` | writes "dispatched" |
| Quest | `callback.state` | enum | `content/QuestModel.ts#QuestRepository.failExhaustedCallbacks` | repository-check | `literal` | writes "failed" |
| Quest | `callback.state` | enum | `content/QuestModel.ts#QuestRepository.recordCallbackAttempt` | route-schema | `apps/workers/src/queueHandlers/generationCallback.ts#handler` | Only caller passes literals delivered/failed/dispatched via isFinal ternary |
| Quest | `callback.state` | enum | `content/QuestModel.ts#QuestRepository.releaseCallbackDispatch` | repository-check | `literal` | writes "pending" |
| Quest | `generationJobs.kind` | enum | `content/QuestModel.ts#QuestRepository.addGenerationJobs` | route-schema | `b4m-core/services/src/llm/tools/implementation/videoGeneration/index.ts#statusUpdate` | Jobs built only in video/music tools with literal kind video/music |
| Quest | `promptMeta.citables.status` | enum | `content/QuestModel.ts#QuestRepository.settleIfUnfinished` | repository-check | `packages/database/src/models/content/QuestModel.ts#QuestRepository.settleIfUnfinished` | mergeObjects keeps stored promptMeta; only finishReason is written |
| Quest | `promptMeta.citables.type` | enum | `content/QuestModel.ts#QuestRepository.settleIfUnfinished` | repository-check | `packages/database/src/models/content/QuestModel.ts#QuestRepository.settleIfUnfinished` | mergeObjects keeps stored promptMeta; only finishReason is written |
| Quest | `promptMeta.tokenUsage.promptCacheTtl` | enum | `content/QuestModel.ts#QuestRepository.settleIfUnfinished` | repository-check | `packages/database/src/models/content/QuestModel.ts#QuestRepository.settleIfUnfinished` | mergeObjects keeps stored promptMeta; only finishReason is written |
| Quest | `promptMeta.tokenUsage.settledBasis` | enum | `content/QuestModel.ts#QuestRepository.settleIfUnfinished` | repository-check | `packages/database/src/models/content/QuestModel.ts#QuestRepository.settleIfUnfinished` | mergeObjects keeps stored promptMeta; only finishReason is written |
| Quest | `promptMeta.session.inputMode` | enum | `content/QuestModel.ts#QuestRepository.settleIfUnfinished` | repository-check | `packages/database/src/models/content/QuestModel.ts#QuestRepository.settleIfUnfinished` | mergeObjects keeps stored promptMeta; only finishReason is written |
| Quest | `promptMeta.session.inputMode` | enum | `content/QuestModel.ts#QuestRepository.upsertRealtimeVoiceTurn` | schema | `runValidators` | writes "voice" |
| Quest | `promptMeta.toolMode` | enum | `content/QuestModel.ts#QuestRepository.settleIfUnfinished` | repository-check | `packages/database/src/models/content/QuestModel.ts#QuestRepository.settleIfUnfinished` | mergeObjects keeps stored promptMeta; only finishReason is written |
| QuestMasterPlan | `blockers.description` | maxlength | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.addBlocker` | schema | `runValidators` | Validates pushed elements; $slice retains the array cap |
| QuestMasterPlan | `blockers.resolution` | maxlength | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.addBlocker` | schema | `runValidators` | Validates pushed elements; $slice retains the array cap |
| QuestMasterPlan | `blockers.resolution` | maxlength | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.resolveBlocker` | schema | `runValidators` | Validates positional $set |
| QuestMasterPlan | `decisions.description` | maxlength | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.addDecision` | schema | `runValidators` | Validates pushed elements; $slice retains the array cap |
| QuestMasterPlan | `decisions.rationale` | maxlength | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.addDecision` | schema | `runValidators` | Validates pushed elements; $slice retains the array cap |
| QuestMasterPlan | `handoff.blockers` | maxlength | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.updateHandoff` | schema | `runValidators` | Validates handoff array elements |
| QuestMasterPlan | `handoff.nextSteps` | maxlength | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.updateHandoff` | schema | `runValidators` | Validates handoff array elements |
| QuestMasterPlan | `handoff.pendingDecisions` | maxlength | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.updateHandoff` | schema | `runValidators` | Validates handoff array elements |
| QuestMasterPlan | `handoff.summary` | maxlength | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.updateHandoff` | schema | `runValidators` | Validates handoff subdocument |
| QuestMasterPlan | `quests.subQuests.status` | enum | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.updateTaskStatus` | schema | `runValidators` | update call passes runValidators |
| QuestMasterPlan | `state` | enum | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.resumeIfPaused` | repository-check | `literal` | writes "active" |
| QuestMasterPlan | `state` | enum | `content/QuestMasterPlanModel.ts#QuestMasterPlanRepository.updateQuestProgress` | schema | `runValidators` | update call passes runValidators |
| QuestNode | `status` | enum | `content/QuestNodeModel.ts#QuestNodeRepository.claimForRun` | repository-check | `literal` | writes "in_progress" |
| ReferralSubscriptionReward | `status` | enum | `billing/ReferralSubscriptionRewardModel.ts#ReferralSubscriptionRewardRepository.cancelPending` | repository-check | `literal` | writes "cancelled" |
| ReferralSubscriptionReward | `status` | enum | `billing/ReferralSubscriptionRewardModel.ts#ReferralSubscriptionRewardRepository.claimForRelease` | repository-check | `literal` | writes "released" |
| ReleaseNote | `status` | enum | `content/ReleaseNoteModel.ts#ReleaseNoteRepository.hide` | schema | `runValidators` | update call passes runValidators |
| ReleaseNote | `status` | enum | `content/ReleaseNoteModel.ts#ReleaseNoteRepository.publishNow` | schema | `runValidators` | update call passes runValidators |
| ReleaseNote | `status` | enum | `content/ReleaseNoteModel.ts#ReleaseNoteRepository.unhide` | schema | `runValidators` | update call passes runValidators |
| ScopedSetting | `ownerType` | enum | `infra/ops/ScopedSettingModel.ts#ScopedSettingsRepository.upsertOverride` | route-schema | `apps/client/pages/api/admin/scoped-settings/index.ts#PutBodySchema` | Admin route zod enum User/Organization; orgPolicy caller omits ownerType |
| SecurityFinding | `status` | enum | `infra/security/SecurityFindingModel.ts#SecurityFindingRepository.markMissingAsResolved` | repository-check | `literal` | writes "resolved" |
| SecurityFindingRun | `status` | enum | `infra/security/SecurityFindingModel.ts#SecurityFindingRunRepository.completeRun` | repository-check | `literal` | writes "completed" |
| SecurityFindingRun | `status` | enum | `infra/security/SecurityFindingModel.ts#SecurityFindingRunRepository.failRun` | repository-check | `literal` | writes "failed" |
| SecurityFindingRun | `status` | enum | `infra/security/SecurityFindingModel.ts#SecurityFindingRunRepository.reapStaleRuns` | repository-check | `literal` | writes "failed" |
| SessionModel | `imageCount` | min | `auth/SessionModel.ts#SessionRepository.incrementImageCount` | repository-check | `packages/database/src/models/auth/SessionModel.ts#SessionRepository.incrementImageCount` | Returns early when count <= 0, so $inc only grows the count |
| ShadowDetection | `verdict` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.addAutomationVerdict` | route-schema | `apps/workers/src/security/shadowDetectionAutoGrade.ts#AUTO_GRADE_VERDICT` | Only caller passes the constant 'insufficient_evidence' |
| ShadowDetection | `verdict` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.addVerdict` | route-schema | `b4m-core/common/src/schemas/shadowDetection.ts#shadowDetectionVerdictRequestSchema` | verdict and bulk-verdict routes parse z.enum(SHADOW_DETECTION_VERDICTS) |
| ShadowDetection | `verdict` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.appendStatusVerdicts` | repository-check | `packages/database/src/models/infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.gradeForSuspension` | Private; callers pass the literals confirmed_abuse or legitimate_human |
| ShadowDetection | `verdict` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.gradeForBulkBatch` | schema | `runValidators` | update call passes runValidators |
| ShadowDetection | `verdict` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.revertBatchGrades` | schema | `runValidators` | update call passes runValidators |
| ShadowDetection | `verdict` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.revertSuspensionGrades` | repository-check | `packages/database/src/models/infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.revertSuspensionGrades` | Restores the previous stored verdict, or null |
| ShadowDetection | `verdicts.source` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.addAutomationVerdict` | repository-check | `packages/database/src/models/infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.addAutomationVerdict` | source is hardcoded as 'automation' |
| ShadowDetection | `verdicts.source` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.addVerdict` | repository-check | `packages/database/src/models/infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.addVerdict` | source is hardcoded as 'review' |
| ShadowDetection | `verdicts.source` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.appendStatusVerdicts` | repository-check | `packages/database/src/models/infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.gradeForReinstatement` | Private; callers pass the literals suspension or reinstatement |
| ShadowDetection | `verdicts.source` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.gradeForBulkBatch` | schema | `runValidators` | update call passes runValidators |
| ShadowDetection | `verdicts.verdict` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.addAutomationVerdict` | route-schema | `apps/workers/src/security/shadowDetectionAutoGrade.ts#AUTO_GRADE_VERDICT` | Only caller passes the constant 'insufficient_evidence' |
| ShadowDetection | `verdicts.verdict` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.addVerdict` | route-schema | `b4m-core/common/src/schemas/shadowDetection.ts#shadowDetectionVerdictRequestSchema` | verdict and bulk-verdict routes parse z.enum(SHADOW_DETECTION_VERDICTS) |
| ShadowDetection | `verdicts.verdict` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.appendStatusVerdicts` | repository-check | `packages/database/src/models/infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.gradeForSuspension` | Private; callers pass the literals confirmed_abuse or legitimate_human |
| ShadowDetection | `verdicts.verdict` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.gradeForBulkBatch` | schema | `runValidators` | update call passes runValidators |
| ShadowDetection | `wouldAction` | enum | `infra/security/ShadowDetectionModel.ts#ShadowDetectionRepository.recordCampaignGroup` | route-schema | `b4m-core/services/src/userService/accountCampaigns.ts#accountCampaignDetection` | wouldAction is the literal 'contain' from the accountCampaigns builder |
| SignupDomainReview | `assessment.failure` | enum | `auth/SignupProtectionModel.ts#recordAssessment` | route-schema | `apps/client/server/decisions/platformDecision.ts#decisionFailureCode` | Failures are literals from readAnswer, decisionFailureCode, summary_timeout |
| SignupDomainReview | `assessment.judgment` | enum | `auth/SignupProtectionModel.ts#recordAssessment` | route-schema | `apps/workers/src/security/signupDomainHoldAssessment/signupDomainHoldAssessment.ts#readAnswer` | LLM choice accepted only if isJudgment guard passes, else failed |
| SignupDomainReview | `assessment.outcome` | enum | `auth/SignupProtectionModel.ts#recordAssessment` | route-schema | `apps/workers/src/security/signupDomainHoldAssessment/signupDomainHoldAssessment.ts#readAnswer` | Outcome built only from literals judged or failed |
| SignupDomainReview | `autoDecision.policy` | enum | `auth/SignupProtectionModel.ts#autoConfirm` | route-schema | `apps/workers/src/cron/signupDomainHoldTriage.ts#RULE_POLICY` | Callers pass constants RULE_POLICY or POLICY only |
| SignupDomainReview | `autoDecision.policy` | enum | `auth/SignupProtectionModel.ts#autoRelease` | route-schema | `apps/workers/src/security/signupDomainHoldAssessment/signupDomainHoldAssessment.ts#POLICY` | Sole caller passes constant POLICY advisory-decision |
| SignupDomainReview | `status` | enum | `auth/SignupProtectionModel.ts#autoConfirm` | repository-check | `literal` | writes "blocked" |
| SignupDomainReview | `status` | enum | `auth/SignupProtectionModel.ts#autoRelease` | repository-check | `literal` | writes "released" |
| SignupDomainReview | `status` | enum | `auth/SignupProtectionModel.ts#decideAsAdmin` | schema | `runValidators` | update call passes runValidators |
| SignupGrantBudgetDay | `spent` | min | `auth/SignupGrantBudgetModel.ts#carryLegacyGrantBudgetSpend` | repository-check | `packages/database/src/models/auth/SignupGrantBudgetModel.ts#carryLegacyGrantBudgetSpend` | Skips shares <= 0 and uses $max, so spent never decreases below 0 |
| SignupGrantBudgetDay | `spent` | min | `auth/SignupGrantBudgetModel.ts#refund` | route-schema | `b4m-core/services/src/userService/signupGrantBudget.ts#reserveSignupGrantBudget` | Refunds exactly the reserved positive amount once, filtered by reservedIds; refundSignupGrantDraw, the other caller, skips amounts <= 0 and relies on its caller to pass the drawn amount |
| SignupGrantBudgetDay | `spent` | min | `auth/SignupGrantBudgetModel.ts#reserve` | route-schema | `b4m-core/services/src/userService/signupGrantBudget.ts#reserveSignupGrantBudget` | Sole caller returns unmetered when amount <= 0, so only positive increments |
| SkillListing | `status` | enum | `ai/SkillListingModel.ts#approvePendingListingVersion` | repository-check | `literal` | writes "approved" |
| SkillListing | `status` | enum | `ai/SkillListingModel.ts#clearPendingListingVersion` | repository-check | `literal` | writes "rejected" |
| SkillListing | `status` | enum | `ai/SkillListingModel.ts#setPendingListingVersion` | repository-check | `literal` | writes "in_review" |
| SkillListingVersion | `scanFindings.excerpt` | maxlength | `ai/SkillListingVersionModel.ts#claimSkillVersionScan` | repository-check | `packages/database/src/models/ai/SkillListingVersionModel.ts#claimSkillVersionScan` | Writer always sets scanFindings to the literal empty array |
| SkillListingVersion | `scanFindings.file` | maxlength | `ai/SkillListingVersionModel.ts#claimSkillVersionScan` | repository-check | `packages/database/src/models/ai/SkillListingVersionModel.ts#claimSkillVersionScan` | Writer always sets scanFindings to the literal empty array |
| SkillListingVersion | `scanFindings.message` | maxlength | `ai/SkillListingVersionModel.ts#claimSkillVersionScan` | repository-check | `packages/database/src/models/ai/SkillListingVersionModel.ts#claimSkillVersionScan` | Writer always sets scanFindings to the literal empty array |
| SkillListingVersion | `scanFindings.severity` | enum | `ai/SkillListingVersionModel.ts#claimSkillVersionScan` | repository-check | `packages/database/src/models/ai/SkillListingVersionModel.ts#claimSkillVersionScan` | Writer always sets scanFindings to the literal empty array |
| SkillListingVersion | `scanFindings.source` | enum | `ai/SkillListingVersionModel.ts#claimSkillVersionScan` | repository-check | `packages/database/src/models/ai/SkillListingVersionModel.ts#claimSkillVersionScan` | Writer always sets scanFindings to the literal empty array |
| SkillListingVersion | `scanStatus` | enum | `ai/SkillListingVersionModel.ts#claimSkillVersionScan` | repository-check | `literal` | writes "scanning" |
| SlackExportJob | `status` | enum | `infra/integrations/SlackExportJobModel.ts#SlackExportJobRepository.cancel` | repository-check | `literal` | writes "cancelled" |
| SlackExportJob | `status` | enum | `infra/integrations/SlackExportJobModel.ts#SlackExportJobRepository.markComplete` | repository-check | `literal` | writes "completed" |
| SlackExportJob | `status` | enum | `infra/integrations/SlackExportJobModel.ts#SlackExportJobRepository.markFailed` | repository-check | `literal` | writes "failed" |
| SlackExportJob | `status` | enum | `infra/integrations/SlackExportJobModel.ts#SlackExportJobRepository.markStarted` | repository-check | `literal` | writes "processing" |
| Space | `members.joinedVia` | enum | `infra/admin/SpaceModel.ts#SpaceRepository.transferOwnership` | repository-check | `packages/database/src/models/infra/admin/SpaceModel.ts#SpaceRepository.transferOwnership` | Pipeline writes the former owner's row with the literal "invite" |
| Space | `members.role` | enum | `infra/admin/SpaceModel.ts#SpaceRepository.setMemberRole` | schema | `runValidators` | update call passes runValidators |
| Space | `members.role` | enum | `infra/admin/SpaceModel.ts#SpaceRepository.transferOwnership` | repository-check | `packages/database/src/models/infra/admin/SpaceModel.ts#SpaceRepository.transferOwnership` | Pipeline writes the former owner's row with the literal "admin" |
| SpendAlert | `autoPause.mode` | enum | `billing/SpendAlertModel.ts#SpendAlertRepository.recordAutoPause` | schema | `runValidators` | update call passes runValidators |
| SreErrorTracking | `fixVerdict.value` | enum | `infra/ops/SreErrorTrackingModel.ts#SreErrorTrackingRepository.setFixVerdict` | route-schema | `apps/workers/src/integrations/github/handlers/PullRequestHandler.ts#SRE_FIX_VERDICT_LABELS` | Value looked up from constant label map; unmapped labels return early |
| SreErrorTracking | `githubIssueState` | enum | `infra/ops/SreErrorTrackingModel.ts#SreErrorTrackingRepository.setGithubIssueState` | route-schema | `packages/server-utils/src/integrations/github/sreWebhookDispatch.ts#syncSreIssueStateFromWebhook` | Webhook uses literal ternary; issue-state route checks open or closed |
| SreErrorTracking | `githubIssueState` | enum | `infra/ops/SreErrorTrackingModel.ts#SreErrorTrackingRepository.setGithubIssueStateById` | route-schema | `apps/client/pages/api/sre/tracking/[id]/issue-state.ts#handler` | Caller guards issue.state === open or closed before write |
| SreErrorTracking | `status` | enum | `infra/ops/SreErrorTrackingModel.ts#SreErrorTrackingRepository.atomicTransition` | route-schema | `apps/workers/src/queueHandlers/sreRevision.ts#atomicTransition` | All callers pass literal newStatus; updates spreads carry no status |
| SreErrorTracking | `status` | enum | `infra/ops/SreErrorTrackingModel.ts#SreErrorTrackingRepository.claimCiRetry` | repository-check | `literal` | writes "revision_requested" |
| SreErrorTracking | `status` | enum | `infra/ops/SreErrorTrackingModel.ts#SreErrorTrackingRepository.claimForAnalysis` | repository-check | `literal` | writes "analyzing" |
| SreErrorTracking | `status` | enum | `infra/ops/SreErrorTrackingModel.ts#SreErrorTrackingRepository.claimRevision` | repository-check | `literal` | writes "revision_requested" |
| SreErrorTracking | `status` | enum | `infra/ops/SreErrorTrackingModel.ts#SreErrorTrackingRepository.dismiss` | repository-check | `literal` | writes "dismissed" |
| SreErrorTracking | `status` | enum | `infra/ops/SreErrorTrackingModel.ts#SreErrorTrackingRepository.updateStatus` | route-schema | `apps/workers/src/queueHandlers/sreAnalysis.ts#updateStatus` | Callers pass literal statuses or the doc's existing status |
| StripeDispute | `resolution.outcome` | enum | `billing/StripeDisputeModel.ts#StripeDisputeRepository.resolveByAdmin` | repository-check | `packages/database/src/models/billing/StripeDisputeModel.ts#StripeDisputeRepository.resolveByAdmin` | Writer hardcodes outcome 'admin' |
| StripeDispute | `resolution.outcome` | enum | `billing/StripeDisputeModel.ts#StripeDisputeRepository.resolveBySystem` | route-schema | `apps/client/server/billing/stripeDisputes.ts#resolveBySystem` | All three callers pass literal won/lost |
| StripeDispute | `state` | enum | `billing/StripeDisputeModel.ts#StripeDisputeRepository.resolveByAdmin` | repository-check | `literal` | writes "resolved" |
| StripeDispute | `state` | enum | `billing/StripeDisputeModel.ts#StripeDisputeRepository.resolveBySystem` | repository-check | `literal` | writes "resolved" |
| StripeDispute | `subject` | enum | `billing/StripeDisputeModel.ts#StripeDisputeRepository.markUserGone` | repository-check | `literal` | writes "unmatched" |
| StripeDispute | `subject` | enum | `billing/StripeDisputeModel.ts#StripeDisputeRepository.recordClosed` | repository-check | `packages/database/src/models/billing/StripeDisputeModel.ts#StripeDisputeRepository.recordClosed` | Subject written only when facts.subject === 'user' |
| SystemPrompt | `content` | maxlength | `content/SystemPromptModel.ts#SystemPromptRepository.saveToVersion` | schema | `runValidators` | update call passes runValidators |
| SystemSecret | `category` | enum | `infra/security/SystemSecretsModel.ts#SystemSecretRepository.upsertSecret` | schema | `runValidators` | update call passes runValidators |
| SystemSecret | `source` | enum | `infra/security/SystemSecretsModel.ts#SystemSecretRepository.upsertSecret` | schema | `runValidators` | update call passes runValidators |
| TaskSchedule | `status` | enum | `infra/ops/TaskScheduleModel.ts#TaskScheduleRepository.claimDueTaskSchedule` | repository-check | `packages/database/src/models/infra/ops/TaskScheduleModel.ts#TaskScheduleRepository.claimDueTaskSchedule` | Writer sets constant TaskScheduleStatus.PROCESSING |
| TavernMap | `kind` | enum | `content/TavernMapModel.ts#listMaps` | repository-check | `literal` | writes "tavern" |
| TavernQuest | `status` | enum | `content/TavernQuestModel.ts#claimQuest` | repository-check | `literal` | writes "claimed" |
| TavernQuest | `status` | enum | `content/TavernQuestModel.ts#completeQuest` | repository-check | `literal` | writes "completed" |
| TavernQuest | `status` | enum | `content/TavernQuestModel.ts#expireOverdue` | repository-check | `literal` | writes "expired" |
| TavernQuest | `status` | enum | `content/TavernQuestModel.ts#releaseStaleClaimsByAgent` | repository-check | `literal` | writes "open" |
| TavernQuest | `status` | enum | `content/TavernQuestModel.ts#unclaimQuest` | repository-check | `literal` | writes "open" |
| TavernWorld | `editHistory.source` | enum | `content/TavernWorldModel.ts#applyEdits` | schema | `runValidators` | Validates replacement history entries |
| TavernWorld | `editHistory.source` | enum | `content/TavernWorldModel.ts#getOrCreateWorld` | schema | `runValidators` | Validates $setOnInsert; history starts empty |
| ToolDefinitionOverride | `description` | maxlength | `ai/ToolDefinitionOverrideModel.ts#ToolDefinitionOverrideRepository.updateDescription` | route-schema | `apps/client/pages/api/admin/tool-definitions/[toolId].ts#updateSchema` | Sole caller zod max(10000) matches schema maxlength |
| ToolDefinitionOverride | `shortDescription` | maxlength | `ai/ToolDefinitionOverrideModel.ts#ToolDefinitionOverrideRepository.updateDescription` | route-schema | `apps/client/pages/api/admin/tool-definitions/[toolId].ts#updateSchema` | Sole caller zod max(500) matches schema maxlength |
| TransformBatch | `status` | enum | `ai/TransformBatchModel.ts#TransformBatchRepository.claimCompletion` | repository-check | `literal` | writes "completed" |
| User | `interventionHolds.tier` | enum | `auth/UserModel.ts#UserRepository.addInterventionHold` | schema | `runValidators` | pushes a typed InterventionHold |
| User | `moderation.hits.source` | enum | `auth/UserModel.ts#UserRepository.recordModerationHit` | route-schema | `b4m-core/services/src/llm/ChatCompletionProcess.ts#recordModerationHit` | Only path via applyModerationHit; ChatCompletionProcess passes literals openai/bedrock/provider |
| User | `moderation.status` | enum | `auth/UserModel.ts#UserRepository.setModerationStatus` | route-schema | `b4m-core/services/src/userService/adminUpdate.ts#adminUpdateUserSchema` | Admin path zod enum; moderationPolicy path uses literal transitions |
| User | `riskEvidence.refresh.lastTrigger` | enum | `auth/UserModel.ts#UserRepository.claimRiskEvidenceRefresh` | route-schema | `packages/server-utils/src/auth/riskEvidence.ts#requestRiskEvidenceRefresh` | All requestRiskEvidenceRefresh callers pass literal trigger strings |
| User | `riskReviewAutoApproval.policy` | enum | `auth/UserModel.ts#UserRepository.autoApproveRiskReview` | route-schema | `packages/server-utils/src/security/riskReviewAutoApproval.ts#findQualifyingPolicy` | Policy comes from findQualifyingPolicy returning literals settled_payment/quiet_account |
| User | `riskScore.reviewState` | enum | `auth/UserModel.ts#UserRepository.autoApproveRiskReview` | repository-check | `literal` | writes "approved" |
| User | `riskScore.reviewState` | enum | `auth/UserModel.ts#UserRepository.reopenRiskAutoApproval` | repository-check | `literal` | writes "pending" |
| User | `riskScore.reviewState` | enum | `auth/UserModel.ts#UserRepository.setRiskReviewState` | route-schema | `apps/client/pages/api/admin/signup-risk-reviews.ts#TRANSITIONS` | Admin route picks from TRANSITIONS constant map; adminUpdate passes literal banned |
| User | `riskScore.reviewState` | enum | `auth/UserModel.ts#UserRepository.setRiskScore` | route-schema | `b4m-core/services/src/userService/refreshSignupRiskScore.ts#refreshSignupRiskScore` | Caller uses ternary pending/none; writer cond otherwise keeps stored value |
| User | `riskScore.signals.signal` | enum | `auth/UserModel.ts#UserRepository.setRiskScore` | route-schema | `b4m-core/services/src/userService/signupRiskScore.ts#scoreSignupRisk` | Signals built only via add() with literal signal names |
| User | `signupGrant.inviteBonusPaid` | min | `auth/UserModel.ts#UserRepository.markInviteBonusPaid` | route-schema | `b4m-core/services/src/userService/inviteBonus.ts#payInviteBonus` | Callers pass 0 or amount checked safe integer > 0 |
| User | `preferences.agentModeDefault` | enum | `auth/UserModel.ts#UserRepository.ensurePreferencesObject` | schema | `runValidators` | Update call passes runValidators; initializes null preferences |
| User | `preferences.contextTelemetryLevel` | enum | `auth/UserModel.ts#UserRepository.ensurePreferencesObject` | schema | `runValidators` | Update call passes runValidators; initializes null preferences |
| User | `preferences.fileBrowserViewMode` | enum | `auth/UserModel.ts#UserRepository.ensurePreferencesObject` | schema | `runValidators` | Update call passes runValidators; initializes null preferences |
| User | `preferences.promptCacheTtl` | enum | `auth/UserModel.ts#UserRepository.ensurePreferencesObject` | schema | `runValidators` | Update call passes runValidators; initializes null preferences |
| User | `preferences.rechartsDisplayMode` | enum | `auth/UserModel.ts#UserRepository.ensurePreferencesObject` | schema | `runValidators` | Update call passes runValidators; initializes null preferences |
| User | `preferences.textSize` | enum | `auth/UserModel.ts#UserRepository.ensurePreferencesObject` | schema | `runValidators` | Update call passes runValidators; initializes null preferences |
| UserApiKey | `status` | enum | `auth/CcBridgeDeviceModel.ts#revoke` | repository-check | `packages/database/src/models/auth/CcBridgeDeviceModel.ts#revoke` | Writer sets the constant ApiKeyStatus.DISABLED |
| UserApiKey | `status` | enum | `auth/UserApiKeyModel.ts#UserApiKeyRepository.deactivateAllByUserId` | repository-check | `packages/database/src/models/auth/UserApiKeyModel.ts#UserApiKeyRepository.deactivateAllByUserId` | Writer sets the constant ApiKeyStatus.DISABLED |
| UserApiKey | `status` | enum | `auth/UserApiKeyModel.ts#UserApiKeyRepository.reactivateByIds` | route-schema | `apps/client/server/admin/usersBulk/ports.ts#RevokedApiKeySchema` | Undo snapshot parsed by UndoRecordSchema; status is z.enum(ApiKeyStatus) |
| UserApiKey | `status` | enum | `auth/UserApiKeyModel.ts#UserApiKeyRepository.restoreRevoked` | repository-check | `packages/database/src/models/auth/UserApiKeyModel.ts#UserApiKeyRepository.restoreRevoked` | Writer sets the constant ApiKeyStatus.ACTIVE |
| UserApiKey | `status` | enum | `auth/UserApiKeyModel.ts#UserApiKeyRepository.revokeIfNotDisabled` | repository-check | `packages/database/src/models/auth/UserApiKeyModel.ts#UserApiKeyRepository.revokeIfNotDisabled` | Writer sets the constant ApiKeyStatus.DISABLED |
| UserApiKey | `status` | enum | `auth/UserApiKeyModel.ts#UserApiKeyRepository.revokeLiveByUserId` | repository-check | `packages/database/src/models/auth/UserApiKeyModel.ts#UserApiKeyRepository.revokeLiveByUserId` | Writer sets the constant ApiKeyStatus.DISABLED |
| UserApiKey | `status` | enum | `auth/UserApiKeyModel.ts#UserApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId` | schema | `runValidators` | update call passes runValidators |
| UserApiKey | `status` | enum | `auth/UserApiKeyModel.ts#UserApiKeyRepository.revokeLiveOrgBilledByUserId` | repository-check | `packages/database/src/models/auth/UserApiKeyModel.ts#UserApiKeyRepository.revokeLiveOrgBilledByUserId` | Writer sets the constant ApiKeyStatus.DISABLED |
| UserLimitEvent | `count` | min | `billing/UserLimitEventModel.ts#write` | repository-check | `packages/database/src/models/billing/UserLimitEventModel.ts#write` | $inc by the literal 1 only |
| UserUsagePatternSignals | `signals.id` | enum | `auth/UserUsagePatternSignalsModel.ts#UserUsagePatternSignalsRepository.markSkipped` | repository-check | `packages/database/src/models/auth/UserUsagePatternSignalsModel.ts#markSkipped` | Writer always sets signals to empty array literal |
| UserUsagePatternSignals | `signals.id` | enum | `auth/UserUsagePatternSignalsModel.ts#UserUsagePatternSignalsRepository.upsertLatest` | route-schema | `b4m-core/services/src/userService/usagePatternSignals.ts#computeUsagePatternSignals` | Signals built by fixed signal functions with literal ids |
| UserUsagePatternSignals | `skipped` | enum | `auth/UserUsagePatternSignalsModel.ts#UserUsagePatternSignalsRepository.markSkipped` | route-schema | `apps/workers/src/cron/usagePatternSignals.ts#markSkipped` | Sole caller passes literal paid |
| VoiceCall | `connectedSeconds` | min | `billing/VoiceCallModel.ts#VoiceCallRepository.recordEnded` | schema | `runValidators` | update call passes runValidators |
| WebhookDelivery | `status` | enum | `infra/webhooks/WebhookDeliveryModel.ts#WebhookDeliveryRepository.writeAttempt` | schema | `runValidators` | update call passes runValidators |
| WorkItem | `prioritySetBy` | enum | `ai/WorkItemModel.ts#WorkItemRepository.defaultUntriaged` | schema | `runValidators` | update call passes runValidators |
| WorkItem | `prioritySetBy` | enum | `ai/WorkItemModel.ts#WorkItemRepository.demoteIfAgentSet` | schema | `runValidators` | update call passes runValidators |
| WorkItem | `priority` | enum | `ai/WorkItemModel.ts#WorkItemRepository.defaultUntriaged` | schema | `runValidators` | update call passes runValidators |
| WorkItem | `priority` | enum | `ai/WorkItemModel.ts#WorkItemRepository.demoteIfAgentSet` | schema | `runValidators` | update call passes runValidators |
| WorkItem | `status` | enum | `ai/WorkItemModel.ts#WorkItemRepository.claimForRun` | schema | `runValidators` | update call passes runValidators |
| WorkItem | `status` | enum | `ai/WorkItemModel.ts#WorkItemRepository.claimForRunner` | schema | `runValidators` | update call passes runValidators |
| WorkItem | `status` | enum | `ai/WorkItemModel.ts#WorkItemRepository.releaseClaim` | schema | `runValidators` | update call passes runValidators |
| WorkItem | `status` | enum | `ai/WorkItemModel.ts#WorkItemRepository.releaseStranded` | schema | `runValidators` | update call passes runValidators |
| WorkItem | `status` | enum | `ai/WorkItemModel.ts#WorkItemRepository.resumeBlockedRun` | schema | `runValidators` | update call passes runValidators |
