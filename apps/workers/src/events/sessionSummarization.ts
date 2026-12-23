import { withEventContext } from '@workers/utils/eventContext';
import { SessionEvents } from '@bike4mind/server-utils/utils/eventBus';
import {
  adminSettingsRepository,
  scopedSettingsRepository,
  dataLakeRepository,
  dataLakeAccessGrantRepository,
  fabFileRepository,
  Quest,
  Session,
  sessionRepository,
  User,
  userRepository,
  organizationRepository,
  withTransaction,
} from '@bike4mind/database';
import { OperationsModelService } from '@bike4mind/server-utils/services/operationsModelService';
import {
  AiEvents,
  ChatModelName,
  IMessage,
  isStorageLimitError,
  KnowledgeType,
  SupportedFabFileMimeTypes,
} from '@bike4mind/common';
import { BadRequestError, isStoppedBeforeReply } from '@bike4mind/utils';
import { stripToolOutputMarker } from '@bike4mind/utils/artifactParser';
import { dataLakeService, fabFilesService } from '@bike4mind/services';
import { getFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { lakeMembershipAuditDb } from '@bike4mind/server-utils/dataLakes/lakeMembershipAuditDb';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import type { CompletionInfo } from '@bike4mind/llm-adapters';
import { recordSessionOperationalUsage } from '@workers/events/recordSessionOperationalUsage';
import { payerCanFundSessionOperation } from '@workers/events/sessionOperationalCreditGate';
import { aiAccessDeniedMessage } from '@bike4mind/services/userService/accountState';

export const handler = withEventContext(async (event, logger) => {
  const body = SessionEvents.Summarize.schema.parse(event.properties);
  const { sessionId, userId, callTagging, trigger, requesterId, payerId } = body;

  logger.updateMetadata({
    sessionId,
    userId,
    callTagging,
    trigger,
  });

  if (!sessionId) {
    logger.error('Invalid message: sessionId is required');
    return;
  }

  const session = await Session.findById(sessionId);
  if (!session) {
    logger.warn(`Record not found`);
    return;
  }

  // Everything downstream keys off the session's owner: it is the conjunct that stops the
  // summary-file lookup selecting someone else's document, and the owner createFabFile stamps.
  // Mongoose drops an undefined value from a filter, so an owner-less session would silently
  // restore the unscoped lookup - and the acting user comes from the event on the spider and
  // agent-run paths, so the `!user` check below does not catch it.
  if (!session.userId) {
    logger.warn(`Session ${sessionId} has no owner; skipping summarization`);
    return;
  }

  const user = await User.findById(userId ?? session.userId);
  if (!user) {
    logger.error(`User not found`);
    return;
  }

  // Whose update access the summary write re-checks: the requester of a sharee-triggered job, else
  // the owner (whose arm always matches, so that write only adds not-deleted). Mirrors
  // sessionTagging.ts. summary.ts authorizes a requester with CASL, which grants update on a
  // global-write session, hence the opt-in for that case only.
  const requester = requesterId ? await User.findById(requesterId) : null;
  if (requesterId && !requester) {
    logger.warn(`Requester ${requesterId} not found, skipping summarization for session ${sessionId}`);
    return;
  }
  const writer = requester ? { id: requester.id, groups: requester.groups } : { id: session.userId, groups: [] };
  const writeOpts = requester ? { includeGlobalWrite: true } : undefined;
  // Whoever asked pays (a sharee or an admin), not the owner on their behalf.
  const payer = payerId ? await User.findById(payerId) : (requester ?? user);
  if (!payer) {
    logger.warn(`Payer ${payerId} not found, skipping summarization for session ${sessionId}`);
    return;
  }

  const accessDenial = aiAccessDeniedMessage(requester ?? user) ?? aiAccessDeniedMessage(payer);
  if (accessDenial) {
    logger.warn(`Skipping summarization for session ${sessionId}: ${accessDenial}`);
    return;
  }

  // Before the LLM call, so a requester revoked while the job sat in the queue does not bill the
  // owner for a summary that the write below would refuse anyway.
  if (requester && !(await sessionRepository.shareable.findUpdateAccessById(requester, sessionId, writeOpts))) {
    logger.warn(`Session ${sessionId} no longer writable by ${writer.id}, skipping summarization`);
    return;
  }

  logger.info(`Handling summarization job for session ${sessionId} (as user ${userId ?? session.userId})`);

  const { modelId, llm, modelInfo } = await OperationsModelService.getOperationsModel({ endUserId: user.id });
  logger.info(`Using operations model for summarizing: ${modelInfo.name} (${modelInfo.backend})`);

  const modelHasChanged = session.summaryModelId && session.summaryModelId !== modelId;
  const needsInitialSummaryId = !session.summaryModelId;

  // Fetch quests created/updated since the last summary (up to 5 turns per page).
  const questQuery = {
    sessionId: session.id,
    ...(session.summaryAt && !modelHasChanged && !needsInitialSummaryId
      ? {
          $or: [{ createdAt: { $gt: session.summaryAt } }, { updatedAt: { $gt: session.summaryAt } }],
        }
      : {}),
  };
  const summaryPageSize = 5;
  let quests = await Quest.find(questQuery).sort({ timestamp: 1, _id: 1 }).limit(summaryPageSize);
  let skippedCancelledCount = 0;
  // A cancelled first page must not hide every later completed turn on each summary attempt.
  while (quests.length === summaryPageSize && quests.every(quest => isStoppedBeforeReply(quest))) {
    skippedCancelledCount += summaryPageSize;
    quests = await Quest.find(questQuery)
      .sort({ timestamp: 1, _id: 1 })
      .skip(skippedCancelledCount)
      .limit(summaryPageSize);
  }
  if (!quests.length && skippedCancelledCount > 0) {
    logger.debug(`No replayable quests to summarize for session ${sessionId}`);
    return;
  }

  if (!quests?.length && !modelHasChanged && !needsInitialSummaryId) {
    logger.debug(`No latest quests to summarize for session ${sessionId}`);
    return;
  }

  // Also covers a notebook with no quests at all whose summary id is missing or stale (e.g. an empty
  // notebook attached to a project): zero turns would send the model a blank user message.
  const replayableQuests = quests.filter(quest => !isStoppedBeforeReply(quest));
  if (!replayableQuests.length) {
    logger.debug(`No replayable quests to summarize for session ${sessionId}`);
    return;
  }

  // Ask the LLM to summarize (or extend the previous summary with) these quests
  logger.info(
    `Summarizing session ${session.id} based on quests ${replayableQuests.map(q => q._id).join(', ')} ${session.summary ? '(updating)' : '(new)'}`
  );

  // After the nothing-to-summarize exits, so an idle notebook costs no billing reads.
  if (!(await payerCanFundSessionOperation({ payerId: payer.id, operation: 'session summarization', logger }))) return;

  const content = replayableQuests
    .map(quest =>
      [
        `Question: ${quest.prompt}`,
        `Answer: ${stripToolOutputMarker(quest.reply || quest.replies?.join('\n') || 'No reply')}`,
      ].join('\n')
    )
    .join('\n');

  // Target summary length in words
  const summaryLength = [150, 300];

  const messages: IMessage[] = [
    {
      role: 'system',
      content:
        'Generate an abstract summary of this session as text' +
        (session.summary ? ' based on the previous summary and the following updates' : '.') +
        `  It should be between ${summaryLength.join('-')} words in length.`,
    },
  ];

  if (session.summary) {
    messages.push({
      role: 'system',
      content: `Previous summary:\n${session.summary}`,
    });
  }

  messages.push({
    role: 'user',
    content,
  });

  const options = {
    stream: false,
  };

  const completionBuffers: string[] = [];
  let lastCompletionInfo: CompletionInfo | undefined;
  const completionStartTime = Date.now();

  await llm.complete(modelId, messages, options, async (chunk: any[], completionInfo?: CompletionInfo) => {
    chunk.forEach((part: string | null | undefined, index: number) => {
      if (part === undefined || part === null) return;
      completionBuffers[index] = (completionBuffers[index] ?? '') + part;
    });
    if (completionInfo) lastCompletionInfo = completionInfo;
  });

  const completionEndTime = Date.now();
  // Billed after the session write (or a terminal no-write exit), not before: a write that throws
  // retries the event with a fresh model call, which would otherwise bill twice.
  const usageArgs = {
    operation: 'notebook_summary',
    user: payer,
    sessionId,
    modelId,
    modelInfo,
    completionInfo: lastCompletionInfo,
    startTime: completionStartTime,
    endTime: completionEndTime,
    logger,
  } as const;

  const summaryText = completionBuffers
    .map(text => text?.trim())
    .filter((text): text is string => Boolean(text))
    .join('\n');

  // A completed call with no text (e.g. the model declined the content) is an outcome of this
  // input, not a fault: retrying it reproduces it and parks the event in the session-enrichment
  // DLQ. Keep the previous summary and stop here, before the session is mutated.
  if (!summaryText) {
    logger.warn(`Model returned no summary text for notebook ${session.id}; keeping the previous summary`, {
      modelId,
      stopReason: lastCompletionInfo?.stopReason ?? null,
      outputTokens: lastCompletionInfo?.outputTokens ?? null,
      hadPreviousSummary: Boolean(session.summary),
    });
    await recordSessionOperationalUsage(usageArgs);
    return;
  }

  session.summary = summaryText;
  session.summaryAt = new Date();
  session.summaryModelId = modelId as ChatModelName;
  session.summaryTrigger = trigger;

  logger.info('Summary generated', { sessionId: session.id, summaryLength: summaryText.length });

  // Create a FabFile for the summary so we can chunk and vectorize it to be
  // used for RAG prompting
  const fabFileData = {
    userId: session.userId,
    fileName: `[Automatic summary] ${session.name || 'Notebook'}.txt`,
    fileContent: summaryText,
    fileSize: Buffer.byteLength(summaryText),
    mimeType: SupportedFabFileMimeTypes.TXT_PLAIN,
    isPublic: false,
    type: KnowledgeType.FILE,
    public: false,
    sessionId: session.id,
    tags: session.tags,
  };

  // Always persist the session summary first - this is the primary value.
  // FabFile creation (for RAG vectorization) is secondary and should not
  // block the summary from being saved.
  const summaryFields = {
    id: session.id,
    summary: session.summary,
    summaryAt: session.summaryAt,
    summaryModelId: session.summaryModelId,
    // Provenance for the summary, read back by pages/api/admin/sessions/[id]. There is no
    // `.save()` on this path, so the assignment above only reaches the database by being named
    // here - omitting it leaves the field undefined on every document.
    summaryTrigger: session.summaryTrigger,
  };
  // Re-checks update access and not-deleted, so a revoke or delete during the completion drops the
  // result - and with it the FabFile, upload and tag job below.
  const written = await sessionRepository.updateWithUpdateAccess(writer, summaryFields, writeOpts);
  await recordSessionOperationalUsage(usageArgs);
  if (!written) {
    logger.warn(`Session ${sessionId} no longer writable by ${writer.id}, skipping summary write`);
    return;
  }

  // Attempt to create/update the FabFile for RAG indexing.
  // If this fails due to storage limits, log a warning but don't fail the
  // entire summarization - the summary text is already saved on the session.
  try {
    await withTransaction(async txnSession => {
      // The owner conjunct is load-bearing: a sessionId is not an ownership claim (any user can
      // stamp one on their own file via PUT /api/files/[id]) and updateFabFile below gates on
      // findAccessibleById, which a read share satisfies. Without it, a file merely shared with
      // the summarizing user gets its content and tags overwritten with this summary. A miss
      // falls through to createFabFile - a duplicate beats clobbering someone else's file.
      const fabfile = await fabFileRepository.findOne({ sessionId: session.id, userId: session.userId });
      const administeredOrgIds = await organizationRepository.findIdsWithAdminRights(user.id);
      if (fabfile) {
        // Re-summarizing sends only the session's own tags - reconcileLakeTags preserves any
        // `datalake:` meta-tag or prefix-arm content tag this file already holds regardless, so
        // there is nothing to carry through by hand here. A session tag that would newly join a
        // prefix lake the user cannot manage is dropped rather than refused, as on create below.
        await fabFilesService.updateFabFile(
          user,
          {
            id: fabfile.id,
            fileName: fabFileData.fileName,
            mimeType: fabFileData.mimeType,
            type: fabFileData.type,
            fileContent: fabFileData.fileContent,
            sessionId: fabFileData.sessionId,
            tags: fabFileData.tags ?? [],
          },
          {
            db: {
              fabFiles: fabFileRepository,
              users: userRepository,
              organizations: organizationRepository,
              dataLakes: dataLakeRepository,
              dataLakeAccessGrants: dataLakeAccessGrantRepository,
              adminSettings: adminSettingsRepository,
              scopedSettings: scopedSettingsRepository,
            },
            session: txnSession,
            storage: {
              delete: path => getFilesStorage().delete(path),
              upload: (filepath, content, options) => {
                return getFilesStorage().upload(content, filepath, {
                  ContentType: (options?.['ContentType'] as string) || 'text/plain',
                });
              },
              generateSignedUrl: (path: string, expireInSeconds: number) =>
                getFilesStorage().getSignedUrl(path, undefined, { expiresIn: expireInSeconds }),
            },
            administeredOrgIds,
            dropRefusedPrefixArmJoins: true,
            logger,
          }
        );
      } else {
        logger.info(`Creating Summary File`);
        // A session's tags are carried forward, not a fresh self-tag action - #1101 asks that this
        // path not SILENTLY join a lake, not that one stale/unmanageable datalake: tag (from before
        // the session's user lost access, or was never granted it) takes the whole summary down.
        // createFabFile's gate now refuses such a tag outright, so drop it here first and log it;
        // the summary is the primary value this handler exists to preserve.
        const sessionMetaTagNames = new Set(
          dataLakeService.extractDataLakeMetaTags((fabFileData.tags ?? []).map(t => t.name))
        );
        const unmanageableMetaTags: string[] = [];
        // The admission contract (#1680) is a SECOND refusal class on the same `createFabFile` call,
        // and the drop-and-warn pass above does not cover it: an enforcing lake whose passage policy
        // this summary cannot honor makes that call throw a BadRequestError the catch below rethrows,
        // failing the summarization event on every retry (the refusal is deterministic) and losing the
        // RAG-indexed summary over one misconfigured lake. Same call as the real gate, so the two
        // cannot disagree about who would be refused - just asked here where a refusal costs a tag
        // instead of the whole summary.
        const inadmissibleMetaTags: string[] = [];
        for (const tag of sessionMetaTagNames) {
          // Mirror assertCanWriteDataLakeTags' own static-registry arm rather than re-deriving it:
          // a static-registry lake (e.g. datalake:opti-knowledge) has no DB document at all, so
          // findByDatalakeTag always returns null for it - treating that as "unmanageable" would
          // drop the tag even for an admin the real gate would have let keep it.
          if (dataLakeService.isStaticRegistryDatalakeTag(tag)) {
            if (!user?.isAdmin) unmanageableMetaTags.push(tag);
            continue;
          }
          const lake = await dataLakeRepository.findByDatalakeTag(tag);
          if (!lake || !dataLakeService.canManageLake(lake, { userId: session.userId, isAdmin: !!user?.isAdmin })) {
            unmanageableMetaTags.push(tag);
            continue;
          }
          try {
            // The summary does not exist yet, so the subject is its owner-to-be and the gate predicts
            // from THEIR chunk policy - the same shape and the same owner createFabFile itself passes.
            await dataLakeService.assertLakeAdmission([lake], [{ userId: session.userId }], {
              db: { adminSettings: adminSettingsRepository, scopedSettings: scopedSettingsRepository },
              logger,
            });
          } catch (admissionError) {
            if (!(admissionError instanceof BadRequestError)) throw admissionError;
            inadmissibleMetaTags.push(tag);
          }
        }
        // A legacy static-registry content tag (e.g. opti:foo) predating this fix can also be
        // sitting on a session from before #1101 closed this gap - same "don't take the summary
        // down" reasoning as the meta-tag case above, no DB lookup needed since this arm is
        // admin-only.
        const unmanageablePrefixTags = user?.isAdmin
          ? []
          : dataLakeService.extractStaticRegistryPrefixedTags((fabFileData.tags ?? []).map(t => t.name));
        const droppedMetaTags = [...unmanageableMetaTags, ...inadmissibleMetaTags];
        const droppedTagNames = [...droppedMetaTags, ...unmanageablePrefixTags];
        if (droppedTagNames.length > 0) {
          logger.warn(
            `Dropping unwritable data-lake tag(s) from session ${session.id} summary: ${droppedTagNames.join(', ')}` +
              (inadmissibleMetaTags.length > 0 ? ` (refused at admission: ${inadmissibleMetaTags.join(', ')})` : '')
          );
          fabFileData.tags = (fabFileData.tags ?? []).filter(
            t => !droppedMetaTags.includes(t.name.toLowerCase()) && !unmanageablePrefixTags.includes(t.name)
          );
        }
        const newFabFile = await fabFilesService.createFabFile(session.userId, fabFileData, {
          db: {
            fabFiles: fabFileRepository,
            adminSettings: adminSettingsRepository,
            // Without this the admission lever resolves platform-only here, so a per-org, per-owner
            // or per-lake enforcement override silently does nothing on this door - the no-op lever
            // #1658 forbids. Same store the updateFabFile adapter above wires.
            scopedSettings: scopedSettingsRepository,
            users: userRepository,
            organizations: organizationRepository,
            dataLakes: dataLakeRepository,
            ...lakeMembershipAuditDb,
            dataLakeAccessGrants: dataLakeAccessGrantRepository,
          },
          ...(user.id === session.userId && { administeredOrgIds }),
          dropRefusedPrefixArmJoins: true,
          logger,
          storage: {
            upload: (filepath, content, option) => {
              const payload = content ?? '';
              return getFilesStorage().upload(payload, filepath, {
                ContentType: option?.ContentType || 'text/plain',
                ContentLength: option?.ContentLength ?? Buffer.byteLength(payload, 'utf8'),
              });
            },
            generateSignedUrl: (filepath: string, expireInSeconds: number) =>
              getFilesStorage().getSignedUrl(filepath, 'put', {
                expiresIn: expireInSeconds,
              }),
          },
          serverUpload: true,
        });

        if (!newFabFile.filePath) {
          throw new Error(`Failed to generate file path for notebook ${session.id} summary`);
        }

        await getFilesStorage().upload(summaryText, newFabFile.filePath, { ContentType: newFabFile.mimeType });
      }
    });
  } catch (error) {
    if (isStorageLimitError(error) && error.info.errorCode !== 'file_too_large') {
      logger.warn(
        `Storage limit exceeded for user ${user.id} - summary saved to session; knowledge file not created or updated for RAG indexing`
      );
    } else {
      throw error;
    }
  }

  // If requested, queue the tagging job now that the summary is generated
  if (callTagging) {
    await SessionEvents.Tag.publish({ sessionId: session.id, requesterId, payerId });
  }

  await logEvent({ userId: user.id, type: AiEvents.NOTEBOOK_SUMMARIZATION, metadata: { sessionId } });
});
