import { describe, it, expect, beforeEach } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { useLLM } from '@client/app/contexts/LLMContext';
import { buildFeedbackClientContext } from './feedbackClientContext';
import { version as bundleVersion } from '../../package.json';

describe('buildFeedbackClientContext', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient();
    useLLM.setState({ model: '' });
    window.history.replaceState({}, '', '/notebooks/abc?token=secret#frag');
  });

  it('reports the route without its query string or hash', () => {
    expect(buildFeedbackClientContext().path).toBe('/notebooks/abc');
  });

  it('reports the web platform and the window size', () => {
    expect(buildFeedbackClientContext()).toMatchObject({
      platform: 'web',
      viewport: { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) },
    });
  });

  it('reports the version baked into the bundle, whatever the version cache holds', () => {
    expect(buildFeedbackClientContext().appVersion).toBe(bundleVersion);

    queryClient.setQueryData(['appVersion'], { version: '9.9.9' });
    expect(buildFeedbackClientContext().appVersion).toBe(bundleVersion);
  });

  it('includes the selected model only when there is one', () => {
    expect(buildFeedbackClientContext()).not.toHaveProperty('model');

    useLLM.setState({ model: 'some-model' });
    expect(buildFeedbackClientContext().model).toBe('some-model');
  });
});
