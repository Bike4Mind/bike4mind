import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: [
    'src/index.ts',
    // Lean, browser-safe entry (pure cost math). Client code must import from
    // '@bike4mind/services/imageCost', not the barrel, which is server-only.
    'src/imageCost/index.ts',
    // Pure widening rule; the settings modal imports it from '@bike4mind/services/lakeGateWideningRule'.
    'src/dataLakeService/lakeGateWideningRule.ts',
    // Pure mirror feed helpers, importable as '@bike4mind/services/notebookMirror' (the CLI must not pull the barrel).
    'src/notebookExportService/mirror.ts',
    // Pure lake-RAG eval bank + grader, importable as '@bike4mind/services/evals/lakeRag'.
    'src/llm/evals/lakeRag/index.ts',
    // Pure tool-calling scorecard, importable as '@bike4mind/services/evals/toolCalling'.
    'src/llm/evals/toolCalling/index.ts',
    'src/apiKeyService/index.ts',
    'src/creditService/index.ts',
    'src/billing/completionMeter.ts',
    'src/generationJobs/index.ts',
    'src/videoJobs/index.ts',
    'src/musicJobs/index.ts',
    'src/sceneJobs/index.ts',
    'src/audioJobs/index.ts',
    'src/imageJobs/index.ts',
    'src/renderJobs/index.ts',
    'src/agentProactiveMessagingService/index.ts',
    'src/cliCompletions.ts',
    'src/llm/index.ts',
    'src/llm/embeddingProviders.ts',
    'src/llm/StatusManager.ts',
    'src/llm/questStartBody.ts',
    'src/llm/toolFinishObserver.ts',
    // Narrow subpath entries: each is leaf-clean of llm/tools/index.ts, so a
    // route that only needs one of them stops tracing the tool registry.
    'src/llm/ChatCompletionInvoke.ts',
    'src/llm/ImageGeneration.ts',
    'src/llm/ImageEdit.ts',
    'src/llm/toolAvailability.ts',
    'src/llm/imageModerationGate.ts',
    'src/llm/SmallLLMService.ts',
    'src/llm/reranker/index.ts',
    'src/llm/intentClassifier.ts',
    'src/llm/modelAdmission.ts',
    'src/llm/shadowTier.ts',
    'src/llm/llmUsageSettledLog.ts',
    'src/llm/orgToolPolicy.ts',
    // Pure account-state predicates; route gates import them without the services barrel.
    'src/userService/accountState.ts',
    // The API-key checks and counter write that baseApi's middleware runs on every route.
    'src/userApiKeyService/validate.ts',
    'src/userApiKeyService/trust.ts',
    'src/countersService/incrementUserCounter.ts',
    'src/sessionService/index.ts',
    // /api/sessions lists notebooks through it without loading the services or utils barrel.
    'src/sessionService/searchOwn.ts',
    'src/llm/refineText.ts',
    'src/llm/artifactGating.ts',
    'src/llm/agents/ServerAgentStore.ts',
    'src/llm/tools/cliTools.ts',
    'src/llm/tools/index.ts',
    'src/llm/tools/implementation/webfetch/index.ts',
    'src/llm/tools/implementation/webfetch/scrapeWithRetry.ts',
    'src/llm/tools/implementation/websearch/index.ts',
    'src/mfaService/utils.ts',
    'src/organizationService/create.ts',
    'src/organizationService/orgEventObserver.ts',
    'src/organizationService/revokeAccess.ts',
    'src/organizationService/update.ts',
    'src/sreAgentService/index.ts',
    'src/sreAgentService/tools.ts',
    'src/utils/crypto.ts',
    // Service namespaces the hot API routes import one at a time instead of through the barrel.
    'src/settings/index.ts',
    'src/organizationService/orgAuthority.ts',
    'src/projectService/index.ts',
    'src/spaceService/index.ts',
    'src/sharingService/index.ts',
    'src/userService/disposableEmail.ts',
    'src/generationJobs/apiKey.ts',
    'src/adminAuditService/index.ts',
    'src/fabFileService/create.ts',
    'src/fabFileService/delete.ts',
  ],
  format: ['esm', 'cjs'],
  dts: true,
  outDir: 'dist',
  clean: false,
});
