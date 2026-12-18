import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DESKTOP_SHELL_TIMEOUT_MS,
  DESKTOP_SHELL_RESULT_PATH,
  REQUEST_ID_HEADER,
  DesktopShellResultSchema,
  NotFoundError,
  UnauthorizedError,
  UnprocessableEntityError,
  createSessionTurnContract,
  formatZodError,
  DesktopDirectoryInputSchema,
  DesktopShellInputSchema,
  type SessionTurnDesktopDirectoryEvent,
  type SessionTurnDesktopShellEvent,
} from '@bike4mind/common';
import { Cache, connectDB, mongoose } from '@bike4mind/database';
import type { ICompletionOptionTools } from '@bike4mind/llm-adapters';
import { Logger } from '@bike4mind/observability';
import { resolveContractAuth } from '@bike4mind/server-utils/cli/resolveContractAuth';
import { Config } from '@bike4mind/server-utils/utils/config';
import { flattenHeaders } from '@bike4mind/server-utils/utils/flattenHeaders';
import express, { type Express, type Request, type Response } from 'express';
import { bodyParserErrorHandler, requestIdFrom, toJsonError } from './preStreamErrors';

const toolName = 'desktop_shell';
const resultKey = (callId: string) => `session-turn:${toolName}:${callId}`;
type DesktopToolFactory = (getTurnSignal: () => AbortSignal | undefined) => ICompletionOptionTools;

export function desktopShellTool(
  questId: string,
  userId: string,
  disconnected: AbortSignal,
  send: (event: SessionTurnDesktopShellEvent) => void
): DesktopToolFactory {
  return getTurnSignal => ({
    toolSchema: {
      name: toolName,
      description:
        "Run a shell command on the user's desktop when the user asks for local work. Desktop may ask for approval. Use the shared folder as the working directory unless the user specified another shared directory.",
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The Bash command, as it would be typed at a prompt.' },
          description: { type: 'string', description: 'What the command will do, shown to the user.' },
          cwd: { type: 'string', description: 'Optional working directory within the shared folders.' },
        },
        required: ['command', 'description'],
        additionalProperties: false,
      },
    },
    toolFn: async parameters => {
      const parsed = DesktopShellInputSchema.safeParse(parameters);
      if (!parsed.success) return 'The local command or its description is invalid.';
      return waitForDesktopResult(userId, disconnected, getTurnSignal(), (callId, expiresAt) =>
        send({ type: 'desktop_shell', quest_id: questId, call_id: callId, input: parsed.data, expires_at: expiresAt })
      );
    },
  });
}

export function desktopDirectoryTool(
  questId: string,
  userId: string,
  disconnected: AbortSignal,
  send: (event: SessionTurnDesktopDirectoryEvent) => void
): DesktopToolFactory {
  return getTurnSignal => ({
    toolSchema: {
      name: 'request_directory',
      description:
        'When local work needs a folder that is not shared, use this tool to ask for access on Desktop before running desktop_shell. ' +
        'Request the narrowest folder needed. The user sees the folder and reason on a permission card. If they approve, ' +
        'continue with desktop_shell in the returned folder in this turn. If they decline, do not ask again in this turn.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path to the folder, or a home-relative path starting with ~/.',
          },
          reason: {
            type: 'string',
            description: 'One sentence explaining why you need the folder, shown on the card.',
          },
        },
        required: ['path', 'reason'],
        additionalProperties: false,
      },
    },
    toolFn: async parameters => {
      const parsed = DesktopDirectoryInputSchema.safeParse(parameters);
      if (!parsed.success) return 'The requested folder path or reason is invalid.';
      return waitForDesktopResult(userId, disconnected, getTurnSignal(), (callId, expiresAt) =>
        send({
          type: 'desktop_directory',
          quest_id: questId,
          call_id: callId,
          input: parsed.data,
          expires_at: expiresAt,
        })
      );
    },
  });
}

async function waitForDesktopResult(
  userId: string,
  disconnected: AbortSignal,
  turnSignal: AbortSignal | undefined,
  send: (callId: string, expiresAt: number) => void
): Promise<string> {
  const callId = randomUUID();
  const key = resultKey(callId);
  const expiresAt = Date.now() + DESKTOP_SHELL_TIMEOUT_MS;
  const signal = AbortSignal.any([
    disconnected,
    AbortSignal.timeout(DESKTOP_SHELL_TIMEOUT_MS),
    ...(turnSignal ? [turnSignal] : []),
  ]);
  if (signal.aborted) return 'The desktop is unavailable.';
  // The result POST can land on another instance of the service.
  await Cache.create({ key, expiresAt: new Date(expiresAt), result: { userId } });
  try {
    if (signal.aborted) return 'The desktop is unavailable.';
    send(callId, expiresAt);
    while (!signal.aborted) {
      const row = await Cache.findOne({ key }).select('result').lean();
      const result = row?.result as { output?: unknown } | undefined;
      if (typeof result?.output === 'string') return result.output;
      await delay(750, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await Cache.deleteOne({ key }).catch(() => undefined);
  }
  return 'Desktop did not return a result before the request ended.';
}

export async function receiveDesktopShellResult(callId: string, userId: string, output: string): Promise<boolean> {
  const result = await Cache.updateOne(
    {
      key: resultKey(callId),
      expiresAt: { $gt: new Date() },
      'result.userId': userId,
      'result.output': { $exists: false },
    },
    { $set: { 'result.output': output } },
    { runValidators: true }
  );
  return result.modifiedCount === 1;
}

export function registerDesktopShellResultRoute(app: Express): void {
  app.post(DESKTOP_SHELL_RESULT_PATH, express.json({ limit: '150kb' }), async (req: Request, res: Response) => {
    const headers = flattenHeaders(req.headers);
    const requestId = requestIdFrom(headers);
    const logger = new Logger({
      metadata: { service: 'chatCompletion', endpoint: DESKTOP_SHELL_RESULT_PATH, requestId },
    });
    res.setHeader(REQUEST_ID_HEADER, requestId);
    try {
      const parsed = DesktopShellResultSchema.safeParse(req.body);
      if (!parsed.success) throw new UnprocessableEntityError(formatZodError(parsed.error));
      if (mongoose.connection.readyState !== 1) {
        await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), logger);
      }
      const auth = await resolveContractAuth(headers, createSessionTurnContract);
      if (auth.method === 'apiKey') throw new UnauthorizedError('A signed-in desktop session is required.');
      const accepted = await receiveDesktopShellResult(parsed.data.call_id, auth.userId, parsed.data.output);
      if (!accepted) throw new NotFoundError('This desktop shell request is no longer pending.');
      res.status(204).end();
    } catch (error) {
      const { status, headers, body } = toJsonError(error, requestId);
      res.status(status).set(headers).json(body);
    }
  });
  app.use(
    DESKTOP_SHELL_RESULT_PATH,
    bodyParserErrorHandler({ endpoint: DESKTOP_SHELL_RESULT_PATH, logTag: '[TURNS]' })
  );
}
