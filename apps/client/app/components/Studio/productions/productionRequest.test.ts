import { describe, expect, it } from 'vitest';
import { detectProductionRequest } from './productionRequest';

describe('detectProductionRequest', () => {
  it.each([
    'Make me a 15s ad for our new running shoe',
    'Can you create a short promo video for my bakery?',
    'produce a commercial for a coffee brand',
    'Generate a product video for these headphones',
    'Make a video of my dog',
    'Create a video ad for my gym',
  ])('reads "%s" as an ad', prompt => {
    expect(detectProductionRequest(prompt)?.template).toBe('ad_campaign');
  });

  it('reads a short film request as a short film', () => {
    expect(detectProductionRequest('Make a short film about a lighthouse keeper')?.template).toBe('short_film');
  });

  it.each([
    'Make a summary of this video',
    'What makes a good ad?',
    'Write a video script for me',
    'Explain how the ad auction works',
    'Create an ad hoc query for the sales table',
    'Generate a promo code for my store',
    'Make an ad blocker extension',
    'Create a video script for my bakery',
    'Make a video title for my vlog',
    'Generate a video thumbnail',
    'Give me ideas and make a video description',
    'Make a commercial lease agreement',
    'Create a commercial invoice template',
    '',
    undefined,
  ])('ignores "%s"', prompt => {
    expect(detectProductionRequest(prompt)).toBeNull();
  });

  it('keeps the whole request as the brief and shortens the title', () => {
    const prompt = `Make a 30 second ad for ${'very '.repeat(20)}fast shoes`;
    const request = detectProductionRequest(prompt);
    expect(request?.brief).toBe(prompt);
    expect(request?.title.length).toBeLessThanOrEqual(60);
    expect(request?.title.endsWith('...')).toBe(true);
  });
});
