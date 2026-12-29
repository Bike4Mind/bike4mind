import { renderExport } from './chat/studio/productions/localExport/renderExport';
import { ExportError } from './chat/studio/productions/localExport/sources';

/** Entry of the hidden window main opens for one local export (production-export.html). */
const bridge = window.b4mProductionExport;
if (!bridge) throw new Error('The export bridge is missing');

void renderExport(bridge).then(
  () => bridge.finish(),
  (error: unknown) => {
    // Main logs this window's console; the user gets only wording meant for them.
    console.error('Local export failed', error);
    return bridge.finish(error instanceof ExportError ? error.message : 'The video could not be made. Try again.');
  }
);
