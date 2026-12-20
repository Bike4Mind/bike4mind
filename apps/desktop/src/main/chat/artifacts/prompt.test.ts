import { ChartTypeSchema } from '@bike4mind/server-utils/app/utils/chartSchemas';
import { PUBLISH_SUPPORTED_DEPENDENCIES } from '@bike4mind/server-utils/services/publish/reactArtifactErrors';
import { describe, expect, it } from 'vitest';
import { DESKTOP_ARTIFACT_PROMPT } from './prompt';

const text = DESKTOP_ARTIFACT_PROMPT.replace(/\s+/g, ' ');

describe('the artifact prompt', () => {
  it('names every module a component can import', () => {
    const listed = /import only (.+?);/.exec(text)?.[1] ?? '';
    for (const name of PUBLISH_SUPPORTED_DEPENDENCIES) expect(listed).toContain(name);
  });

  it('names every chart type the app draws', () => {
    const listed = /chartType is one of (.+?)\./.exec(text)?.[1].split(/,\s*(?:or |and )?|\s+(?:or|and)\s+/);
    expect(new Set(listed)).toEqual(new Set(ChartTypeSchema.options));
  });
});
