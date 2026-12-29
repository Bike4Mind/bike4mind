import { describe, expect, it } from 'vitest';
import {
  CLEAN_FINISH_REASONS,
  CONTENT_FILTER_FINISH_REASON,
  DEGENERATE_FINISH_REASON,
  EARLY_STOP_FINISH_REASONS,
  REFUSAL_FINISH_REASON,
  TRUNCATED_FINISH_REASON,
} from '@bike4mind/common';
import {
  buildEarlyStopStamp,
  buildIncompleteAnswerNotice,
  chargedEmptyTurnNotice,
  chargedErroredTurnNotice,
  EMPTY_REFUSAL_NOTICE,
  EMPTY_REPLY_NOTICE,
  DEGENERATE_WARNING,
  INCOMPLETE_ANSWER_NOTICE,
  TOOL_FAILED_NOTICE_MAX_CHARS,
  TRUNCATED_ANSWER_NOTICE,
  TRUNCATION_WARNING,
  usageEventStatusForFinish,
} from './earlyStopStamp';

describe('buildEarlyStopStamp', () => {
  it('warns and keeps the billing row ok when the reply hit the output ceiling', () => {
    expect(buildEarlyStopStamp(TRUNCATED_FINISH_REASON)).toEqual({
      warning: TRUNCATION_WARNING,
      usageEventStatus: 'ok',
    });
  });

  it('marks a degeneration abort on the billing row so a refund sweep can find it', () => {
    // The whole point of the issue this came from: a 16-minute repetition loop was recorded
    // as an ordinary success, leaving nothing to key a refund off.
    expect(buildEarlyStopStamp(DEGENERATE_FINISH_REASON)).toEqual({
      warning: DEGENERATE_WARNING,
      usageEventStatus: 'degenerate',
    });
  });

  it('does not tell the user to continue after a degeneration abort', () => {
    // Continuing from a degenerated tail is what tends to reproduce the loop, so this copy
    // has to steer to a rephrase - unlike the truncation warning, where continuing is right.
    expect(DEGENERATE_WARNING).not.toMatch(/ask (me )?to continue/i);
    expect(DEGENERATE_WARNING).toMatch(/rephrase/i);
  });

  // The paired elision suppression keys on `isEarlyStop`, i.e. membership in
  // EARLY_STOP_FINISH_REASONS, while this module classifies reason by reason. A third
  // early-stop reason added to the set without a case here would suppress the elision
  // warning AND stamp nothing of its own - a reply with no warning at all on a row still
  // marked 'ok'. This is what pins the two together.
  it.each([...EARLY_STOP_FINISH_REASONS])('classifies every shared early-stop reason (%s)', reason => {
    expect(buildEarlyStopStamp(reason)).not.toBeNull();
  });

  it.each([...CLEAN_FINISH_REASONS])('stamps nothing on a clean finish (%s)', reason => {
    expect(buildEarlyStopStamp(reason)).toBeNull();
  });

  it.each([undefined, null, '', 'some_future_reason'])('stamps nothing for %p', reason => {
    expect(buildEarlyStopStamp(reason)).toBeNull();
  });
});

it('says what a charged error reply cost and why', () => {
  expect(chargedErroredTurnNotice(1234)).toBe(
    'This turn used 1,234 credits. Replies that end in an error are free only up to a daily limit.'
  );
});

it('writes a one-credit charge in the singular', () => {
  expect(chargedErroredTurnNotice(1)).toContain('This turn used 1 credit. ');
  expect(chargedEmptyTurnNotice(1, false)).toContain('This turn used 1 credit. ');
});

describe('usageEventStatusForFinish', () => {
  it('records a model refusal as a refusal, with no early-stop warning', () => {
    expect(usageEventStatusForFinish(REFUSAL_FINISH_REASON)).toBe('refusal');
    expect(buildEarlyStopStamp(REFUSAL_FINISH_REASON)).toBeNull();
  });

  it('records a provider content-filter block as a refusal, with no early-stop warning', () => {
    expect(usageEventStatusForFinish(CONTENT_FILTER_FINISH_REASON)).toBe('refusal');
    expect(buildEarlyStopStamp(CONTENT_FILTER_FINISH_REASON)).toBeNull();
  });

  it('defers to the early-stop stamp for degenerate and truncated replies', () => {
    expect(usageEventStatusForFinish(DEGENERATE_FINISH_REASON)).toBe('degenerate');
    expect(usageEventStatusForFinish(TRUNCATED_FINISH_REASON)).toBe('ok');
  });

  it.each([...CLEAN_FINISH_REASONS, undefined, null, 'some_future_reason'])('is ok for %p', reason => {
    expect(usageEventStatusForFinish(reason)).toBe('ok');
  });
});

describe('buildIncompleteAnswerNotice', () => {
  const unanswered = {
    stopped: false,
    toolCallCount: 2,
    visibleCharsAfterLastToolCall: 0,
    stopReason: 'end_turn',
    producedNonTextDeliverable: false,
    endedOnAnswerTool: false,
  };

  it('flags a tool-loop turn with no visible text after its last tool call', () => {
    expect(buildIncompleteAnswerNotice(unanswered)).toBe(INCOMPLETE_ANSWER_NOTICE);
  });

  it('uses the truncation variant on max_tokens, with or without tool calls', () => {
    expect(buildIncompleteAnswerNotice({ ...unanswered, stopReason: TRUNCATED_FINISH_REASON })).toBe(
      TRUNCATED_ANSWER_NOTICE
    );
    expect(buildIncompleteAnswerNotice({ ...unanswered, toolCallCount: 0, stopReason: TRUNCATED_FINISH_REASON })).toBe(
      TRUNCATED_ANSWER_NOTICE
    );
  });

  it('stays silent when the turn ended on a tool that follows its answer text', () => {
    expect(buildIncompleteAnswerNotice({ ...unanswered, stopReason: 'tool_use', endedOnAnswerTool: true })).toBeNull();
    expect(buildIncompleteAnswerNotice({ ...unanswered, stopReason: 'tool_use' })).toBe(INCOMPLETE_ANSWER_NOTICE);
  });

  it('explains a turn that finished with no text and no tool call', () => {
    expect(buildIncompleteAnswerNotice({ ...unanswered, toolCallCount: 0 })).toBe(EMPTY_REPLY_NOTICE);
    expect(buildIncompleteAnswerNotice({ ...unanswered, toolCallCount: 0, stopReason: undefined })).toBe(
      EMPTY_REPLY_NOTICE
    );
  });

  it('says the model declined when a refusal carried no text', () => {
    expect(buildIncompleteAnswerNotice({ ...unanswered, toolCallCount: 0, stopReason: 'refusal' })).toBe(
      EMPTY_REFUSAL_NOTICE
    );
  });

  it('stays silent when an answer was written or the turn was stopped', () => {
    expect(buildIncompleteAnswerNotice({ ...unanswered, visibleCharsAfterLastToolCall: 12 })).toBeNull();
    expect(buildIncompleteAnswerNotice({ ...unanswered, stopped: true })).toBeNull();
    expect(buildIncompleteAnswerNotice({ ...unanswered, toolCallCount: 0, stopped: true })).toBeNull();
  });

  it('stays silent when a tool delivered an attachment, including on max_tokens', () => {
    expect(buildIncompleteAnswerNotice({ ...unanswered, producedNonTextDeliverable: true })).toBeNull();
    expect(
      buildIncompleteAnswerNotice({
        ...unanswered,
        producedNonTextDeliverable: true,
        stopReason: TRUNCATED_FINISH_REASON,
      })
    ).toBeNull();
  });

  describe('when the last tool failed', () => {
    const PREFIX = 'Error processing image_generation tool: ';
    const failed = (message: string) => ({
      ...unanswered,
      lastToolError: { name: 'image_generation', message },
    });

    it("shows the last tool's error when no answer was written", () => {
      expect(buildIncompleteAnswerNotice(failed(`${PREFIX}flux-pro-1.1-ultra requires a paid plan`))).toBe(
        'The image_generation tool failed: flux-pro-1.1-ultra requires a paid plan'
      );
    });

    it('keeps the generic notice when no tool error is given', () => {
      expect(buildIncompleteAnswerNotice(unanswered)).toBe(INCOMPLETE_ANSWER_NOTICE);
    });

    it('shows an unprefixed error as-is', () => {
      expect(buildIncompleteAnswerNotice(failed('Error: Tool arguments were malformed and could not be parsed.'))).toBe(
        'The image_generation tool failed: Error: Tool arguments were malformed and could not be parsed.'
      );
    });

    it('caps a long tool error', () => {
      const notice = buildIncompleteAnswerNotice(failed(`${PREFIX}${'x'.repeat(2000)}`));
      expect(notice).toBe(`The image_generation tool failed: ${'x'.repeat(TOOL_FAILED_NOTICE_MAX_CHARS)}...`);
    });

    it('falls back to the generic notice for an empty error', () => {
      expect(buildIncompleteAnswerNotice(failed(`${PREFIX}   `))).toBe(INCOMPLETE_ANSWER_NOTICE);
    });

    it('leaves truncated, stopped, deliverable, answered and answer-tool cases unchanged', () => {
      const withError = failed(`${PREFIX}boom`);
      expect(buildIncompleteAnswerNotice({ ...withError, stopReason: TRUNCATED_FINISH_REASON })).toBe(
        TRUNCATED_ANSWER_NOTICE
      );
      expect(buildIncompleteAnswerNotice({ ...withError, stopped: true })).toBeNull();
      expect(buildIncompleteAnswerNotice({ ...withError, producedNonTextDeliverable: true })).toBeNull();
      expect(buildIncompleteAnswerNotice({ ...withError, visibleCharsAfterLastToolCall: 12 })).toBeNull();
      expect(buildIncompleteAnswerNotice({ ...withError, stopReason: 'tool_use', endedOnAnswerTool: true })).toBeNull();
    });
  });
});
