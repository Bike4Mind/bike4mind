import { sanitizeFeedbackPagePath } from '@bike4mind/common';
import type { FeedbackClientContextInput } from '@bike4mind/common';
import { useLLM } from '@client/app/contexts/LLMContext';
import { version as bundleVersion } from '../../package.json';

/**
 * What every report producer sends as `clientContext`, built in one place so the producers cannot
 * drift. The version is the one baked into this bundle at build time, so it names the code the
 * reporter is actually running even when the tab has been open across a deploy. The server
 * re-validates and adds the user agent itself.
 */
export function buildFeedbackClientContext(): FeedbackClientContextInput {
  const model = useLLM.getState().model;
  const hasWindow = typeof window !== 'undefined';

  return {
    platform: 'web',
    ...(hasWindow
      ? {
          path: sanitizeFeedbackPagePath(window.location.pathname),
          viewport: { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) },
        }
      : {}),
    ...(bundleVersion ? { appVersion: bundleVersion } : {}),
    ...(model ? { model } : {}),
  };
}
