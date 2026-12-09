import { describe, it, expect } from 'vitest';
import { diagnoseAnswer, HEALTHY_VERDICT_BODY, type DiagnosisCheckId, type DiagnosisStatus } from './answerDiagnosis';
import type { PromptMeta } from '../types/entities/PromptMetaTypes';

const statusOf = (promptMeta: PromptMeta, id: DiagnosisCheckId): DiagnosisStatus =>
  diagnoseAnswer(promptMeta).checks.find(c => c.id === id)!.status;

const detailOf = (promptMeta: PromptMeta, id: DiagnosisCheckId): string =>
  diagnoseAnswer(promptMeta).checks.find(c => c.id === id)!.detail;

/** A turn where every bucket passed - the baseline the problem cases deviate from. */
const healthy: PromptMeta = {
  retrieval: {
    attempted: true,
    outcome: 'ok',
    surfaces: ['lake-memory'],
    dataLakeTags: ['handbook'],
    injected: { chunks: 4, chars: 2000 },
  },
  context: { messageTruncation: { wasTruncated: false, originalMessageCount: 10, truncatedMessageCount: 10 } },
  functionCalls: [{ name: 'search_knowledge_base', success: true }],
};

describe('diagnoseAnswer', () => {
  it('always returns all four checks, in checklist order', () => {
    expect(diagnoseAnswer({}).checks.map(c => c.id)).toEqual(['retrieval', 'context', 'tools', 'corpus']);
    expect(diagnoseAnswer(healthy).checks.map(c => c.id)).toEqual(['retrieval', 'context', 'tools', 'corpus']);
  });

  it('gives the model-reasoning verdict when nothing in the pipeline went wrong', () => {
    const diagnosis = diagnoseAnswer(healthy);
    expect(diagnosis.verdict.status).toBe('ok');
    expect(diagnosis.verdict.body).toBe(HEALTHY_VERDICT_BODY);
  });

  it('names the failing buckets in the verdict rather than burying them in the list', () => {
    const diagnosis = diagnoseAnswer({ ...healthy, functionCalls: [{ name: 'web_search', success: false }] });
    expect(diagnosis.verdict.status).toBe('fail');
    expect(diagnosis.verdict.body).toContain('Tools');
  });
});

describe('retrieval check', () => {
  it('reports an absent summary as unknown, not as a failure', () => {
    expect(statusOf({}, 'retrieval')).toBe('unknown');
    expect(detailOf({}, 'retrieval')).toContain('No retrieval was recorded');
  });

  it('treats attempted: false as a recorded fact about the optional path', () => {
    const meta: PromptMeta = {
      retrieval: { attempted: false, mode: 'optional', surfaces: [], dataLakeTags: [] },
    };
    expect(statusOf(meta, 'retrieval')).toBe('warn');
    expect(detailOf(meta, 'retrieval')).toContain('chose not to search');
  });

  it('names the suppression when a forced turn was skipped', () => {
    const meta: PromptMeta = {
      retrieval: {
        attempted: false,
        mode: 'forced',
        forcedSkipReason: 'attached_files',
        surfaces: [],
        dataLakeTags: [],
      },
    };
    expect(detailOf(meta, 'retrieval')).toContain('files attached to this message');
  });

  it.each([
    ['failed' as const, 'fail' as const],
    ['no_lakes' as const, 'warn' as const],
    ['not_indexed' as const, 'fail' as const],
  ])('maps outcome %s to %s with its own remedy', (outcome, status) => {
    const meta: PromptMeta = { retrieval: { attempted: true, outcome, surfaces: [], dataLakeTags: [] } };
    const check = diagnoseAnswer(meta).checks.find(c => c.id === 'retrieval')!;
    expect(check.status).toBe(status);
    expect(check.remedy).toBeTruthy();
  });

  it('separates an unrecorded volume from a recorded starve', () => {
    const unknownVolume: PromptMeta = { retrieval: { attempted: true, outcome: 'ok', surfaces: [], dataLakeTags: [] } };
    expect(statusOf(unknownVolume, 'retrieval')).toBe('unknown');
    expect(detailOf(unknownVolume, 'retrieval')).toContain('not recorded');

    const starve: PromptMeta = {
      retrieval: { attempted: true, outcome: 'ok', surfaces: [], dataLakeTags: [], injected: { chunks: 0, chars: 0 } },
    };
    expect(statusOf(starve, 'retrieval')).toBe('fail');
    expect(detailOf(starve, 'retrieval')).toContain('nothing was retrieved');
  });

  const emptyOn = (surfaces: string[]): PromptMeta => ({
    retrieval: {
      attempted: true,
      mode: 'forced',
      outcome: 'ok',
      surfaces,
      dataLakeTags: ['x'],
      injected: { chunks: 0, chars: 0 },
    },
  });

  it('grades an empty automatic search as a warn that does not break the verdict', () => {
    const meta = emptyOn(['forced-retrieval']);
    expect(statusOf(meta, 'retrieval')).toBe('warn');
    const { verdict } = diagnoseAnswer(meta);
    expect(verdict.status).toBe('warn');
    expect(verdict.headline).toBe('The model may not have had what it needed');
  });

  it('grades an empty forced search plus lake memory as a warn', () => {
    expect(statusOf(emptyOn(['forced-retrieval', 'lake-memory']), 'retrieval')).toBe('warn');
  });

  it('keeps an empty automatic search unknown while an uninstrumented content tool also ran', () => {
    const meta: PromptMeta = {
      ...emptyOn(['forced-retrieval']),
      functionCalls: [{ name: 'retrieve_knowledge_content', success: true }],
    };
    expect(statusOf(meta, 'retrieval')).toBe('unknown');
  });

  it('still fails an empty result once a model-invoked knowledge tool is among the surfaces', () => {
    expect(statusOf(emptyOn(['forced-retrieval', 'knowledgeBaseSearch']), 'retrieval')).toBe('fail');
    expect(statusOf(emptyOn(['knowledgeBaseSearch']), 'retrieval')).toBe('fail');
  });

  it('does not call a recorded zero a starve while an uninstrumented content tool also ran', () => {
    const meta: PromptMeta = {
      retrieval: { attempted: true, outcome: 'ok', surfaces: [], dataLakeTags: [], injected: { chunks: 0, chars: 0 } },
      functionCalls: [{ name: 'retrieve_knowledge_content', success: true }],
    };
    expect(statusOf(meta, 'retrieval')).toBe('unknown');
  });

  it('adds the document count only when citables carry one', () => {
    expect(detailOf(healthy, 'retrieval')).toBe('4 passages reached the model.');
    const withDocs: PromptMeta = {
      ...healthy,
      citables: [
        { id: 'a', type: 'document', title: 'A' },
        { id: 'b', type: 'document', title: 'B' },
        { id: 'c', type: 'web_url', title: 'C' },
      ],
    };
    expect(detailOf(withDocs, 'retrieval')).toBe('4 passages from 2 documents reached the model.');
  });

  // The shape of a real lake-memory turn under a floor that starved forced retrieval: without the
  // attribution the panel reads "6 passages" against a floor that admitted none of them.
  it('says forced retrieval contributed nothing when its candidate pool was empty', () => {
    const meta: PromptMeta = {
      retrieval: {
        attempted: true,
        outcome: 'ok',
        surfaces: ['lake-memory', 'forced-retrieval'],
        dataLakeTags: ['handbook'],
        dataLakeTagsWithCandidates: [],
        injected: {
          chunks: 6,
          chars: 1029,
          topScore: 0.7197,
          preRelativeFloorCandidates: 0,
          postRelativeFloorCandidates: 0,
          postSpreadFloorCandidates: 0,
        },
      },
    };
    expect(detailOf(meta, 'retrieval')).toBe(
      '6 passages reached the model. None came from forced retrieval, which admitted no passage past its similarity floors. Other surfaces that ran this turn: lake memory.'
    );
  });

  it('treats an empty spread-floor pool as an empty forced contribution even when earlier stages had candidates', () => {
    const meta: PromptMeta = {
      retrieval: {
        attempted: true,
        outcome: 'ok',
        surfaces: ['forced-retrieval', 'lake-memory', 'knowledgeBaseSearch'],
        dataLakeTags: [],
        injected: {
          chunks: 3,
          chars: 900,
          preRelativeFloorCandidates: 5,
          postRelativeFloorCandidates: 2,
          postSpreadFloorCandidates: 0,
        },
      },
    };
    expect(detailOf(meta, 'retrieval')).toContain(
      'Other surfaces that ran this turn: lake memory and the knowledge base search tool.'
    );
  });

  it('names a mixed total as mixed when forced retrieval may have contributed', () => {
    const meta: PromptMeta = {
      retrieval: {
        attempted: true,
        outcome: 'ok',
        surfaces: ['forced-retrieval', 'lake-memory'],
        dataLakeTags: [],
        injected: { chunks: 6, chars: 1029, preRelativeFloorCandidates: 4, postRelativeFloorCandidates: 3 },
      },
    };
    expect(detailOf(meta, 'retrieval')).toBe(
      '6 passages reached the model. That total sums every surface that ran this turn (forced retrieval and lake memory), not only forced retrieval.'
    );
  });

  it('does not throw on a stored turn that carries no surfaces', () => {
    const legacy = { retrieval: { attempted: true, outcome: 'ok', injected: { chunks: 2, chars: 400 } } };
    expect(detailOf(legacy as unknown as PromptMeta, 'retrieval')).toBe('2 passages reached the model.');
  });

  it('keeps zero-volume stored turns without surfaces as failures', () => {
    const legacy = { retrieval: { attempted: true, outcome: 'ok', injected: { chunks: 0, chars: 0 } } };
    const meta = legacy as unknown as PromptMeta;
    expect(statusOf(meta, 'retrieval')).toBe('fail');
    expect(detailOf(meta, 'retrieval')).toContain('nothing was retrieved');
  });

  it('does not attribute a forced-only turn, whose pool bounds its own total', () => {
    const meta: PromptMeta = {
      retrieval: {
        attempted: true,
        outcome: 'ok',
        surfaces: ['forced-retrieval'],
        dataLakeTags: [],
        injected: { chunks: 2, chars: 400, preRelativeFloorCandidates: 2, postRelativeFloorCandidates: 2 },
      },
    };
    expect(detailOf(meta, 'retrieval')).toBe('2 passages reached the model.');
  });
});

// A session naming a draft lake narrows to an empty scope, so the forced arm abstains with
// 'no_lakes'. search_knowledge_base still searches the caller's own and shared files (a draft's
// files are its owner's own), finds nothing and writes 'ok' with zero chunks. The merge keeps 'ok',
// so the stored turn is exactly this shape.
describe("scope abstain (the chat's lake was never searched)", () => {
  const draftAbstain: PromptMeta = {
    retrieval: {
      attempted: true,
      outcome: 'ok',
      mode: 'forced',
      surfaces: ['forced-retrieval', 'knowledgeBaseSearch'],
      dataLakeTags: [],
      injected: { chunks: 0, chars: 0 },
      lakeScope: [],
      notServingLakes: { count: 1, reason: 'draft' },
      excludedLakes: { count: 0, reason: 'access' },
    },
  };
  const withRetrieval = (over: Partial<NonNullable<PromptMeta['retrieval']>>): PromptMeta => ({
    retrieval: { ...draftAbstain.retrieval!, ...over },
  });
  const retrievalCheck = (meta: PromptMeta) => diagnoseAnswer(meta).checks.find(c => c.id === 'retrieval')!;

  const draftWarn = {
    id: 'retrieval',
    label: 'Retrieval',
    status: 'warn',
    detail:
      "This chat's data lake is a draft, so it was not searched as a data lake. Your own and shared files were searched, and nothing matched.",
    remedy:
      'Use Go live on the lake so retrieval searches it as a data lake. If nothing comes back after that, its files may not cover this question.',
  };
  const draftNothingSearchedWarn = {
    id: 'retrieval',
    label: 'Retrieval',
    status: 'warn',
    detail: "This chat's data lake is a draft, so it was not searched - drafts do not ground answers.",
    remedy: 'Use Go live on the lake to ground answers in it.',
  };
  const accessWarn = {
    id: 'retrieval',
    label: 'Retrieval',
    status: 'warn',
    detail:
      "This chat's data lake is not one you can currently reach, so it was not searched. Your own and shared files were searched, and nothing matched.",
    remedy: 'Check that you still have access to it, or pick a different lake for this chat.',
  };
  const accessNothingSearchedWarn = {
    ...accessWarn,
    detail: "This chat's data lake is not one you can currently reach, so it was not searched.",
  };
  const volumeFail = {
    id: 'retrieval',
    label: 'Retrieval',
    status: 'fail',
    detail:
      'Your knowledge base was searched and nothing was retrieved - the answer is not grounded in your documents.',
    remedy: 'Rephrase with the wording your documents use, or widen the knowledge base in scope.',
  };

  it('names the draft as the cause instead of reporting a broken pipeline', () => {
    const diagnosis = diagnoseAnswer(draftAbstain);
    expect(retrievalCheck(draftAbstain)).toEqual(draftWarn);
    expect(diagnosis.verdict.status).toBe('warn');
    expect(diagnosis.verdict.headline).toBe('The model may not have had what it needed');
    expect(diagnosis.verdict.body).toBe(
      'Retrieval below explains it. Fix that before treating this as a model-quality problem.'
    );
  });

  it("does not call the lake that was never searched 'searchable'", () => {
    expect(statusOf(draftAbstain, 'corpus')).toBe('unknown');
    expect(detailOf(draftAbstain, 'corpus')).toBe(
      "This chat's data lake was not searched as a data lake, so nothing is known about whether it is indexed."
    );
  });

  it('says the lake was not searched at all only when no surface searched anything', () => {
    const nothingSearched = withRetrieval({ outcome: 'no_lakes', injected: undefined });
    expect(retrievalCheck(nothingSearched)).toEqual(draftNothingSearchedWarn);
    expect(detailOf(nothingSearched, 'corpus')).toBe(
      "This chat's data lake was not searched, so nothing is known about whether it is indexed."
    );
  });

  it('leaves the unrecorded-volume reading alone when retrieve_knowledge_content ran', () => {
    const retrieved: PromptMeta = {
      ...draftAbstain,
      functionCalls: [{ name: 'retrieve_knowledge_content', success: true }],
    };
    expect(retrievalCheck(retrieved).status).toBe('unknown');
    expect(retrievalCheck(retrieved).detail).not.toContain('draft');
  });

  it('names an access exclusion when the session named a lake and no draft explains the empty scope', () => {
    const named = {
      notServingLakes: { count: 0, reason: 'draft' as const },
      excludedLakes: { count: 1, reason: 'access' as const },
    };
    expect(retrievalCheck(withRetrieval(named))).toEqual(accessWarn);
    expect(retrievalCheck(withRetrieval({ ...named, outcome: 'no_lakes', injected: undefined }))).toEqual(
      accessNothingSearchedWarn
    );
  });

  // No named lake: lakeScope and excludedLakes are account-wide, so they say nothing about "this
  // chat's lake" and the turn keeps the verdict it had before the abstain arm existed.
  it('does not blame an unreachable lake when the session named no lake', () => {
    const unnamed = { notServingLakes: undefined, excludedLakes: { count: 2, reason: 'access' as const } };
    expect(retrievalCheck(withRetrieval(unnamed))).toEqual(volumeFail);
    expect(retrievalCheck(withRetrieval({ ...unnamed, outcome: 'no_lakes', injected: undefined }))).toEqual({
      id: 'retrieval',
      label: 'Retrieval',
      status: 'warn',
      detail: 'Retrieval ran but no knowledge base was in scope for it to search.',
      remedy: 'Select a data lake for this session, or check that you still have access to one.',
    });
  });

  it('does not claim nothing was searched when something reached the model', () => {
    const injected = withRetrieval({ injected: { chunks: 3, chars: 600 } });
    expect(retrievalCheck(injected).status).toBe('ok');
    expect(statusOf(injected, 'corpus')).toBe('ok');

    const ownFiles: PromptMeta = {
      ...withRetrieval({ injected: undefined }),
      citables: [{ id: 'a', type: 'document', title: 'A' }],
    };
    expect(retrievalCheck(ownFiles).detail).not.toBe(draftWarn.detail);
    expect(statusOf(ownFiles, 'corpus')).toBe('ok');
  });

  it('keeps a real failure on whatever did run as the headline', () => {
    expect(retrievalCheck(withRetrieval({ outcome: 'failed' })).status).toBe('fail');
    expect(retrievalCheck(withRetrieval({ outcome: 'not_indexed' })).status).toBe('fail');
  });

  it('still fails a genuine zero over a lake that was in scope', () => {
    const meta = withRetrieval({ lakeScope: ['datalake:handbook'] });
    expect(retrievalCheck(meta).status).toBe('fail');
    expect(retrievalCheck(meta).detail).toContain('nothing was retrieved');
  });

  it('still fails an empty scope with no recorded cause, rather than guessing one', () => {
    const meta = withRetrieval({ notServingLakes: undefined, excludedLakes: undefined });
    expect(retrievalCheck(meta).status).toBe('fail');
  });
});

describe('corpus check', () => {
  it('is driven off not_indexed directly', () => {
    const meta: PromptMeta = { retrieval: { attempted: true, outcome: 'not_indexed', surfaces: [], dataLakeTags: [] } };
    expect(statusOf(meta, 'corpus')).toBe('fail');
    expect(detailOf(meta, 'corpus')).toContain('no usable search index');
  });

  it('is unknown when no search ran, and ok when one did', () => {
    expect(statusOf({}, 'corpus')).toBe('unknown');
    expect(statusOf({ retrieval: { attempted: false, surfaces: [], dataLakeTags: [] } }, 'corpus')).toBe('unknown');
    expect(statusOf(healthy, 'corpus')).toBe('ok');
  });

  it('is unknown, not searchable, when no knowledge base was in scope', () => {
    const meta: PromptMeta = { retrieval: { attempted: true, outcome: 'no_lakes', surfaces: [], dataLakeTags: [] } };
    expect(statusOf(meta, 'corpus')).toBe('unknown');
    expect(detailOf(meta, 'corpus')).not.toContain('searchable');
  });
});

describe('context check', () => {
  it('reports the dropped share, not the surviving one', () => {
    const meta: PromptMeta = {
      context: {
        messageTruncation: { wasTruncated: true, originalMessageCount: 40, truncatedMessageCount: 10 },
      },
    };
    expect(statusOf(meta, 'context')).toBe('warn');
    expect(detailOf(meta, 'context')).toContain('75 percent');
  });

  it('falls back to context-window overflow when truncation was not recorded', () => {
    const meta: PromptMeta = {
      context: {
        contextWindowUsage: {
          contextLimit: 1000,
          maxOutputTokens: 100,
          safeMaxInputTokens: 900,
          actualInputTokens: 950,
          bufferTokens: 0,
          utilizationPercentage: 105,
          overflowDetected: true,
        },
      },
    };
    expect(statusOf(meta, 'context')).toBe('warn');
  });

  it('is unknown when nothing about context assembly was recorded', () => {
    expect(statusOf({}, 'context')).toBe('unknown');
  });
});

describe('tools check', () => {
  it('separates "no tools ran" from "no tool detail recorded"', () => {
    expect(statusOf({ functionCalls: [] }, 'tools')).toBe('ok');
    expect(statusOf({}, 'tools')).toBe('unknown');
  });

  describe('a turn where only the knowledge base tools ran', () => {
    const kbRetrieval = (surfaces: string[]): PromptMeta['retrieval'] => ({
      attempted: true,
      outcome: 'ok',
      surfaces,
      dataLakeTags: [],
      injected: { chunks: 2, chars: 800 },
    });

    it('reports the knowledge tools from retrieval when functionCalls is empty', () => {
      const meta: PromptMeta = {
        functionCalls: [],
        retrieval: kbRetrieval(['knowledgeBaseSearch', 'knowledgeBaseRetrieve']),
        citables: [{ id: 'f1', type: 'document', title: 'notes.md' }],
      };
      expect(statusOf(meta, 'tools')).toBe('ok');
      expect(detailOf(meta, 'tools')).toBe(
        'The knowledge base search tool and the knowledge base retrieve tool ran this turn; no per-call detail was recorded.'
      );
    });

    it('reports them when functionCalls was never recorded at all', () => {
      const meta: PromptMeta = { retrieval: kbRetrieval(['knowledgeBaseSearch']) };
      expect(statusOf(meta, 'tools')).toBe('ok');
      expect(detailOf(meta, 'tools')).toContain('The knowledge base search tool ran this turn');
    });

    it('still says no tools ran when only non-tool surfaces retrieved', () => {
      const meta: PromptMeta = { functionCalls: [], retrieval: kbRetrieval(['forced-retrieval', 'lake-memory']) };
      expect(detailOf(meta, 'tools')).toBe('No tools ran this turn.');
    });

    it('reports the tool as ran while the retrieval row carries the failure', () => {
      const meta: PromptMeta = {
        retrieval: { ...kbRetrieval(['knowledgeBaseRetrieve']), outcome: 'failed' },
      };
      expect(statusOf(meta, 'tools')).toBe('ok');
      expect(detailOf(meta, 'tools')).toContain('ran this turn');
      expect(statusOf(meta, 'retrieval')).toBe('fail');
    });

    it('uses recorded calls when they succeeded, ignoring the retrieval surfaces', () => {
      const meta: PromptMeta = {
        functionCalls: [{ name: 'search_knowledge_base', success: true }],
        retrieval: kbRetrieval(['knowledgeBaseSearch']),
      };
      expect(detailOf(meta, 'tools')).toBe('1 tool call, all succeeded.');
    });

    it('prefers recorded calls over the retrieval surfaces', () => {
      const meta: PromptMeta = {
        functionCalls: [{ name: 'search_knowledge_base', success: false }],
        retrieval: kbRetrieval(['knowledgeBaseSearch']),
      };
      expect(statusOf(meta, 'tools')).toBe('fail');
    });
  });

  it('warns on a partial failure, names the tool, and notes the model replied with what it got', () => {
    const meta: PromptMeta = {
      functionCalls: [
        { name: 'web_search', error: 'timeout' },
        { name: 'math_evaluate', success: true },
      ],
    };
    expect(statusOf(meta, 'tools')).toBe('warn');
    expect(detailOf(meta, 'tools')).toContain('web_search');
    expect(detailOf(meta, 'tools')).toContain('1 succeeded');
    expect(detailOf(meta, 'tools')).toContain('the model replied with what it got');
  });

  it('distinguishes succeeded calls from no-verdict calls in the detail', () => {
    const meta: PromptMeta = {
      functionCalls: [
        { name: 'web_search', error: 'timeout' },
        { name: 'math_evaluate', success: true },
        { name: 'code_exec' },
      ],
    };
    expect(detailOf(meta, 'tools')).toContain('1 succeeded');
    expect(detailOf(meta, 'tools')).toContain('1 had no recorded verdict');
  });

  it('fails when every tool call failed', () => {
    const meta: PromptMeta = {
      functionCalls: [
        { name: 'web_search', success: false },
        { name: 'web_search', error: 'timeout' },
      ],
    };
    expect(statusOf(meta, 'tools')).toBe('fail');
    expect(detailOf(meta, 'tools')).toContain('All 2 tool calls failed');
  });

  it('uses singular phrasing when the only tool call failed', () => {
    const meta: PromptMeta = {
      functionCalls: [{ name: 'web_search', success: false }],
    };
    expect(statusOf(meta, 'tools')).toBe('fail');
    expect(detailOf(meta, 'tools')).toContain('The only tool call failed');
  });

  it('does not count a call with no recorded verdict as failed', () => {
    expect(statusOf({ functionCalls: [{ name: 'web_search' }] }, 'tools')).toBe('ok');
  });

  describe('timeout failures', () => {
    const SERP_TIMEOUT = 'Web search timed out: SerpAPI did not respond within 10s (tried 2 times)';
    const timedOut = (name = 'web_search') => ({
      name,
      success: false,
      returnValue: `Error processing ${name} tool: ${SERP_TIMEOUT}`,
    });
    const remedyOf = (promptMeta: PromptMeta) => diagnoseAnswer(promptMeta).checks.find(c => c.id === 'tools')!.remedy;

    it('names the timeout and its message when the only call timed out', () => {
      const meta: PromptMeta = { functionCalls: [timedOut()] };
      expect(statusOf(meta, 'tools')).toBe('fail');
      expect(detailOf(meta, 'tools')).toBe(`The only tool call failed (web_search): ${SERP_TIMEOUT}.`);
      expect(remedyOf(meta)).toContain('did not respond in time');
    });

    it('strips the Ollama error prefix', () => {
      const meta: PromptMeta = {
        functionCalls: [
          { name: 'web_search', success: false, returnValue: `Error running web_search: ${SERP_TIMEOUT}` },
        ],
      };
      expect(detailOf(meta, 'tools')).toBe(`The only tool call failed (web_search): ${SERP_TIMEOUT}.`);
    });

    it('reads the timeout from error when the call recorded one', () => {
      const meta: PromptMeta = { functionCalls: [{ name: 'web_search', error: 'Request timed out after 30s' }] };
      expect(detailOf(meta, 'tools')).toContain('failed (web_search): Request timed out after 30s.');
    });

    it('dedupes identical messages across several timed-out calls', () => {
      const meta: PromptMeta = { functionCalls: [timedOut(), timedOut()] };
      expect(detailOf(meta, 'tools')).toBe(`All 2 tool calls failed (web_search, web_search): ${SERP_TIMEOUT}.`);
    });

    it('keeps partial-success wording when other calls succeeded', () => {
      const meta: PromptMeta = { functionCalls: [timedOut(), { name: 'search_knowledge_base', success: true }] };
      expect(statusOf(meta, 'tools')).toBe('warn');
      expect(detailOf(meta, 'tools')).toContain(`1 of 2 tool calls failed (web_search): ${SERP_TIMEOUT}.`);
      expect(detailOf(meta, 'tools')).toContain('1 succeeded and the model replied with what it got');
    });

    it('names the timeout even when a fallback provider reported it', () => {
      const meta: PromptMeta = {
        functionCalls: [
          {
            name: 'web_search',
            success: false,
            returnValue: 'Error processing web_search tool: SearXNG fallback timed out',
          },
        ],
      };
      expect(detailOf(meta, 'tools')).toContain('failed (web_search): SearXNG fallback timed out.');
    });

    it('keeps the generic copy when a timeout is mixed with another failure', () => {
      const meta: PromptMeta = {
        functionCalls: [
          timedOut(),
          { name: 'fetch_url', success: false, returnValue: 'Error processing fetch_url tool: 404' },
        ],
      };
      expect(detailOf(meta, 'tools')).toBe('All 2 tool calls failed (web_search, fetch_url).');
    });

    it.each([
      ['redacted (no returnValue)', { name: 'web_search', success: false }],
      ['empty returnValue', { name: 'web_search', success: false, returnValue: '' }],
    ])('keeps the generic copy when the failure text is %s', (_label, call) => {
      expect(detailOf({ functionCalls: [call] }, 'tools')).toBe('The only tool call failed (web_search).');
    });

    it('never reads a successful call whose content mentions a timeout as a failure', () => {
      const meta: PromptMeta = {
        functionCalls: [{ name: 'web_search', success: true, returnValue: 'Article: the request timed out' }],
      };
      expect(statusOf(meta, 'tools')).toBe('ok');
    });

    it('caps a long message and strips non-ASCII', () => {
      const long = `Search timed out \u2014 ${'x'.repeat(400)}`;
      const meta: PromptMeta = { functionCalls: [{ name: 'web_search', success: false, returnValue: long }] };
      const detail = detailOf(meta, 'tools');
      expect(detail).toMatch(/^[\x20-\x7e]+$/);
      expect(detail).toContain('Search timed out x');
      expect(detail).toMatch(/[^.]\.\.\.$/);
      expect(detail.length).toBeLessThan(220);
    });

    it('never renders a cut-off period or separator before the ellipsis', () => {
      const head = `Web search timed out: ${'a'.repeat(134)}`;
      const atPeriod = `${head}. ${'b'.repeat(50)}`;
      const atSeparator = [`${head.slice(0, 155)}`, `Web search timed out: ${'c'.repeat(50)}`];
      const single = detailOf(
        { functionCalls: [{ name: 'web_search', success: false, returnValue: atPeriod }] },
        'tools'
      );
      const joined = detailOf(
        { functionCalls: atSeparator.map(returnValue => ({ name: 'web_search', success: false, returnValue })) },
        'tools'
      );
      expect(single).toMatch(/a\.\.\.$/);
      expect(joined).toMatch(/a\.\.\.$/);
    });

    it('says timed out once, in the provider message only', () => {
      const detail = detailOf({ functionCalls: [timedOut()] }, 'tools');
      expect(detail.match(/timed out/g)).toHaveLength(1);
    });

    it('caps the joined list when several calls carry distinct timeout messages', () => {
      const calls = Array.from({ length: 6 }, (_, i) => ({
        name: 'web_search',
        success: false,
        returnValue: `Error processing web_search tool: Web search timed out: attempt ${i} ${'y'.repeat(100)}`,
      }));
      const detail = detailOf({ functionCalls: calls }, 'tools');
      expect(detail).toContain('attempt 0');
      expect(detail).not.toContain('attempt 5');
      expect(detail.length).toBeLessThan(260);
    });

    it('unwraps the JSON error shape the Gemini backend records', () => {
      const meta: PromptMeta = {
        functionCalls: [{ name: 'web_search', success: false, returnValue: JSON.stringify({ error: SERP_TIMEOUT }) }],
      };
      expect(detailOf(meta, 'tools')).toBe(`The only tool call failed (web_search): ${SERP_TIMEOUT}.`);
    });

    it('keeps the generic copy for a JSON shape with no string error', () => {
      const returnValue = JSON.stringify({ error: { message: 'Request timed out' }, status: 'timed out' });
      const meta: PromptMeta = { functionCalls: [{ name: 'web_search', success: false, returnValue }] };
      expect(detailOf(meta, 'tools')).toBe('The only tool call failed (web_search).');
    });

    it('keeps the generic copy for a JSON error that is not a timeout', () => {
      const meta: PromptMeta = {
        functionCalls: [
          { name: 'web_search', success: false, returnValue: JSON.stringify({ error: 'quota exceeded' }) },
        ],
      };
      expect(detailOf(meta, 'tools')).toBe('The only tool call failed (web_search).');
    });
  });
});
