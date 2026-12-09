import type { StudioCompositionTemplate } from '@bike4mind/common';

const TITLE_MAX_LENGTH = 60;
export const PRODUCTION_BRIEF_MAX_LENGTH = 1000;

const CREATE_VERB = /\b(make|create|produce|generate|shoot|direct|render)\b/i;
// "a/an <up to 5 words> <piece>", so the piece is the thing being made rather than the subject of the request.
// A bare "ad" is also the start of non-video phrases ("an ad hoc query", "an ad blocker"), so those are excluded,
// as is a piece word used as a modifier ("a video script", "a commercial lease").
const PIECE =
  /\b(?:a|an)\s+((?:[\w'-]+\s+){0,5}?)(short\s+(?:film|movie)|video\s+ad|video|commercial|advert(?:isement)?|ad(?!\s+(?:hoc|block|blocker|blocking|copy|account|server|network|unit|budget)\b)|trailer)\b(?!\s+(?:scripts?|titles?|thumbnails?|descriptions?|captions?|transcripts?|outlines?|ideas?|editor|lease|invoice|property|kitchen|license|agreement|contract|template|real\s+estate)\b)/gi;
// A gap word like these makes the piece the input ("a summary of this video"), not the output.
const GAP_STOP_WORDS = new Set(['of', 'about', 'from', 'on', 'in', 'with', 'this', 'that', 'the', 'my', 'your', 'for']);

export type ProductionRequest = { template: StudioCompositionTemplate; title: string; brief: string };

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

const pieceTemplate = (brief: string, verbIndex: number): StudioCompositionTemplate | null => {
  for (const match of brief.matchAll(PIECE)) {
    if ((match.index ?? 0) < verbIndex) continue;
    const gap = match[1].toLowerCase().split(/\s+/).filter(Boolean);
    if (gap.some(word => GAP_STOP_WORDS.has(word))) continue;
    return /^short\s/i.test(match[2]) ? 'short_film' : 'ad_campaign';
  }
  return null;
};

/** Reads a chat prompt as a request to make a video, ad or short film, or null when it is not one. */
export const detectProductionRequest = (prompt: string | undefined): ProductionRequest | null => {
  const brief = collapse(prompt ?? '').slice(0, PRODUCTION_BRIEF_MAX_LENGTH);
  const verb = CREATE_VERB.exec(brief);
  if (!verb) return null;
  const template = pieceTemplate(brief, verb.index);
  if (!template) return null;
  const title = brief.length > TITLE_MAX_LENGTH ? `${brief.slice(0, TITLE_MAX_LENGTH - 3).trimEnd()}...` : brief;
  return { template, title, brief };
};
