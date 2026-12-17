/**
 * Jupyter Notebook Progress Endpoint (Browser -> Server)
 *
 * Reports notebook execution progress from the browser directly to the server,
 * updating the Quest document. This replaces the CLI WebSocket relay path
 * when executing notebooks from the browser.
 *
 * POST /api/jupyter/progress
 *   Body: {
 *     sessionId: string,
 *     questId: string,
 *     status: 'executing' | 'completed' | 'failed',
 *     cellIndex?: number,
 *     totalCells?: number,
 *     error?: string,
 *   }
 */
import { baseApi } from '@server/middlewares/baseApi';
import { Quest } from '@bike4mind/database/content';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { z } from 'zod';

const ProgressBody = z.object({
  sessionId: z.string().min(1),
  questId: z.string().min(1),
  status: z.enum(['executing', 'completed', 'failed']),
  cellIndex: z.number().optional(),
  totalCells: z.number().optional(),
  error: z.string().optional(),
});

const handler = baseApi({ auth: 'jwtOnly' }).post(async (req, res) => {
  const parsed = ProgressBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid request body', details: parsed.error.flatten() });
  }

  const { questId, status, cellIndex, totalCells, error: errorMsg } = parsed.data;
  const userId = req.user!.id;

  const updateData: Record<string, unknown> = {};

  if (status === 'executing') {
    updateData['jupyterNotebook.status'] = 'executing';
    if (cellIndex !== undefined) {
      updateData['jupyterNotebook.executedCells'] = cellIndex + 1;
    }
    if (totalCells !== undefined) {
      updateData['jupyterNotebook.cellCount'] = totalCells;
    }
    // Set startedAt on the first executing report (when cellIndex is absent)
    if (cellIndex === undefined) {
      updateData['jupyterNotebook.startedAt'] = new Date();
    }
  } else if (status === 'completed') {
    updateData['jupyterNotebook.status'] = 'completed';
    updateData['jupyterNotebook.completedAt'] = new Date();
    if (cellIndex !== undefined) {
      updateData['jupyterNotebook.executedCells'] = cellIndex + 1;
    }
  } else if (status === 'failed') {
    updateData['jupyterNotebook.status'] = 'failed';
    updateData['jupyterNotebook.completedAt'] = new Date();
    if (errorMsg) {
      updateData['jupyterNotebook.lastError'] = errorMsg;
    }
  }

  // `promptMeta.session.userId`, not `userId`: the Quest schema declares no top-level owner
  // field, so the filter this used to carry could never match and the route always 403'd.
  const updated = isValidObjectId(questId)
    ? await Quest.findOneAndUpdate(
        { _id: questId, 'promptMeta.session.userId': userId },
        { $set: updateData },
        { returnDocument: 'after' }
      )
    : null;

  if (!updated) {
    return res.status(403).json({ error: 'Quest not found or access denied' });
  }

  res.json({ ok: true });
});

export default handler;
