// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// SessionContainer pulls in the whole session provider tree, so pin the one connection here:
// the viewer's restoring state needs the notebook id from the route, which SessionsContext only
// settles after the session loads. Passing contextSessionId instead would defeat it.
describe('SessionContainer hands the route notebook id to the knowledge viewer', () => {
  it('passes its own currentSessionId prop as routeSessionId', () => {
    const source = readFileSync(resolve(__dirname, 'SessionContainer.tsx'), 'utf8');
    const viewerTags = source.match(/<KnowledgeViewer\b[^>]*\/>/g);

    expect(viewerTags).toHaveLength(1);
    expect(viewerTags?.[0]).toMatch(/\brouteSessionId=\{currentSessionId\}/);
  });
});
